/**
 * /crowd Socket.IO namespace — Phase 3 slice 2.
 *
 * Authenticated visitors on courthive-public connect here to stream
 * point-by-point crowd scoring events. Authoritative data lives in
 * competition-factory-server; this namespace persists unofficial
 * crowd guesses to the `crowd` Postgres schema and never echoes them
 * back as authoritative scores.
 *
 * Protocol:
 *   handshake auth: { token: '<jwt>' }
 *
 *   client → 'submitCrowdScore' { sessionId, matchUpId, tournamentId,
 *                                  clientId, point, currentScore,
 *                                  expectedVersion?, formatHint? }
 *           - First event with a new sessionId auto-creates the session.
 *           - Each event appends a point with optimistic version semantics.
 *   client → 'submitCrowdSnapshot' { sessionId, matchUpId, tournamentId, clientId, currentScore, expectedVersion }
 *           - Opt-in provider feed. No point is inferred or added to history.
 *   server → 'acked' { sessionId, version }
 *   server → 'rejected' { sessionId, reason, retryAfter? }
 *
 *   client → 'endSession' { sessionId }
 *   server → 'sessionEnded' { sessionId }
 *
 * On disconnect: release the user's in-memory session slot. The
 * Postgres session row stays `active` so the user can resume from
 * another device; the inactivity scheduler eventually cleans stale ones.
 */

import { verifyJwt, JwtVerificationError, normalizeAudiences, resolvePrincipal, type JwtPayload } from './jwtVerify.js';
import type { Namespace, Server, Socket } from 'socket.io';
import type { KeyObject } from 'node:crypto';
import {
  SessionNotFoundError,
  VersionConflictError,
  type CrowdPoint,
  type CrowdScoringSession,
  type CrowdScoreSnapshot,
  type CrowdScorerAttribution,
} from './types.js';
import type { TrustedCrowdFanout } from './trustedFanout.js';
import { isSnapshotPayload, isSnapshotSession, withGameDisplay, type SubmitCrowdSnapshot } from './snapshotPayload.js';
import { isValidSubmitPayload } from './submitPayload.js';
import type { CrowdScoringStorage } from './storage.js';
import type { UserLimits } from './userLimits.js';
import { feedScope, FeedLimits, ownsFeed, type FeedScope } from './providerFeed.js';

type CrowdAudience = 'admin' | 'hiveid' | 'provider';

export interface CrowdNamespaceOptions {
  io: Server;
  storage: CrowdScoringStorage;
  userLimits: UserLimits;
  /** Shared HS256 secret matching competition-factory-server's JWT_SECRET (legacy verify path). */
  jwtSecret: string;
  /** ES256 public keys by `kid` (dual-accept during the signing migration). */
  publicKeys?: Map<string, KeyObject>;
  /** Puts each point of a promoted session on `/live`. */
  fanout?: TrustedCrowdFanout;
  allowProviderSnapshots?: boolean;
  logger?: (message: string) => void;
}

export interface SubmitCrowdScorePayload {
  sessionId: string;
  matchUpId: string;
  tournamentId: string;
  clientId: string;
  point: CrowdPoint;
  currentScore: CrowdScoreSnapshot;
  /** Required for resume; omit on the first event for a session. */
  expectedVersion?: number;
  formatHint?: string;
  /**
   * HiveID attribution from courthive-public. Recorded on session
   * creation only. For hiveid-aud sockets the JWT-derived personId
   * wins over the client-supplied value (defense-in-depth — a client
   * could otherwise impersonate another Person). Admin-aud sockets
   * may attribute on behalf of someone, so payload values are used
   * as-is there.
   */
  scorer?: {
    personId: string | null;
    displayName: string;
    audience?: CrowdAudience;
  };
}

export interface EndSessionPayload {
  sessionId: string;
}

interface SocketData {
  userId: string;
  /** Resolved audience after `aud` claim normalization. */
  audience: CrowdAudience;
  /** JWT-attested canonical Person id (hiveid-aud sockets only). */
  personId?: string;
  /** Cached display name from JWT for hiveid-aud sockets. */
  displayName?: string;
  /** JWT `email_verified` claim (hiveid-aud sockets). Gates TMX nomination. */
  verified?: boolean;
  /** MatchUp the token is scoped to (CFS scorer tokens); undefined = unscoped. */
  boundMatchUpId?: string;
  boundTournamentId?: string;
  acquiredSessions: Set<string>;
  feed?: FeedScope;
}

