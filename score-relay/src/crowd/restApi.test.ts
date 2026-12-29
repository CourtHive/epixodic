import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { Pool } from 'pg';
import { runMigrations } from './migrationRunner.js';
import { CrowdScoringStorage } from './storage.js';
import { createCrowdRestApi } from './restApi.js';
import { signHs256 } from './jwtVerify.js';

const TEST_URL = process.env.CROWD_POSTGRES_URL_TEST;
const suite = TEST_URL ? describe : describe.skip;

const JWT_SECRET = 'crowd-rest-test-secret';

function bearer(sub: string): string {
  return `Bearer ${signHs256({ sub }, JWT_SECRET)}`;
}

interface FakeReq extends EventEmitter {
  method: string;
  url: string;
  headers: Record<string, string | undefined>;
}
interface FakeRes {
  status?: number;
  body?: string;
  writeHead: (s: number, h?: Record<string, string>) => void;
  end: (b?: string) => void;
}

function req(method: string, url: string, headers: Record<string, string | undefined> = {}): FakeReq {
  const e = Object.assign(new EventEmitter(), { method, url, headers }) as FakeReq;
  queueMicrotask(() => e.emit('end'));
  return e;
}

function res(): FakeRes {
  const r: FakeRes = {
    writeHead: (s, _h) => {
      r.status = s;
    },
    end: (b) => {
      r.body = b;
    },
  };
  return r;
}

function parseBody(r: FakeRes): any {
  return r.body ? JSON.parse(r.body) : undefined;
}

