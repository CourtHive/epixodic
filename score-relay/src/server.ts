import { startInactivityScheduler, type InactivityScheduler } from './crowd/inactivityScheduler.js';
import { createChatEventHandler, createChatPublishHandler } from './chat/chatPublish.js';
import { configurePointHistoryPersistence } from './pointHistoryPersistence.js';
import { attachChatNamespace, loadChatKeys } from './chat/chatNamespace.js';
import { createMatchUpFinalizedHandler } from './crowd/webhookReceiver.js';
import { createCrowdRestApi, type CrowdRestApi } from './crowd/restApi.js';
import { configureVideoBoardForwarder } from './videoBoardForwarder.js';
import { createTrustedCrowdFanout } from './crowd/trustedFanout.js';
import { attachCrowdNamespace } from './crowd/crowdNamespace.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createProjectionIntake } from './projectionIntake.js';
import { loadVerificationKeys } from './crowd/jwtVerify.js';
import { runMigrations } from './crowd/migrationRunner.js';
import { resolveClientIpHeader } from './clientAddress.js';
import { resolveTrackerSecret } from './trackerSecret.js';
import { CrowdScoringStorage } from './crowd/storage.js';
import { configurePersistence } from './persistence.js';
import { createRelay, getMetrics } from './relay.js';
import { UserLimits } from './crowd/userLimits.js';
import type { RelayConfig } from './types.js';
import { applyCorsHeaders } from './cors.js';
import { createServer } from 'http';
import { Server } from 'socket.io';
import { Pool } from 'pg';

// ES256 public keys for dual-accept verification during the signing migration.
// Read once from the shared env (same JWT_PUBLIC_KEY/JWT_KID the co-located CFS
// signer publishes); empty until keys are provisioned, then dual-accept begins.
const publicKeys = loadVerificationKeys();

// /tracker verifies against JWT_SECRET, the trust root /crowd uses; TRACKER_JWT_SECRET is a deprecated override.
const trackerSecret = resolveTrackerSecret();
if (trackerSecret.warning) console.warn(`[relay] ${trackerSecret.warning}`);

const config: RelayConfig = {
  port: parseInt(process.env.RELAY_PORT || '8384', 10),
  factoryServerUrl: process.env.FACTORY_SERVER_URL || undefined,
  persistScores: process.env.PERSIST_SCORES !== 'false',
  corsOrigin: process.env.CORS_ORIGIN?.split(',') || '*',
  staleMatchHours: parseFloat(process.env.STALE_MATCH_HOURS || '6'),
  pruneIntervalMinutes: parseFloat(process.env.PRUNE_INTERVAL_MINUTES || '30'),
  tickerIdleTimeoutSeconds: parseInt(process.env.TICKER_IDLE_TIMEOUT_SECONDS || '1800', 10),
  upstreamRelayUrl: process.env.UPSTREAM_RELAY_URL?.trim() || undefined,
  upstreamRelayToken: process.env.UPSTREAM_RELAY_TOKEN?.trim() || undefined,
  trackerJwtSecret: trackerSecret.secret,
  publicKeys,
  trackerRequireAuth: process.env.TRACKER_REQUIRE_AUTH === 'true',
  trackerMaxEventsPerSecond: parseFloat(process.env.TRACKER_MAX_EVENTS_PER_SECOND || '10'),
  clientIpHeader: resolveClientIpHeader(process.env.CLIENT_IP_HEADER),
};

console.log(
  config.clientIpHeader
    ? `[relay] per-IP limits key on the ${config.clientIpHeader} header from loopback peers`
    : '[relay] per-IP limits key on the socket address (set CLIENT_IP_HEADER behind a proxy)',
);

// Strict-auth-without-a-secret check. Without this gate the relay would
// silently admit every /tracker connection as anonymous-admin — exactly
// the misconfiguration an operator is most likely to hit under deploy
// pressure (TRACKER_REQUIRE_AUTH gets toggled, JWT_SECRET gets
// forgotten or unset, env file load order swaps).
// See Mentat/standards/architectural-standards.md A3 (open defaults are
// fail-open).
if (config.trackerRequireAuth && !config.trackerJwtSecret) {
  console.error(
    '[relay] FATAL: TRACKER_REQUIRE_AUTH=true but JWT_SECRET is unset.\n' +
      '         Strict auth without a secret would admit every connection as\n' +
      "         anonymous-admin. Set JWT_SECRET to CFS's JWT_SECRET, or unset\n" +
      '         TRACKER_REQUIRE_AUTH to run in legacy permissive mode.',
  );
  process.exit(1);
}

