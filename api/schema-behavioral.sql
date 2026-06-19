-- Behavioral Analytics Tables for ZERO Dashboard
-- Run against TRADES_DB (zero-trades) D1 database
-- npx wrangler d1 execute zero-trades --file=./schema-behavioral.sql --remote

-- Session summaries: one row per completed session
CREATE TABLE IF NOT EXISTS session_summaries (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  event_ts INTEGER NOT NULL,
  mode TEXT,                          -- 'paper' or 'shadow'
  session_id TEXT,
  duration_min INTEGER,
  trade_count INTEGER,
  wins INTEGER,
  losses INTEGER,
  win_rate REAL,
  realized_pnl_sol REAL,
  discipline_score INTEGER,
  behavior_json TEXT,                 -- { tiltFrequency, fomoTrades, panicSells, ... }
  strategy_counts_json TEXT,          -- { "Trend": 5, "Breakout": 3, ... }
  coaching_json TEXT,                 -- { triggerId: { shown, heeded, ... } }
  tier TEXT,                          -- 'free' or 'elite'
  created_at INTEGER DEFAULT (unixepoch() * 1000)
);

CREATE INDEX IF NOT EXISTS idx_ss_client ON session_summaries(client_id);
CREATE INDEX IF NOT EXISTS idx_ss_ts ON session_summaries(event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_ss_mode ON session_summaries(mode);

-- Coaching interaction events
CREATE TABLE IF NOT EXISTS coaching_events (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  event_ts INTEGER NOT NULL,
  action TEXT,                        -- 'shown', 'heeded', 'dismissed'
  trigger_id TEXT,                    -- e.g. 'rapid_trades', 'loss_streak'
  confidence REAL,
  mode TEXT,
  created_at INTEGER DEFAULT (unixepoch() * 1000)
);

CREATE INDEX IF NOT EXISTS idx_ce_trigger ON coaching_events(trigger_id, event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_ce_client ON coaching_events(client_id);

-- Safeguard trigger events
CREATE TABLE IF NOT EXISTS safeguard_events (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  event_ts INTEGER NOT NULL,
  type TEXT,                          -- 'daily_loss_limit', 'tilt_overlay'
  action TEXT,                        -- 'proceeded', 'cancelled'
  time_spent_ms INTEGER,
  mode TEXT,
  created_at INTEGER DEFAULT (unixepoch() * 1000)
);

CREATE INDEX IF NOT EXISTS idx_se_type ON safeguard_events(type, event_ts DESC);

-- General engagement events (shares, what-if, report cards)
CREATE TABLE IF NOT EXISTS engagement_events (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  event_ts INTEGER NOT NULL,
  type TEXT,                          -- 'SHARE_GENERATED', 'WHAT_IF_COMPUTED', etc.
  mode TEXT,
  tier TEXT,
  data_json TEXT,
  created_at INTEGER DEFAULT (unixepoch() * 1000)
);

CREATE INDEX IF NOT EXISTS idx_ee_type ON engagement_events(type, event_ts DESC);

-- Benchmark cache (precomputed percentiles, refreshed by cron)
CREATE TABLE IF NOT EXISTS benchmark_cache (
  metric TEXT PRIMARY KEY,            -- 'discipline', 'winRate', 'behavioral'
  data_json TEXT NOT NULL,            -- { percentiles: {p10,p25,p50,p75,p90}, totalTraders, ... }
  updated_at INTEGER DEFAULT (unixepoch() * 1000)
);
