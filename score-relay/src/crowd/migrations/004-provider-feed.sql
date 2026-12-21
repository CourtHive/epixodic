-- Legacy player and provider-attested person sessions are independent.
-- A disconnected publisher can resume its session, but cannot create two feeds for one match.
CREATE UNIQUE INDEX IF NOT EXISTS idx_crowd_active_provider_feed
  ON crowd.crowd_scoring_sessions (tournament_id, matchup_id)
  WHERE status = 'active' AND scorer_audience = 'provider-feed';
