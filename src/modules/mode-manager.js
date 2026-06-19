/**
 * ZERO Mode Manager
 * Central definitions and logic for the four trading modes.
 *
 * Modes:
 *   paper       - Simulated trades, BUY/SELL HUD visible (Free)
 *   paper-elite - Simulated trades with elite analytics (Elite)
 *   analysis    - Observes real trades only, no HUD, no interpretation (Free)
 *   shadow      - Observes real trades, elite behavioral analysis, no HUD (Elite)
 */

import { Store } from "./store.js";
import { FeatureManager } from "./featureManager.js";
import { ProfessorManager } from "./professor-manager.js";

export const MODES = {
  PAPER: "paper",
  PAPER_ELITE: "paper-elite",
  ANALYSIS: "analysis",
  SHADOW: "shadow",
};

export const MODE_META = {
  [MODES.PAPER]: {
    label: "PAPER MODE",
    badge: "PAPER MODE",
    tier: "free",
    showBuyHud: true,
    isRealTrading: false,
    shareCopy: "Paper trading session tracked with ZERO.",
    sessionBanner: null, // Paper mode has no session disclaimer
  },
  [MODES.PAPER_ELITE]: {
    label: "PAPER MODE",
    badge: "PAPER MODE",
    tier: "elite",
    showBuyHud: true,
    isRealTrading: false,
    shareCopy: "Paper trading session tracked with ZERO's elite analytics.",
    sessionBanner: null, // Paper mode has no session disclaimer
  },
  [MODES.ANALYSIS]: {
    label: "ANALYSIS MODE",
    badge: "ANALYSIS MODE",
    tier: "free",
    showBuyHud: false,
    isRealTrading: true,
    shareCopy: "Real trades observed and reviewed with ZERO.",
    sessionBanner: {
      title: "Analysis Mode Active",
      body: "You are trading real money.\nZERO is quietly observing and recording trades for review.",
      footer: "No execution. No automation. Analysis only.",
    },
    tooltip: "ZERO does not execute or automate trades in this mode.",
    subtext: "Observing real trades only",
    summaryHeader: "Session Summary \u2014 Real Trades",
    summarySubheader: "Observed \u2022 No interpretation applied",
    summaryFooter: "Advanced behavioral insights are available in Shadow Mode.",
  },
  [MODES.SHADOW]: {
    label: "SHADOW MODE",
    badge: "SHADOW MODE",
    tier: "elite",
    showBuyHud: false,
    showShadowHud: true,
    isRealTrading: true,
    shareCopy: "Real trades analyzed using ZERO's advanced behavioral analysis.",
    sessionBanner: {
      title: "Shadow Mode Active",
      body: "You are trading real money.\nZERO is analyzing your trades with advanced behavioral intelligence.",
      footer: "No execution. No automation. Elite analysis active.",
    },
    tooltip: "ZERO observes and analyzes your real trades using advanced behavioral patterns.",
    subtext: "Elite behavioral analysis active",
  },
};

