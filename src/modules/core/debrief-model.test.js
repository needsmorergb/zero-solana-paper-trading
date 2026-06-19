/**
 * Tests for computeDebriefModel — Phase 52 Plan 02 (post-session debrief data model).
 *
 * The model is a PURE function: (session, trades, behavior) → DebriefModel.
 * Hook thresholds (D-12, locked):
 *   giveback:   peakGainSol > 0.1 AND givebackPct > 40
 *   best_win:   bestWinSol > 0.05
 *   percentile: fallback
 *
 * Run: node --test src/modules/core/debrief-model.test.js
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { computeDebriefModel } from './debrief-model.js';

const t0 = 1_700_000_000_000;
function sells(...pnls) {
    const map = {};
    pnls.forEach((p, i) => { map[`s${i}`] = { side: 'SELL', realizedPnlSol: p, ts: t0 + i * 1000, symbol: 'TKN' }; });
    return map;
}

test('giveback branch: big peak gain given back > 40% → hookType giveback', () => {
    const session = { id: 'a', startTime: t0, endTime: t0 + 600000, startEquity: 10, peakEquity: 12, equity: 10.5, realized: 0.5, disciplineScore: 60, tradeCount: 4 };
    const m = computeDebriefModel(session, sells(0.04), {});
    assert.equal(m.hookType, 'giveback');
});

test('best_win branch: clean win, no notable giveback → hookType best_win', () => {
    // peakGain 0.3 (>0.1) but givebackPct 0 (<40) → not giveback; bestWin 0.2 (>0.05) → best_win
    const session = { id: 'b', startTime: t0, endTime: t0 + 600000, startEquity: 10, peakEquity: 10.3, equity: 10.3, realized: 0.3, disciplineScore: 90, tradeCount: 2 };
    const m = computeDebriefModel(session, sells(0.2, 0.05), {});
    assert.equal(m.hookType, 'best_win');
});

test('percentile branch: flat/mixed session → hookType percentile', () => {
    const session = { id: 'c', startTime: t0, endTime: t0 + 600000, startEquity: 10, peakEquity: 10.02, equity: 10.0, realized: 0, disciplineScore: 80, tradeCount: 1 };
    const m = computeDebriefModel(session, sells(0.01), {});
    assert.equal(m.hookType, 'percentile');
});

test('giveback math: peak 12, start 10, close 10.5 → peakGain 2.0, giveback 1.5, givebackPct 75', () => {
    const session = { id: 'd', startTime: t0, endTime: t0 + 60000, startEquity: 10, peakEquity: 12, equity: 10.5, realized: 0.5, disciplineScore: 50, tradeCount: 3 };
    const m = computeDebriefModel(session, {}, {});
    assert.equal(m.peakGainSol, 2.0);
    assert.equal(m.givebackSol, 1.5);
    assert.equal(m.givebackPct, 75);
});

test('bestWinSol is the max realizedPnlSol across SELL trades; 0 when no sells', () => {
    const session = { id: 'e', startTime: t0, endTime: t0 + 60000, startEquity: 10, peakEquity: 10.5, equity: 10.4 };
    const withSells = computeDebriefModel(session, sells(0.1, 0.3, -0.05), {});
    assert.equal(withSells.bestWinSol, 0.3);
    const buysOnly = { x: { side: 'BUY', realizedPnlSol: 0, ts: t0 } };
    const noSells = computeDebriefModel(session, buysOnly, {});
    assert.equal(noSells.bestWinSol, 0);
});

test('null-safety: empty session/trades/behavior does not throw and falls back to percentile', () => {
    assert.doesNotThrow(() => computeDebriefModel({}, {}, {}));
    const m = computeDebriefModel({}, {}, {});
    assert.equal(m.hookType, 'percentile');
    assert.equal(typeof m.durationMin, 'number');
    assert.ok(!Number.isNaN(m.durationMin));
});

test('isFreeUser is NOT hard-coded to true — left for the caller to set', () => {
    const session = { id: 'f', startTime: t0, endTime: t0 + 60000, startEquity: 10, peakEquity: 10.1, equity: 10.1 };
    const m = computeDebriefModel(session, {}, {});
    assert.notEqual(m.isFreeUser, true);
});
