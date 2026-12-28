# @epixodic/score-relay

Real-time score broadcast relay for live tennis match tracking.

## Architecture

Trackers (mobile apps, crowdsourced users) connect to the `/tracker` Socket.IO namespace and push live score updates. The relay broadcasts these to all subscribed clients on the `/live` namespace. No tournament records are mutated — scores are purely advisory. Tournament directors see live progress and officially submit scores through the normal authenticated mutation flow.

```
Trackers → /tracker namespace → in-memory store → /live namespace → TMX/TMA clients
```

## Provider score snapshots

The authenticated `/crowd` namespace accepts a complete scoreboard without a point winner when
`CROWD_PROVIDER_SNAPSHOTS=true`. It defaults to off. Configure the normal crowd Postgres and JWT
settings first. An organizational publisher requests a signed `provider` token from CFS with
`POST /auth/provider-scoring-token` and a body like
`{ "tournamentId": "tournament-1", "providerFeed": true, "matchUpIds": ["match-1", "match-2"] }`.
The caller must administer the owning provider or be a superadmin. CFS checks each match against
the tournament draw. The feed carries the organization name. No individual HiveID, Person ID or
email attestation is needed. Authenticate on `/crowd` with the returned token.

- Request batches of at most 96 distinct IDs and 4096 bytes of JSON per roster. Use additional
  tokens for larger draws and refresh the roster for newly added matches. Keep credentials on
  the provider backend. Tokens authorize snapshots only and expire even on an open socket.
- One active organizational feed per match is enforced across connections by migration 004.
  Budget 50 updates per second per tournament and 100 per second across a provider. Coalesce
  bursts and use `retryAfter` as an absolute Unix time in milliseconds. A reconnect resumes the same session ID.
- The feed may list sessions on its signed roster and withdraw its own sessions. Only a separate
  superadmin or administrator acting for the owning provider may manage trust for those feeds.
- Existing tokens for an individually attested person keep the normal three-session and
  five-updates-per-second limits. A match-scoped token applies only to that match.

```ts
socket.emit('submitCrowdSnapshot', {
  sessionId: 'session-1',
  tournamentId: 'tournament-1',
  matchUpId: 'match-1',
  clientId: 'desk-1',
  expectedVersion: 0,
  currentScore: {
    sets: [{ setNumber: 1, side1Score: 3, side2Score: 2 }],
    pointDisplay: ['30', '15'],
  },
});
```

Wait for `acked { sessionId, version }` before sending the next change. Use the returned version as
`expectedVersion`. On a conflict, read the stored session and reconcile with the producer's current
score before resuming. The relay cannot infer source order from a scoreboard. Filter repeated or
stale observations at the producer.

- A new snapshot session starts with expected version zero. Every accepted snapshot replaces the
  score and increments the version. History remains empty. No point or official outcome is generated.
- Include one to nine sequentially numbered sets. Optional tiebreak scores belong to the set. Send
  `currentScore.winningSide` only on explicit completion. The relay projects a nonzero `pointDisplay`
  into the active set for display clients.
- A session retains its principal, attribution, client, tournament, matchUp and submission mode.
  Individual scorers must start a new session to switch between snapshots and `submitCrowdScore`.
- A session is unofficial. Only a promoted session broadcasts to `/live`, with `source: 'crowd'`,
  `sessionId` and `crowdVersion`. REST remains the source of which sessions are active and trusted.
  Demotion or cancellation retracts its cached frame. `endSession` closes the scorer's session.

Before enabling a production feed, verify the tournament, draw, matchUp and side bindings at the source.
The relay has no authoritative draw lookup. Its JWT scope checks cannot verify player identity or side order.

### Restoring a live scoreboard

On first connection send a full current snapshot for each match already in play. On reconnect,
reconcile the publisher’s own active sessions before sending anything. Reuse the original IDs
and stored version for a continuing match. Send a new snapshot if the scoreboard has changed.
Use the source's current state and filter late events. Never reconstruct missing points.

A listener can join the tournament and fetch its active sessions immediately. Apply only trusted
active scores and keep the higher version for a given session.

