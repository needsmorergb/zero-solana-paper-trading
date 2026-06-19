ALTER TABLE session_summaries ADD COLUMN max_drawdown_sol REAL;
ALTER TABLE session_summaries ADD COLUMN avg_hold_time_ms INTEGER;
ALTER TABLE session_summaries ADD COLUMN best_trade_sol REAL;
ALTER TABLE session_summaries ADD COLUMN worst_trade_sol REAL;
ALTER TABLE session_summaries ADD COLUMN payoff_ratio REAL;
ALTER TABLE session_summaries ADD COLUMN equity_curve_json TEXT;
ALTER TABLE session_summaries ADD COLUMN raw_trades_json TEXT;
