/**
 * ZERO Narrative Trust Service
 * Orchestrates context fetching, social profile resolution, and trust scoring.
 *
 * Data flow:
 *   Market (mint change)
 *     → fetchContext() [live API: api.get-zero.xyz]
 *     → ObservedSocialXAdapter.getProfile() [X handle parsing]
 *     → buildMarketContextViewModel() [status-aware display fields]
 *     → _calculateScore() [weighted scoring on available data]
 *     → notify() → ShadowHud._updateMarketContext()
 *
 * Language rules: Only neutral, observational terms.
 * Allowed: observed, associated, detected, historical, established, new,
 *          active, dormant, present, absent, linked, not linked, known, unknown.
 * Forbidden: scam, rugpull, safe, unsafe, guaranteed, signals.
 */

import { Market } from "./market.js";
import { fetchContext } from "../../services/context/client.js";
import { fetchRugcheck } from "../../services/rugcheck/client.js";
import { ObservedSocialXAdapter } from "../../services/socialx/observed-adapter.js";
import { buildMarketContextViewModel } from "../../services/context/view-model.js";
import { FIELD_STATUS } from "../../services/socialx/types.js";

export const NarrativeTrust = {
  currentMint: null,
  listeners: [],
  initialized: false,
  loading: false,

  // Current data state
  data: {
    mint: null,
    score: null,
    confidence: "low",
    availableSignals: 0,
    totalSignals: 7,
    lastFetchTs: 0,

    // Phase 1: Structured service data
    context: null, // ContextResponseV1
    social: null, // SocialXProfile
    vm: null, // MarketContextVM
    penalties: [],

    // Signal dots (collapsed view)
    signals: {
      xAccountAge: "unavailable",
      recentActivity: "unavailable",
      xCommunities: "unavailable",
      developerHistory: "unavailable",
      lpStatus: "unavailable",
      insiderRisk: "unavailable",
    },
  },

  init() {
    if (this.initialized) return;
    this.initialized = true;

    // Subscribe to market updates (mint changes AND data refreshes)
    Market.subscribe(() => {
      const mint = Market.currentMint;
      if (!mint) return;

      // Fetch on mint change OR when we have no score yet
      if (mint !== this.currentMint || this.data.score === null) {
        this.fetchForMint(mint);
      }
    });

    // Initial fetch if Market already has a mint
    if (Market.currentMint) {
      this.fetchForMint(Market.currentMint);
    }
  },

  subscribe(callback) {
    this.listeners.push(callback);
  },

  notify() {
    this.listeners.forEach((cb) => cb(this.data));
  },

  getData() {
    return this.data;
  },

  getScore() {
    return { score: this.data.score, confidence: this.data.confidence };
  },

  getSignals() {
    return this.data.signals;
  },

  /**
   * Get the view model for rendering (null during loading/before first fetch).
   * @returns {import('../../services/context/view-model.js').MarketContextVM|null}
   */
  getViewModel() {
    return this.data.vm;
  },

  /**
   * Fetch and score narrative trust for a given mint.
   * Orchestrates: Context API → SocialX Adapter → View Model → Score.
   *
   * No longer requires DexScreener info — the live API handles everything.
   */
  async fetchForMint(mint) {
    if (!mint) return;
    this.currentMint = mint;
    this.loading = true;
    this._setEmptyState(mint);
    this.notify();

    try {
      // 1. Fetch context and rugcheck in parallel
      const [contextResult, rugcheckResult] = await Promise.allSettled([
        fetchContext({ ca: mint }),
        fetchRugcheck(mint),
      ]);
      const context = contextResult.status === "fulfilled" ? contextResult.value : null;
      const rugcheck = rugcheckResult.status === "fulfilled" ? rugcheckResult.value : null;

      if (!context) throw new Error("Context fetch failed");

      // 2. Get social profile from observed adapter
      const social = await ObservedSocialXAdapter.getProfile({
        ca: mint,
        discoveredXUrl: context.links?.x?.url || null,
        discoveredSiteUrl: context.links?.website?.url || null,
        discoveredFrom: context.links?.x?.url ? ["context_links"] : [],
      });

      // 3. Calculate score from context + social + rugcheck
      const scoring = this._calculateScore(context, social, rugcheck);

      // 4. Build view model (status-aware, never shows "Data unavailable")
      const vm = buildMarketContextViewModel(context, social, rugcheck, scoring);

      // Report to Market Pulse backend (fire and forget)
      reportScanToBackend(mint, context?.token?.symbol, scoring, context);

      // 5. Build signal dots
      const signals = this._buildSignals(context, social, rugcheck);

      // 6. Update data
      this.loading = false;
      this.data = {
        mint,
        score: scoring.score,
        confidence: scoring.confidence,
        availableSignals: scoring.availableSignals,
        totalSignals: scoring.totalSignals,
        lastFetchTs: Date.now(),
        context,
        social,
        vm,
        penalties: scoring.penalties || [],
        signals,
      };

      this.notify();

      // Auto-refresh monitoring: if possible_impersonation fired on a young token,
      // re-fetch every 3 minutes so the score heals when the dev tweets the CA.
      const isPossibleImpersonation = scoring.penalties?.includes("possible_impersonation");
      const mintAgeHours = (context?.dev?.mintAgeDays ?? null) !== null
        ? (context.dev.mintAgeDays * 24) : null;
      const isYoungToken = mintAgeHours === null || mintAgeHours < 6;

      if (isPossibleImpersonation && isYoungToken) {
        this._scheduleImpersonationRecheck(mint);
      } else {
        this._clearImpersonationRecheck();
      }
    } catch (e) {
      console.warn("[NarrativeTrust] Fetch failed:", e?.message || e);
      this.loading = false;
      // Keep previous data if same mint, otherwise reset
      if (this.data.mint !== mint) {
        this._setEmptyState(mint);
      }
      this.notify();
    }
  },

  /** Timer for impersonation monitoring re-fetches */
  _impersonationRecheckTimer: null,
  _impersonationRecheckCount: 0,
  _impersonationRecheckMint: null,

  /**
   * Schedule a re-fetch in 3 minutes for impersonation monitoring.
   * Stops after 4 rechecks (12 minutes) or when mint changes.
   */
  _scheduleImpersonationRecheck(mint) {
    this._clearImpersonationRecheck();
    this._impersonationRecheckMint = mint;
    const MAX_RECHECKS = 4; // 12 minutes total monitoring
    const RECHECK_INTERVAL_MS = 3 * 60 * 1000; // 3 minutes

    const doRecheck = () => {
      if (this._impersonationRecheckMint !== mint || this.currentMint !== mint) {
        this._clearImpersonationRecheck();
        return;
      }
      if (this._impersonationRecheckCount >= MAX_RECHECKS) {
        this._clearImpersonationRecheck();
        return;
      }
      this._impersonationRecheckCount++;
      console.log(`[NarrativeTrust] Impersonation recheck ${this._impersonationRecheckCount}/${MAX_RECHECKS} for`, mint.slice(0, 8));
      this.fetchForMint(mint);
    };

    this._impersonationRecheckTimer = setTimeout(doRecheck, RECHECK_INTERVAL_MS);
  },

  _clearImpersonationRecheck() {
    if (this._impersonationRecheckTimer) {
      clearTimeout(this._impersonationRecheckTimer);
      this._impersonationRecheckTimer = null;
    }
    this._impersonationRecheckCount = 0;
    this._impersonationRecheckMint = null;
  },

  /**
   * Set empty/loading state for a given mint.
   */
  _setEmptyState(mint) {
    this.data = {
      mint,
      score: null,
      confidence: "low",
      availableSignals: 0,
      totalSignals: 7,
      lastFetchTs: 0,
      context: null,
      social: null,
      vm: null,
      penalties: [],
      signals: {
        xAccountAge: "unavailable",
        recentActivity: "unavailable",
        xCommunities: "unavailable",
        developerHistory: "unavailable",
        lpStatus: "unavailable",
        insiderRisk: "unavailable",
      },
    };
  },

  /**
   * Build signal dot map from context and social data.
   * Values: 'detected' (green), 'not_detected' (yellow/neutral), 'unavailable' (gray)
   *
   * @param {import('../../services/context/client.js').ContextResponseV1|null} context
   * @param {import('../../services/socialx/types.js').SocialXProfile|null} social
   * @param {import('../../services/rugcheck/client.js').RugcheckResult|null} rugcheck
   */
  _buildSignals(context, social, rugcheck) {
    // X presence
    const xStatus = social?.presence ? "detected" : "not_detected";

    // Activity: use enrichment data (account age) when available
    const enrichStatus = context?.x?.profile?.enrichmentStatus;
    const accountAge = context?.x?.profile?.accountAgeDays;
    const activityStatus =
      enrichStatus === FIELD_STATUS.OK && accountAge != null
        ? accountAge > 30
          ? "established"
          : "new"
        : social?.activityBucket === "recent"
          ? "detected"
          : social?.activityBucket === "stale"
            ? "not_detected"
            : "unavailable";

    // X Communities: from context API
    const xCommStatus = context?.x?.communities?.status;
    const xCommSignal =
      xCommStatus === FIELD_STATUS.OK
        ? "detected"
        : xCommStatus === FIELD_STATUS.NOT_SUPPORTED
          ? "unavailable"
          : xCommStatus === FIELD_STATUS.MISSING_IDENTIFIER
            ? "not_detected"
            : "unavailable";

    // Developer: depends on API availability
    const devStatus =
      context?.dev?.status === FIELD_STATUS.OK
        ? "detected"
        : context?.dev?.status === FIELD_STATUS.NOT_SUPPORTED
          ? "unavailable"
          : "not_detected";

    // Use strict equality: null means no market data (unavailable), not a confirmed negative
    const lpStatus = rugcheck?.lpBurned === true
      ? "burned"
      : rugcheck?.lpLocked === true
        ? "locked"
        : rugcheck?.lpLocked === false && rugcheck?.lpBurned === false
          ? "not_locked"
          : "unavailable";

    const insiderRisk = rugcheck?.graphInsidersDetected != null
      ? (rugcheck.graphInsidersDetected === 0 ? "none_detected" : "detected")
      : "unavailable";

    return {
      xAccountAge: xStatus,
      recentActivity: activityStatus,
      xCommunities: xCommSignal,
      developerHistory: devStatus,
      lpStatus,
      insiderRisk,
    };
  },

  /**
   * Calculate trust score v2 — tiered additive base + multiplicative penalties.
   *
   * Replaces the v1 universal-70-cap formula. See zero-api/src/index.js for the
   * canonical version; this is the client-side mirror used by the HUD. Both
   * MUST stay in sync — drift produces HUD/scanner-feed score divergence.
   * Formula version is emitted in the return payload (formulaVersion field).
   *
   * @param {import('../../services/context/client.js').ContextResponseV1|null} context
   * @param {import('../../services/socialx/types.js').SocialXProfile|null} social
   * @param {import('../../services/rugcheck/client.js').RugcheckResult|null} rugcheck
   */
  _calculateScore(context, social, rugcheck) {
    // ===== DATA-QUALITY RESOLUTION (FieldStatus-aware) =====
    // null = unknown (fetch failed/unfetched), 0 = verified-zero (fetched, signal
    // confirmed absent). Distinction matters — twitter-v24 DoS must not lift caps.
    const xProfile = context?.x?.profile || {};
    const xStatus = xProfile.enrichmentStatus;
    const xEnriched = xStatus === FIELD_STATUS.OK || xStatus === FIELD_STATUS.STALE_CACHED;
    const xFetchFailed = xStatus === FIELD_STATUS.PROVIDER_ERROR || xStatus === FIELD_STATUS.RATE_LIMITED;

    const accountAge_verified = xEnriched && xProfile.accountAgeDays != null
      ? xProfile.accountAgeDays : null;
    const caMentions_verified = xEnriched && xProfile.caMentionCount != null
      ? xProfile.caMentionCount : null;
    const caInBio = xProfile.caInBio;
    const followerCount = xProfile.followerCount || 0;
    const botLikelihoodScore = xProfile.botLikelihoodScore;

    const dev = context?.dev || {};
    const mintAgeDays = dev.mintAgeDays;
    const mintAgeHours = mintAgeDays != null ? mintAgeDays * 24 : null;
    const devHoldingsPct = dev.devHoldingsPct;
    const holderConcentrationPct = dev.holderConcentrationPct;

    const liquidityUsd = context?.token?.liquidity;
    const insiderPct = rugcheck?.insiderPct;

    const penalties = [];

    // ===== TIER 0: HARD DISQUALIFIERS =====
    if (rugcheck?.rugged === true) {
      return {
        score: 0, confidence: 'high', band: 'danger',
        tier0Reason: 'rugged', multiplier: 0,
        penalties: ['rugged'],
        availableSignals: 0, totalSignals: 0, coverage: 1,
        formulaVersion: SCORE_FORMULA_VERSION,
      };
    }
    if ((rugcheck?.transferFeePct || 0) >= 5) {
      return {
        score: 15, confidence: 'high', band: 'danger',
        tier0Reason: 'transfer_fee', multiplier: 1,
        penalties: ['transfer_fee'],
        availableSignals: 0, totalSignals: 0, coverage: 1,
        formulaVersion: SCORE_FORMULA_VERSION,
      };
    }
    // Ceiling-based Tier-0 (lowers ceiling without instant-killing).
    let ceiling = null;
    let tier0Reason = null;
    if ((rugcheck?.creatorRuggedTokens || 0) >= 2) {
      ceiling = 25;
      tier0Reason = 'serial_rugger';
    }
    if (mintAgeHours != null && mintAgeHours < 1 && (devHoldingsPct ?? 0) > 30) {
      ceiling = Math.min(ceiling ?? 100, 30);
      tier0Reason = tier0Reason || 'fresh_concentrated';
    }
    if (insiderPct != null && insiderPct > 50) {
      ceiling = Math.min(ceiling ?? 100, 20);
      tier0Reason = tier0Reason || 'bundled_supply';
    }
    if (holderConcentrationPct != null && holderConcentrationPct > 85) {
      ceiling = Math.min(ceiling ?? 100, 30);
      tier0Reason = tier0Reason || 'extreme_concentration';
    }

    // ===== TIERED BASE SCORE (start at 50 neutral) =====
    let base = 50;
    let availableSignals = 0;
    let totalSignals = 0;

    // --- Tier 1: On-chain safety, maturity-scaled ---
    // pump.fun bonding-curve launches revoke mint/freeze by default; revocation
    // only counts as strong evidence once the token has survived launch.
    const matScale =
      mintAgeDays == null ? 0.5 :
      mintAgeDays > 30 ? 1.0 :
      mintAgeDays > 7 ? 0.6 :
      0.3;
    totalSignals++;
    if (dev.mintAuthority !== undefined) {
      availableSignals++;
      if (dev.mintAuthority === null) base += Math.round(8 * matScale);
      else { base -= 5; penalties.push('mint_active'); }
    }
    totalSignals++;
    if (dev.freezeAuthority !== undefined) {
      availableSignals++;
      if (dev.freezeAuthority === null) base += Math.round(5 * matScale);
      else { base -= 4; penalties.push('freeze_active'); }
    }
    totalSignals++;
    if (rugcheck?.lpBurned != null || rugcheck?.lpLocked != null) {
      availableSignals++;
      const lpSecured = rugcheck.lpBurned === true ||
        (rugcheck.lpLocked === true && (rugcheck.lpLockDurationDays || 0) > 30);
      if (lpSecured) base += 7;
      else { base -= 8; penalties.push('lp_unsecured'); }
    }

    // --- Tier 2: Moderate (dev holdings, insiders, rugScore, bundle %, top-10) ---
    totalSignals++;
    if (devHoldingsPct != null) {
      availableSignals++;
      base += _grade(devHoldingsPct, [
        [v => v < 5, +8],
        [v => v < 10, +5],
        [v => v < 20, 0],
        [v => v < 30, -4],
        [v => true, -8],
      ]);
    }
    totalSignals++;
    if (rugcheck?.graphInsidersDetected != null) {
      availableSignals++;
      base += _grade(rugcheck.graphInsidersDetected, [
        [v => v === 0, +6],
        [v => v <= 1, +2],
        [v => v <= 3, -3],
        [v => true, -6],
      ]);
    }
    totalSignals++;
    if (rugcheck?.rugScore != null) {
      availableSignals++;
      base += _grade(rugcheck.rugScore, [
        [v => v < 200, +6],
        [v => v < 400, +2],
        [v => v < 700, -3],
        [v => true, -6],
      ]);
    }
    totalSignals++;
    if (insiderPct != null) {
      availableSignals++;
      base += _grade(insiderPct, [
        [v => v < 5, +5],
        [v => v < 15, +1],
        [v => v < 30, -5],
        [v => true, -10],
      ]);
    }
    totalSignals++;
    if (holderConcentrationPct != null) {
      availableSignals++;
      if (mintAgeDays != null && mintAgeDays < 7) {
        base += _grade(holderConcentrationPct, [
          [v => v < 50, 0],
          [v => v < 70, -3],
          [v => true, -8],
        ]);
      } else {
        base += _grade(holderConcentrationPct, [
          [v => v < 30, +6],
          [v => v < 50, +2],
          [v => v < 70, -3],
          [v => true, -8],
        ]);
      }
    }

    // --- Tier 3: Maturity (mint age, liquidity) — the BONK fix ---
    totalSignals++;
    if (mintAgeDays != null) {
      availableSignals++;
      base += _grade(mintAgeDays, [
        [v => v > 365, +10],
        [v => v > 90, +7],
        [v => v > 30, +3],
        [v => v > 7, 0],
        [v => true, -5],
      ]);
    }
    totalSignals++;
    if (liquidityUsd != null) {
      availableSignals++;
      base += _grade(liquidityUsd, [
        [v => v > 500000, +5],
        [v => v > 100000, +3],
        [v => v > 25000, +1],
        [v => true, 0],
      ]);
    }

    // --- Tier 4: Social evidence (never gates) ---
    totalSignals++;
    if (social?.status !== FIELD_STATUS.NOT_SUPPORTED) {
      availableSignals++;
      if (social?.presence === true) {
        base += xEnriched ? 3 : 1;
      } else {
        base -= 3;
      }
    }
    totalSignals++;
    if (accountAge_verified != null) {
      availableSignals++;
      base += _grade(accountAge_verified, [
        [v => v > 365, +5],
        [v => v > 90, +3],
        [v => v > 30, +1],
        [v => true, -2],
      ]);
    }
    // CA-mentions age-gated — excluded for mintAge>180d (established projects
    // shouldn't be penalized for dev moving on; BONK/WIF dev teams transitioned
    // to DAOs years ago).
    if (mintAgeDays == null || mintAgeDays <= 180) {
      totalSignals++;
      if (caMentions_verified !== null) {
        availableSignals++;
        base += _grade(caMentions_verified, [
          [v => v >= 3, +4],
          [v => v >= 1, +2],
          [v => true, 0],
        ]);
      }
    }
    // CA-in-bio requires corroboration (defeats bio-flash attack).
    const caInBio_corroborated = caInBio === true && (
      (accountAge_verified ?? 0) >= 365 ||
      (caMentions_verified ?? 0) >= 1
    );
    totalSignals++;
    if (caInBio != null) {
      availableSignals++;
      if (caInBio_corroborated) base += 6;
    }

    // Fresh-and-unverifiable penalty: ALIENS-class pattern (new + no X provenance).
    if (mintAgeDays != null && mintAgeDays < 7 && !xEnriched) {
      base -= 12;
      penalties.push('fresh_unverifiable');
    }

    let score = Math.max(0, Math.min(100, base));
    let multiplier = 1.0;

    // ===== MULTIPLICATIVE PENALTIES =====
    // Impersonation — gated on recent launches only (mintAge<=30d or unknown).
    // Established projects like Bonk have caMentions=0 by nature; they should
    // not trigger impersonation. Threshold lowered to 10k followers per agent
    // review (modal Solana dev cohort).
    if (
      (mintAgeDays == null || mintAgeDays <= 30) &&
      accountAge_verified != null &&
      accountAge_verified > 365 &&
      caMentions_verified === 0 &&
      !caInBio_corroborated
    ) {
      if (followerCount >= 50000) {
        let m = 0.30;
        if (mintAgeHours != null && mintAgeHours < 1) m = 0.65;
        else if (mintAgeHours != null && mintAgeHours < 2) m = 0.55;
        else if (mintAgeHours != null && mintAgeHours < 6) m = 0.45;
        multiplier *= m;
        penalties.push('possible_impersonation_high');
      } else if (followerCount >= 10000) {
        let m = 0.65;
        if (mintAgeHours != null && mintAgeHours < 1) m = 0.85;
        else if (mintAgeHours != null && mintAgeHours < 2) m = 0.78;
        else if (mintAgeHours != null && mintAgeHours < 6) m = 0.72;
        multiplier *= m;
        penalties.push('possible_impersonation_mid');
      }
    }
    if ((botLikelihoodScore || 0) > 60) {
      multiplier *= 0.7;
      penalties.push('high_bot_likelihood');
    } else if ((botLikelihoodScore || 0) > 40) {
      multiplier *= 0.85;
      penalties.push('elevated_bot_likelihood');
    }

    // ===== APPLY TIER-0 CEILING + MULTIPLIER =====
    if (ceiling != null) {
      score = Math.min(score, ceiling);
      if (tier0Reason) penalties.push(tier0Reason);
    }
    let finalScore = Math.max(0, Math.min(100, Math.round(score * multiplier)));

    // ===== CONFIDENCE — separate field, only caps UPSIDE =====
    const coverage = totalSignals > 0 ? availableSignals / totalSignals : 0;
    let confidence = coverage >= 0.7 ? 'high' : coverage >= 0.4 ? 'medium' : 'low';
    if (xFetchFailed && confidence === 'high') confidence = 'medium';
    if (confidence === 'low' && finalScore > 75) finalScore = 75;

    const band = finalScore >= 80 ? 'good' : finalScore >= 50 ? 'caution' : 'danger';

    return {
      score: finalScore,
      confidence,
      band,
      tier0Reason,
      multiplier,
      penalties,
      availableSignals,
      totalSignals,
      coverage,
      formulaVersion: SCORE_FORMULA_VERSION,
    };
  },
};

