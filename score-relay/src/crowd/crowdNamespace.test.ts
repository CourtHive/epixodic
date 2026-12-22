/**
 * /crowd namespace integration tests. Spins up an in-process Socket.IO
 * server bound to a random port, attaches the namespace, and drives it
 * with a real socket.io-client. Requires CROWD_POSTGRES_URL_TEST.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server as HttpServer } from 'node:http';
import { Server as IoServer } from 'socket.io';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { Pool } from 'pg';
import { runMigrations } from './migrationRunner.js';
import { CrowdScoringStorage } from './storage.js';
import { UserLimits } from './userLimits.js';
import { attachCrowdNamespace } from './crowdNamespace.js';
import { signHs256 } from './jwtVerify.js';
import type { CrowdPoint } from './types.js';

const TEST_URL = process.env.CROWD_POSTGRES_URL_TEST;
const suite = TEST_URL ? describe : describe.skip;

const JWT_SECRET = 'crowd-namespace-test-secret';

function mkToken(sub: string, extra: Record<string, unknown> = {}): string {
  return signHs256({ sub, ...extra }, JWT_SECRET);
}

function mkPoint(winner: 1 | 2 = 1): CrowdPoint {
  return { winner, recordedAt: new Date().toISOString() };
}

async function nextEvent<T = unknown>(socket: ClientSocket, event: string, timeoutMs = 1500): Promise<T> {
  return await new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for "${event}"`)), timeoutMs);
    socket.once(event, (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

suite('/crowd namespace', () => {
  let pool: Pool;
  let storage: CrowdScoringStorage;
  let limits: UserLimits;
  let httpServer: HttpServer;
  let io: IoServer;
  let port: number;
  const fanout = { publish: vi.fn(), retract: vi.fn() };

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_URL });
    await runMigrations(pool, { logger: () => {} });
    storage = new CrowdScoringStorage(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  /**
   * A FRESH Socket.IO server per test, with the namespace attached exactly once — as production attaches it.
   *
   * The harness used to attach to one shared server in every beforeEach. `io.of('/crowd')` returns the same
   * namespace each time, so by the Nth test N connection handlers (and N auth middlewares) processed every
   * submission concurrently: the first submit raced itself, one handler acking while another hit the duplicate
   * session id and emitted `rejected: internal-error`, which a later `nextEvent('rejected')` could catch. It
   * failed in CI ("rejects when the expectedVersion is stale": internal-error, not version-conflict) the first
   * time the relay's suite ran there, and passed locally on timing alone.
   */
  async function startNamespace(userLimits: UserLimits, allowProviderSnapshots = true): Promise<void> {
    httpServer = createServer();
    io = new IoServer(httpServer);
    port = await new Promise<number>((resolve) => {
      httpServer.listen(0, () => {
        const addr = httpServer.address();
        if (addr && typeof addr === 'object') resolve(addr.port);
      });
    });
    attachCrowdNamespace({ io, storage, userLimits, allowProviderSnapshots, jwtSecret: JWT_SECRET, fanout, logger: () => {} });
  }

  async function stopNamespace(): Promise<void> {
    io.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }

  /** Swap the limits for one test: a new server, never a second attach to the old one. */
  async function restartWith(userLimits: UserLimits): Promise<void> {
    await stopNamespace();
    limits = userLimits;
    await startNamespace(userLimits);
  }

  beforeEach(async () => {
    await pool.query('TRUNCATE crowd.crowd_scoring_sessions, crowd.provider_feed_policy');
    fanout.publish.mockClear();
    limits = new UserLimits({ eventsPerSecond: 5, maxConcurrentSessions: 3 });
    await startNamespace(limits);
  });

  afterEach(async () => {
    await stopNamespace();
  });

  function connect(token: string | undefined): ClientSocket {
    return ioClient(`http://localhost:${port}/crowd`, {
      auth: token ? { token } : {},
      reconnection: false,
      transports: ['websocket'],
    });
  }

  describe('provider snapshots', () => {
    const frame = {
      sessionId: 'snapshot-session',
      clientId: 'desk',
      tournamentId: 'tour-1',
      matchUpId: 'mu-1',
      expectedVersion: 0,
      currentScore: { sets: [{ setNumber: 1, side1Score: 3, side2Score: 2 }] },
    };

    function provider(claims: Record<string, unknown> = {}) {
      return connect(mkToken('provider:test', {
        aud: 'provider', personId: 'person-1', displayName: 'Test scorer', tournamentId: 'tour-1', ...claims,
      }));
    }

    async function send(client: ClientSocket, payload: unknown, event = 'acked', submit = 'submitCrowdSnapshot') {
      const result = nextEvent(client, event);
      client.emit(submit, payload);
      return result;
    }

    const roster = Array.from({ length: 12 }, (_, i) => 'mu-' + (i + 1));
    const feedClaims = {
      aud: 'provider', providerId: 'test', tournamentId: 'tour-1', providerFeed: true,
      displayName: 'Venue', exp: Math.floor(Date.now() / 1000) + 3600, matchUpIds: roster,
    };

    it('broadcasts the first signed snapshot, excludes personal snapshots, and keeps a manual demotion', async () => {
      await storage.setAutoPromote('tour-1', 'provider:test', true, 'td');
      const client = connect(mkToken('provider:test', feedClaims));
      const person = provider();
      try {
        expect(await send(client, frame)).toMatchObject({ version: 1 });
        expect(fanout.publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          trusted: true, autoPromoted: true, trustedBy: 'td', version: 1, pointHistory: [],
        }));
        expect(await send(person, { ...frame, sessionId: 'individual', matchUpId: 'mu-2' })).toMatchObject({ version: 1 });
        expect((await storage.getById('individual'))?.trusted).toBe(false);
        expect(fanout.publish).toHaveBeenCalledTimes(1);
        await storage.demote(frame.sessionId);
        expect(await send(client, { ...frame, expectedVersion: 1 })).toMatchObject({ version: 2 });
        expect((await storage.getById(frame.sessionId))?.trusted).toBe(false);
      } finally {
        client.close();
        person.close();
      }
    });

    it('admits every listed match, preserves attribution and excludes out-of-scope writes', async () => {
      const client = connect(mkToken('provider:test', feedClaims));
      for (const matchUpId of roster) {
        const payload = { ...frame, matchUpId, sessionId: 'feed-' + matchUpId };
        expect(await send(client, payload)).toMatchObject({ sessionId: payload.sessionId, version: 1 });
      }
      expect(limits.activeSessionCount('provider:test')).toBe(0);
      const row = await storage.getById('feed-mu-1');
      expect(row).toMatchObject({ trusted: false, pointHistory: [], crowdScoredBy: {
        audience: 'provider-feed', personId: null, displayName: 'Venue', verified: false,
      } });
      expect(await send(client, { ...frame, matchUpId: 'other' }, 'rejected')).toMatchObject({ reason: 'matchup-scope' });
      expect(await send(client, { ...frame, tournamentId: 'other' }, 'rejected')).toMatchObject({ reason: 'tournament-scope' });
      expect(await send(client, frame, 'rejected', 'submitCrowdScore')).toMatchObject({ reason: 'snapshot-required' });
      expect(await send(client, frame, 'rejected')).toMatchObject({ reason: 'feed-already-active' });
      expect(await send(client, { ...frame, sessionId: 'feed-mu-1', expectedVersion: 1 })).toMatchObject({ version: 2 });
      const sibling = connect(mkToken('provider:test', { ...feedClaims, matchUpIds: ['mu-2'] }));
      expect(await send(sibling, { sessionId: 'feed-mu-1' }, 'rejected', 'endSession')).toMatchObject({ reason: 'not-owner' });
      const named = provider();
      expect(await send(named, { ...frame, sessionId: 'feed-mu-1', expectedVersion: 2 }, 'rejected')).toMatchObject({ reason: 'not-owner' });
      expect(await send(client, { sessionId: 'feed-mu-1' }, 'sessionEnded', 'endSession')).toMatchObject({ sessionId: 'feed-mu-1' });
      expect(await send(client, frame)).toMatchObject({ version: 1 });
      client.disconnect();
      sibling.disconnect();
      named.disconnect();
    });

    it.each([{ providerId: 'other' }, { matchUpIds: [] }, { personId: 'someone' }, { exp: undefined }])(
      'rejects malformed provider feed scope %#', async changes => {
        const client = connect(mkToken('provider:test', { ...feedClaims, ...changes }));
        const error = await nextEvent<Error>(client, 'connect_error');
        expect(error.message).toBe('invalid-provider-feed');
        client.disconnect();
      },
    );

    it('requires explicit enablement', async () => {
      await stopNamespace();
      await startNamespace(limits, false);
      const client = provider();
      expect(await send(client, frame, 'rejected')).toMatchObject({ reason: 'snapshots-disabled' });
      expect(await storage.getById(frame.sessionId)).toBeUndefined();
      client.disconnect();
    });

    it.each([
      [{ aud: 'admin' }, 'provider-required'],
      [{ aud: 'hiveid' }, 'provider-required'],
      [{ tournamentId: undefined }, 'tournament-scope'],
      [{ tournamentId: 'different' }, 'tournament-scope'],
      [{ matchUpId: 'other' }, 'matchup-scope'],
    ] as const)('checks token scope %#', async (claims, reason) => {
      const client = provider(claims);
      expect(await send(client, frame, 'rejected')).toMatchObject({ reason });
      client.disconnect();
    });

    it('keeps tiebreak scores, compares versions, publishes changes and records zero inferred points', async () => {
      const client = provider();
      expect(await send(client, { ...frame, expectedVersion: 5 }, 'rejected')).toMatchObject({ reason: 'session-not-found' });
      expect(await send(client, frame)).toMatchObject({ version: 1 });
      expect(await send(client, frame, 'rejected')).toMatchObject({ reason: 'version-conflict', actualVersion: 1 });
      await storage.promote(frame.sessionId, 'director');
      const currentScore = { ...frame.currentScore, pointDisplay: ['4', '3'] };
      expect(await send(client, { ...frame, currentScore, expectedVersion: 1 })).toMatchObject({ version: 2 });
      const saved = await storage.getById(frame.sessionId);
      expect(saved).toMatchObject({
        version: 2, trusted: true, pointHistory: [],
        currentScore: { sets: [{ side1PointScore: '4', side2PointScore: '3' }] },
        crowdScoredBy: { personId: 'person-1', displayName: 'Test scorer', audience: 'provider' },
      });
      expect(fanout.publish).toHaveBeenCalledExactlyOnceWith(saved);
      expect(await send(client, { ...frame, expectedVersion: 2, point: mkPoint() }, 'rejected', 'submitCrowdScore'))
        .toMatchObject({ reason: 'session-mode' });
      client.disconnect();
    });

    it('rejects a changed binding or a different person under the same provider principal', async () => {
      const client = provider();
      await send(client, frame);
      for (const change of [{ clientId: 'different' }, { matchUpId: 'other' }]) {
        expect(await send(client, { ...frame, ...change, expectedVersion: 1 }, 'rejected'))
          .toMatchObject({ reason: 'session-scope' });
      }
      const second = provider({ personId: 'person-2' });
      expect(await send(second, { ...frame, expectedVersion: 1 }, 'rejected')).toMatchObject({ reason: 'not-owner' });
      expect(await send(second, { sessionId: frame.sessionId }, 'rejected', 'endSession')).toMatchObject({ reason: 'not-owner' });
      expect(await storage.getById(frame.sessionId)).toMatchObject({ version: 1, status: 'active' });
      client.disconnect();
      second.disconnect();
    });

    it('cannot replace a point stream or send a point inside a snapshot', async () => {
      const client = provider();
      const withPoint = { ...frame, point: mkPoint() };
      expect(await send(client, withPoint, 'rejected')).toMatchObject({ reason: 'invalid-payload' });
      await send(client, withPoint, 'acked', 'submitCrowdScore');
      expect(await send(client, { ...frame, expectedVersion: 1 }, 'rejected')).toMatchObject({ reason: 'session-mode' });
      client.disconnect();
    });

    it('enforces concurrent session and event limits on snapshots', async () => {
      await restartWith(new UserLimits({ eventsPerSecond: 2, maxConcurrentSessions: 1 }));
      const client = provider();
      await send(client, frame);
      expect(await send(client, { ...frame, sessionId: 'too-many' }, 'rejected')).toMatchObject({ reason: 'too-many-sessions' });
      expect(await send(client, { ...frame, expectedVersion: 1 }, 'rejected')).toMatchObject({ reason: 'rate-limited' });
      client.disconnect();
    });
  });

  it('rejects connection without a token', async () => {
    const client = connect(undefined);
    const err = await new Promise<Error>((resolve) => client.on('connect_error', resolve));
    expect(err.message).toMatch(/missing-token/);
    client.disconnect();
  });

  it('rejects connection with an unsigned token', async () => {
    const client = connect('not.a.jwt');
    const err = await new Promise<Error>((resolve) => client.on('connect_error', resolve));
    expect(err.message).toMatch(/malformed-|bad-signature/);
    client.disconnect();
  });

  it('rejects an expired token', async () => {
    const expired = signHs256({ sub: 'u-stale', exp: 1 }, JWT_SECRET);
    const client = connect(expired);
    const err = await new Promise<Error>((resolve) => client.on('connect_error', resolve));
    expect(err.message).toMatch(/expired/);
    client.disconnect();
  });

  it('auto-creates a session on first submitCrowdScore and acks v=1', async () => {
    const client = connect(mkToken('user-alice'));
    await new Promise<void>((resolve) => client.on('connect', resolve));

    client.emit('submitCrowdScore', {
      sessionId: 'sess-1',
      matchUpId: 'mu-1',
      tournamentId: 'tour-1',
      clientId: 'client-fp-1',
      point: mkPoint(1),
      currentScore: { pointDisplay: ['15', '0'] as [string, string] },
    });

    const acked = await nextEvent<{ sessionId: string; version: number }>(client, 'acked');
    expect(acked.sessionId).toBe('sess-1');
    expect(acked.version).toBe(1);

    const persisted = await storage.getById('sess-1');
    expect(persisted?.userId).toBe('user-alice');
    expect(persisted?.pointHistory).toHaveLength(1);

    client.disconnect();
  });

  it('appends subsequent points with optimistic version', async () => {
    const client = connect(mkToken('user-alice'));
    await new Promise<void>((resolve) => client.on('connect', resolve));

    client.emit('submitCrowdScore', {
      sessionId: 'sess-2',
      matchUpId: 'mu-1',
      tournamentId: 'tour-1',
      clientId: 'client-fp-1',
      point: mkPoint(1),
      currentScore: {},
    });
    let acked = await nextEvent<{ sessionId: string; version: number }>(client, 'acked');
    expect(acked.version).toBe(1);

    client.emit('submitCrowdScore', {
      sessionId: 'sess-2',
      matchUpId: 'mu-1',
      tournamentId: 'tour-1',
      clientId: 'client-fp-1',
      point: mkPoint(2),
      currentScore: {},
      expectedVersion: 1,
    });
    acked = await nextEvent<{ sessionId: string; version: number }>(client, 'acked');
    expect(acked.version).toBe(2);

    client.disconnect();
  });

  it('hands each point of a promoted session to the /live fan-out, and none of a new one', async () => {
    const client = connect(mkToken('user-alice'));
    await new Promise<void>((resolve) => client.on('connect', resolve));
    const frame = (winner: 1 | 2, expectedVersion?: number) => ({
      sessionId: 'sess-promoted',
      matchUpId: 'mu-1',
      tournamentId: 'tour-1',
      clientId: 'client-fp-1',
      point: mkPoint(winner),
      currentScore: { sets: [{ setNumber: 1, side1Score: winner === 1 ? 1 : 0, side2Score: winner === 2 ? 1 : 0 }] },
      ...(expectedVersion !== undefined && { expectedVersion }),
    });

    client.emit('submitCrowdScore', frame(1));
    await nextEvent(client, 'acked');
    // The create path: a brand-new session is never promoted, so nothing is handed over.
    expect(fanout.publish).not.toHaveBeenCalled();

    await storage.promote('sess-promoted', 'td-bob');
    client.emit('submitCrowdScore', frame(2, 1));
    await nextEvent(client, 'acked');
    expect(fanout.publish).toHaveBeenCalledTimes(1);
    expect(fanout.publish.mock.calls[0][0]).toMatchObject({ sessionId: 'sess-promoted', trusted: true, version: 2 });

    client.disconnect();
  });

  it('rejects when the expectedVersion is stale', async () => {
    const client = connect(mkToken('user-alice'));
    await new Promise<void>((resolve) => client.on('connect', resolve));

    client.emit('submitCrowdScore', {
      sessionId: 'sess-3',
      matchUpId: 'mu-1',
      tournamentId: 'tour-1',
      clientId: 'client-fp-1',
      point: mkPoint(1),
      currentScore: {},
    });
    await nextEvent(client, 'acked');

    client.emit('submitCrowdScore', {
      sessionId: 'sess-3',
      matchUpId: 'mu-1',
      tournamentId: 'tour-1',
      clientId: 'client-fp-1',
      point: mkPoint(2),
      currentScore: {},
      expectedVersion: 0, // stale (current is 1)
    });
    const rejected = await nextEvent<{ reason: string }>(client, 'rejected');
    expect(rejected.reason).toBe('version-conflict');

    client.disconnect();
  });

  it('refuses to score on a session owned by a different user', async () => {
    const alice = connect(mkToken('user-alice'));
    await new Promise<void>((resolve) => alice.on('connect', resolve));
    alice.emit('submitCrowdScore', {
      sessionId: 'sess-shared',
      matchUpId: 'mu-1',
      tournamentId: 'tour-1',
      clientId: 'client-fp-1',
      point: mkPoint(1),
      currentScore: {},
    });
    await nextEvent(alice, 'acked');
    alice.disconnect();

    const bob = connect(mkToken('user-bob'));
    await new Promise<void>((resolve) => bob.on('connect', resolve));
    bob.emit('submitCrowdScore', {
      sessionId: 'sess-shared',
      matchUpId: 'mu-1',
      tournamentId: 'tour-1',
      clientId: 'client-fp-2',
      point: mkPoint(2),
      currentScore: {},
      expectedVersion: 1,
    });
    const rejected = await nextEvent<{ reason: string }>(bob, 'rejected');
    expect(rejected.reason).toBe('not-owner');
    bob.disconnect();
  });

  it('endSession transitions to cancelled-by-user', async () => {
    const client = connect(mkToken('user-alice'));
    await new Promise<void>((resolve) => client.on('connect', resolve));
    client.emit('submitCrowdScore', {
      sessionId: 'sess-end',
      matchUpId: 'mu-1',
      tournamentId: 'tour-1',
      clientId: 'client-fp-1',
      point: mkPoint(1),
      currentScore: {},
    });
    await nextEvent(client, 'acked');

    client.emit('endSession', { sessionId: 'sess-end' });
    const ended = await nextEvent<{ sessionId: string }>(client, 'sessionEnded');
    expect(ended.sessionId).toBe('sess-end');

    const persisted = await storage.getById('sess-end');
    expect(persisted?.status).toBe('cancelled-by-user');

    client.disconnect();
  });

  it('enforces the per-user concurrent-session cap', async () => {
    await restartWith(new UserLimits({ eventsPerSecond: 5, maxConcurrentSessions: 1 }));

    const client = connect(mkToken('user-cap'));
    await new Promise<void>((resolve) => client.on('connect', resolve));

    client.emit('submitCrowdScore', {
      sessionId: 'sess-cap-1',
      matchUpId: 'mu-1',
      tournamentId: 'tour-1',
      clientId: 'client-fp-1',
      point: mkPoint(1),
      currentScore: {},
    });
    await nextEvent(client, 'acked');

    client.emit('submitCrowdScore', {
      sessionId: 'sess-cap-2',
      matchUpId: 'mu-2',
      tournamentId: 'tour-1',
      clientId: 'client-fp-1',
      point: mkPoint(1),
      currentScore: {},
    });
    const rejected = await nextEvent<{ reason: string }>(client, 'rejected');
    expect(rejected.reason).toBe('too-many-sessions');

    client.disconnect();
  });

  it('enforces the events/sec rate limit', async () => {
    await restartWith(new UserLimits({ eventsPerSecond: 2, maxConcurrentSessions: 5 }));

    const client = connect(mkToken('user-burst'));
    await new Promise<void>((resolve) => client.on('connect', resolve));

    const send = (sessionId: string) =>
      client.emit('submitCrowdScore', {
        sessionId,
        matchUpId: 'mu-1',
        tournamentId: 'tour-1',
        clientId: 'client-fp-1',
        point: mkPoint(1),
        currentScore: {},
      });

    send('sess-rl-1');
    await nextEvent(client, 'acked');
    send('sess-rl-2');
    await nextEvent(client, 'acked');
    send('sess-rl-3');
    const rejected = await nextEvent<{ reason: string; retryAfter?: number }>(client, 'rejected');
    expect(rejected.reason).toBe('rate-limited');
    expect(rejected.retryAfter).toBeTypeOf('number');

    client.disconnect();
  });

  // CFS's admin login token carries `userId` and NO `sub` (auth.service signAccessToken). Refusing it as
  // `missing-sub` locked every TMX-signed-in visitor out of Track sharing; found by Guidon's crowd journey.
  it('accepts a CFS admin login token (userId, no sub) and owns the session by its userId', async () => {
    const token = signHs256({ userId: 'cfs-user-7', email: 'td@example.com', aud: 'admin' }, JWT_SECRET);
    const client = connect(token);
    await new Promise<void>((resolve, reject) => {
      client.on('connect', resolve);
      client.on('connect_error', reject);
    });

    client.emit('submitCrowdScore', {
      sessionId: 'sess-admin-userid',
      matchUpId: 'mu-1',
      tournamentId: 'tour-1',
      clientId: 'client-fp-1',
      point: mkPoint(1),
      currentScore: {},
    });
    await nextEvent(client, 'acked');
    expect((await storage.getById('sess-admin-userid'))?.userId).toBe('cfs-user-7');

    client.disconnect();
  });

  it('still rejects a token naming no principal at all', async () => {
    const token = signHs256({ email: 'nobody@example.com', aud: 'admin' }, JWT_SECRET);
    const client = connect(token);
    const err = await new Promise<Error>((resolve) => client.on('connect_error', resolve));
    expect(err.message).toMatch(/missing-sub/);
    client.disconnect();
  });

  // HiveID Phase 5 — verify hiveid-aud JWTs, stamp crowdScoredBy.

  it('rejects a hiveid-aud token without a personId claim', async () => {
    const token = signHs256({ sub: 'u-no-person', aud: 'hiveid' }, JWT_SECRET);
    const client = connect(token);
    const err = await new Promise<Error>((resolve) => client.on('connect_error', resolve));
    expect(err.message).toMatch(/missing-person-id/);
    client.disconnect();
  });

  it('rejects a token whose aud is none of admin/hiveid/provider', async () => {
    const token = signHs256({ sub: 'u-projector', aud: 'projector' }, JWT_SECRET);
    const client = connect(token);
    const err = await new Promise<Error>((resolve) => client.on('connect_error', resolve));
    expect(err.message).toMatch(/audience-mismatch/);
    client.disconnect();
  });

  it('accepts a provider-aud token with a personId and stamps crowdScoredBy.audience=provider', async () => {
    const token = mkToken('u-provider-ion', {
      aud: 'provider',
      personId: 'person-ion-carla',
      displayName: 'Carla (IONSport)',
      email_verified: true,
    });
    const client = connect(token);
    await new Promise<void>((resolve) => client.on('connect', resolve));

    client.emit('submitCrowdScore', {
      sessionId: 'sess-prov-1',
      matchUpId: 'mu-1',
      tournamentId: 'tour-1',
      clientId: 'client-fp-prov',
      point: mkPoint(1),
      currentScore: {},
      scorer: {
        personId: 'person-evil-impersonator',
        displayName: 'Carla from payload',
        audience: 'provider',
      },
    });
    await nextEvent(client, 'acked');

    const persisted = await storage.getById('sess-prov-1');
    expect(persisted?.crowdScoredBy?.audience).toBe('provider');
    // JWT-attested personId wins over the client-supplied one.
    expect(persisted?.crowdScoredBy?.personId).toBe('person-ion-carla');
    expect(persisted?.crowdScoredBy?.verified).toBe(true);

    client.disconnect();
  });

  it('rejects a provider-aud token without a personId claim', async () => {
    const token = signHs256({ sub: 'u-provider-no-person', aud: 'provider' }, JWT_SECRET);
    const client = connect(token);
    const err = await new Promise<Error>((resolve) => client.on('connect_error', resolve));
    expect(err.message).toMatch(/missing-person-id/);
    client.disconnect();
  });

  it('stamps crowdScoredBy from the JWT on a hiveid-aud session, ignoring client-supplied personId', async () => {
    const token = mkToken('u-hive-alice', {
      aud: 'hiveid',
      personId: 'person-canonical-alice',
      displayName: 'Alice from JWT',
    });
    const client = connect(token);
    await new Promise<void>((resolve) => client.on('connect', resolve));

    client.emit('submitCrowdScore', {
      sessionId: 'sess-hive-1',
      matchUpId: 'mu-1',
      tournamentId: 'tour-1',
      clientId: 'client-fp-1',
      point: mkPoint(1),
      currentScore: {},
      scorer: {
        // Client lies about personId — the namespace MUST ignore this and
        // use the JWT-attested one.
        personId: 'person-evil-impersonator',
        displayName: 'Alice from payload',
        audience: 'hiveid',
      },
    });
    await nextEvent(client, 'acked');

    const persisted = await storage.getById('sess-hive-1');
    expect(persisted?.crowdScoredBy?.audience).toBe('hiveid');
    expect(persisted?.crowdScoredBy?.personId).toBe('person-canonical-alice');
    // displayName from payload is allowed (server has no opinion on it)
    expect(persisted?.crowdScoredBy?.displayName).toBe('Alice from payload');
    // No email_verified claim on the token → not nominatable.
    expect(persisted?.crowdScoredBy?.verified).toBe(false);

    client.disconnect();
  });

  it('stamps crowdScoredBy.verified=true from the JWT email_verified claim', async () => {
    const token = mkToken('u-hive-bob', {
      aud: 'hiveid',
      personId: 'person-canonical-bob',
      displayName: 'Bob',
      email_verified: true,
    });
    const client = connect(token);
    await new Promise<void>((resolve) => client.on('connect', resolve));

    client.emit('submitCrowdScore', {
      sessionId: 'sess-hive-verified',
      matchUpId: 'mu-1',
      tournamentId: 'tour-1',
      clientId: 'client-fp-2',
      point: mkPoint(1),
      currentScore: {},
    });
    await nextEvent(client, 'acked');

    const persisted = await storage.getById('sess-hive-verified');
    expect(persisted?.crowdScoredBy?.personId).toBe('person-canonical-bob');
    expect(persisted?.crowdScoredBy?.verified).toBe(true);

    client.disconnect();
  });

  it('accepts a CFS scorer token (aud: score) and attributes it like a hiveid identity', async () => {
    const token = mkToken('u-scorer-dana', {
      aud: 'score',
      personId: 'person-canonical-dana',
      displayName: 'Dana',
      email_verified: true,
      matchUpId: 'mu-1',
    });
    const client = connect(token);
    await new Promise<void>((resolve) => client.on('connect', resolve));

    client.emit('submitCrowdScore', {
      sessionId: 'sess-score-dana',
      matchUpId: 'mu-1',
      tournamentId: 'tour-1',
      clientId: 'client-fp-score',
      point: mkPoint(1),
      currentScore: {},
    });
    await nextEvent(client, 'acked');

    const persisted = await storage.getById('sess-score-dana');
    expect(persisted?.crowdScoredBy?.audience).toBe('hiveid');
    expect(persisted?.crowdScoredBy?.personId).toBe('person-canonical-dana');
    expect(persisted?.crowdScoredBy?.verified).toBe(true);

    client.disconnect();
  });

  it('rejects a scorer token whose bound matchUpId differs from the submitted matchUp', async () => {
    const token = mkToken('u-scorer-evan', {
      aud: 'score',
      personId: 'person-canonical-evan',
      email_verified: true,
      matchUpId: 'mu-bound',
    });
    const client = connect(token);
    await new Promise<void>((resolve) => client.on('connect', resolve));

    client.emit('submitCrowdScore', {
      sessionId: 'sess-score-evan',
      matchUpId: 'mu-other',
      tournamentId: 'tour-1',
      clientId: 'client-fp-evan',
      point: mkPoint(1),
      currentScore: {},
    });
    const rejected = await nextEvent<{ reason: string }>(client, 'rejected');
    expect(rejected.reason).toBe('matchup-scope');
    expect(await storage.getById('sess-score-evan')).toBeFalsy();

    client.disconnect();
  });

  it('rejects a scorer token without a personId claim', async () => {
    const token = mkToken('u-scorer-noperson', { aud: 'score', email_verified: true });
    const client = connect(token);
    const err = await new Promise<Error>((resolve) => client.on('connect_error', resolve));
    expect(err.message).toMatch(/missing-person-id/);
    client.disconnect();
  });

  it('records admin-aud attribution from the payload when supplied (TD on behalf of)', async () => {
    const token = mkToken('u-td-bob', { aud: 'admin' });
    const client = connect(token);
    await new Promise<void>((resolve) => client.on('connect', resolve));

    client.emit('submitCrowdScore', {
      sessionId: 'sess-admin-1',
      matchUpId: 'mu-1',
      tournamentId: 'tour-1',
      clientId: 'client-fp-1',
      point: mkPoint(1),
      currentScore: {},
      scorer: {
        personId: 'person-on-court',
        displayName: 'Person On Court',
        audience: 'admin',
      },
    });
    await nextEvent(client, 'acked');

    const persisted = await storage.getById('sess-admin-1');
    expect(persisted?.crowdScoredBy?.audience).toBe('admin');
    expect(persisted?.crowdScoredBy?.personId).toBe('person-on-court');
    expect(persisted?.crowdScoredBy?.displayName).toBe('Person On Court');

    client.disconnect();
  });

  it('omits crowdScoredBy on an admin-aud session with no scorer payload (anonymous-admin)', async () => {
    const token = mkToken('u-td-anon', { aud: 'admin' });
    const client = connect(token);
    await new Promise<void>((resolve) => client.on('connect', resolve));

    client.emit('submitCrowdScore', {
      sessionId: 'sess-admin-2',
      matchUpId: 'mu-1',
      tournamentId: 'tour-1',
      clientId: 'client-fp-1',
      point: mkPoint(1),
      currentScore: {},
    });
    await nextEvent(client, 'acked');

    const persisted = await storage.getById('sess-admin-2');
    expect(persisted?.crowdScoredBy).toBeUndefined();

    client.disconnect();
  });
});