That fetch is `GET /api/crowd-sessions?tournamentId=...&activeOnly=true&trustedOnly=true`. With
`trustedOnly=true` a listing returns only promoted sessions, each as the score view: `sessionId`,
`matchUpId`, `tournamentId`, `status`, `trusted`, `version`, `currentScore` (`sets` and
`winningSide`) and `scoreReceivedAt`. It carries no scorer, promoter or device identity and no
point history. A listing without `trustedOnly` returns the full row, which a trust or nomination
flow reads. Migration 006 adds `scoreReceivedAt`
to REST rows and promoted `/live` frames. It is the relay's last accepted score time. Both a
replayed frame and a newly promoted score retain the original time. Rows without a known receipt
omit the field until the next score. `updatedAt` also includes trust changes.

### Tournament auto-promotion

Migration 005 stores one opt-in policy per tournament and provider. Read it with
`GET /api/crowd-sessions/provider-policy?tournamentId=...&providerId=...`. POST to the same path
with `&enabled=true` or `&enabled=false`. Both require a separate superadmin or the selected
provider's administrator. The flag defaults to off. It does not enable snapshot intake or grant
a publisher any permissions.

Only organization sessions whose signed principal and tournament both match can be promoted
automatically. Existing active sessions and the first snapshot of a new session publish immediately
unless another active crowd session is already trusted for that match. A manual decision stays with its session.
Turning off the policy retracts only automatic promotions. The change preserves versions, point
history and the inactivity clock. No live score or official result is submitted to CFS.
A late snapshot rejected with `session-cancelled-by-td-finalize` ends just that session at the
publisher. Unrelated sessions on the same socket can continue.

## Running locally

```bash
pnpm install
pnpm dev          # Watch mode on port 8384
```

For local development with a linked factory:
```bash
# Replace the published dep with a local link
pnpm remove competition-factory
pnpm add competition-factory@link:../../../CourtHive/factory
```

## Testing

```bash
pnpm test                    # Unit + integration tests
pnpm dev &                   # Start server in background
npx tsx test-manual.ts       # E2E manual test (requires running server)
```

## Environment variables

| Variable | Default | Description |
|----------|---------|-------------|
| `RELAY_PORT` | `8384` | HTTP/Socket.IO listen port |
| `CORS_ORIGIN` | `*` | Comma-separated allowed origins |
| `STALE_MATCH_HOURS` | `4` | Hours before a match is pruned from memory |
| `PRUNE_INTERVAL_MINUTES` | `30` | How often to run the prune check |
| `CLIENT_IP_HEADER` | — | Header the local reverse proxy sets to the real client address (`cf-connecting-ip` behind Cloudflare). Believed only from a loopback peer, and only when it holds one IP. Unset: per-IP limits key on the socket address, which behind a proxy is the proxy's, so every client shares one cap |
| `FACTORY_SERVER_URL` | — | Factory server URL for persistence (dormant if unset) |
| `PERSIST_SCORES` | `true` | Enable/disable persistence (requires FACTORY_SERVER_URL) |

## Endpoints

| Path | Method | Description |
|------|--------|-------------|
| `/` | GET | Health check → `{"status":"ok","service":"score-relay"}` |
| `/metrics` | GET | Relay metrics (trackers, listeners, matches, scores relayed, uptime) |

## Deploying to courthive-nest

The score-relay is bundled into `competition-factory-server`'s release tarball
and promotes atomically with the server. Build it locally, then promote the
server bundle:

```bash
~/Development/GitHub/CourtHive/Mentat/scripts/mentat-push-server.sh
```

See `Mentat/planning/DEPLOY_PROMOTE_PIPELINE.md` for the unified-PM2 release
flow (single `pm2 start ecosystem.config.js` launches Factory-Server +
Score-Relay + Audit-Worker).

### nginx (manual, one-time)

Add to `/etc/nginx/sites-available/courthive.net`:

```nginx
location /relay/ {
    proxy_pass http://127.0.0.1:8384/;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_read_timeout 86400;
}
```

Then: `sudo nginx -t && sudo systemctl reload nginx`
