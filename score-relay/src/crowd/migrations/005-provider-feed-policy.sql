-- A policy can affect only the matching provider principal on a CFS-signed tournament roster.
CREATE TABLE IF NOT EXISTS crowd.provider_feed_policy (
  tournament_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  enabled BOOLEAN NOT NULL,
  changed_by TEXT NOT NULL,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tournament_id, user_id)
);

-- NULL = no decision, TRUE = policy, FALSE = manual decision (including a demotion).
ALTER TABLE crowd.crowd_scoring_sessions
  ADD COLUMN IF NOT EXISTS auto_promoted BOOLEAN;
