/**
 * Elite Preview helpers — Phase 37 conversion plumbing.
 *
 * Two responsibilities:
 *   1. awardMilestone(id) — extend the preview by N trades when the user completes
 *      a high-leverage action (share PnL to X = +3, import real wallet = +2).
 *      Capped at MAX_TOTAL_TRADES (15). Idempotent by milestone id.
 *
 *   2. transitionToRealPhase() — one-way phase marker set when a paper-cohort
 *      user makes their first shadow trade. v3.4.4 (single-budget model): this
 *      no longer resets counters; preview is a single 10-trade budget spent
 *      across paper + shadow BUYs. The marker survives so the graduation-cohort
 *      recap trigger in shadow-trade-ingestion still fires.
 *
 * Wiring:
 *   - awardMilestone callers ship in Plan 37-05 (recap modal CTA) and Plan 39
 *     (real share-card flow). This file only ships the helper.
 *   - transitionToRealPhase is invoked by shadow-trade-ingestion on the first
 *     SHADOW_TRADE_DETECTED per install (gated by phase === 'paper' early return).
 */

import { Store } from '../store.js';

export const MILESTONES = {
    share_pnl_to_x:   { id: 'share_pnl_to_x',   delta: 3 },
    import_real_wallet: { id: 'import_real_wallet', delta: 2 },
};

const MAX_TOTAL_TRADES = 15;
export const PREVIEW_TRADE_LIMIT = 10;
// Legacy alias retained for one cycle — old call sites may still import REAL_PHASE_TRADE_LIMIT.
export const REAL_PHASE_TRADE_LIMIT = PREVIEW_TRADE_LIMIT;

export async function awardMilestone(id) {
    const m = MILESTONES[id];
    if (!m) return { ok: false, reason: 'unknown_milestone' };

    const ep = Store.state?.settings?.elitePreview;
    if (!ep) return { ok: false, reason: 'no_preview' };

    if (!Array.isArray(ep.milestonesEarned)) ep.milestonesEarned = [];
    if (ep.milestonesEarned.includes(id)) return { ok: false, reason: 'already_earned' };

    ep.milestonesEarned.push(id);
    const newLimit = Math.min(MAX_TOTAL_TRADES, (ep.tradesLimit || 10) + m.delta);
    ep.tradesLimit = newLimit;

    // If trial had ended (active=false) but earned milestone, reactivate iff trades remain.
    if (!ep.active && (ep.tradesUsed || 0) < ep.tradesLimit) {
        ep.active = true;
        ep.completedAt = null;
    }

    await Store.save();
    console.log('[ElitePreview] milestone awarded:', id, '→ limit', newLimit);
    return { ok: true, newLimit };
}

/**
 * Mark the preview as having entered "real" phase.
 *
 * Called from shadow-trade-ingestion the first time SHADOW_TRADE_DETECTED fires
 * with elitePreview.phase === 'paper'. Idempotent (early-returns on phase==='real').
 *
 * v3.4.4 (single-budget model): this no longer RESETS tradesUsed/tradesLimit.
 * Preview now uses a single 10-trade budget shared across paper + shadow BUYs.
 * The function survives only as a marker so the graduation-cohort recap trigger
 * in shadow-trade-ingestion still fires once per install at the
 * "first-real-trade" moment (Phase 37-03 Task 4). Counters are unchanged.
 */
export async function transitionToRealPhase() {
    const ep = Store.state?.settings?.elitePreview;
    if (!ep) return { ok: false, reason: 'no_preview' };
    if (ep.phase === 'real') return { ok: false, reason: 'already_real' };

    ep.phase = 'real';
    ep.phaseStartedAt = Date.now();

    await Store.save();
    console.log('[ElitePreview] phase marker → real (single-budget; counters unchanged)');
    return { ok: true };
}