suite('crowd REST API', () => {
  let pool: Pool;
  let storage: CrowdScoringStorage;
  let api: ReturnType<typeof createCrowdRestApi>;

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_URL });
    await runMigrations(pool, { logger: () => {} });
    storage = new CrowdScoringStorage(pool);
    api = createCrowdRestApi({ storage, jwtSecret: JWT_SECRET, logger: () => {} });
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE crowd.crowd_scoring_sessions, crowd.provider_feed_policy');
  });

  async function seed(matchUpId: string, tournamentId = 'tour-1', userId = 'user-a') {
    return storage.createSession({
      sessionId: `s-${matchUpId}-${Math.random().toString(36).slice(2, 8)}`,
      matchUpId,
      tournamentId,
      userId,
      clientId: 'client-fp',
      currentScore: {},
    });
  }

  it('route() returns false for unrelated paths', async () => {
    const r = res();
    const handled = await api.route(req('GET', '/metrics') as any, r as any);
    expect(handled).toBe(false);
  });

  it('separates feed publication, withdrawal and independent director promotion', async () => {
    const feed = { aud: 'provider', providerFeed: true, sub: 'provider:test', providerId: 'test',
      tournamentId: 'tour-1', matchUpIds: ['m1'], exp: Math.floor(Date.now() / 1000) + 300 };
    await storage.createSnapshotSession({
      sessionId: 'feed', tournamentId: feed.tournamentId, userId: feed.sub, clientId: 'feed',
      matchUpId: 'm1', currentScore: {}, crowdScoredBy: { personId: null, verified: false, displayName: 'Venue', audience: 'provider-feed' },
    });
    await seed('other');
    const call = async (claims: Record<string, unknown>, method: string, suffix: string) => {
      const r = res();
      const authorization = 'Bearer ' + signHs256(claims, JWT_SECRET);
      await api.route(req(method, '/api/crowd-sessions' + suffix, { authorization }) as any, r as any);
      return r;
    };
    expect((await call(feed, 'GET', '?tournamentId=other')).status).toBe(403);
    expect(parseBody(await call(feed, 'GET', '?tournamentId=tour-1')).sessions).toHaveLength(1);
    expect((await call(feed, 'POST', '/feed/promote')).status).toBe(403);
    expect((await call({ sub: 'viewer', aud: 'hiveid' }, 'POST', '/feed/promote')).status).toBe(403);
    const director = { sub: 'td', aud: 'admin', roles: ['client'], providerId: 'test',
      providerAssociations: [{ providerId: 'test', providerRole: 'PROVIDER_ADMIN' }] };
    expect((await call({ ...director, providerAssociations: [{ providerId: 'test', providerRole: 'DIRECTOR' }] },
      'POST', '/feed/promote')).status).toBe(403);
    expect((await call({ ...director, providerId: 'other' }, 'POST', '/feed/promote')).status).toBe(403);
    expect((await call(director, 'POST', '/feed/promote')).status).toBe(200);
    expect((await call(feed, 'POST', '/feed/demote')).status).toBe(403);
    expect((await call({ ...feed, matchUpIds: ['other'] }, 'DELETE', '/feed')).status).toBe(403);
    expect((await call(feed, 'DELETE', '/feed')).status).toBe(200);
  });

  it('limits policy control to an independent administrator and respects manual decisions on active feeds', async () => {
    const fanout = { publish: vi.fn(), retract: vi.fn() };
    const endpoint = createCrowdRestApi({ storage, jwtSecret: JWT_SECRET, fanout });
    const admin = { sub: 'operator', aud: 'admin', roles: ['client'], providerId: 'venue',
      providerAssociations: [{ providerId: 'venue', providerRole: 'PROVIDER_ADMIN' }] };
    const call = async (change = '', claims: Record<string, unknown> = admin) => {
      const r = res();
      const url = '/api/crowd-sessions/provider-policy?tournamentId=t1&providerId=venue' + change;
      const authorization = 'Bearer ' + signHs256(claims, JWT_SECRET);
      await endpoint.route(req(change ? 'POST' : 'GET', url, { authorization }) as any, r as any);
      return r;
    };
    const on = '&enabled=true';
    expect(parseBody(await call())).toEqual({ enabled: false });
    for (const patch of [{ aud: 'provider' }, { aud: 'hiveid' }, { providerId: 'other' }, { tournamentId: 't2' },
      { providerSelectionRequired: true }, { providerAssociations: [] },
      { providerAssociations: [{ providerId: 'venue', providerRole: 'DIRECTOR' }] }]) {
      expect((await call(on, { ...admin, ...patch })).status).toBe(403);
    }
    expect((await call('&enabled=yes')).status).toBe(400);
    expect((await call(on + '&enabled=false')).status).toBe(400);
    const create = (id: string, tournamentId = 't1', userId = 'provider:venue') =>
      storage.createSnapshotSession({ tournamentId, userId, sessionId: id, matchUpId: id, clientId: 'desk',
        crowdScoredBy: { audience: 'provider-feed', verified: false, personId: null, displayName: 'Venue' },
        currentScore: { sets: [] } });
    await create('existing');
    await create('chosen');
    await storage.promote('chosen', 'manual');
    await create('veto');
    await storage.demote('veto');
    const individual = await seed('person', 't1', 'provider:venue');
    await storage.promote((await seed('occupied', 't1')).sessionId, 'manual');
    await create('occupied');
    expect(parseBody(await call(on))).toEqual({ enabled: true, changed: 1 });
    expect(parseBody(await call())).toEqual({ enabled: true });
    expect(parseBody(await call(on)).changed).toBe(0);
    expect(fanout.publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId: 'existing', trusted: true, autoPromoted: true, trustedBy: 'operator', version: 1 }));
    for (const id of [individual.sessionId, 'veto', 'occupied']) expect((await storage.getById(id))?.trusted).toBe(false);
    expect((await create('future')).trusted).toBe(true);
    expect((await create('other', 't2')).trusted).toBe(false);
    expect((await create('another', 't1', 'provider:other')).trusted).toBe(false);
    await storage.demote('future');
    const superadmin = { userId: 'super', roles: ['superadmin'], aud: 'admin' };
    expect(parseBody(await call('&enabled=false', superadmin))).toEqual({ enabled: false, changed: 1 });
    expect(fanout.retract).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: 'existing', trusted: false }));
    expect((await storage.getById('chosen'))?.trustedBy).toBe('manual');
    expect((await create('later')).trusted).toBe(false);
    await call(on);
    expect((await storage.getById('future'))?.trusted).toBe(false);
    expect((await storage.getById('existing'))?.trusted).toBe(true);
  });

  it('returns 401 without a bearer token', async () => {
    const r = res();
    await api.route(req('GET', '/api/crowd-sessions?matchUpId=mu-1') as any, r as any);
    expect(r.status).toBe(401);
    expect(parseBody(r).error).toMatch(/bearer/);
  });

  it('returns 401 with a bad token', async () => {
    const r = res();
    await api.route(
      req('GET', '/api/crowd-sessions?matchUpId=mu-1', { authorization: 'Bearer not.a.jwt' }) as any,
      r as any,
    );
    expect(r.status).toBe(401);
  });

  it('GET ?matchUpId=... returns sessions for the matchUp', async () => {
    const a = await seed('mu-A');
    await seed('mu-B');

    const r = res();
    await api.route(
      req('GET', '/api/crowd-sessions?matchUpId=mu-A', { authorization: bearer('td-bob') }) as any,
      r as any,
    );
    expect(r.status).toBe(200);
    const body = parseBody(r);
    expect(body.sessions).toHaveLength(1);
    expect(body.sessions[0].sessionId).toBe(a.sessionId);
  });

  it('GET ?tournamentId=...&activeOnly=true returns only active sessions', async () => {
    const active = await seed('mu-X', 'tour-Z');
    const cancelled = await seed('mu-Y', 'tour-Z');
    await storage.cancelSession(cancelled.sessionId);

    const r = res();
    await api.route(
      req('GET', '/api/crowd-sessions?tournamentId=tour-Z&activeOnly=true', {
        authorization: bearer('td-bob'),
      }) as any,
      r as any,
    );
    expect(r.status).toBe(200);
    const body = parseBody(r);
    expect(body.sessions.map((s: any) => s.sessionId)).toEqual([active.sessionId]);
  });

  describe('session rows by read', () => {
    const SCORE_VIEW_KEYS = ['currentScore', 'matchUpId', 'sessionId', 'status', 'tournamentId', 'trusted', 'version'];
    const IDENTITIES = ['scorer-user', 'scorer-device', 'scorer-person', 'Scorer Name', 'td-bob'];

    async function get(query: string, sub = 'desk-operator') {
      const r = res();
      await api.route(req('GET', '/api/crowd-sessions' + query, { authorization: bearer(sub) }) as any, r as any);
      expect(r.status).toBe(200);
      return r;
    }

    /** One promoted and one unpromoted session on the same tournament, each with a scorer and a point. */
    async function seedScored() {
      const create = (sessionId: string, matchUpId: string) =>
        storage.createSession({
          sessionId,
          matchUpId,
          tournamentId: 'tour-V',
          userId: 'scorer-user',
          clientId: 'scorer-device',
          currentScore: {},
          crowdScoredBy: { personId: 'scorer-person', displayName: 'Scorer Name', audience: 'hiveid', verified: true },
        });
      const point = (sessionId: string) =>
        storage.appendPoint({
          sessionId,
          expectedVersion: 0,
          point: { winner: 1, recordedAt: '2026-12-28T15:04:00.000Z' },
          currentScore: { sets: [{ setNumber: 1, side1Score: 1, side2Score: 0 }], scoreboard: '1-0' },
        });
      await create('followed', 'mu-followed');
      await create('unfollowed', 'mu-unfollowed');
      await point('followed');
      await point('unfollowed');
      await storage.promote('followed', 'td-bob');
    }

    it('the trusted-only tournament listing is the score view: no identity, no point history', async () => {
      await seedScored();
      const r = await get('?tournamentId=tour-V&activeOnly=true&trustedOnly=true');
      const { sessions } = parseBody(r);
      expect(sessions).toHaveLength(1);
      const [row] = sessions;
      expect(Object.keys(row).filter((key) => key !== 'scoreReceivedAt').sort()).toEqual(SCORE_VIEW_KEYS);
      expect(row).toMatchObject({
        sessionId: 'followed',
        matchUpId: 'mu-followed',
        tournamentId: 'tour-V',
        status: 'active',
        trusted: true,
        version: 1,
        currentScore: { sets: [{ setNumber: 1, side1Score: 1, side2Score: 0 }] },
      });
      for (const value of IDENTITIES) expect(r.body).not.toContain(value);
    });

    it('a listing without trustedOnly keeps the full row a trust flow reads', async () => {
      await seedScored();
      const { sessions } = parseBody(await get('?tournamentId=tour-V&activeOnly=true', 'td-bob'));
      expect(sessions.map((s: any) => s.sessionId).sort()).toEqual(['followed', 'unfollowed']);
      const followed = sessions.find((s: any) => s.sessionId === 'followed');
      expect(followed.userId).toBe('scorer-user');
      expect(followed.crowdScoredBy).toEqual({
        personId: 'scorer-person',
        displayName: 'Scorer Name',
        audience: 'hiveid',
        verified: true,
      });
      expect(followed.pointHistory).toHaveLength(1);
      expect(followed.trustedBy).toBe('td-bob');
    });

    it('trustedOnly on a matchUp listing returns only promoted sessions, as the score view', async () => {
      await seedScored();
      const promoted = await get('?matchUpId=mu-followed&trustedOnly=true');
      expect(parseBody(promoted).sessions.map((s: any) => Object.keys(s).filter((k) => k !== 'scoreReceivedAt').sort()))
        .toEqual([SCORE_VIEW_KEYS]);
      for (const value of IDENTITIES) expect(promoted.body).not.toContain(value);

      expect(parseBody(await get('?matchUpId=mu-unfollowed&trustedOnly=true')).sessions).toEqual([]);
      const full = parseBody(await get('?matchUpId=mu-unfollowed', 'td-bob')).sessions;
      expect(full).toHaveLength(1);
      expect(full[0].userId).toBe('scorer-user');
    });
  });

  it('GET without matchUpId or tournamentId returns 400', async () => {
    const r = res();
    await api.route(req('GET', '/api/crowd-sessions', { authorization: bearer('td-bob') }) as any, r as any);
    expect(r.status).toBe(400);
  });

  it('POST /:sessionId/promote marks the session trusted', async () => {
    const seeded = await seed('mu-P');

    const r = res();
    await api.route(
      req('POST', `/api/crowd-sessions/${seeded.sessionId}/promote`, { authorization: bearer('td-bob') }) as any,
      r as any,
    );
    expect(r.status).toBe(200);
    const body = parseBody(r);
    expect(body.session.trusted).toBe(true);
    expect(body.session.trustedBy).toBe('td-bob');
  });

  it('POST /:sessionId/demote clears trusted', async () => {
    const seeded = await seed('mu-D');
    await storage.promote(seeded.sessionId, 'td-bob');

    const r = res();
    await api.route(
      req('POST', `/api/crowd-sessions/${seeded.sessionId}/demote`, { authorization: bearer('td-bob') }) as any,
      r as any,
    );
    expect(r.status).toBe(200);
    const body = parseBody(r);
    expect(body.session.trusted).toBe(false);
    expect(body.session.trustedBy).toBeUndefined();
  });

  it('POST /:sessionId/promote returns 404 for unknown session', async () => {
    const r = res();
    await api.route(
      req('POST', '/api/crowd-sessions/sess-missing/promote', { authorization: bearer('td-bob') }) as any,
      r as any,
    );
    expect(r.status).toBe(404);
  });

  it('DELETE /:sessionId cancels the session', async () => {
    const seeded = await seed('mu-DEL');

    const r = res();
    await api.route(
      req('DELETE', `/api/crowd-sessions/${seeded.sessionId}`, { authorization: bearer('td-bob') }) as any,
      r as any,
    );
    expect(r.status).toBe(200);

    const after = await storage.getById(seeded.sessionId);
    expect(after?.status).toBe('cancelled-by-user');
  });

  it('DELETE /:sessionId returns 404 when already cancelled', async () => {
    const seeded = await seed('mu-DEL2');
    await storage.cancelSession(seeded.sessionId);

    const r = res();
    await api.route(
      req('DELETE', `/api/crowd-sessions/${seeded.sessionId}`, { authorization: bearer('td-bob') }) as any,
      r as any,
    );
    expect(r.status).toBe(404);
  });

  it('unknown sub-path returns 404', async () => {
    const r = res();
    await api.route(
      req('GET', '/api/crowd-sessions/sess-X/wat', { authorization: bearer('td-bob') }) as any,
      r as any,
    );
    expect(r.status).toBe(404);
  });
});