let projectionIntake: ReturnType<typeof createProjectionIntake> | null = null;
let matchUpFinalizedHandler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | null = null;
let crowdRestApi: CrowdRestApi | null = null;
let chatPublishHandler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | null = null;
let chatEventHandler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | null = null;

const httpServer = createServer((req, res) => {
  // CORS for the hand-rolled REST endpoints (Socket.IO's cors config does not
  // cover this handler). Applies the same `corsOrigin` allowlist and answers
  // browser preflight so the TMX crowd-promotion UI works cross-origin in dev.
  applyCorsHeaders(req, res, config.corsOrigin);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // Projection intake routes (POST from competition-factory-server's projector)
  if (req.method === 'POST' && req.url === '/api/projection/scorebug') {
    void projectionIntake?.handleScorebug(req, res);
    return;
  }
  if (req.method === 'POST' && req.url === '/api/projection/video-board') {
    void projectionIntake?.handleVideoBoard(req, res);
    return;
  }

  // Crowd internal webhook — TD finalized a matchUp; cancel any active crowd sessions for it
  if (req.url === '/api/internal/matchup-finalized') {
    if (!matchUpFinalizedHandler) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'crowd-storage-disabled' }));
      return;
    }
    void matchUpFinalizedHandler(req, res);
    return;
  }

  // Tournament chat — courthive-ams publishes each message it stored; the relay emits it on /chat.
  if (req.url === '/api/internal/chat-publish') {
    if (!chatPublishHandler) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'chat-disabled' }));
      return;
    }
    void chatPublishHandler(req, res);
    return;
  }

  // A read or a deletion AMS recorded; the relay emits chatRead / chatDeleted on /chat.
  if (req.url === '/api/internal/chat-event') {
    if (!chatEventHandler) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'chat-disabled' }));
      return;
    }
    void chatEventHandler(req, res);
    return;
  }

  // Crowd REST API (TMX-facing). Returns false when path is unrelated.
  if (crowdRestApi && req.url?.startsWith('/api/crowd-sessions')) {
    void crowdRestApi.route(req, res);
    return;
  }

  if (req.url === '/metrics') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(getMetrics()));
    return;
  }

  // Health check endpoint
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ status: 'ok', service: 'score-relay' }));
});

const io = new Server(httpServer, {
  cors: {
    origin: config.corsOrigin,
    methods: ['GET', 'POST'],
  },
});

if (config.persistScores && config.factoryServerUrl) {
  const serviceJwt = process.env.RELAY_SERVICE_JWT?.trim() || undefined;
  configurePersistence(config.factoryServerUrl, serviceJwt);
  const authMode = serviceJwt ? 'authenticated' : 'anonymous (will be rejected by CFS RolesGuard)';
  console.log(`[relay] persistence enabled → ${config.factoryServerUrl} (${authMode})`);
} else {
  console.log('[relay] persistence disabled (no FACTORY_SERVER_URL or PERSIST_SCORES=false)');
}

// Per-point history persistence → courthive-query (S3). Reuses the score-role
// RELAY_SERVICE_JWT (courthive-query verifies the same ecosystem JWT). Disabled
// when POINT_HISTORY_URL is unset. See MATCHUP_HISTORY_PERSISTENCE.md.
const pointHistoryUrl = process.env.POINT_HISTORY_URL?.trim();
if (pointHistoryUrl) {
  const pointHistoryJwt = process.env.RELAY_SERVICE_JWT?.trim() || undefined;
  configurePointHistoryPersistence(pointHistoryUrl, pointHistoryJwt);
  const authMode = pointHistoryJwt ? 'authenticated' : 'anonymous (courthive-query will 401)';
  console.log(`[relay] point-history persistence enabled → ${pointHistoryUrl} (${authMode})`);
} else {
  console.log('[relay] point-history persistence disabled (set POINT_HISTORY_URL to enable)');
}

createRelay(io, config);

projectionIntake = createProjectionIntake({
  io,
  apiKey: process.env.PROJECTION_API_KEY?.trim() || undefined,
});
configureVideoBoardForwarder(process.env.VIDEO_BOARD_UDP_TARGET);

// Tournament chat (Mentat/planning/CHAT_TO_AMS.md): courthive-ams stores it and signs the room tokens; the relay
// only delivers. Without AMS's verify key there is no /chat namespace at all, so no socket is ever admitted
// unverified; without the internal secret nothing can be published to it.
const chatKeys = loadChatKeys();
if (chatKeys.size > 0) {
  const chatDelivery = attachChatNamespace({ io, keys: chatKeys });
  const internalSecret = process.env.INTERNAL_WEBHOOK_SECRET?.trim();
  if (internalSecret) {
    chatPublishHandler = createChatPublishHandler({ delivery: chatDelivery, secret: internalSecret });
    chatEventHandler = createChatEventHandler({ delivery: chatDelivery, secret: internalSecret });
    console.log(
      '[relay] /chat namespace ready (AMS room tokens); POST /api/internal/chat-publish and chat-event (X-Internal-Secret)',
    );
  } else {
    console.warn('[relay] /chat namespace ready, but chat-publish is disabled (set INTERNAL_WEBHOOK_SECRET)');
  }
} else {
  console.log('[relay] /chat namespace disabled (set AMS_JWT_PUBLIC_KEY + AMS_JWT_KID to enable)');
}

