/**
 * ZERO What-If Scenario Engine
 *
 * Replays completed sessions with modified parameters to show
 * "what could have been" with better discipline.
 *
 * Scenarios:
 * 1. "What if you honored all stop losses?"
 * 2. "What if you skipped tilt trades?" (trades during loss streak >= 3)
 * 3. "What if position sizes were 50% smaller?"
 * 4. "What if you only traded your best strategy?"
 *
 * All computations are read-only — never modifies state.
 */

import { Store } from '../store.js';
import { DiagnosticsStore } from '../diagnostics-store.js';
import { EventType } from '../schemas.js';

export const WhatIfEngine = {
    /**
     * Run all applicable scenarios on a completed session.
     * @param {Object} session - Completed session object
     * @param {Object} tradesMap - Trades map (paper or shadow)
     * @returns {Object[]} Array of scenario results
     */
    analyze(session, tradesMap) {
        if (!session?.trades?.length) return [];
        if (!tradesMap || typeof tradesMap !== 'object') return [];

        const trades = session.trades
            .map(id => tradesMap?.[id])
            .filter(Boolean)
            .sort((a, b) => a.ts - b.ts);

        if (trades.length < 4) return [];

        const results = [];
        const actualPnl = session.realized || 0;

        // Scenario 1: Honor all stops
        const stopResult = this._scenarioHonorStops(trades, actualPnl);
        if (stopResult) results.push(stopResult);

        // Scenario 2: Skip tilt trades
        const tiltResult = this._scenarioSkipTilt(trades, actualPnl);
        if (tiltResult) results.push(tiltResult);

        // Scenario 3: Half-size positions
        const sizeResult = this._scenarioHalfSize(trades, actualPnl);
        if (sizeResult) results.push(sizeResult);

        // Scenario 4: Only best strategy
        const stratResult = this._scenarioBestStrategyOnly(trades, actualPnl);
        if (stratResult) results.push(stratResult);

        // Log to diagnostics
        try {
            DiagnosticsStore.logEvent('WHAT_IF_COMPUTED', {
                scenarioCount: results.length,
                sessionTradeCount: trades.length,
                mode: Store.isShadowMode() ? 'shadow' : 'paper',
            });
        } catch (_) { /* non-critical */ }

        return results;
    },

    /**
     * Scenario: What if you honored all planned stop losses?
     * Recalculates PnL by capping losses at the planned stop for each trade.
     */
    _scenarioHonorStops(trades, actualPnl) {
        const tradesWithStops = trades.filter(t =>
            t.side === 'SELL' && t.plannedStop && (t.realizedPnlSol || 0) < t.plannedStop
        );

        if (tradesWithStops.length === 0) return null;

        let adjustedPnl = actualPnl;
        for (const t of tradesWithStops) {
            const actual = t.realizedPnlSol || 0;
            const capped = t.plannedStop; // planned stop is already negative
            adjustedPnl += (capped - actual); // Reduce loss to planned amount
        }

        const delta = adjustedPnl - actualPnl;
        if (Math.abs(delta) < 0.001) return null;

        return {
            id: 'honor_stops',
            title: 'Honor All Stops',
            question: 'What if you honored all stop losses?',
            actualPnl,
            whatIfPnl: adjustedPnl,
            delta,
            tradesAffected: tradesWithStops.length,
            insight: delta > 0
                ? `You would have saved ${delta.toFixed(3)} SOL by cutting ${tradesWithStops.length} trade${tradesWithStops.length > 1 ? 's' : ''} at your planned stop.`
                : `Interestingly, your actual exits were better than your planned stops.`,
        };
    },

    /**
     * Scenario: What if you skipped trades during tilt (loss streak >= 3)?
     * Removes trades that occurred during a loss streak >= 3.
     */
    _scenarioSkipTilt(trades, actualPnl) {
        // Find trades that happened during a loss streak
        let lossStreak = 0;
        const tiltTrades = [];

        for (const t of trades) {
            if (t.side === 'SELL') {
                if ((t.realizedPnlSol || 0) < 0) {
                    lossStreak++;
                } else {
                    lossStreak = 0;
                }
            }
            if (lossStreak >= 3 && t.side === 'BUY') {
                tiltTrades.push(t);
            }
        }

        if (tiltTrades.length === 0) return null;

        // Calculate PnL of tilt trades (match BUYs to their SELLs)
        let tiltPnl = 0;
        for (const buy of tiltTrades) {
            const sell = trades.find(t =>
                t.side === 'SELL' && t.mint === buy.mint && t.ts > buy.ts
            );
            if (sell) tiltPnl += (sell.realizedPnlSol || 0);
        }

        const adjustedPnl = actualPnl - tiltPnl;
        const delta = adjustedPnl - actualPnl;

        if (Math.abs(delta) < 0.001) return null;

        return {
            id: 'skip_tilt',
            title: 'Skip Tilt Trades',
            question: 'What if you stopped trading during tilt?',
            actualPnl,
            whatIfPnl: adjustedPnl,
            delta,
            tradesAffected: tiltTrades.length,
            insight: delta > 0
                ? `Skipping ${tiltTrades.length} tilt trade${tiltTrades.length > 1 ? 's' : ''} would have improved your session by ${delta.toFixed(3)} SOL.`
                : `Your tilt trades actually helped this session. But they don't always.`,
        };
    },

    /**
     * Scenario: What if position sizes were 50% smaller?
     * Halves all position sizes, proportionally adjusting PnL.
     */
    _scenarioHalfSize(trades, actualPnl) {
        const sellTrades = trades.filter(t => t.side === 'SELL');
        if (sellTrades.length === 0) return null;

        const adjustedPnl = actualPnl * 0.5;
        const delta = adjustedPnl - actualPnl;

        // Only show if actual PnL is negative (smaller size would reduce losses)
        if (actualPnl >= 0) return null;

        return {
            id: 'half_size',
            title: 'Half-Size Positions',
            question: 'What if positions were 50% smaller?',
            actualPnl,
            whatIfPnl: adjustedPnl,
            delta,
            tradesAffected: sellTrades.length,
            insight: `With half the position size, your loss would be ${Math.abs(adjustedPnl).toFixed(3)} SOL instead of ${Math.abs(actualPnl).toFixed(3)} SOL. Smaller sizes = more room to learn.`,
        };
    },

    /**
     * Scenario: What if you only traded your best strategy?
     * Keeps only trades using the highest win-rate strategy.
     */
    _scenarioBestStrategyOnly(trades, actualPnl) {
        // Group sells by strategy (from their matching buy)
        const stratPnl = {};
        const sellTrades = trades.filter(t => t.side === 'SELL');

        for (const sell of sellTrades) {
            const buy = trades.find(t => t.side === 'BUY' && t.mint === sell.mint && t.ts < sell.ts);
            const strat = buy?.strategy || sell.strategy || 'Unknown';
            if (!stratPnl[strat]) stratPnl[strat] = { pnl: 0, count: 0, wins: 0 };
            stratPnl[strat].pnl += (sell.realizedPnlSol || 0);
            stratPnl[strat].count++;
            if ((sell.realizedPnlSol || 0) > 0) stratPnl[strat].wins++;
        }

        // Need at least 2 strategies to compare
        const strategies = Object.entries(stratPnl).filter(([_, s]) => s.count >= 2);
        if (strategies.length < 2) return null;

        // Find best strategy by win rate
        const best = strategies.sort((a, b) => {
            const wrA = a[1].wins / a[1].count;
            const wrB = b[1].wins / b[1].count;
            return wrB - wrA;
        })[0];

        const bestName = best[0];
        const bestPnl = best[1].pnl;
        const delta = bestPnl - actualPnl;

        if (Math.abs(delta) < 0.001) return null;

        const bestWR = ((best[1].wins / best[1].count) * 100).toFixed(0);

        return {
            id: 'best_strategy',
            title: `Only ${bestName}`,
            question: `What if you only used ${bestName}?`,
            actualPnl,
            whatIfPnl: bestPnl,
            delta,
            tradesAffected: best[1].count,
            insight: delta > 0
                ? `Sticking to ${bestName} (${bestWR}% WR) would have netted ${bestPnl.toFixed(3)} SOL vs your actual ${actualPnl.toFixed(3)} SOL.`
                : `${bestName} is your best strategy, but diversifying actually helped this session.`,
        };
    },
};