describe('createCrowdRestApi — pure validation', () => {
  it('throws when jwtSecret is missing', () => {
    expect(() =>
      createCrowdRestApi({ storage: {} as unknown as CrowdScoringStorage, jwtSecret: '' }),
    ).toThrow(/jwtSecret/);
  });
});

suite('crowd REST API → /live fan-out', () => {
  let pool: Pool;
  let storage: CrowdScoringStorage;
  const fanout = { publish: vi.fn(), retract: vi.fn() };
  let api: ReturnType<typeof createCrowdRestApi>;

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_URL });
    await runMigrations(pool, { logger: () => {} });
    storage = new CrowdScoringStorage(pool);
    api = createCrowdRestApi({ storage, jwtSecret: JWT_SECRET, fanout, logger: () => {} });
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE crowd.crowd_scoring_sessions');
    fanout.publish.mockClear();
    fanout.retract.mockClear();
  });

  const seed = (matchUpId: string) =>
    storage.createSession({
      sessionId: `s-${matchUpId}`,
      matchUpId,
      tournamentId: 'tour-1',
      userId: 'user-a',
      clientId: 'client-fp',
      currentScore: { sets: [{ setNumber: 1, side1Score: 3, side2Score: 2 }] },
    });

  const call = async (method: string, path: string) => {
    const r = res();
    await api.route(req(method, path, { authorization: bearer('td-bob') }) as any, r as any);
    return r;
  };

  it('promote hands the now-trusted session to the fan-out', async () => {
    await seed('mu-F1');
    const r = await call('POST', '/api/crowd-sessions/s-mu-F1/promote');
    expect(r.status).toBe(200);
    expect(fanout.publish).toHaveBeenCalledTimes(1);
    expect(fanout.publish.mock.calls[0][0]).toMatchObject({ sessionId: 's-mu-F1', trusted: true });
  });

  it('demote and cancel retract the session from /live', async () => {
    await seed('mu-F2');
    await storage.promote('s-mu-F2', 'td-bob');
    expect((await call('POST', '/api/crowd-sessions/s-mu-F2/demote')).status).toBe(200);
    expect(fanout.retract).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 's-mu-F2' }));

    await seed('mu-F3');
    expect((await call('DELETE', '/api/crowd-sessions/s-mu-F3')).status).toBe(200);
    expect(fanout.retract).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 's-mu-F3' }));
    expect(fanout.publish).not.toHaveBeenCalled();
  });

  it('a failed promote publishes nothing', async () => {
    expect((await call('POST', '/api/crowd-sessions/no-such-session/promote')).status).toBe(404);
    expect(fanout.publish).not.toHaveBeenCalled();
  });
});