// Crowd-scoring foundation (Phase 3 slice 1).
// When CROWD_POSTGRES_URL is set, bootstrap the `crowd` schema and apply
// pending migrations before accepting traffic. Skipped silently otherwise
// so existing deployments keep working unchanged.
const crowdPostgresUrl = process.env.CROWD_POSTGRES_URL?.trim();
let crowdPool: Pool | null = null;
let crowdStorage: CrowdScoringStorage | null = null;
let crowdInactivityScheduler: InactivityScheduler | null = null;
if (crowdPostgresUrl) {
  // Official finalization and inactivity must also retract the matching replay frame.
  const crowdFanout = createTrustedCrowdFanout(io.of('/live'));
  crowdPool = new Pool({ connectionString: crowdPostgresUrl });
  try {
    await runMigrations(crowdPool);
    crowdStorage = new CrowdScoringStorage(crowdPool, crowdFanout.retract);
    console.log('[relay] crowd-scoring storage ready (Postgres)');
  } catch (err) {
    console.error('[relay] crowd migration failed — aborting startup', err);
    await crowdPool.end().catch(() => undefined);
    process.exit(1);
  }

  // Slice 5 — background sweep that auto-cancels sessions idle longer than 2 hours.
  crowdInactivityScheduler = startInactivityScheduler(crowdStorage);
  console.log('[relay] crowd inactivity scheduler started (30min interval, 2h threshold)');

  // Slice 4 — internal webhook for TD-finalized matchUps (server-to-server, shared secret).
  const internalSecret = process.env.INTERNAL_WEBHOOK_SECRET?.trim();
  if (internalSecret) {
    matchUpFinalizedHandler = createMatchUpFinalizedHandler({ storage: crowdStorage, secret: internalSecret });
    console.log('[relay] crowd internal webhook: POST /api/internal/matchup-finalized (X-Internal-Secret required)');
  } else {
    console.warn('[relay] crowd internal webhook disabled (set INTERNAL_WEBHOOK_SECRET to enable)');
  }

  // Slice 2 — /crowd Socket.IO namespace with JWT validation + per-user rate limits.
  // Slice 3 — REST API for TMX (same JWT secret).
  const jwtSecret = process.env.JWT_SECRET?.trim();
  if (jwtSecret) {
    const userLimits = new UserLimits({ eventsPerSecond: 5, maxConcurrentSessions: 3 });
    attachCrowdNamespace({
      io, storage: crowdStorage, userLimits, jwtSecret, publicKeys, fanout: crowdFanout,
      allowProviderSnapshots: process.env.CROWD_PROVIDER_SNAPSHOTS === 'true',
    });
    console.log(
      `[relay] /crowd namespace ready (individual: 5/s, 3 sessions. Provider feed: 50/s/tournament, 100/s/provider. public keys: ${publicKeys.size})`,
    );

    crowdRestApi = createCrowdRestApi({ storage: crowdStorage, jwtSecret, publicKeys, fanout: crowdFanout });
    console.log('[relay] crowd REST API ready: GET/POST/DELETE /api/crowd-sessions/* (JWT bearer required)');
  } else {
    console.warn('[relay] /crowd namespace + REST API disabled (set JWT_SECRET to enable)');
  }
} else {
  console.log('[relay] crowd-scoring storage disabled (set CROWD_POSTGRES_URL to enable)');
}

httpServer.listen(config.port, () => {
  console.log(`[relay] score-relay listening on port ${config.port}`);
  console.log(`[relay] tracker namespace: /tracker (mobile trackers connect here)`);
  console.log(`[relay] live namespace:    /live    (listeners subscribe here)`);
  console.log(`[relay] projection intake: POST /api/projection/{scorebug,video-board}`);
  console.log(`[relay] metrics:          GET /metrics`);
  console.log(`[relay] stale prune: ${config.staleMatchHours}h threshold, ${config.pruneIntervalMinutes}min interval`);
});

async function shutdown() {
  crowdInactivityScheduler?.stop();
  if (crowdPool) await crowdPool.end().catch(() => undefined);
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
