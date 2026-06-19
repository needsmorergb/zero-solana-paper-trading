import { Store } from "./store.js";

export const TIERS = {
  FREE: "free",
  ELITE: "elite",
};

// QA override removed for security — tier is server-authoritative via Whop.
// Testing elite features requires a valid license key.

export const FEATURES = {
  // Free: Core trading + raw stats
  BASIC_TRADING: "free",
  REAL_TIME_PNL: "free",
  STRATEGY_TAGGING: "free",
  EMOTION_TRACKING: "free",
  EQUITY_CHARTS: "free",
  SHARE_TO_X: "free",

  // Trust Score / Market Context — FREE per Phase 38 acquisition strategy (2026-05-04).
  // Trust Score is the WEDGE, not the product. Free in welcome page scanner,
  // free in-DEX HUD overlay, free public web scanner (with install-to-unlock
  // throttle in Phase 38). Monetization moves to Shadow Mode + AI Debrief +
  // Behavioral Analytics. See COMPRESSED_TIMELINE.md + MARKETING_DIRECTOR_DIRECTIVES.md.
  MARKET_CONTEXT: "free",
  NARRATIVE_TRUST: "free",

  // Elite: Interpretation, context, behavioral intelligence (the actual paid wedge)
  LIVE_COACHING: "elite",
  TRADE_PLAN: "elite",
  DISCIPLINE_SCORING: "elite",
  AI_DEBRIEF: "elite",
  DETAILED_LOGS: "elite",
  ADVANCED_ANALYTICS: "elite",
  RISK_ADJUSTED_METRICS: "elite",
  TILT_DETECTION: "elite",
  SESSION_REPLAY: "elite",
  ADVANCED_COACHING: "elite",
  BEHAVIOR_BASELINE: "elite",
  SHADOW_HUD: "elite",
  TRADER_PROFILE: "elite",

  // Tease-card keys (for Settings/Insights UI)
  ELITE_TRADE_PLAN: "elite",
  ELITE_DISCIPLINE: "elite",
  ELITE_STRATEGY_ANALYTICS: "elite",
  ELITE_EMOTION_ANALYTICS: "elite",
  ELITE_AI_DEBRIEF: "elite",
  ELITE_TILT_DETECTION: "elite",
  ELITE_RISK_METRICS: "elite",
  ELITE_SESSION_REPLAY: "elite",
  ELITE_TRADER_PROFILE: "elite",
  ELITE_MARKET_CONTEXT: "elite",
};

/**
 * Maps feature names to server-provided capability flags.
 * Used for capability-based gating (server is source of truth).
 */
export const FEATURE_TO_CAPABILITY = {
  TILT_DETECTION: "tiltDetection",
  DISCIPLINE_SCORING: "disciplineScoring",
  TRADE_PLAN: "tradePlan",
  SESSION_REPLAY: "sessionReplay",
  LIVE_COACHING: "liveCoaching",
  NARRATIVE_TRUST: "narrativeTrust",
  SHADOW_HUD: "shadowMode",
  ADVANCED_ANALYTICS: "advancedStats",
  AI_DEBRIEF: "advancedStats",
  BEHAVIOR_BASELINE: "advancedStats",
  MARKET_CONTEXT: "narrativeTrust",
  TRADER_PROFILE: "advancedStats",
  ADVANCED_COACHING: "liveCoaching",
  RISK_ADJUSTED_METRICS: "advancedStats",
  DETAILED_LOGS: "advancedStats",
  // Tease-card aliases
  ELITE_TRADE_PLAN: "tradePlan",
  ELITE_DISCIPLINE: "disciplineScoring",
  ELITE_STRATEGY_ANALYTICS: "advancedStats",
  ELITE_EMOTION_ANALYTICS: "advancedStats",
  ELITE_AI_DEBRIEF: "advancedStats",
  ELITE_TILT_DETECTION: "tiltDetection",
  ELITE_RISK_METRICS: "advancedStats",
  ELITE_SESSION_REPLAY: "sessionReplay",
  ELITE_TRADER_PROFILE: "advancedStats",
  ELITE_MARKET_CONTEXT: "narrativeTrust",
  ELITE_NARRATIVE_TRUST: "narrativeTrust",
  ELITE_LIVE_COACHING: "liveCoaching",
};

/**
 * Display metadata for Elite feature cards.
 * Used by Settings, Dashboard, and Insights UI to render locked cards.
 */