const NAMESPACE_PATH = '/crowd';

export function attachCrowdNamespace(opts: CrowdNamespaceOptions): Namespace {
  const log = opts.logger ?? ((m: string) => console.log(`[crowd-ns] ${m}`));

  const ns = opts.io.of(NAMESPACE_PATH);
  const limits = new FeedLimits();

  ns.use((socket, next) => {
    const token = extractToken(socket);
    if (!token) {
      log(`reject ${socket.id}: missing-token`);
      next(new Error('missing-token'));
      return;
    }
    let payload: JwtPayload;
    try {
      payload = verifyJwt(
        token,
        { hsSecret: opts.jwtSecret, publicKeys: opts.publicKeys },
        { expectedAudiences: ['admin', 'hiveid', 'provider', 'score'] },
      );
    } catch (err) {
      const reason = err instanceof JwtVerificationError ? err.reason : 'bad-token';
      log(`reject ${socket.id}: ${reason}`);
      next(new Error(reason));
      return;
    }
    const userId = resolvePrincipal(payload);
    if (!userId) {
      log(`reject ${socket.id}: missing-sub`);
      next(new Error('missing-sub'));
      return;
    }
    const audience = resolveAudience(payload);
    const feed = feedScope(payload);
    if (payload.providerFeed !== undefined && !feed) return next(new Error('invalid-provider-feed'));
    let personId: string | undefined;
    let displayName: string | undefined;
    if (feed) {
      displayName = typeof payload.displayName === 'string' ? payload.displayName : undefined;
    } else if (audience === 'hiveid' || audience === 'provider') {
      const claimed = typeof payload.personId === 'string' ? payload.personId : undefined;
      if (!claimed) {
        log(`reject ${socket.id}: missing-person-id`);
        next(new Error('missing-person-id'));
        return;
      }
      personId = claimed;
      displayName = typeof payload.displayName === 'string' ? payload.displayName : undefined;
    }
    // A CFS-minted scorer token (`aud: score`, mapped to hiveid above) may bind
    // itself to a single matchUp. When present, submissions for any other
    // matchUp are rejected — the token cannot be replayed across matches.
    const boundMatchUpId = typeof payload.matchUpId === 'string' && payload.matchUpId.length > 0
      ? payload.matchUpId
      : undefined;
    const verified = payload.email_verified === true;
    (socket.data as SocketData) = {
      userId,
      audience,
      personId,
      displayName,
      verified,
      boundMatchUpId,
      boundTournamentId: typeof payload.tournamentId === 'string' ? payload.tournamentId : undefined,
      acquiredSessions: new Set<string>(),
      feed,
    };
    next();
  });

  ns.on('connection', (socket) => {
    const data = socket.data as SocketData;
    log(`connect ${socket.id} user=${data.userId}`);

    for (const event of ['submitCrowdScore', 'submitCrowdSnapshot']) {
      socket.on(event, async (payload: unknown) => {
        await handleSubmit(socket, payload, opts, event === 'submitCrowdSnapshot', limits).catch((err) => {
          log(`${event} unexpected error: ${err instanceof Error ? err.message : String(err)}`);
          const sessionId = (payload as { sessionId?: unknown } | undefined)?.sessionId;
          socket.emit('rejected', { sessionId, reason: 'internal-error' });
        });
      });
    }

    socket.on('endSession', async (payload: unknown) => {
      await handleEnd(socket, payload as EndSessionPayload | undefined, opts).catch((err) => {
        log(`endSession unexpected error: ${err instanceof Error ? err.message : String(err)}`);
        const sessionId = (payload as { sessionId?: unknown } | undefined)?.sessionId;
        socket.emit('rejected', { sessionId, reason: 'internal-error' });
      });
    });

    socket.on('disconnect', () => {
      for (const sessionId of data.acquiredSessions) {
        opts.userLimits.releaseSession(data.userId, sessionId);
      }
      data.acquiredSessions.clear();
      log(`disconnect ${socket.id} user=${data.userId}`);
    });
  });

  return ns;
}

