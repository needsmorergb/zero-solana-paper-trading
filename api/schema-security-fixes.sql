-- Security fix migrations for behavioral analytics tables
-- H5: Missing client_id index on safeguard_events
-- M6: Add NOT NULL constraints via table recreation (tables are new, minimal data)

-- H5: Add missing index
CREATE INDEX IF NOT EXISTS idx_se_client ON safeguard_events(client_id);

-- M6: Recreate tables with NOT NULL constraints
-- Since these tables are newly created and have minimal data, DROP + CREATE is safest

-- Backup any existing data (will be empty for most deployments)
CREATE TABLE IF NOT EXISTS _bak_session_summaries AS SELECT * FROM session_summaries;
CREATE TABLE IF NOT EXISTS _bak_coaching_events AS SELECT * FROM coaching_events;
CREATE TABLE IF NOT EXISTS _bak_safeguard_events AS SELECT * FROM safeguard_events;
CREATE TABLE IF NOT EXISTS _bak_engagement_events AS SELECT * FROM engagement_events;

-- Drop and recreate with NOT NULL defaults
DROP TABLE IF EXISTS session_summaries;
CREATE TABLE session_summaries (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  event_ts INTEGER NOT NULL,
  mode TEXT NOT NULL DEFAULT 'paper',
  session_id TEXT DEFAULT '',
  duration_min INTEGER NOT NULL DEFAULT 0,
  trade_count INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  losses INTEGER NOT NULL DEFAULT 0,
  win_rate REAL NOT NULL DEFAULT 0,
  realized_pnl_sol REAL NOT NULL DEFAULT 0,
  discipline_score INTEGER NOT NULL DEFAULT 100,
  behavior_json TEXT NOT NULL DEFAULT '{}',
  strategy_counts_json TEXT NOT NULL DEFAULT '{}',
  coaching_json TEXT NOT NULL DEFAULT '{}',
  tier TEXT NOT NULL DEFAULT 'free',
  created_at INTEGER DEFAULT (unixepoch() * 1000)
);
CREATE INDEX idx_ss_client ON session_summaries(client_id);
CREATE INDEX idx_ss_ts ON session_summaries(event_ts DESC);
CREATE INDEX idx_ss_mode ON session_summaries(mode);

-- Restore data
INSERT OR IGNORE INTO session_summaries SELECT * FROM _bak_session_summaries;
DROP TABLE _bak_session_summaries;

DROP TABLE IF EXISTS coaching_events;
CREATE TABLE coaching_events (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  event_ts INTEGER NOT NULL,
  action TEXT NOT NULL DEFAULT 'shown',
  trigger_id TEXT NOT NULL DEFAULT 'unknown',
  confidence REAL NOT NULL DEFAULT 0.5,
  mode TEXT NOT NULL DEFAULT 'paper',
  created_at INTEGER DEFAULT (unixepoch() * 1000)
);
CREATE INDEX idx_ce_trigger ON coaching_events(trigger_id, event_ts DESC);
CREATE INDEX idx_ce_client ON coaching_events(client_id);

INSERT OR IGNORE INTO coaching_events SELECT * FROM _bak_coaching_events;
DROP TABLE _bak_coaching_events;

DROP TABLE IF EXISTS safeguard_events;
CREATE TABLE safeguard_events (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  event_ts INTEGER NOT NULL,
  type TEXT NOT NULL DEFAULT 'unknown',
  action TEXT NOT NULL DEFAULT 'unknown',
  time_spent_ms INTEGER NOT NULL DEFAULT 0,
  mode TEXT NOT NULL DEFAULT 'paper',
  created_at INTEGER DEFAULT (unixepoch() * 1000)
);
CREATE INDEX idx_se_type ON safeguard_events(type, event_ts DESC);
CREATE INDEX idx_se_client ON safeguard_events(client_id);

INSERT OR IGNORE INTO safeguard_events SELECT * FROM _bak_safeguard_events;
DROP TABLE _bak_safeguard_events;

DROP TABLE IF EXISTS engagement_events;
CREATE TABLE engagement_events (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  event_ts INTEGER NOT NULL,
  type TEXT NOT NULL DEFAULT 'unknown',
  mode TEXT NOT NULL DEFAULT 'paper',
  tier TEXT NOT NULL DEFAULT 'free',
  data_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER DEFAULT (unixepoch() * 1000)
);
CREATE INDEX idx_ee_type ON engagement_events(type, event_ts DESC);

INSERT OR IGNORE INTO engagement_events SELECT * FROM _bak_engagement_events;
DROP TABLE _bak_engagement_events;
