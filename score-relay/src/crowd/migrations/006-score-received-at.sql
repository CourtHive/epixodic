-- Administrative updates also change updated_at. Leave older scores of unknown age unstamped.
ALTER TABLE crowd.crowd_scoring_sessions
  ADD COLUMN IF NOT EXISTS score_received_at TIMESTAMPTZ;
