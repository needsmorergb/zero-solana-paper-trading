-- Shadow trades: one row per trade event (BUY or SELL)
CREATE TABLE IF NOT EXISTS trades (
  id TEXT PRIMARY KEY,                    -- trade UUID from extension
  wallet_address TEXT NOT NULL,           -- Solana wallet address
  license_key_hash TEXT NOT NULL,         -- sha256 of license key (for auth + lookup)
  mint TEXT NOT NULL,                     -- token mint address
  symbol TEXT,                            -- token symbol
  side TEXT NOT NULL,                     -- 'BUY' or 'SELL'
  amount_sol REAL,                        -- SOL amount
  amount_tokens REAL,                     -- token amount
  price_sol REAL,                         -- price in SOL at time of trade
  realized_pnl_sol REAL,                  -- realized P&L in SOL (SELLs only)
  hold_time_ms INTEGER,                   -- hold duration in ms (SELLs only)
  trust_score INTEGER,                    -- ZERO trust score at time of trade (0-100)
  mode TEXT DEFAULT 'shadow',             -- trading mode
  ts INTEGER NOT NULL,                    -- unix timestamp ms
  session_id TEXT,                        -- session grouping
  created_at INTEGER DEFAULT (unixepoch() * 1000)
);

CREATE INDEX IF NOT EXISTS idx_trades_wallet ON trades(wallet_address);
CREATE INDEX IF NOT EXISTS idx_trades_license ON trades(license_key_hash);
CREATE INDEX IF NOT EXISTS idx_trades_ts ON trades(ts DESC);
CREATE INDEX IF NOT EXISTS idx_trades_mint ON trades(mint);

-- Pre-computed stats cache (updated on each write, avoids full scans)
CREATE TABLE IF NOT EXISTS wallet_stats (
  wallet_address TEXT PRIMARY KEY,
  license_key_hash TEXT NOT NULL,
  total_trades INTEGER DEFAULT 0,
  total_buys INTEGER DEFAULT 0,
  total_sells INTEGER DEFAULT 0,
  win_count INTEGER DEFAULT 0,           -- sells with realized_pnl_sol > 0
  loss_count INTEGER DEFAULT 0,          -- sells with realized_pnl_sol <= 0
  total_pnl_sol REAL DEFAULT 0,
  avg_hold_time_ms REAL,
  best_trade_pnl_sol REAL,
  worst_trade_pnl_sol REAL,
  last_trade_ts INTEGER,
  updated_at INTEGER DEFAULT (unixepoch() * 1000)
);
