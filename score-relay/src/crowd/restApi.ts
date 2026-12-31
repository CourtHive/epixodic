/**
 * REST API for TMX — Phase 3 slice 3.
 *
 * Endpoints (all JWT-protected with HS256 shared secret):
 *
 *   GET    /api/crowd-sessions?matchUpId=...
 *   GET    /api/crowd-sessions?tournamentId=...&activeOnly=true
 *   GET    /api/crowd-sessions?tournamentId=...&trustedOnly=true&activeOnly=true   (score view)
 *   GET / POST /api/crowd-sessions/provider-policy?tournamentId=...&providerId=... [&enabled=true|false]
 *   POST   /api/crowd-sessions/:sessionId/promote
 *   POST   /api/crowd-sessions/:sessionId/demote
 *   DELETE /api/crowd-sessions/:sessionId
 *
 * The handlers are vanilla `(req, res) => Promise<void>` so they slot
 * into score-relay's hand-rolled HTTP router in server.ts. Each handler
 * returns JSON with a 2xx success / 4xx client-error / 5xx server-error.
 *
 * Authentication: any valid JWT issued by competition-factory-server.
 * Organization feeds require a separate administrator to manage trust.
 * Other sessions retain the existing promotion rules.
 *
 * Two shapes of session row. A listing without `trustedOnly`, and every promote / demote / cancel answer, is
 * the full row: a trust or nomination flow reads who scored. `trustedOnly=true` is the read a scoreboard
 * overlay makes, and it answers with the score view (`scoreView.ts`): only trusted sessions, and no scorer,
 * promoter or device identity and no point history.
 */

import { JwtVerificationError, resolvePrincipal, verifyJwt, type JwtPayload } from './jwtVerify.js';
import { persistCrowdPromotedPoints } from '../pointHistoryPersistence.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { TrustedCrowdFanout } from './trustedFanout.js';
import type { CrowdScoringStorage } from './storage.js';
import { SessionNotFoundError } from './types.js';
import { toScoreView } from './scoreView.js';
import { feedScope, managesFeed, ownsFeed } from './providerFeed.js';
import type { KeyObject } from 'node:crypto';
import { URL } from 'node:url';

export interface CrowdRestApiOptions {
  storage: CrowdScoringStorage;
  jwtSecret: string;
  /** ES256 public keys by `kid` (dual-accept during the signing migration). */
  publicKeys?: Map<string, KeyObject>;
  /** Puts a promoted session's score on `/live` (and takes it off on demote / cancel). */
  fanout?: TrustedCrowdFanout;
  logger?: (message: string) => void;
}

export interface CrowdRestApi {
  /**
   * Route a request. Returns true if it matched a /api/crowd-sessions path
   * (handler has already written the response). Returns false if the
   * path is not ours — caller should continue routing.
   */
  route: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;
}