async function handleSubmit(
  socket: Socket,
  frame: unknown,
  opts: CrowdNamespaceOptions,
  snapshot: boolean,
  limits: FeedLimits,
): Promise<void> {
  const data = socket.data as SocketData;
  const sessionId = (frame as { sessionId?: unknown } | undefined)?.sessionId;
  const reject = (reason: string, details = {}) => {
    socket.emit('rejected', { sessionId, reason, ...details });
  };

  let payload: SubmitCrowdSnapshot | SubmitCrowdScorePayload;
  if (data.feed && !snapshot) return reject('snapshot-required');
  if (data.feed && Date.now() >= data.feed.expires) return reject('expired');
  if (snapshot) {
    if (!opts.allowProviderSnapshots) return reject('snapshots-disabled');
    if (data.audience !== 'provider') return reject('provider-required');
    if (!isSnapshotPayload(frame)) return reject('invalid-payload');
    if (data.boundTournamentId !== frame.tournamentId) return reject('tournament-scope');
    payload = { ...frame, currentScore: withGameDisplay(frame.currentScore) };
  } else {
    if (!isSubmitPayload(frame)) return reject('invalid-payload');
    payload = frame;
  }
  if (data.boundMatchUpId && payload.matchUpId !== data.boundMatchUpId) return reject('matchup-scope');
  if (data.feed && !data.feed.matchUpIds.has(payload.matchUpId)) return reject('matchup-scope');

  const rate = data.feed ? limits.consume(data.feed) : opts.userLimits.tryConsumeEvent(data.userId);
  if (!rate.allowed) return reject('rate-limited', { retryAfter: rate.retryAfter });

  const existing = await opts.storage.getById(payload.sessionId);
  if (existing) {
    if (existing.userId !== data.userId) return reject('not-owner');
    if (existing.status !== 'active') return reject(`session-${existing.status}`);
    if (isSnapshotSession(existing) !== snapshot) return reject('session-mode');
    if (snapshot && !ownsSnapshot(data, existing)) return reject('not-owner');
    if (snapshot && (existing.matchUpId !== payload.matchUpId || existing.tournamentId !== payload.tournamentId ||
      existing.clientId !== payload.clientId)) return reject('session-scope');
  } else if (snapshot && payload.expectedVersion !== 0) {
    return reject('session-not-found');
  }

  const acquired = !data.feed && !data.acquiredSessions.has(payload.sessionId);
  if (acquired) {
    if (!opts.userLimits.acquireSession(data.userId, payload.sessionId)) return reject('too-many-sessions');
    data.acquiredSessions.add(payload.sessionId);
  }

  try {
    const { sessionId, matchUpId, tournamentId, clientId, currentScore } = payload;
    const expectedVersion = payload.expectedVersion ?? existing?.version ?? 0;
    const create = { sessionId, matchUpId, tournamentId, clientId, currentScore, userId: data.userId };
    let saved: CrowdScoringSession;
    if ('point' in payload) {
      if (!existing) {
        await opts.storage.createSession({
          ...create,
          formatHint: payload.formatHint,
          crowdScoredBy: resolveAttribution(data, payload.scorer),
        });
      }
      saved = await opts.storage.appendPoint({
        sessionId, expectedVersion: existing ? expectedVersion : 0, currentScore, point: payload.point,
      });
    } else if (!existing) {
      saved = await opts.storage.createSnapshotSession({ ...create, crowdScoredBy: resolveAttribution(data, undefined) });
    } else {
      saved = await opts.storage.appendSnapshot({ sessionId, expectedVersion, currentScore });
    }
    socket.emit('acked', { sessionId, version: saved.version });
    if (existing || saved.trusted) opts.fanout?.publish(saved);
  } catch (err) {
    if (acquired) {
      opts.userLimits.releaseSession(data.userId, payload.sessionId);
      data.acquiredSessions.delete(payload.sessionId);
    }
    if (data.feed && (err as { constraint?: string })?.constraint === 'idx_crowd_active_provider_feed') {
      return reject('feed-already-active');
    }
    if (err instanceof VersionConflictError) return reject('version-conflict', { actualVersion: err.actualVersion });
    if (err instanceof SessionNotFoundError) return reject('session-not-found');
    throw err;
  }
}

