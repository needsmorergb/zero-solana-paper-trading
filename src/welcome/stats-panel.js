/**
 * ZERØ Welcome Stats Panel — most-recent archived session summary.
 *
 * D-09a guard: hidden entirely for first-run users (sessionHistory.length === 0).
 * Reads sessionHistory record fields directly (realized, winStreak, lossStreak,
 * tradeCount, trades) — does NOT call computeSessionStats because that function
 * is bound to the ACTIVE session, not historical archives.
 */

import { Store } from '../modules/store.js';

function _computeWinRateForRecord(recent, tradesMap) {
    const ids = Array.isArray(recent.trades) ? recent.trades : [];
    const exits = ids
        .map((id) => tradesMap[id])
        .filter((t) => t && (t.side === 'SELL' || t.side === 'EXIT' || t.realizedPnlSol !== undefined));
    if (exits.length === 0) return 0;
    const wins = exits.filter((t) => (t.realizedPnlSol || 0) > 0).length;
    return (wins / exits.length) * 100;
}

export function renderStatsPanel() {
    const history = Store.getActiveSessionHistory();
    if (!history || history.length === 0) return; // D-09a: hidden for first-run

    const recent = history[history.length - 1];
    const tradesMap = Store.getActiveTrades() || {};

    const realized = recent.realized || 0;
    const sign = realized >= 0 ? '+' : '';
    const pnlClass = realized >= 0 ? 'positive' : 'negative';

    const winRate = _computeWinRateForRecord(recent, tradesMap);
    const tradeCount = recent.tradeCount || (Array.isArray(recent.trades) ? recent.trades.length : 0);
    const streak = (recent.winStreak || 0) > 0
        ? `${recent.winStreak}W`
        : (recent.lossStreak || 0) > 0
            ? `${recent.lossStreak}L`
            : '0';

    const root = document.getElementById('stats-panel');
    if (!root) return;
    root.hidden = false;
    root.innerHTML = `
        <div class="stats-row" data-testid="welcome-stats-panel">
            <div class="stat"><span class="label">PnL</span><span class="value ${pnlClass}">${sign}${realized.toFixed(3)} SOL</span></div>
            <div class="stat"><span class="label">Win Rate</span><span class="value">${Math.round(winRate)}%</span></div>
            <div class="stat"><span class="label">Trades</span><span class="value">${tradeCount}</span></div>
            <div class="stat"><span class="label">Streak</span><span class="value">${streak}</span></div>
        </div>
    `;
}