export const ModeManager = {
  /**
   * Get the current active mode key.
   *
   * Mode is derived: if the stored tradingMode is Elite-gated (paper-elite or
   * shadow) but the user no longer has Elite (trial expired, license lapsed,
   * preview exhausted), fall back to the closest non-Elite mode:
   *   paper-elite -> paper
   *   shadow      -> analysis  (both observe real trades; analysis is the free tier)
   *
   * The stored tradingMode is NOT mutated — when the user regains Elite, they
   * resume their previous Elite mode automatically. Same architectural pattern as
   * Phase 50 (D3) tier derivation: read-time derivation from facts, never a cache.
   */
  getMode() {
    const stored = Store.state?.settings?.tradingMode || MODES.PAPER;
    if ((stored === MODES.PAPER_ELITE || stored === MODES.SHADOW) && !Store.isElite()) {
      return stored === MODES.SHADOW ? MODES.ANALYSIS : MODES.PAPER;
    }
    return stored;
  },

  /**
   * Get metadata for the current mode.
   */
  getMeta() {
    return MODE_META[this.getMode()] || MODE_META[MODES.PAPER];
  },

  /**
   * Get metadata for a specific mode.
   */
  getMetaFor(mode) {
    return MODE_META[mode] || MODE_META[MODES.PAPER];
  },

  /**
   * Set the active mode, with tier check for Shadow.
   * Returns true if mode was set, false if gated.
   */
  async setMode(mode) {
    if (!MODES[mode.toUpperCase()] && !Object.values(MODES).includes(mode)) {
      console.warn("[ModeManager] Unknown mode:", mode);
      return false;
    }

    // Shadow and Paper-Elite require Elite tier or active Elite Preview.
    // Use Store.isElite() (includes preview) for the access gate, not
    // FeatureManager.isElite() which is tier-only.
    if ((mode === MODES.SHADOW || mode === MODES.PAPER_ELITE) && !Store.isElite()) {
      return false;
    }

    const previousMode = Store.state.settings.tradingMode || MODES.PAPER;
    Store.state.settings.tradingMode = mode;

    // When leaving Paper mode (paper or paper-elite) for a non-paper mode,
    // clear chart markers. Paper markers must not persist into Shadow/Analysis view.
    const wasDrawingMarkers = previousMode === MODES.PAPER || previousMode === MODES.PAPER_ELITE;
    const isNoLongerDrawingMarkers = mode !== MODES.PAPER && mode !== MODES.PAPER_ELITE;
    if (wasDrawingMarkers && isNoLongerDrawingMarkers) {
      window.postMessage({ __paper: true, type: "PAPER_CLEAR_MARKERS" }, window.location.origin);
      console.log("[ModeManager] Cleared chart markers on mode switch to", mode);
    }

    // When entering Paper mode from a non-paper mode, redraw markers for the current token.
    const isNowDrawingMarkers = mode === MODES.PAPER || mode === MODES.PAPER_ELITE;
    const wasNotDrawingMarkers = previousMode !== MODES.PAPER && previousMode !== MODES.PAPER_ELITE;
    if (isNowDrawingMarkers && wasNotDrawingMarkers && window.ZeroHUD?.redrawMarkersForCurrentToken) {
      window.ZeroHUD.redrawMarkersForCurrentToken();
    }

    // Ensure shadow session is initialized on first entry
    if (mode === MODES.SHADOW) {
      const ss = Store.state.shadowSession;
      if (!ss.id) {
        ss.id = "shadow_" + Date.now();
        ss.startTime = Date.now();
        ss.status = "active";
        console.log("[ModeManager] Shadow session initialized:", ss.id);
      }
    }

    // v3.4.4: consume deferred Elite Preview Dashboard auto-open. If user hit
    // tradesUsed===2 while in shadow context, the Dashboard open was deferred
    // (see order-execution.js). Fire it now that they're back in a paper mode.
    const ep = Store.state.settings?.elitePreview;
    if (ep?.dashboardAutoOpenPending && (mode === MODES.PAPER || mode === MODES.PAPER_ELITE)) {
      ep.dashboardAutoOpenPending = false;
      ep.dashboardAutoOpened = true;
      setTimeout(() => {
        try {
          import('./ui/dashboard.js').then(({ Dashboard }) => Dashboard.open()).catch(() => {});
        } catch (_) {}
      }, 400);
    }

    await Store.save();

    // Show mode intro modals (first time only, non-blocking after save)
    if (mode === MODES.ANALYSIS) {
      ProfessorManager.showAnalysisModeIntro();
    } else if (mode === MODES.SHADOW) {
      ProfessorManager.showShadowModeIntro();
    }

    return true;
  },

  /**
   * Whether the BUY/SELL HUD should be rendered in the DOM.
   */
  shouldShowBuyHud() {
    const meta = this.getMeta();
    return meta.showBuyHud;
  },

  /**
   * Whether the current mode operates on real trades.
   */
  isRealTrading() {
    const meta = this.getMeta();
    return meta.isRealTrading;
  },

  /**
   * Get the share copy for the current mode.
   */
  getShareCopy() {
    const meta = this.getMeta();
    return meta.shareCopy;
  },

  /**
   * Whether the current mode has a session disclaimer banner.
   */
  hasSessionBanner() {
    const meta = this.getMeta();
    return !!meta.sessionBanner;
  },

  /**
   * Get the CSS class to apply to the overlay container.
   * Only applies elite styling for elite modes, not just elite tier.
   */
  getContainerClass() {
    const mode = this.getMode();
    if (mode === MODES.SHADOW || mode === MODES.PAPER_ELITE) return "zero-shadow-mode";
    if (mode === MODES.ANALYSIS) return "zero-analysis-mode";
    return "";
  },

  /**
   * Whether the Shadow HUD should be rendered in the DOM.
   * Only shows in Shadow mode (Elite tier check is implicit - setMode blocks non-Elite).
   */
  shouldShowShadowHud() {
    return this.getMode() === MODES.SHADOW;
  },

  /**
   * Whether the current mode has elite features enabled.
   * True for paper-elite and shadow modes (requires Elite tier).
   */
  isEliteMode() {
    const mode = this.getMode();
    return mode === MODES.PAPER_ELITE || mode === MODES.SHADOW;
  },

  /**
   * Check if Shadow Mode first-session aha moment should show.
   * Returns true only once per user (first shadow session completion).
   */
  shouldShowShadowAha() {
    if (!FeatureManager.isElite(Store.state)) return false;
    return !Store.state.settings._shadowAhaShown;
  },

  /**
   * Mark Shadow aha moment as shown.
   */
  async markShadowAhaShown() {
    Store.state.settings._shadowAhaShown = true;
    await Store.save();
  },
};
