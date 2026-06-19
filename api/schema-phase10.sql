-- Phase 10: Cross-session insights schema migration
-- Apply with: npx wrangler d1 execute zero-trades --file=./schema-phase10.sql --remote
-- Idempotent: uses IF NOT EXISTS for index. ALTER TABLE ADD COLUMN is safe if rerun on
-- fresh DBs because SQLite errors are surfaced by wrangler — if the column already
-- exists, comment out the corresponding ALTER line before rerunning.

ALTER TABLE session_summaries ADD COLUMN hourly_buckets_json TEXT;
ALTER TABLE session_summaries ADD COLUMN mcap_buckets_json TEXT;
CREATE INDEX IF NOT EXISTS idx_ss_client_ts ON session_summaries(client_id, event_ts DESC);
