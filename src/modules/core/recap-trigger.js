/**
 * Plan 37-03 — Recap Trigger Dispatcher
 *
 * Pure-function evaluators for the four mutually-exclusive recap-modal cohort
 * triggers (D-13 / D-16 / D-17). All evaluators early-return if the user is
 * already Elite or if any earlier trigger has fired (mutual exclusion via
 * settings.recapTriggerFiredAt). The trial-exhaustion safety-net path
 * (Plan 37-05) is the one exception — it always fires regardless.
 *
 * Sprint 1: dispatchers ship for all four cohorts; copy variants for
 * paper-session3 / paper-week2 / graduating fall back to trial-exhausted
 * copy in recap-modal.js until Sprint 3 backfills them.
 */

import { Store } from "../store.js";

// Trust Score below which a token is considered "flagged" at buy-time.
const FLAG_SCORE_THRESHOLD = 40;

export const TRIGGER_COHORTS = {
  FLAGGED_LOSS: "flagged-loss",        // cohort G — covered by evaluateFlaggedLossTrigger
  PAPER_SESSION3: "paper-session3",    // cohort D — self-aware degens
  PAPER_WEEK2: "paper-week2",          // cohort C — strategy-testers
  GRADUATING: "graduating",            // cohort B + E — first real swap (D-17 transition)
  TRIAL_EXHAUSTED: "trial-exhausted",  // safety net — fires from order-execution / shadow-ingestion
};

/**
 * Was the position bought when the token was Trust-Score-flagged?
 * trustScoreAtBuy is snapshotted by shadow-trade-ingestion.recordShadowBuy.
 * Undefined snapshot (race / no NarrativeTrust data at buy time) → not flagged.
 */
export function wasFlaggedAtBuy(position) {
  if (!position) return false;
  const score = position.trustScoreAtBuy;
  if (typeof score === "number" && score < FLAG_SCORE_THRESHOLD) return true;
  // Future: high-severity behavioral signals at buy-time can also flag.
  return false;
}

/**
 * Evaluate whether a SELL should fire the flagged-loss recap trigger.
 * Pure — caller is responsible for setting `firstSwapOfferShownAt` and dispatching.
 *
 * Returns { fire: boolean, reason: string }.
 */
export function evaluateFlaggedLossTrigger({ trade, position, settings } = {}) {
  if (!trade || trade.side !== "SELL") return { fire: false, reason: "not_sell" };
  const realized =
    trade.realizedPnlSol ?? trade.realizedPnlUsd ?? trade.realizedPnl ?? 0;
  if (realized >= 0) return { fire: false, reason: "not_loss" };
  if (!wasFlaggedAtBuy(position)) return { fire: false, reason: "not_flagged" };
  if (settings?.firstSwapOfferShownAt) return { fire: false, reason: "already_shown" };
  return { fire: true, reason: "flagged_loss" };
}

/**
 * Session-milestone triggers for paper-cohort (D-16). Returns the cohort ID
 * if a trigger should fire NOW, else null. Idempotent — gated by
 * settings.recapTriggerFiredAt (mutual exclusion) and Store.isPaidElite() (paid).
 *
 * Called from store.js immediately after sessionHistory.push.
 */
export async function evaluateSessionMilestoneTrigger() {
  try {
    const s = Store.state?.settings;
    if (!s) return null;
    // Use isPaidElite — preview users are still conversion targets and must
    // remain eligible for the recap-modal triggers. (v3.3.2)
    if (typeof Store.isPaidElite === "function" && Store.isPaidElite()) return null;
    if (s.recapTriggerFiredAt) return null;                 // mutual exclusion
    const ep = s.elitePreview;
    if (!ep || ep.phase !== "paper") return null;            // graduation handled separately

    const history = (typeof Store.getActiveSessionHistory === "function"
      ? Store.getActiveSessionHistory()
      : null) || [];

    const installTs = ep.installedAt || ep.phaseStartedAt || Date.now();
    const ageDays = (Date.now() - installTs) / 86400000;

    // Session-3 trigger (cohort D — fires the moment the third session lands)
    if (history.length === 3) {
      return TRIGGER_COHORTS.PAPER_SESSION3;
    }

    // Week-2 trigger (cohort C — fires when 14 days have passed AND >= 4 sessions exist)
    if (ageDays >= 14 && history.length >= 4) {
      return TRIGGER_COHORTS.PAPER_WEEK2;
    }

    return null;
  } catch (e) {
    console.warn("[recap-trigger] evaluateSessionMilestoneTrigger error:", e?.message || e);
    return null;
  }
}

/**
 * Graduation trigger — fires once when paper-trader makes their first real
 * swap and `transitionToRealPhase()` flips ep.phase from 'paper' -> 'real'.
 * Called from shadow-trade-ingestion.js immediately AFTER transitionToRealPhase().
 */
export async function evaluateGraduationTrigger() {
  try {
    const s = Store.state?.settings;
    if (!s) return null;
    // Use isPaidElite — see evaluateSessionMilestoneTrigger comment. (v3.3.2)
    if (typeof Store.isPaidElite === "function" && Store.isPaidElite()) return null;
    if (s.recapTriggerFiredAt) return null;                 // mutual exclusion
    const ep = s.elitePreview;
    if (!ep || ep.phase !== "real") return null;            // must already have transitioned
    if (s.graduationTriggerFiredAt) return null;            // dedicated single-fire flag
    return TRIGGER_COHORTS.GRADUATING;
  } catch (e) {
    console.warn("[recap-trigger] evaluateGraduationTrigger error:", e?.message || e);
    return null;
  }
}

/**
 * Mark a recap trigger as fired so subsequent triggers suppress (mutual exclusion).
 * The graduation trigger sets a dedicated flag in addition to the shared one.
 */
export async function markRecapTriggerFired(cohort) {
  try {
    if (!Store.state?.settings) return;
    Store.state.settings.recapTriggerFiredAt = Date.now();
    Store.state.settings.recapTriggerCohort = cohort;
    if (cohort === TRIGGER_COHORTS.GRADUATING) {
      Store.state.settings.graduationTriggerFiredAt = Date.now();
    }
    if (typeof Store.save === "function") await Store.save();
  } catch (e) {
    console.warn("[recap-trigger] markRecapTriggerFired error:", e?.message || e);
  }
}