/**
 * Count detected (OK status) links in context.
 * @param {import('../../services/context/client.js').ContextResponseV1|null} context
 * @returns {number}
 */
function _countDetectedLinks(context) {
  if (!context?.links) return 0;
  let count = 0;
  if (context.links.x?.status === FIELD_STATUS.OK) count++;
  if (context.links.website?.status === FIELD_STATUS.OK) count++;
  return count;
}

// Trust-score formula version emitted in the return payload so PostHog events
// and downstream consumers can distinguish v1 (universal-70 bug) from v2.
// Must match the worker's SCORE_FORMULA_VERSION at zero-api/src/index.js.
export const SCORE_FORMULA_VERSION = '2.0.0';

/**
 * Graded-score lookup. Evaluates a series of [predicate, points] pairs in order;
 * the FIRST predicate that matches contributes its points. Returns 0 if value is
 * null/undefined or if no predicate matches. Used by _calculateScore v2 to grade
 * continuous signals (dev holdings, mint age, follower count, etc.) into bands.
 * Mirrors the worker helper of the same name at zero-api/src/index.js.
 * @param {number|null|undefined} value
 * @param {Array<[(v: number) => boolean, number]>} ladder
 * @returns {number}
 */
function _grade(value, ladder) {
  if (value == null) return 0;
  for (const [test, points] of ladder) {
    if (test(value)) return points;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Market Pulse Reporting
// ---------------------------------------------------------------------------

/**
 * Detect narrative bucket from token symbol/name.
 * Matches worker-side logic.
 */
function detectNarrativeBucket(text) {
  const t = (text || '').toLowerCase();
  if (/\b(ai|agent|gpt|llm|neural|bot|compute|agi)\b/.test(t)) return 'ai';
  if (/\b(dog|cat|pepe|frog|bear|bull|ape|monkey|animal|pet)\b/.test(t)) return 'animal';
  if (/\b(trump|maga|biden|elon|political|vote|america)\b/.test(t)) return 'political';
  if (/\b(game|play|rpg|quest|degen|casino|bet|gambl)\b/.test(t)) return 'gaming';
  if (/\b(moon|wen|based|chad|wagmi|ngmi|rich|pump)\b/.test(t)) return 'degen';
  return 'other';
}

/**
 * Report token scan to Market Pulse backend (fire and forget).
 * Never blocks the UI or throws errors.
 */
function reportScanToBackend(mint, symbol, scoring, context) {
  try {
    // Get instance ID as wallet proxy (privacy-friendly)
    const wallet = window.Store?.state?.settings?.instanceId;
    if (!wallet || !mint) return;

    // Extract penalties from scoring rules
    const penalties = [];
    
    // Check for rug flags from dev enrichment
    const dev = context?.dev;
    if (dev?.mintAuthority !== null && dev?.mintAuthority !== undefined) {
      penalties.push('mint_authority_active');
    }
    if (dev?.freezeAuthority !== null && dev?.freezeAuthority !== undefined) {
      penalties.push('freeze_authority_active');
    }
    if (dev?.devHoldingsPct != null && dev.devHoldingsPct >= 10) {
      penalties.push('high_dev_holdings');
    }
    
    // Check for LP locked signal
    const lpLocked = dev?.mintAuthority === null; // mint authority revoked = LP likely locked
    
    // Determine if has rug flag
    const hasRugFlag = penalties.some(p => 
      ['mint_authority_active', 'freeze_authority_active', 'high_dev_holdings'].includes(p)
    );

    const narrativeBucket = detectNarrativeBucket(symbol || '');

    // Fire and forget — don't await, don't block UI
    fetch('https://api.get-zero.xyz/analytics/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        wallet,
        mint,
        symbol: symbol || null,
        trustScore: scoring?.score || null,
        penalties,
        narrativeBucket,
        lpLocked,
        hasRugFlag
      })
    }).catch(() => {}); // Silent fail — never block the user
  } catch (e) {
    // Swallow all errors — reporting is best-effort
  }
}
