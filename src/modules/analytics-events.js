/**
 * ZERØ Analytics Event Definitions
 * Single source of truth for all tracked events.
 * Shared reference — used by extension + worker + Mission Control.
 */

export const EVENTS = {
    // ── User Lifecycle ──
    USER_CREATED: 'user_created',
    EXTENSION_INSTALLED: 'extension_installed',
    LOGIN_COMPLETED: 'login_completed',
    PLAN_UPGRADED: 'plan_upgraded',
    PLAN_CANCELLED: 'plan_cancelled',

    // ── Engagement ──
    SESSION_STARTED: 'session_started',
    SESSION_ENDED: 'session_ended',
    TRADE_INTERCEPTED: 'trade_intercepted',
    TRADE_EXECUTED_PAPER: 'trade_executed_paper',
    HUD_OPENED: 'hud_opened',
    STATS_VIEWED: 'stats_viewed',
    EDGE_REPORT_VIEWED: 'edge_report_viewed',

    // ── Retention (computed server-side) ──
    DAY_1_RETURN: 'day_1_return',
    DAY_7_RETURN: 'day_7_return',
    DAY_30_RETURN: 'day_30_return',

    // ── Elite Usage ──
    ADVANCED_STATS_VIEWED: 'advanced_stats_viewed',
    REPLAY_USED: 'replay_used',
    PROFESSOR_DETAILED_VIEWED: 'professor_detailed_viewed',

    // ── Aha Moments (Phase 01) ──
    AHA_SHADOW_TRADE: 'aha_shadow_trade',
    AHA_BEHAVIORAL_ALERT: 'aha_behavioral_alert',
    AHA_PAPER_TRADE: 'aha_paper_trade',
    AHA_TRUST_SCORE: 'aha_trust_score',
    // Per-view trust score telemetry — fires every time the HUD renders a score
    // (debounced 30s per mint). Distinct from AHA_TRUST_SCORE which is once
    // per-user-lifetime. Captures the actual production score distribution so
    // formula changes (v1→v2→v3) are measurable.
    TRUST_SCORE_RENDERED: 'trust_score_rendered',

    // ── Conversion Funnel (Phase 01) ──
    PAYWALL_IMPRESSION: 'paywall_impression',
    UPGRADE_CLICK: 'upgrade_click',
    ONBOARDING_STEP: 'onboarding_step',
    TRIAL_STARTED: 'trial_started',
    TRIAL_EXPIRED: 'trial_expired',
    TRIAL_AUTO_STARTED: 'trial_auto_started',
    TRIAL_INTRO_VIEWED: 'trial_intro_viewed',
    WELCOME_VIEWED: 'welcome_viewed',
    ELITE_ACTIVATED: 'elite_activated',

    // ── Onboarding Funnel (Phase 04) ──
    ONBOARDING_STEP_VIEWED: 'onboarding_step_viewed',
    ONBOARDING_STEP_COMPLETED: 'onboarding_step_completed',
    ONBOARDING_COMPLETED: 'onboarding_completed',
    ONBOARDING_ABANDONED: 'onboarding_abandoned',

    // ── Elite Preview Funnel (Phase 17) ──
    ELITE_PREVIEW_COMPLETED: 'elite_preview_completed',
    ELITE_PREVIEW_MODAL_CTA: 'elite_preview_modal_cta',
    ELITE_PREVIEW_BONUS_GRANTED: 'elite_preview_bonus_granted',

    // ── Viral Share Cards / Referral (Phase 39) ──
    SHARE_CARD_RENDERED: 'share_card_rendered',
    SHARE_CARD_CLICKED: 'share_card_clicked',
    REFERRAL_ATTRIBUTED: 'referral_attributed',

    // ── Phase 40: Funnel Re-Instrumentation ──
    AHA_FIRST_TRADE: 'aha_first_trade',
    SCANNER_LOOKUP_PERFORMED: 'scanner_lookup_performed',
    SCANNER_TOKEN_CLICKED: 'scanner_token_clicked',
    SCANNER_TO_DEX_HANDOFF: 'scanner_to_dex_handoff',

    // ── Phase 50 D3: welcome demo completion (distinct from AHA_FIRST_TRADE,
    // which now fires at BUY click rather than at end-of-demo). ──
    DEMO_COMPLETED: 'demo_completed',

    // ── Phase 44: Checkout-gap instrumentation ──
    WHOP_CHECKOUT_OPENED: 'whop_checkout_opened',
    WHOP_CHECKOUT_RETURNED: 'whop_checkout_returned',
    UPGRADE_MODAL_DISMISSED: 'upgrade_modal_dismissed',
};

/**
 * Event metadata for validation and documentation.
 */