// The principal on a provider token represents the whole provider, not the individual scorer.
function ownsSnapshot(data: SocketData, session: CrowdScoringSession): boolean {
  if (data.feed) return ownsFeed(data.feed, session);
  return data.audience === 'provider' && data.personId === session.crowdScoredBy?.personId &&
    data.boundTournamentId === session.tournamentId &&
    (!data.boundMatchUpId || data.boundMatchUpId === session.matchUpId);
}

async function handleEnd(
  socket: Socket,
  payload: EndSessionPayload | undefined,
  opts: CrowdNamespaceOptions,
): Promise<void> {
  const data = socket.data as SocketData;
  if (!payload || typeof payload.sessionId !== 'string') {
    const sessionId = (payload as { sessionId?: unknown } | undefined)?.sessionId;
    socket.emit('rejected', { sessionId, reason: 'invalid-payload' });
    return;
  }
  const existing = await opts.storage.getById(payload.sessionId);
  if (!existing) {
    socket.emit('rejected', { sessionId: payload.sessionId, reason: 'session-not-found' });
    return;
  }
  if (data.feed && (Date.now() >= data.feed.expires || !ownsFeed(data.feed, existing))) {
    socket.emit('rejected', { sessionId: payload.sessionId, reason: 'not-owner' });
    return;
  }
  if (existing.userId !== data.userId || (isSnapshotSession(existing) && !ownsSnapshot(data, existing))) {
    socket.emit('rejected', { sessionId: payload.sessionId, reason: 'not-owner' });
    return;
  }
  const cancelled = await opts.storage.cancelSession(payload.sessionId);
  if (cancelled) opts.fanout?.retract(cancelled);
  opts.userLimits.releaseSession(data.userId, payload.sessionId);
  data.acquiredSessions.delete(payload.sessionId);
  socket.emit('sessionEnded', { sessionId: payload.sessionId });
}

function extractToken(socket: Socket): string | undefined {
  const auth = socket.handshake.auth as { token?: unknown } | undefined;
  if (auth && typeof auth.token === 'string' && auth.token.length > 0) return auth.token;
  const header = socket.handshake.headers.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) return header.slice('Bearer '.length);
  return undefined;
}

function isSubmitPayload(payload: unknown): payload is SubmitCrowdScorePayload {
  return isValidSubmitPayload(payload);
}

export function resolveAudience(payload: JwtPayload): CrowdAudience {
  // CFS's @Audience([...]) decorator emits 'aud' as string | string[].
  // Prefer 'hiveid' when present (more specific identity claim) so a
  // dual-audience token always exposes the canonical personId path.
  const list = normalizeAudiences(payload.aud);
  if (list.includes('hiveid')) return 'hiveid';
  // Provider-minted tokens (e.g. IONSport via the provisioner key) carry an
  // identity-attested scorer like hiveid, scoped to a tournament.
  if (list.includes('provider')) return 'provider';
  // CFS scorer tokens (`aud: score`) are a HiveID person's own short-lived,
  // scope-narrowed identity — the epixodic launch handoff. Treat them as a
  // hiveid identity so the JWT-attested personId is the source of truth and the
  // client-supplied scorer block can never override it.
  if (list.includes('score')) return 'hiveid';
  return 'admin';
}

function resolveAttribution(
  data: SocketData,
  payloadScorer: SubmitCrowdScorePayload['scorer'],
): CrowdScorerAttribution | undefined {
  if (data.feed) {
    return { personId: null, displayName: data.displayName ?? '', audience: 'provider-feed', verified: false };
  }
  if (data.audience === 'hiveid' || data.audience === 'provider') {
    // JWT personId is the source of truth — the client's scorer block
    // is informational, never trusted to override the JWT-attested id.
    return {
      personId: data.personId ?? null,
      displayName: payloadScorer?.displayName ?? data.displayName ?? '',
      audience: data.audience,
      verified: data.verified === true,
    };
  }
  if (payloadScorer && typeof payloadScorer.displayName === 'string') {
    return {
      personId: payloadScorer.personId ?? null,
      displayName: payloadScorer.displayName,
      audience: 'admin',
      // Admin-attributed scores are not email-verified HiveID identities;
      // they are never nominatable as a verified crowd scorer.
      verified: false,
    };
  }
  return undefined;
}