export function createCrowdRestApi(opts: CrowdRestApiOptions): CrowdRestApi {
  const log = opts.logger ?? ((m: string) => console.log(`[crowd-rest] ${m}`));
  if (!opts.jwtSecret) throw new Error('createCrowdRestApi: jwtSecret is required');

  return {
    route: async (req, res) => {
      const url = req.url ?? '';
      if (!url.startsWith('/api/crowd-sessions')) return false;

      const auth = authenticate(req, opts.jwtSecret, opts.publicKeys);
      if (!auth.ok) {
        respondJson(res, 401, { error: auth.reason });
        return true;
      }

      try {
        await handle(req, res, url, auth.payload, opts);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log(`unhandled error on ${req.method} ${url}: ${message}`);
        respondJson(res, 500, { error: 'internal-error' });
      }
      return true;
    },
  };
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  url: string,
  _payload: JwtPayload,
  opts: CrowdRestApiOptions,
): Promise<void> {
  const parsed = parseUrl(url);
  const method = req.method ?? 'GET';
  const feed = feedScope(_payload);
  if (_payload.providerFeed !== undefined && !feed) {
    respondJson(res, 403, { error: 'invalid-provider-feed' });
    return;
  }

  if (parsed.pathname === '/api/crowd-sessions/provider-policy' && (method === 'GET' || method === 'POST')) {
    const params = parsed.searchParams;
    const tournamentId = params.get('tournamentId');
    const providerId = params.get('providerId');
    const enabled = params.get('enabled');
    const valid = (id: string | null) => !!id?.trim() && id.length <= 256 && !id.includes('\0');
    if (!tournamentId || !valid(tournamentId) || !valid(providerId) ||
        ['tournamentId', 'providerId', 'enabled'].some(key => params.getAll(key).length > 1) ||
        (method === 'POST' && enabled !== 'true' && enabled !== 'false')) {
      respondJson(res, 400, { error: 'invalid-provider-policy' });
      return;
    }
    // This key must match BOTH claims of a CFS-authorized organization feed.
    // Setting a policy can neither mint a feed nor grant access to another provider's rows.
    const userId = 'provider:' + providerId;
    const operator = resolvePrincipal(_payload);
    if (feed || !operator || !managesFeed(_payload, { userId, tournamentId })) {
      respondJson(res, 403, { error: 'provider-feed-scope' });
      return;
    }
    if (method === 'GET') {
      respondJson(res, 200, { enabled: await opts.storage.autoPromotes(tournamentId, userId) });
      return;
    }
    const changed = await opts.storage.setAutoPromote(tournamentId, userId, enabled === 'true', operator);
    for (const session of changed) {
      if (session.trusted) opts.fanout?.publish(session);
      else opts.fanout?.retract(session);
    }
    respondJson(res, 200, { enabled: enabled === 'true', changed: changed.length });
    return;
  }

  // GET /api/crowd-sessions?matchUpId=... | ?tournamentId=...
  if (parsed.pathname === '/api/crowd-sessions' && method === 'GET') {
    const matchUpId = parsed.searchParams.get('matchUpId');
    const tournamentId = parsed.searchParams.get('tournamentId');
    const activeOnly = parsed.searchParams.get('activeOnly') === 'true';
    const trustedOnly = parsed.searchParams.get('trustedOnly') === 'true';

    if (feed && (tournamentId !== feed.tournamentId || matchUpId)) {
      respondJson(res, 403, { error: 'tournament-scope-mismatch' });
      return;
    }

    if (matchUpId) {
      const sessions = await opts.storage.getByMatchUpId(matchUpId, { activeOnly });
      respondJson(res, 200, {
        sessions: trustedOnly ? sessions.filter(row => row.trusted).map(toScoreView) : sessions,
      });
      return;
    }
    if (tournamentId) {
      const sessions = await opts.storage.getByTournamentId(tournamentId, { activeOnly, trustedOnly });
      const visible = feed ? sessions.filter(row =>
        row.tournamentId === feed.tournamentId && feed.matchUpIds.has(row.matchUpId)) : sessions;
      respondJson(res, 200, { sessions: trustedOnly ? visible.map(toScoreView) : visible });
      return;
    }
    respondJson(res, 400, { error: 'matchUpId-or-tournamentId-required' });
    return;
  }

  // POST /api/crowd-sessions/:sessionId/promote
  // POST /api/crowd-sessions/:sessionId/demote
  // DELETE /api/crowd-sessions/:sessionId
  const sessionMatch = /^\/api\/crowd-sessions\/([^/]+)(?:\/(promote|demote))?$/.exec(parsed.pathname);
  if (sessionMatch) {
    const [, sessionId, action] = sessionMatch;
    const target = await opts.storage.getById(sessionId);
    if (!target) {
      respondJson(res, 404, { error: 'session-not-found' });
      return;
    }
    if (feed ? method !== 'DELETE' || !!action || !ownsFeed(feed, target)
      : target.crowdScoredBy?.audience === 'provider-feed' && !managesFeed(_payload, target)) {
      respondJson(res, 403, { error: 'provider-feed-scope' });
      return;
    }

    if (method === 'POST' && action === 'promote') {
      const trustedBy = resolvePrincipal(_payload) ?? 'unknown';
      // Provider-scoped tokens (a `tournamentId` claim) may only nominate within
      // their tournament scope — enforced from the token, so the relay needs no
      // tournament→provider mapping.
      const scopeTournamentId = typeof _payload.tournamentId === 'string' ? _payload.tournamentId : undefined;
      if (scopeTournamentId && target.tournamentId !== scopeTournamentId) {
        respondJson(res, 403, { error: 'tournament-scope-mismatch' });
        return;
      }
      try {
        const session = await opts.storage.promote(sessionId, trustedBy);
        // Materialize the promoted crowd points into the durable store (D4/S6).
        // Fire-and-forget — never blocks the promote response.
        persistCrowdPromotedPoints(session);
        // The TD now follows this session: its score goes out on /live like a tracker's.
        opts.fanout?.publish(session);
        respondJson(res, 200, { session });
      } catch (err) {
        if (err instanceof SessionNotFoundError) respondJson(res, 404, { error: 'session-not-found' });
        else throw err;
      }
      return;
    }
    if (method === 'POST' && action === 'demote') {
      try {
        const session = await opts.storage.demote(sessionId);
        opts.fanout?.retract(session);
        respondJson(res, 200, { session });
      } catch (err) {
        if (err instanceof SessionNotFoundError) respondJson(res, 404, { error: 'session-not-found' });
        else throw err;
      }
      return;
    }
    if (method === 'DELETE' && !action) {
      const cancelled = await opts.storage.cancelSession(sessionId);
      if (!cancelled) {
        respondJson(res, 404, { error: 'session-not-found-or-not-active' });
        return;
      }
      opts.fanout?.retract(cancelled);
      respondJson(res, 200, { session: cancelled });
      return;
    }
    respondJson(res, 405, { error: 'method-not-allowed' });
    return;
  }

  respondJson(res, 404, { error: 'not-found' });
}

interface AuthOk {
  ok: true;
  payload: JwtPayload;
}
interface AuthError {
  ok: false;
  reason: string;
}

function authenticate(
  req: IncomingMessage,
  secret: string,
  publicKeys?: Map<string, KeyObject>,
): AuthOk | AuthError {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
    return { ok: false, reason: 'missing-bearer-token' };
  }
  const token = header.slice('Bearer '.length).trim();
  try {
    return { ok: true, payload: verifyJwt(token, { hsSecret: secret, publicKeys }) };
  } catch (err) {
    const reason = err instanceof JwtVerificationError ? err.reason : 'bad-token';
    return { ok: false, reason };
  }
}

function parseUrl(rawUrl: string): URL {
  // base only used for parsing; the real protocol/host is irrelevant
  return new URL(rawUrl, 'http://relay.local');
}

function respondJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}
