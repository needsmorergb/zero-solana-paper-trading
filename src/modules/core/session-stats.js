import { Store } from "../store.js";

/**
 * Pure session-stats math extracted from src/modules/ui/dashboard.js.
 *
 * Same field shape, same signature — reads the ACTIVE session via mode-aware
 * accessors and `state.settings.startSol`. No DOM access; safe to call from
 * the welcome page bundle.
 *
 * Returns 16 fields:
 *   totalTrades, exitCount, wins, losses, winRate, profitFactor,
 *   maxDrawdown, worstTradePnl, maxWinStreak, maxLossStreak,
 *   avgPnl, sessionPnl, sessionPnlPct, durationStr, endTimeStr, hasExits
 */
export function computeSessionStats(state) {
  const session = Store.getActiveSession();
  const tradesMap = Store.getActiveTrades();
  const sessionTradeIds = session.trades || [];
  const allSessionTrades = sessionTradeIds
    .map((id) => tradesMap[id])
    .filter(Boolean)
    .sort((a, b) => a.ts - b.ts);

  // Exits: SELL, EXIT, or any trade with realizedPnlSol
  const exits = allSessionTrades.filter(
    (t) => t.side === "SELL" || t.side === "EXIT" || t.realizedPnlSol !== undefined
  );

  const wins = exits.filter((t) => (t.realizedPnlSol || 0) > 0).length;
  const losses = exits.filter((t) => (t.realizedPnlSol || 0) < 0).length;
  const winRate = exits.length > 0 ? (wins / exits.length) * 100 : 0;

  // Profit Factor
  const grossProfits = exits.reduce((sum, t) => sum + Math.max(0, t.realizedPnlSol || 0), 0);
  const grossLosses = Math.abs(
    exits.reduce((sum, t) => sum + Math.min(0, t.realizedPnlSol || 0), 0)
  );
  const profitFactor =
    grossLosses > 0 ? grossProfits / grossLosses : grossProfits > 0 ? Infinity : 0;

  // Max Drawdown
  let peak = 0,
    maxDd = 0,
    runningBal = 0;
  exits.forEach((t) => {
    runningBal += t.realizedPnlSol || 0;
    if (runningBal > peak) peak = runningBal;
    const dd = peak - runningBal;
    if (dd > maxDd) maxDd = dd;
  });

  // Worst trade
  let worstTradePnl = 0;
  exits.forEach((t) => {
    const pnl = t.realizedPnlSol || 0;
    if (pnl < worstTradePnl) worstTradePnl = pnl;
  });

  // Longest streaks
  let maxWinStreak = 0,
    maxLossStreak = 0;
  let curWin = 0,
    curLoss = 0;
  exits.forEach((t) => {
    const pnl = t.realizedPnlSol || 0;
    if (pnl > 0) {
      curWin++;
      curLoss = 0;
      if (curWin > maxWinStreak) maxWinStreak = curWin;
    } else if (pnl < 0) {
      curLoss++;
      curWin = 0;
      if (curLoss > maxLossStreak) maxLossStreak = curLoss;
    }
  });

  // Avg trade P&L
  const avgPnl =
    exits.length > 0
      ? exits.reduce((sum, t) => sum + (t.realizedPnlSol || 0), 0) / exits.length
      : 0;

  // Session P&L
  const sessionPnl = session.realized || 0;
  const isShadow = Store.isShadowMode();
  // Shadow: use total invested as denominator. Paper: use startSol.
  const positions = Store.getActivePositions();
  const totalInvestedSol = Object.values(positions || {}).reduce(
    (sum, pos) => sum + (pos.totalSolSpent || 0),
    0
  );
  const startSol = isShadow
    ? totalInvestedSol || session.balance || 1
    : state.settings.startSol || 10;
  const sessionPnlPct = startSol > 0 ? (sessionPnl / startSol) * 100 : 0;

  // Duration
  const startTime = session.startTime || Date.now();
  const endTime = session.endTime || Date.now();
  const durationMs = endTime - startTime;
  const durationMin = Math.floor(durationMs / 60000);
  const durationHr = Math.floor(durationMin / 60);
  const durationRemMin = durationMin % 60;

  let durationStr;
  if (durationHr > 0) {
    durationStr = `${durationHr}h ${durationRemMin}m`;
  } else {
    durationStr = `${durationMin}m`;
  }

  const endTimeStr = new Date(endTime).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });

  return {
    totalTrades: allSessionTrades.length,
    exitCount: exits.length,
    wins,
    losses,
    winRate,
    profitFactor,
    maxDrawdown: maxDd,
    worstTradePnl,
    maxWinStreak,
    maxLossStreak,
    avgPnl,
    sessionPnl,
    sessionPnlPct,
    durationStr,
    endTimeStr,
    hasExits: exits.length > 0,
  };
}