export const EVENT_SCHEMA = {
    [EVENTS.USER_CREATED]: {
        category: 'user_lifecycle',
        properties: ['source', 'referral_code'],
    },
    [EVENTS.EXTENSION_INSTALLED]: {
        category: 'user_lifecycle',
        properties: ['browser', 'version', 'platform', 'is_internal', 'utm_source', 'utm_medium', 'utm_campaign', 'referral_code'],
    },
    [EVENTS.LOGIN_COMPLETED]: {
        category: 'user_lifecycle',
        properties: ['method'],
    },
    [EVENTS.PLAN_UPGRADED]: {
        category: 'user_lifecycle',
        properties: ['from_plan', 'to_plan', 'price'],
    },
    [EVENTS.PLAN_CANCELLED]: {
        category: 'user_lifecycle',
        properties: ['plan', 'reason', 'days_active'],
    },
    [EVENTS.SESSION_STARTED]: {
        category: 'engagement',
        properties: ['session_type', 'starting_balance', 'extension_version'],
    },
    [EVENTS.AHA_FIRST_TRADE]: {
        category: 'activation',
        // demo_type: 'real_trending' | 'fake_zero' — set only when fired from the
        // welcome-page Trade-of-the-Day demo (src/welcome/demo.js); omitted for
        // in-DEX trades (paper/shadow first-trade firings).
        properties: ['mode', 'trade_side', 'time_to_aha_sec', 'demo_type'],
        required: ['mode', 'trade_side'],
    },
    [EVENTS.SESSION_ENDED]: {
        category: 'engagement',
        properties: ['duration_min', 'trades_count', 'pnl'],
    },
    [EVENTS.TRADE_INTERCEPTED]: {
        category: 'engagement',
        properties: ['token', 'trust_score', 'market_cap'],
    },
    [EVENTS.TRADE_EXECUTED_PAPER]: {
        category: 'engagement',
        properties: ['token', 'size', 'direction'],
    },
    [EVENTS.HUD_OPENED]: {
        category: 'engagement',
        properties: ['trigger', 'page'],
    },
    [EVENTS.STATS_VIEWED]: {
        category: 'engagement',
        properties: ['stats_type', 'timeframe'],
    },
    [EVENTS.EDGE_REPORT_VIEWED]: {
        category: 'engagement',
        properties: ['report_type'],
    },
    [EVENTS.DAY_1_RETURN]: {
        category: 'retention',
        properties: ['sessions_count'],
    },
    [EVENTS.DAY_7_RETURN]: {
        category: 'retention',
        properties: ['sessions_count', 'total_trades'],
    },
    [EVENTS.DAY_30_RETURN]: {
        category: 'retention',
        properties: ['sessions_count', 'total_trades', 'plan'],
    },
    [EVENTS.ADVANCED_STATS_VIEWED]: {
        category: 'elite_usage',
        properties: ['section'],
    },
    [EVENTS.REPLAY_USED]: {
        category: 'elite_usage',
        properties: ['trade_id', 'duration_sec'],
    },
    [EVENTS.PROFESSOR_DETAILED_VIEWED]: {
        category: 'elite_usage',
        properties: ['token', 'analysis_type'],
    },
    [EVENTS.AHA_SHADOW_TRADE]: {
        category: 'activation',
        properties: ['token', 'size', 'direction', 'time_to_aha_sec'],
    },
    [EVENTS.AHA_BEHAVIORAL_ALERT]: {
        category: 'activation',
        properties: ['alert_type', 'session_type', 'trades_before_alert'],
    },
    [EVENTS.AHA_PAPER_TRADE]: {
        category: 'activation',
        properties: ['token', 'size', 'direction', 'time_to_aha_sec'],
    },
    [EVENTS.AHA_TRUST_SCORE]: {
        category: 'activation',
        properties: ['score', 'mint', 'platform'],
    },
    [EVENTS.TRUST_SCORE_RENDERED]: {
        category: 'engagement',
        properties: [
            'score', 'mint', 'platform', 'band', 'confidence',
            'tier0_reason', 'formula_version', 'multiplier', 'coverage',
        ],
    },
    [EVENTS.PAYWALL_IMPRESSION]: {
        category: 'conversion_funnel',
        properties: ['locked_feature', 'trigger', 'tier', 'trial_active'],
    },
    [EVENTS.UPGRADE_CLICK]: {
        category: 'conversion_funnel',
        properties: ['locked_feature', 'destination', 'tier'],
    },
    [EVENTS.ONBOARDING_STEP]: {
        category: 'conversion_funnel',
        properties: ['path', 'step_index', 'step_id', 'action'],
    },
    [EVENTS.TRIAL_STARTED]: {
        category: 'conversion_funnel',
        properties: ['promo_code', 'days_limit'],
    },
    [EVENTS.TRIAL_EXPIRED]: {
        category: 'conversion_funnel',
        properties: ['days_used'],
    },
    // Phase 42 Plan 42-02: fires once per install on successful auto-redeem of
    // AUTOTRIAL_WELCOME. The worker creates a 7-day time-based trial.
    [EVENTS.TRIAL_AUTO_STARTED]: {
        category: 'conversion_funnel',
        properties: ['promo_code', 'days_granted', 'source', 'platform'],
    },
    // Phase 42 Plan 42-03: fires once per welcome page lifetime when the Elite
    // intro card scrolls into view (IntersectionObserver, threshold 0.5).
    [EVENTS.TRIAL_INTRO_VIEWED]: {
        category: 'conversion_funnel',
        properties: ['tier', 'trial_active', 'days_remaining'],
    },
    [EVENTS.WELCOME_VIEWED]: {
        category: 'conversion_funnel',
        properties: ['platform', 'tier', 'is_first_install', 'install_age_days'],
    },
    [EVENTS.ELITE_ACTIVATED]: {
        category: 'conversion_funnel',
        properties: ['plan', 'from_tier', 'method'],
    },
    [EVENTS.ONBOARDING_STEP_VIEWED]: {
        category: 'conversion_funnel',
        properties: ['step_index', 'step_name', 'tier', 'platform', 'elite_preview_shown', 'path'],
    },
    [EVENTS.ONBOARDING_STEP_COMPLETED]: {
        category: 'conversion_funnel',
        properties: ['step_index', 'step_name', 'tier', 'platform', 'elite_preview_shown', 'time_on_step_ms', 'path'],
    },
    [EVENTS.ONBOARDING_COMPLETED]: {
        category: 'conversion_funnel',
        properties: ['total_steps', 'platform', 'tier', 'path'],
    },
    [EVENTS.ONBOARDING_ABANDONED]: {
        category: 'conversion_funnel',
        properties: ['last_step_index', 'last_step_name', 'steps_completed', 'reason', 'path', 'tier', 'platform'],
    },
    [EVENTS.ELITE_PREVIEW_COMPLETED]: {
        category: 'conversion_funnel',
        properties: ['trades_used', 'is_bonus_round'],
    },
    [EVENTS.ELITE_PREVIEW_MODAL_CTA]: {
        category: 'conversion_funnel',
        properties: ['cta'],
    },
    [EVENTS.ELITE_PREVIEW_BONUS_GRANTED]: {
        category: 'conversion_funnel',
        properties: ['bonus_trades'],
    },
    [EVENTS.SHARE_CARD_RENDERED]: {
        category: 'viral',
        properties: ['trigger', 'mode', 'vanity_code'],
        required: ['trigger', 'mode'],
    },
    [EVENTS.SHARE_CARD_CLICKED]: {
        category: 'viral',
        properties: ['trigger', 'mode', 'vanity_code'],
        required: ['trigger', 'mode'],
    },
    [EVENTS.REFERRAL_ATTRIBUTED]: {
        category: 'viral',
        properties: ['referrer_instance_id', 'referrer_code', 'attribution_method', 'trial_extended'],
        required: ['referrer_instance_id', 'attribution_method'],
    },
    [EVENTS.SCANNER_LOOKUP_PERFORMED]: {
        category: 'engagement',
        properties: ['mint', 'trust_score', 'source', 'throttled', 'remaining_lookups'],
        required: ['mint'],
    },
    [EVENTS.SCANNER_TOKEN_CLICKED]: {
        category: 'engagement',
        properties: ['mint'],
        required: ['mint'],
    },
    [EVENTS.SCANNER_TO_DEX_HANDOFF]: {
        category: 'engagement',
        properties: ['dex_platform'],
        required: ['dex_platform'],
    },
    [EVENTS.DEMO_COMPLETED]: {
        category: 'activation',
        // demo_type: 'real_trending' | 'fake_zero'. Fires once per welcome
        // page lifetime, at end-of-demo (30s real / 6s fake). Distinct from
        // AHA_FIRST_TRADE which fires at the BUY click (Phase 50 D3).
        properties: ['demo_type'],
        required: ['demo_type'],
    },
    // ── Phase 44: Checkout-gap instrumentation ──
    [EVENTS.WHOP_CHECKOUT_OPENED]: {
        category: 'conversion_funnel',
        properties: ['locked_feature', 'from_tier', 'trial_active', 'trial_days_remaining', 'redirect_url_host', 'provider', 'plan_tier'],
        required: ['provider'],
    },
    [EVENTS.WHOP_CHECKOUT_RETURNED]: {
        category: 'conversion_funnel',
        properties: ['locked_feature', 'from_tier', 'time_in_checkout_sec', 'provider'],
    },
    [EVENTS.UPGRADE_MODAL_DISMISSED]: {
        category: 'conversion_funnel',
        properties: ['locked_feature', 'from_tier', 'trigger', 'time_visible_ms'],
    },
};

export const VALID_EVENTS = new Set(Object.values(EVENTS));