export const TEASED_FEATURES = {
  ELITE: [
    {
      id: "ELITE_LIVE_COACHING",
      name: "Live Trade Coaching",
      desc: "Real-time behavioral alerts before trades when your edge is at risk.",
    },
    {
      id: "ELITE_TRADE_PLAN",
      name: "Trade Planning",
      desc: "Set stop losses, targets, and capture your thesis before every trade.",
    },
    {
      id: "ELITE_DISCIPLINE",
      name: "Discipline Scoring",
      desc: "Track how well you stick to your trading rules with an objective score.",
    },
    {
      id: "ELITE_STRATEGY_ANALYTICS",
      name: "Strategy Insights",
      desc: "See which strategies perform best across sessions.",
    },
    {
      id: "ELITE_EMOTION_ANALYTICS",
      name: "Emotion Insights",
      desc: "Understand how your emotional state affects your trading outcomes.",
    },
    {
      id: "ELITE_AI_DEBRIEF",
      name: "Post-Session Debrief",
      desc: "Post-session behavioral analysis to accelerate your learning.",
    },
    {
      id: "ELITE_TILT_DETECTION",
      name: "Tilt Detection",
      desc: "Real-time alerts when your behavior signals emotional trading.",
    },
    {
      id: "ELITE_RISK_METRICS",
      name: "Risk Metrics",
      desc: "Advanced risk-adjusted performance metrics for serious traders.",
    },
    {
      id: "ELITE_SESSION_REPLAY",
      name: "Session Replay",
      desc: "Replay your sessions to review decisions and improve execution.",
    },
    {
      id: "ELITE_TRADER_PROFILE",
      name: "Trader Profile",
      desc: "Your personal trading identity \u2014 strengths, weaknesses, and growth.",
    },
    {
      id: "ELITE_MARKET_CONTEXT",
      name: "Market Context",
      desc: "Overlay market conditions to see how context affected your trades.",
    },
    {
      id: "ELITE_NARRATIVE_TRUST",
      name: "Narrative Trust",
      desc: "Observe social signals, community presence, and developer history for any token.",
    },
  ],
};

/**
 * Feature Flag States:
 * - enabled: Background logic/data collection runs
 * - visible: UI elements are rendered in the DOM (may show locked card)
 * - interactive: User can click/input/use the feature
 * - gated: Shows locked card / upgrade messaging
 */
export const FeatureManager = {
  TIERS,
  FEATURES,

  resolveFlags(state, featureName) {
    const requiredTier = FEATURES[featureName];

    const flags = {
      enabled: false,
      visible: false,
      interactive: false,
      gated: false,
    };

    if (!requiredTier) return flags;

    // Check capability-based entitlement first, then fall back to tier
    const hasEntitlement = this.hasFeatureCapability(state, featureName);
    // Elite features require both Elite tier AND an elite mode (paper-elite or shadow)
    const isEliteModeNow = this.isEliteModeActive(state);

    // Flag Resolution
    if (requiredTier === TIERS.FREE) {
      flags.enabled = true;
      flags.visible = true;
      flags.interactive = true;
      flags.gated = false;
    } else {
      // Elite Features - require both entitlement AND elite mode
      flags.enabled = hasEntitlement && isEliteModeNow; // Only enable when entitled + elite mode

      if (hasEntitlement && isEliteModeNow) {
        // Has capability + elite mode = fully enabled
        flags.visible = true;
        flags.interactive = true;
        flags.gated = false;
      } else if (hasEntitlement && !isEliteModeNow) {
        // Has capability but in free mode (paper/analysis) = hidden
        flags.visible = false;
        flags.interactive = false;
        flags.gated = false;
      } else {
        // Not entitled — visible but locked (enables locked card rendering)
        flags.visible = true;
        flags.interactive = false;
        flags.gated = true;
      }
    }

    // Remote Kill-Switch Override
    if (state.settings?.featureOverrides?.[featureName] === false) {
      flags.enabled = false;
      flags.visible = false;
      flags.interactive = false;
    }

    return flags;
  },

  hasTierAccess(userTier, requiredTier) {
    if (requiredTier === TIERS.FREE) return true;
    if (requiredTier === TIERS.ELITE) return userTier === TIERS.ELITE;
    return false;
  },

  // Delegates to Store.isElite() so derived tier (D3, Phase 50) propagates to
  // all FM callers without a sweep. The `state` parameter is retained for
  // API back-compat with the 38 call sites that pass it explicitly; it is
  // ignored because Store.isElite() reads from the singleton Store.state, which
  // IS the only state in the runtime. If a caller passes a different `state`,
  // pre-D3 behavior already required it to be `Store.state` (or equivalent) —
  // no regression.
  // eslint-disable-next-line no-unused-vars
  isElite(state) {
    return Store.isElite();
  },

  /**
   * Check if elite features should be active based on BOTH tier and mode.
   * Elite features only activate in elite modes (paper-elite, shadow).
   * Paper Free and Analysis modes never get elite features, even for Elite users.
   */
  isEliteModeActive(state) {
    if (!this.isElite(state)) return false;
    const mode = state?.settings?.tradingMode;
    return mode === "paper-elite" || mode === "shadow";
  },

  /**
   * Check if a specific capability is enabled by server entitlement.
   * Falls back to tier-based check for backward compatibility.
   *
   * @param {object} state - Store state
   * @param {string} capability - Capability name (e.g., 'tiltDetection')
   * @returns {boolean}
   */
  hasCapability(state, capability) {
    const features = state?.settings?.entitlement?.features;

    // If server-provided features exist, use them
    if (features && capability in features) {
      return !!features[capability];
    }

    // Fallback: Map capability to tier (backward compatibility)
    // This ensures existing tier-based code still works during transition
    return this.isElite(state);
  },

  /**
   * Check if a feature is enabled via capability-based gating.
   * Maps feature names to capabilities and checks server response.
   *
   * @param {object} state - Store state
   * @param {string} featureName - Feature name (e.g., 'TILT_DETECTION')
   * @returns {boolean}
   */
  hasFeatureCapability(state, featureName) {
    const capability = FEATURE_TO_CAPABILITY[featureName];
    if (!capability) {
      // No capability mapping — fall back to tier check
      return this.isElite(state);
    }
    return this.hasCapability(state, capability);
  },
};
