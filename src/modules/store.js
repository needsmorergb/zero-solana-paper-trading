export const EXT_KEY = "sol_paper_trader_v1";

// Current storage schema version — single source of truth. MUST match the top of
// the migration ladder in load() and CURRENT_SCHEMA_VERSION in background.js.
// Used to stamp settings-bearing states that arrive without a version (e.g. a
// background write) so load() never mis-classifies them as legacy-v1 and rebuilds
// from DEFAULTS — the bug that wiped paid licenses to status:"none".
export const CURRENT_SCHEMA_VERSION = 14;

const DEFAULTS = {
    settings: {
        // D3 (Phase 50): tier field removed from DEFAULTS. Tier is derived
        // from facts (license, trial, elitePreview) via Store.isElite() /
        // _derivedTier(). Keeping a default here would cause deepMerge to
        // re-insert the field after the v13→v14 migration strips it.
        enabled: true,
        buyHudDocked: true,
        pnlDocked: true,
        pnlMinimized: false,
        buyHudPos: { x: 20, y: 120 },
        pnlPos: { x: 20, y: 60 },
        startSol: 10,
        quickBuySols: [0.01, 0.05, 0.1, 0.25, 0.5, 1],
        quickSellPcts: [10, 25, 50, 75, 100],
        strategies: ["Trend", "Breakout", "Reversal", "Scalp", "News", "Other"], // Phase 2: Context
        tokenDisplayUsd: false,
        sessionDisplayUsd: false,
        tutorialCompleted: false,
        tradingMode: 'paper', // 'paper' | 'analysis' | 'shadow'
        showProfessor: true, // Show trade analysis popup
        rolloutPhase: 'full', // 'beta' | 'preview' | 'full'
        featureOverrides: {}, // For remote kill-switches
        behavioralAlerts: true, // Phase 9: Elite Guardrails
        analyticsConsent: true, // PostHog event tracking (opt-out via Settings)
        dailyLossLimitSol: null, // null = disabled, number = SOL loss limit per session
        tiltLockEnabled: false,  // Show confirmation overlay when in tilt state
        tiltLockCooldownMin: 5,  // Cooldown after tilt lock before auto-clearing
        preTradeChecklist: ["Is this my strategy?", "Am I chasing?", "Do I have a stop?"], // CBT-style pre-trade checklist
        behaviorAuditShown: false,       // One-time Trader DNA audit (paper mode)
        shadowBehaviorAuditShown: false,  // One-time Trader DNA audit (shadow mode)
        dashboardVisited: false,          // Has user clicked Dashboard (controls NEW badge)
        dashboardPromptShown: false,      // One-time "first trade" dashboard banner
        _dashboardRolloutSeen: false,     // Version gate: prevent re-granting preview on future updates
        _postPreviewSessionCount: 0,      // Phase 17: re-surface upgrade modal at sessions 3, 7, 14
        _sessionStartedTrackedDay: null,  // Phase 40 D-02: 'YYYY-MM-DD' UTC; null until first SESSION_STARTED fire
        _ahaFired: false,                 // Phase 40 D-09: cross-mode AHA dedup flag (paper OR shadow, whichever first)
        analyticsDebugOverlay: false,     // Phase 40 D-17: Plan 04 toggle default (debug strip off by default)
        _microSurveyAnswered: {},         // Phase 50 B2: { [id]: true } — set when user submits a micro-survey
        _microSurveyDismissed: {},        // Phase 50 B2: { [id]: true } — set when user dismisses a micro-survey
        telegramLinked: false,            // Phase 52 (52-04): true once the user taps the Telegram report upsell (hides the recap-modal upsell)
        // Referral System
        referral: {
            code: null,           // User's own referral code (server-generated)
            referredBy: null,     // Code used at install
            referralCount: 0,     // Successful referrals
            lastChecked: null,    // Last server check timestamp
            pendingCode: null,    // Captured from URL, awaiting redemption
            redeemedAt: null,
        },
        xHandle: '', // X (Twitter) handle for sharing

        // Phase 39 viral referral system (D-05, D-07) — separate from legacy `referral` field above.
        // Vanity-code system + bounty payouts via /referral/code worker endpoint.
        referralCode: null,        // user's vanity code, lowercased, set on first share
        referralWallet: null,      // Solana wallet for bounty payouts
        referrerInstanceId: null,  // who referred THIS install (set by attribution match in Plan 39-03b)
        referrerCode: null,        // referrer's code (display only)
        bountyStats: {
            pending: 0,
            eligible: 0,
            paid: 0,
            totalSolPaid: 0,
            lastUpdatedAt: null,
        },
        attributionMatchAttempted: false,  // beacon fired-once flag (Plan 39-03b)
        manualReferralEntered: false,      // single-use manual fallback flag (Plan 39-05)

        // Onboarding State
        onboardingSeen: false,
        onboardingVersion: null,
        onboardingCompletedAt: null,

        // License / Whop Membership
        license: {
            key: null,           // Whop license key (mem_xxx or license string)
            valid: false,        // Last known validation result
            lastVerified: null,  // Timestamp (ms) of last successful verification
            expiresAt: null,     // ISO string or null (founders = lifetime)
            status: 'none',      // 'none' | 'active' | 'expired' | 'cancelled' | 'error'
            plan: null           // 'monthly' | 'annual' | 'founders'
        },

        // Promo Trial (Elite trial via promo code — 7 days direct, 30 days via referral link)
        trial: {
            promoCode: null,     // Redeemed promo code string
            activated: false,    // Has a promo ever been redeemed? (one-time only)
            activatedAt: null,   // Timestamp (ms) of activation
            expiresAt: null,     // Timestamp (ms) of trial expiry (activatedAt + daysLimit)
            daysRemaining: 0,    // Days remaining (server-computed, cached locally)
            expired: false,      // true once expiresAt is in the past
            expiredAt: null,     // Timestamp when trial expired
            // Phase 48 — 7 days default; 30 days for users who arrived via /r/<code>.
            daysLimit: 7,
            extendedViaReferral: false
        },

        // Elite Preview (10-trade taste of Elite on install + 5 milestone-earned, max 15)
        elitePreview: {
            active: false,        // Currently in preview mode?
            tradesUsed: 0,        // BUY entries counted (SELLs don't count)
            tradesLimit: 10,      // v3.4.4 single-budget: 10 trades shared across paper + shadow BUYs (server-controllable via remoteConfig)
            activatedAt: null,    // Timestamp when preview started
            completedAt: null,    // Timestamp when preview ended
            calloutShown: false,  // First-open callout dismissed?
            dashboardAutoOpened: false,  // Phase 17: auto-open Dashboard at trade 2 (once per preview)
            milestonesEarned: [], // Phase 37: milestone IDs already awarded (idempotent)
            phase: 'paper',       // Phase 37 / D-17: 'paper' until first shadow trade, then 'real' (one-way)
            phaseStartedAt: null, // Timestamp the current phase was entered
        },

        // Professor Modal Seen State (versioned)
        professorSeen: {
            firstRun: null,           // { version: number, seenAt: number } or null
            analysisModeIntro: null,
            shadowModeIntro: null,
            replayIntro: null
        },

        // Onboarding State (v5)
        onboarding: {
            completed: false,
            path: null,           // 'new' | 'experienced' | null
            chosenTerminal: null, // 'axiom' | 'padre' | null
            phase: 'outside',     // 'outside' | 'dex' | 'trade' | 'elitePreview'
            skipped: false,
            step: 0,
            lastSeenAt: 0,
            hardDismissed: false,
            hasCompletedBuy: false,
            hasCompletedSell: false,
            pendingTraderCheck: false // Deferred real-trader detection (set by welcome.js, cleared by shadow-trade-ingestion.js)
        },

        // UI State (v5)
        ui: {
            tutorialPanelPos: { x: 24, y: 120 },
            tutorialPanelCollapsed: false,
            spotlightEnabled: true
        },

        // Professor Settings (v4)
        professor: {
            coachTipsEnabled: true,
            elitePreviewSeen: false,
            posture: 'neutral'
        },

        // Session Control Panel Position (v4)
        sessionPanelPos: { x: 20, y: 100 },
        sessionPanelCollapsed: false,

        // Analytics: Aha Moment Tracking (Phase 01 — first-time-only flags)
        _ahaShadowTradeSent: false,
        _ahaBehavioralAlertSent: false,
        _ahaPaperTradeSent: false,
        _ahaTrustScoreSent: false,
        _firstBootAt: null,   // ms timestamp for time_to_aha_sec computation

        // Analytics: Retention Milestone flags (fired once each by background.js)
        _retentionD1Sent: false,
        _retentionD7Sent: false,
        _retentionD30Sent: false,

        // Conversion: One-time offer flags (Phase 03 — shown-once UI state)
        _shadowTrialOfferShown: false,  // One-time: set true after first-swap Shadow Mode offer is shown to avoid re-prompting
        _pendingTrialExpiredModal: false,  // Deferred expiry modal — fires when last open position closes
        _trialExpiredShownDate: null,  // UTC date string (YYYY-MM-DD) — once-per-day cap for the boot-time expiry paywall (Paywall.maybeShowExpiredOnBoot)

        // Phase 42: Auto-trial activation on first welcome view (Plan 42-02).
        // Default false for FRESH installs so they auto-redeem AUTOTRIAL_WELCOME.
        // Existing users get this stamped true via v10→v11 migration so they do NOT
        // retroactively auto-enroll. NEVER read isElite() to gate auto-redeem — use
        // isPaidElite() instead (the project conventions "CRITICAL" — v3.3.1 funnel regression).
        _trialAutoOffered: false,
        // Phase 42 Plan 42-03: counts welcome page renders of the trial banner.
        // First 3 views render non-dismissable; view 4+ shows the X close button.
        // Existing users are pre-stamped to 3 in the v10→v11 migration so they
        // never see the non-dismissable treatment retroactively (Handoff §278).
        _welcomeBannerViews: 0,

        // Phase 21-23: Behavioral experiments, pattern naming, audio
        experiments: { active: null, history: [] },
        patternNames: {},
        audioAlerts: true,
    },
    // Phase 21: Voluntary self-exclusion lockout
    lockout: {
        active: false,
        expiresAt: null,
        reason: null,
        lockedAt: null
    },
    // Session as first-class object
    session: {
        id: null,              // Unique session ID
        startTime: 0,          // Session start timestamp
        endTime: null,         // Session end timestamp (null if active)
        balance: 10,
        equity: 10,
        realized: 0,
        trades: [],            // Trade IDs in this session
        equityHistory: [],     // [{ts, equity}]
        winStreak: 0,
        lossStreak: 0,
        tradeCount: 0,
        disciplineScore: 100,
        activeAlerts: [],      // {type, message, ts}
        status: 'active',      // 'active' | 'completed' | 'abandoned'
        notes: '',             // Session notes (max 280 chars, stored locally)
        tags: [],              // Session tags (max 6, 16 chars each)
        alertsShownCount: 0,   // Phase 21: friction level driver
        lastAlertAt: 0,        // D5 (2026-05): timestamp of most recent alert — drives FrictionManager decay
        dismissalHistory: [],  // Phase 21: dismissed alert tracking
        sessionContract: {     // Phase 21: pre-session contracting
            maxLosses: null,
            maxLossSol: null,
            maxDurationMin: null,
            accepted: false,
            skipped: false,
            acceptedAt: null
        }
    },
    // Session history (archived sessions)
    sessionHistory: [],        // Array of completed session objects
    trades: {}, // Map ID -> Trade Object { id, strategy, emotion, plannedStop, plannedTarget, entryThesis, riskDefined, ... }
    positions: {},
    // Pending trade plan (cleared after trade is recorded)
    pendingPlan: {
        stopLoss: null,      // Price in USD or % below entry
        target: null,        // Price in USD or % above entry
        thesis: '',          // Entry reasoning
        maxRiskPct: null     // Max % of balance to risk
    },
    shadow: {
        declaredStrategy: 'Trend',
        notes: [],
        hudDocked: false,
        hudPos: { x: 20, y: 400 },
        narrativeTrustCache: {},
        walletAddress: null
    },
    behavior: {
        tiltFrequency: 0,
        panicSells: 0,
        fomoTrades: 0,
        sunkCostFrequency: 0,
        overtradingFrequency: 0,
        profitNeglectFrequency: 0,
        strategyDriftFrequency: 0,
        profile: 'Disciplined',
        vulnerabilityScore: 0  // Phase 21: JITAI composite risk score (0-100)
    },
    // Persistent Event Log (up to 100 events)
    eventLog: [], // { ts, type, category, message, data }
    // Categories: TRADE, ALERT, DISCIPLINE, SYSTEM, MILESTONE
    // Live Trade Coaching History
    coachingHistory: {}, // { triggerId: { confidence, shown, heeded, ignored, correctWarnings, falseAlarms, lastShownAt, pausedUntil } }
    // Peer Benchmarking (cached server response)
    benchmarkData: null, // { fetchedAt, percentileWinRate, percentileDiscipline, avgFomoRate, medianSessionLength, totalTraders }
    // Adaptive Coaching Profile (personalization layer)
    coachingProfile: {
        responseStyle: 'balanced',     // 'gentle' | 'balanced' | 'direct'
        knownWeaknesses: [],           // auto-detected trigger IDs
        acknowledgedPatterns: [],      // triggers user marked "I know"
        interventionHistory: [],       // last 20 interventions with outcomes
        adaptiveThresholds: {},        // per-trigger custom thresholds
    },

    // --- Shadow Mode Session State (separate from paper) ---
    shadowSession: {
        id: null,
        startTime: 0,
        endTime: null,
        balance: 0, // Auto-detected from wallet on first trade
        equity: 0,
        realized: 0,
        trades: [],
        equityHistory: [],
        winStreak: 0,
        lossStreak: 0,
        tradeCount: 0,
        disciplineScore: 100,
        activeAlerts: [],
        status: 'active',
        notes: '',
        tags: []               // Session tags (max 6, 16 chars each)
    },
    shadowSessionHistory: [], // Uncapped — real sessions can be long
    shadowTrades: {},
    shadowPositions: {},
    shadowBehavior: {
        tiltFrequency: 0,
        panicSells: 0,
        fomoTrades: 0,
        sunkCostFrequency: 0,
        overtradingFrequency: 0,
        profitNeglectFrequency: 0,
        strategyDriftFrequency: 0,
        profile: 'Disciplined'
    },
    shadowEventLog: [],

    // Behavioral Flags for Coach Tips (v4)
    behaviorFlags: {
        tradesLast5Min: 0,
        sizeIncreaseCount: 0,
        rapidFireCount: 0,
        lossStreak: 0,
        lastTradeAt: 0,
        lastTradePnL: 0,
        lastTradeSize: 0,
        tradeTimestamps: []    // Rolling window of recent trade timestamps
    },

    schemaVersion: CURRENT_SCHEMA_VERSION,
    version: '3.5.4',

    // Phase 9: Session-close upload queue (persisted, drained by background.js)
    sessionCloseQueue: [],
};

// Helper utils
function deepMerge(base, patch) {
    if (!patch || typeof patch !== "object") return base;
    const out = Array.isArray(base) ? [...base] : { ...base };
    for (const [k, v] of Object.entries(patch)) {
        if (v && typeof v === "object" && !Array.isArray(v) && base[k] && typeof base[k] === "object") {
            out[k] = deepMerge(base[k], v);
        } else {
            out[k] = v;
        }
    }
    return out;
}

function isChromeStorageAvailable() {
    try {
        return typeof chrome !== "undefined" && chrome.storage && chrome.storage.local;
    } catch {
        return false;
    }
}

// --- Encryption Helpers (AES-GCM with per-user salt + per-user pepper) ---
// Format v3: version(1) + salt(16) + iv(12) + ciphertext
// Format v2: version(1) + salt(16) + iv(12) + ciphertext (with static pepper)
// Backward compatibility: v1 format (no version byte) uses static salt
const ENCRYPTION_VERSION = 3;
const LEGACY_PEPPER = "z3ro_5ecure_v1"; // For decrypting v1/v2 data only
const LEGACY_SALT = "zero_salt_2024";   // For decrypting v1 data only
const PEPPER_STORAGE_KEY = "zero_encryption_pepper";

// Generate or retrieve per-user pepper
async function getOrCreatePepper() {
    try {
        // Check if pepper already exists
        const data = await chrome.storage.local.get([PEPPER_STORAGE_KEY]);
        if (data[PEPPER_STORAGE_KEY]) {
            return data[PEPPER_STORAGE_KEY];
        }
        
        // Generate new random pepper (32 bytes = 256 bits)
        const pepper = crypto.getRandomValues(new Uint8Array(32));
        const pepperBase64 = btoa(String.fromCharCode(...pepper));
        
        // Store it
        await chrome.storage.local.set({ [PEPPER_STORAGE_KEY]: pepperBase64 });
        console.log("[Store] Generated new per-user encryption pepper");
        return pepperBase64;
    } catch (e) {
        console.error("[Store] Failed to generate/retrieve pepper:", e);
        // Fallback to legacy pepper if storage fails
        return LEGACY_PEPPER;
    }
}

async function deriveKey(salt, pepper = null) {
    const enc = new TextEncoder();
    // Use provided pepper or legacy pepper for backward compatibility
    const pepperToUse = pepper || LEGACY_PEPPER;
    const keyMaterial = await crypto.subtle.importKey(
        "raw",
        enc.encode(pepperToUse),
        "PBKDF2",
        false,
        ["deriveBits", "deriveKey"]
    );
    return crypto.subtle.deriveKey(
        {
            name: "PBKDF2",
            salt: salt,
            iterations: 100000,
            hash: "SHA-256",
        },
        keyMaterial,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"]
    );
}

async function encryptValue(text) {
    if (!text) return null;
    try {
        // Get per-user pepper for new encryptions
        const pepper = await getOrCreatePepper();
        
        // Generate random salt for this encryption
        const salt = crypto.getRandomValues(new Uint8Array(16));
        const key = await deriveKey(salt, pepper);
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const enc = new TextEncoder();
        const ciphertext = await crypto.subtle.encrypt(
            { name: "AES-GCM", iv },
            key,
            enc.encode(text)
        );
        // Format: version(1) + salt(16) + iv(12) + ciphertext
        const combined = new Uint8Array(1 + salt.length + iv.length + ciphertext.byteLength);
        combined[0] = ENCRYPTION_VERSION;
        combined.set(salt, 1);
        combined.set(iv, 1 + salt.length);
        combined.set(new Uint8Array(ciphertext), 1 + salt.length + iv.length);
        return btoa(String.fromCharCode(...combined));
    } catch (e) {
        console.error("[Store] Encryption failed:", e);
        return null;
    }
}

async function decryptValue(cipher) {
    if (!cipher) return null;
    try {
        const binary = atob(cipher);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

        // Check version byte to determine format
        const version = bytes[0];

        if (version === ENCRYPTION_VERSION) {
            // v3 format: version(1) + salt(16) + iv(12) + ciphertext (with per-user pepper)
            const salt = bytes.slice(1, 17);
            const iv = bytes.slice(17, 29);
            const data = bytes.slice(29);
            const pepper = await getOrCreatePepper();
            const key = await deriveKey(salt, pepper);
            const decrypted = await crypto.subtle.decrypt(
                { name: "AES-GCM", iv },
                key,
                data
            );
            return new TextDecoder().decode(decrypted);
        } else if (version === 2) {
            // v2 format: version(1) + salt(16) + iv(12) + ciphertext (with static pepper)
            const salt = bytes.slice(1, 17);
            const iv = bytes.slice(17, 29);
            const data = bytes.slice(29);
            const key = await deriveKey(salt, LEGACY_PEPPER); // Use legacy pepper
            const decrypted = await crypto.subtle.decrypt(
                { name: "AES-GCM", iv },
                key,
                data
            );
            return new TextDecoder().decode(decrypted);
        } else {
            // v1 format (legacy): iv(12) + ciphertext with static salt
            const iv = bytes.slice(0, 12);
            const data = bytes.slice(12);
            const enc = new TextEncoder();
            const key = await deriveKey(enc.encode(LEGACY_SALT), LEGACY_PEPPER);
            const decrypted = await crypto.subtle.decrypt(
                { name: "AES-GCM", iv },
                key,
                data
            );
            return new TextDecoder().decode(decrypted);
        }
    } catch (e) {
        console.error("[Store] Decryption failed:", e);
        return null;
    }
}

// ─── D3 (Phase 50): Tier derivation primitives ────────────────────────────────
// Tier is computed from facts (license, trial timestamp, elite preview budget),
// never from a cached `state.settings.tier` field. These private module-scope
// helpers are the single derivation surface used by Store.isElite(),
// Store.isPaidElite(), and Store.getCurrentEntitlement(). Plan 50-02 strips the
// 23 write sites that still update settings.tier; this plan only stops READS.
//
// Precedence (matches server-side priority in worker-context/src/index.js):
//   1. _hasValidLicense() → 'elite'
//   2. _trialIsActive()   → 'elite'
//   3. _previewIsActive() → 'elite'
//   4. else               → 'free'
//
// Note: inlines License.isValid() (license.js) to avoid a circular dep — license.js
// already imports Store. Grace window MUST match License.revalidate()'s API-error
// fallback in license.js (24h, "Reduced from 72h to 24h for security"). WR-01 fix
// (Phase 50 review): previously 72h here while license.js used 24h on the same
// fact — divergence meant a revoked license stayed effective in the UI for up to
// 72h post-lastVerified unless a failed-revalidation happened to fire. Reconciled
// to 24h to match the security-driven license.js intent.
const _GRACE_MS = 24 * 60 * 60 * 1000;

function _hasValidLicense(state) {
    const license = state?.settings?.license;
    if (!license || !license.valid || !license.lastVerified) return false;
    return (Date.now() - license.lastVerified) < _GRACE_MS;
}

function _trialIsActive(state) {
    const trial = state?.settings?.trial;
    // Do NOT consult trial.expired — the timestamp is the fact (architectural cure).
    return !!(trial?.activated && trial?.expiresAt && Date.now() < trial.expiresAt);
}

function _previewIsActive(state) {
    const ep = state?.settings?.elitePreview;
    if (!ep?.active) return false;
    // Defense-in-depth: even if `active` was never flipped off after exhaustion,
    // the budget itself is the gate (RESEARCH.md §12 gap note).
    const used = ep.tradesUsed ?? 0;
    const limit = ep.tradesLimit ?? 10;
    return used < limit;
}

function _derivedTier(state) {
    if (_hasValidLicense(state) || _trialIsActive(state) || _previewIsActive(state)) {
        return 'elite';
    }
    return 'free';
}
// ──────────────────────────────────────────────────────────────────────────────

export const Store = {
    state: null,

    // --- Mode-aware accessors ---
    isShadowMode() {
        return this.state?.settings?.tradingMode === 'shadow';
    },

    isRealTradingMode() {
        const mode = this.state?.settings?.tradingMode;
        return mode === 'shadow' || mode === 'analysis';
    },

    getActiveSession() {
        return this.isRealTradingMode() ? this.state.shadowSession : this.state.session;
    },

    getActivePositions() {
        return this.isRealTradingMode() ? this.state.shadowPositions : this.state.positions;
    },

    getActiveTrades() {
        return this.isRealTradingMode() ? this.state.shadowTrades : this.state.trades;
    },

    getActiveBehavior() {
        return this.isRealTradingMode() ? this.state.shadowBehavior : this.state.behavior;
    },

    getActiveEventLog() {
        return this.isRealTradingMode() ? this.state.shadowEventLog : this.state.eventLog;
    },

    getActiveSessionHistory() {
        return this.isRealTradingMode() ? this.state.shadowSessionHistory : this.state.sessionHistory;
    },

    // Trial accessors
    // D3 (Phase 50): drops `trial.expired` check. The timestamp is the fact;
    // `expired` is a cached/derived flag. Architectural cure for the 2026-05-25
    // trial-stuck-in-Elite incident — derivation trusts the clock, not the cache.
    isTrialActive() {
        const trial = this.state?.settings?.trial;
        if (!trial?.activated) return false;
        if (trial?.expiresAt) return Date.now() < trial.expiresAt;
        return false;
    },

    getTrialStatus() {
        const trial = this.state?.settings?.trial || {};
        const active = trial.activated === true && trial.expired !== true &&
            (trial.expiresAt ? Date.now() < trial.expiresAt : false);
        return {
            active,
            daysRemaining: trial.daysRemaining || 0,
            expiresAt: trial.expiresAt || null,
            expired: trial.expired || false,
            activated: trial.activated || false
        };
    },

    getTrialRemaining() {
        const trial = this.state?.settings?.trial || {};
        return trial.daysRemaining || 0;
    },

    // Elite Preview accessors
    isElitePreview() {
        return this.state?.settings?.elitePreview?.active === true;
    },

    getElitePreviewStatus() {
        const ep = this.state?.settings?.elitePreview || {};
        const limit = this.state?.settings?.remoteConfig?.elitePreview?.tradesLimit ?? ep.tradesLimit ?? 5;
        return {
            active: ep.active || false,
            tradesUsed: ep.tradesUsed || 0,
            tradesLimit: limit,
            remaining: Math.max(0, limit - (ep.tradesUsed || 0)),
            completed: !!ep.completedAt,
        };
    },

    // Apply entitlement response from server (trial redeem, session record, license verify)
    applyEntitlement(response) {
        if (!response || !this.state?.settings) return;

        // ─── Phase 42 Finding D: defensive paid-Elite downgrade guard ──────────
        // Identifies paid-status from settings.license (canonical, set by
        // License.verify), NOT from isPaidElite() which can't distinguish
        // trial-Elite from paid-Elite. Three layered checks block malformed
        // worker responses BEFORE state mutation. The only legitimate ways to
        // strip a paid license are License.verify itself (cancellation flow
        // setting license.valid = false directly) and an out-of-band manual
        // revocation — both bypass applyEntitlement. See 42-VERIFICATION.md
        // followups for context.
        const settings = this.state.settings;
        // D3 (Phase 50): reads license.valid+plan directly; settings.tier is no longer cached.
        // Phase 42 Finding D intent preserved — paid-Elite identity is license.valid===true
        // AND license.plan present. This is the fact-based equivalent of the prior
        // `currentTier === 'elite' && currentLicenseValid && !!currentLicensePlan` check.
        const currentLicensePlan = settings.license?.plan || null;
        const currentLicenseValid = settings.license?.valid === true;
        const isPaidEliteNow = currentLicenseValid && !!currentLicensePlan;
        const isFoundersHolder = isPaidEliteNow && currentLicensePlan === 'founders';

        // Response plan can arrive via response.membership.plan (primary path —
        // License.verify echoes a membership block) or response.license.plan
        // (some endpoints just echo license). Use whichever is present.
        const responsePlan = response.membership?.plan ?? response.license?.plan ?? null;
        const responseTier = response.tier ?? null;

        // Block 1: Founders is immutable through applyEntitlement. Lifetime
        // entitlement; the only legitimate exit is manual revocation through
        // a code path that doesn't call applyEntitlement.
        if (isFoundersHolder) {
            const wouldChangeTier = responseTier !== null && responseTier !== 'elite';
            const wouldChangePlan = responsePlan !== null && responsePlan !== 'founders';
            const wouldNullPlan = !!response.membership && !responsePlan;
            if (wouldChangeTier || wouldChangePlan || wouldNullPlan) {
                console.warn('[Store.applyEntitlement] BLOCKED: founders downgrade attempt', {
                    derivedTier: this.isElite() ? 'elite' : 'free', currentLicensePlan,
                    responseTier, responsePlan,
                    responseHasMembership: !!response.membership,
                });
                return;
            }
        }

        // Block 2: Paid Monthly/Annual cannot be silently downgraded to free
        // via applyEntitlement. Trial-Elite → free IS legitimate (trial expiry);
        // the distinguishing fact is license.valid===true (paid) vs
        // trial.activated (trial). Only block when license is actually valid
        // AND response tries to clear tier to free.
        if (isPaidEliteNow && !isFoundersHolder && responseTier === 'free') {
            console.warn('[Store.applyEntitlement] BLOCKED: paid-Elite downgrade to free without revocation', {
                derivedTier: this.isElite() ? 'elite' : 'free', currentLicensePlan,
                responseTier, responsePlan,
                licenseValid: currentLicenseValid,
            });
            return;
        }
        // ───────────────────────────────────────────────────────────────────────

        // Phase 39 VIRAL-02 S4: snapshot pre-update tier for first-time-elite-activation share dedupe.
        // D3 (Phase 50): reads derived isElite() instead of cached settings.tier.
        const wasElite = this.isElite();

        // D3 (Phase 50): tier is derived from facts; never cached in
        // settings.tier. The membership/license/trial fact writes below
        // are what drive Store.isElite(). The server still sends response.tier
        // and we still read it for first-time-elite signaling at the bottom
        // of this function, but we never persist it.

        // Persist the membership entitlement block so feature gates (e.g.
        // ProfessorManager.isProfessorAccessible) can read features.professor,
        // .advancedStats, .tiltDetection, etc. Without this, server confirms
        // Elite tier but feature-locked modals still fire.
        if (response.membership && typeof response.membership === 'object') {
            this.state.settings.entitlement = {
                features: response.membership.features || {},
                featureOverrides: response.membership.featureOverrides || {},
                remoteConfig: response.membership.remoteConfig || {},
                subscriptionStatus: response.membership.subscriptionStatus || response.membership.status || null,
                trialRemaining: response.membership.trialRemaining || 0,
                plan: response.membership.plan || null,
                expiresAt: response.membership.expiresAt || null,
                cachedAt: response.cachedAt || Date.now(),
            };
        }

        // Merge trial state from server
        if (response.trial) {
            const t = response.trial;
            const trial = this.state.settings.trial;
            if (t.active !== undefined) trial.activated = t.active || trial.activated;
            if (t.expiresAt !== undefined) trial.expiresAt = t.expiresAt;
            if (t.daysRemaining !== undefined) trial.daysRemaining = t.daysRemaining;
            if (t.expired !== undefined) trial.expired = t.expired;
            if (t.expired && !trial.expiredAt) trial.expiredAt = Date.now();
            if (t.active && !trial.activatedAt) trial.activatedAt = Date.now();
            // Phase 48 — surface referral-extended trial in local state so the
            // welcome banner and any downstream UI can show the 30-day copy.
            if (t.daysLimit !== undefined) trial.daysLimit = t.daysLimit;
            if (t.daysLimit === 30) trial.extendedViaReferral = true;
        }

        this.save();
        // Fire-and-forget: ensure referral code exists if user becomes Elite.
        // Uses dynamic import to avoid circular dependency (referral.js imports Store).
        // Reads response.tier from server (still authoritative for first-time-elite
        // signaling); state.settings.tier is no longer cached after D3 (Phase 50).
        if (response.tier === 'elite') {
            import('./referral.js').then(({ Referral }) => {
                Referral.autoGenerateOnEliteActivation().catch(() => {});
            }).catch(() => {});
            // Phase 39 VIRAL-02 S4: one-time celebratory share affordance on first-time elite activation.
            if (!wasElite) {
                const self = this;
                setTimeout(() => {
                    import('./ui/share-card-modal.js').then(({ ShareCardModal }) => {
                        ShareCardModal.open({
                            trigger: 'elite_activated',
                            session: self.getActiveSession ? self.getActiveSession() : null,
                            tradesMap: self.getActiveTrades ? self.getActiveTrades() : {},
                            isShadow: self.isShadowMode ? self.isShadowMode() : false,
                            isElite: true,
                            solUsdPrice: self.state?.solUsdPrice || 0,
                        });
                    }).catch(() => {});
                }, 800);
            }
        }
    },

    async load() {
        // Safety timeout to prevent hanging forever if storage callback dies
        let timeoutId;

        const loadLogic = new Promise((resolve) => {
            try {
                if (!isChromeStorageAvailable()) {
                    this.state = JSON.parse(JSON.stringify(DEFAULTS));
                    if (timeoutId) clearTimeout(timeoutId);
                    resolve(this.state);
                    return;
                }

                chrome.storage.local.get([EXT_KEY], async (res) => {
                    // Clear timeout immediately upon callback
                    if (timeoutId) clearTimeout(timeoutId);

                    if (chrome.runtime.lastError) {
                        const msg = chrome.runtime.lastError.message;
                        if (msg && !msg.includes('context invalidated')) {
                            console.warn('[ZERØ] Storage load error:', msg);
                        }
                        this.state = JSON.parse(JSON.stringify(DEFAULTS));
                        resolve(this.state);
                        return;
                    }

                    const saved = res[EXT_KEY];
                    if (!saved) {
                        this.state = JSON.parse(JSON.stringify(DEFAULTS));
                    } else if (!saved.settings) {
                        // TRUE legacy v1 only: flat shape with NO `settings` object.
                        // CRITICAL (license-persistence): the migration trigger MUST be
                        // "no settings object", NOT "missing/low schemaVersion". A modern
                        // state always has `settings`; some write paths (e.g. background
                        // activateLicenseKey) can persist a settings-bearing state without
                        // stamping schemaVersion. The old `!saved.schemaVersion` guard sent
                        // those through migrateV1toV2 → rebuild-from-DEFAULTS → the paid
                        // license (and trial/preview/instanceId) was WIPED to status:"none".
                        // migrateV1toV2 now also preserves facts as defense-in-depth.
                        console.log('[ZERØ] Migrating storage schema v1 -> v2 (no settings object)');
                        this.state = this.migrateV1toV2(saved);
                        this.save();
                    } else {
                        this.state = deepMerge(DEFAULTS, saved);

                        // A settings-bearing state that never got a schemaVersion stamp
                        // (e.g. a background write) must NOT be treated as legacy. It has
                        // already been brought to current shape by deepMerge(DEFAULTS,…)
                        // above (every current field present, license/trial preserved), so
                        // stamp it to the CURRENT version and skip the historical migration
                        // ladder. Replaying the ladder from an early version is both
                        // unnecessary (shape is already current) and harmful (its
                        // fire-and-forget save() calls race and can clobber the just-loaded
                        // license). Genuinely old states keep their real schemaVersion and
                        // still run the ladder normally below.
                        if (!this.state.schemaVersion || this.state.schemaVersion < 2) {
                            this.state.schemaVersion = CURRENT_SCHEMA_VERSION;
                        }

                        // CR-01 (Phase 50 fix): scrub the persisted self-write
                        // nonce so it does not appear in any subsequent JSON
                        // diff / validateState walk. Nonce is recomputed on
                        // every save() and lives only to filter onChanged
                        // self-deliveries.
                        if (this.state._saveNonce) delete this.state._saveNonce;

                        // Decrypt sensitive fields.
                        // CRITICAL (license-persistence): the background activation path
                        // (background.js activateLicenseKey) writes license.key as
                        // PLAINTEXT, while save() encrypts it. decryptValue() throws on a
                        // plaintext key and returns null. Mirror background.js
                        // decryptLicenseKey: a Whop/license key is recognizable by its
                        // `mem_`/`lk_` prefix — treat it as plaintext and keep as-is rather
                        // than attempting (and failing) to decrypt it. This makes both
                        // historical-plaintext and future-encrypted keys load correctly.
                        const _licKey = this.state.settings?.license?.key;
                        if (_licKey && typeof _licKey === 'string') {
                            if (_licKey.startsWith('mem_') || _licKey.startsWith('lk_')) {
                                // plaintext key — leave it intact
                            } else {
                                const decrypted = await decryptValue(_licKey);
                                if (decrypted) this.state.settings.license.key = decrypted;
                                // if decrypt fails (null), preserve the stored value rather
                                // than nulling — never strand a paying user.
                            }
                        }

                        // v2 -> v3: license + trial state fields
                        // deepMerge handles missing keys via DEFAULTS, but bump version
                        if (this.state.schemaVersion < 3) {
                            console.log('[ZERØ] Migrating schema v2 -> v3 (license + trial state)');
                            this.state.schemaVersion = 3;
                            this.save();
                        }

                        // v3 -> v4: onboarding + professor + behaviorFlags
                        if (this.state.schemaVersion < 4) {
                            console.log('[ZERØ] Migrating schema v3 -> v4 (onboarding + professor + behaviorFlags)');

                            // Initialize onboarding (preserve existing onboardingSeen if true)
                            if (!this.state.settings.onboarding) {
                                this.state.settings.onboarding = {
                                    completed: this.state.settings.onboardingSeen || false,
                                    path: null,
                                    skipped: false,
                                    step: 0,
                                    lastSeenAt: 0,
                                    hardDismissed: false
                                };
                            }

                            // Initialize professor settings
                            if (!this.state.settings.professor) {
                                this.state.settings.professor = {
                                    coachTipsEnabled: true,
                                    elitePreviewSeen: false,
                                    posture: 'neutral'
                                };
                            }

                            // Initialize session panel position
                            if (!this.state.settings.sessionPanelPos) {
                                this.state.settings.sessionPanelPos = { x: 20, y: 100 };
                            }
                            if (this.state.settings.sessionPanelCollapsed === undefined) {
                                this.state.settings.sessionPanelCollapsed = false;
                            }

                            // Initialize behaviorFlags
                            if (!this.state.behaviorFlags) {
                                this.state.behaviorFlags = {
                                    tradesLast5Min: 0,
                                    sizeIncreaseCount: 0,
                                    rapidFireCount: 0,
                                    lossStreak: 0,
                                    lastTradeAt: 0,
                                    lastTradePnL: 0,
                                    lastTradeSize: 0,
                                    tradeTimestamps: []
                                };
                            }

                            // Add tags to sessions if missing
                            if (!this.state.session.tags) {
                                this.state.session.tags = [];
                            }
                            if (this.state.shadowSession && !this.state.shadowSession.tags) {
                                this.state.shadowSession.tags = [];
                            }

                            this.state.schemaVersion = 4;
                            this.save();
                        }

                        // v4 -> v5: Extended onboarding + UI state
                        if (this.state.schemaVersion < 5) {
                            console.log('[ZERØ] Migrating schema v4 -> v5 (extended onboarding + UI state)');

                            // Extend onboarding with new fields (preserve existing)
                            const onboarding = this.state.settings.onboarding || {};
                            this.state.settings.onboarding = {
                                completed: onboarding.completed || false,
                                path: onboarding.path || null,
                                chosenTerminal: onboarding.chosenTerminal || null,
                                phase: onboarding.phase || 'outside',
                                skipped: onboarding.skipped || false,
                                step: onboarding.step || 0,
                                lastSeenAt: onboarding.lastSeenAt || 0,
                                hardDismissed: onboarding.hardDismissed || false,
                                hasCompletedBuy: onboarding.hasCompletedBuy || false,
                                hasCompletedSell: onboarding.hasCompletedSell || false
                            };

                            // Initialize UI state (v5)
                            if (!this.state.settings.ui) {
                                this.state.settings.ui = {
                                    tutorialPanelPos: { x: 24, y: 120 },
                                    tutorialPanelCollapsed: false,
                                    spotlightEnabled: true
                                };
                            }

                            this.state.schemaVersion = 5;
                            this.save();
                        }

                        // v5 -> v6: Aha moment tracking flags (Phase 01 analytics)
                        if (this.state.schemaVersion < 6) {
                            console.log('[ZERØ] Migrating schema v5 -> v6 (aha moment tracking flags)');
                            const s = this.state.settings;
                            const shadowTrades = this.state.shadowTrades || {};
                            const trades = this.state.trades || {};
                            const eventLog = this.state.eventLog || [];

                            // Backfill: assume aha already happened for existing users
                            if (s._ahaShadowTradeSent === undefined) {
                                s._ahaShadowTradeSent = Object.keys(shadowTrades).length > 0;
                            }
                            if (s._ahaPaperTradeSent === undefined) {
                                s._ahaPaperTradeSent = Object.keys(trades).length > 0;
                            }
                            if (s._ahaBehavioralAlertSent === undefined) {
                                s._ahaBehavioralAlertSent = eventLog.length > 20;
                            }
                            if (s._ahaTrustScoreSent === undefined) {
                                // No reliable signal — always default to false so the event fires
                                // on next trust score render. Safe to re-fire once per upgrade.
                                s._ahaTrustScoreSent = false;
                            }
                            if (!s._firstBootAt) {
                                s._firstBootAt = Date.now();
                            }

                            this.state.schemaVersion = 6;
                            this.save();
                        }

                        // v6 -> v7: sessionCloseQueue (Phase 9 session analytics)
                        if (this.state.schemaVersion < 7) {
                            console.log('[ZERØ] Migrating schema v6 -> v7 (sessionCloseQueue)');
                            this.state.sessionCloseQueue = this.state.sessionCloseQueue || [];
                            this.state.schemaVersion = 7;
                            this.save();
                        }

                        // v7 -> v8: clamp onboarding.step for users mid-tutorial.
                        // Phase 36 ENTRY-07/08 collapses STEPS_NEW from 14 to 9 steps.
                        // Reset to first step in the new flow so existing users don't
                        // land on a bogus index after Plan 36-03 lands STEPS_NEW edits.
                        if (this.state.schemaVersion < 8) {
                            console.log('[ZERØ] Migrating schema v7 -> v8 (onboarding step clamp)');
                            const onb = this.state.settings?.onboarding;
                            if (onb && onb.path === 'new' && typeof onb.step === 'number' && !onb.completed && !onb.skipped) {
                                onb.step = 0;
                            }
                            this.state.schemaVersion = 8;
                            this.save();
                        }

                        // v8 -> v9: elite preview trial bump (5 -> 10) + milestone extension array
                        // + paper/real phase tracking for D-17 trial-reset on first shadow trade.
                        // Phase 37-01: existing users mid-preview get the new floor; paper phase
                        // is backfilled so the first SHADOW_TRADE_DETECTED triggers the reset.
                        if (this.state.schemaVersion < 9) {
                            console.log('[ZERØ] Migrating schema v8 -> v9 (elitePreview milestones + phase)');
                            const ep = this.state.settings?.elitePreview;
                            if (ep) {
                                if (!Array.isArray(ep.milestonesEarned)) ep.milestonesEarned = [];
                                if (ep.active && typeof ep.tradesLimit === 'number' && ep.tradesLimit < 10) {
                                    ep.tradesLimit = 10;
                                }
                                if (typeof ep.phase !== 'string') {
                                    ep.phase = 'paper';
                                    ep.phaseStartedAt = Date.now();
                                }
                            }
                            this.state.schemaVersion = 9;
                            this.save();
                        }

                        // Phase 39 / Plan 39-01: vanity-code referral fields.
                        if (this.state.schemaVersion < 10) {
                            console.log('[ZERØ] Migrating schema v9 -> v10 (referral fields)');
                            this.state.settings = this.state.settings || {};
                            this.state.settings.referralCode = this.state.settings.referralCode ?? null;
                            this.state.settings.referralWallet = this.state.settings.referralWallet ?? null;
                            this.state.settings.referrerInstanceId = this.state.settings.referrerInstanceId ?? null;
                            this.state.settings.referrerCode = this.state.settings.referrerCode ?? null;
                            this.state.settings.bountyStats = this.state.settings.bountyStats ?? {
                                pending: 0, eligible: 0, paid: 0, totalSolPaid: 0, lastUpdatedAt: null,
                            };
                            this.state.settings.attributionMatchAttempted = this.state.settings.attributionMatchAttempted ?? false;
                            this.state.settings.manualReferralEntered = this.state.settings.manualReferralEntered ?? false;
                            this.state.schemaVersion = 10;
                            this.save();
                        }

                        // Phase 42 / Plan 42-02: auto-trial activation on first welcome view.
                        //
                        // SCOPE CORRECTION (2026-05-17, v3.4.1): the original v10→v11 migration
                        // pre-stamped _trialAutoOffered=true and _welcomeBannerViews=3 for
                        // existing users, intending to prevent retroactive auto-enrollment.
                        // That was wrong: the funnel diagnosis driving Phase 42 was that the
                        // welcome page never told users the trial existed, so the entire
                        // pre-v3.4 install base was the exact cohort the fix is meant to reach.
                        // Excluding them defeated the purpose.
                        //
                        // Existing-user auto-redeem is safe because Trial.autoRedeemWelcome()
                        // already has three guards: (1) idempotency once stamped, (2) isPaidElite
                        // skip for paid Whop users, (3) hasBeenUsed skip for users with an
                        // active or already-activated trial. The server is the per-instance
                        // backstop — handlePromoRedeem returns already_used if trial:${instanceId}
                        // exists, which the client maps to a no-op success.
                        //
                        // We still bump schemaVersion to 11 so the migration is observable in
                        // logs (when did each install reach this point) and so future Phase
                        // migrations can reason about pre/post-v3.4 cohorts. We do NOT touch
                        // any settings keys here — defaults handle the new fields.
                        //
                        // Expired-trial users are NOT re-rolled in v3.4.x — they hit the
                        // server's already_used gate. The full feature-launch re-roll system
                        // (Phase 43 — see internal planning notes)
                        // will add per-epoch trial records so each major feature launch can
                        // re-offer the trial to users who have used it before.
                        if (this.state.schemaVersion < 11) {
                            console.log('[ZERØ] Migrating schema v10 -> v11 (Phase 42 — no field changes; bump only)');
                            this.state.schemaVersion = 11;
                            this.save();
                        }

                        // v11 -> v12 (v3.4.4 single-budget preview):
                        // Existing users mid-preview with the legacy 5-trade limit
                        // get bumped to the unified 10-trade limit. tradesUsed is
                        // preserved so they don't lose progress.
                        if (this.state.schemaVersion < 12) {
                            console.log('[ZERØ] Migrating schema v11 -> v12 (single-budget preview)');
                            const ep = this.state.settings?.elitePreview;
                            if (ep && ep.tradesLimit === 5) {
                                ep.tradesLimit = 10;
                                console.log('[ZERØ] Preview tradesLimit 5 -> 10 (tradesUsed preserved at ' + (ep.tradesUsed || 0) + ')');
                            }
                            this.state.schemaVersion = 12;
                            this.save();
                        }

                        // v12 -> v13 (Phase 48 — referral-extended trial fields):
                        // Surface server-stamped 30-day trials in local state.
                        // Pre-existing trials default to the 7-day standard.
                        if (this.state.schemaVersion < 13) {
                            console.log('[ZERØ] Migrating schema v12 -> v13 (referral-extended trial fields)');
                            if (this.state.settings && this.state.settings.trial) {
                                if (this.state.settings.trial.extendedViaReferral === undefined) {
                                    this.state.settings.trial.extendedViaReferral = false;
                                }
                                if (this.state.settings.trial.daysLimit === undefined) {
                                    this.state.settings.trial.daysLimit = 7;
                                }
                            }
                            this.state.schemaVersion = 13;
                            this.save();
                        }

                        // v13 -> v14 (Phase 50 — derive tier from facts; strip cached tier field).
                        // After D3, state.settings.tier is no longer stored. Tier is computed by
                        // _derivedTier() from license.valid + trial.expiresAt + elitePreview.active.
                        // Removing the field here prevents stale-cache regressions like the 2026-05-25
                        // trial-stuck-in-Elite incident (where a cached `tier: 'elite'` survived a
                        // trial expiry because no code path wrote 'free' back).
                        if (this.state.schemaVersion < 14) {
                            console.log('[ZERØ] Migrating schema v13 -> v14 (drop cached settings.tier — derived from facts)');
                            if (this.state.settings && 'tier' in this.state.settings) {
                                // eslint-disable-next-line no-restricted-syntax -- tier-read-ok: v14 migration strips the cached field
                                delete this.state.settings.tier;
                            }
                            this.state.schemaVersion = 14;
                            this.save();
                        }
                    }

                    // D3 (Phase 50-03) boot-time tier-invariant assert.
                    // Runs once per Store.load() AFTER the v14 migration above. The
                    // migration strips settings.tier from existing storage, but this
                    // assert is the safety net for: (a) a missed write site that
                    // re-introduces the field, (b) deepMerge re-insertion edge cases
                    // from a buggy DEFAULTS, (c) a future engineer adding a cache
                    // thinking it's needed. Fires `tier_invariant_violated` PostHog
                    // event with the full fact-snapshot and force-deletes the field.
                    // NEVER throws — a throw here would brick boot.
                    try {
                        if (this.state?.settings && Object.prototype.hasOwnProperty.call(this.state.settings, 'tier')) {
                            // eslint-disable-next-line no-restricted-syntax -- tier-read-ok: invariant assert reads the residual field to report + strip it
                            const cachedTier = this.state.settings.tier;
                            const derivedTier = _derivedTier(this.state);
                            const hasValidLicense = _hasValidLicense(this.state);
                            const hasActiveTrial = _trialIsActive(this.state);
                            const hasActivePreview = _previewIsActive(this.state);
                            try {
                                // Lazy require to avoid any future circular-dep surprise.
                                // analytics.js does not import Store, so a top-level import
                                // would also be safe — using dynamic import keeps the assert
                                // best-effort (analytics may not be initialized at boot).
                                import('./analytics.js').then(({ analytics }) => {
                                    try {
                                        analytics?.track?.('tier_invariant_violated', {
                                            cached_tier: cachedTier,
                                            derived_tier: derivedTier,
                                            has_valid_license: hasValidLicense,
                                            has_active_trial: hasActiveTrial,
                                            has_active_preview: hasActivePreview,
                                            schema_version: this.state.schemaVersion,
                                        });
                                    } catch (_) { /* analytics is best-effort */ }
                                }).catch(() => { /* import failure is non-fatal */ });
                            } catch (_) { /* dynamic import unsupported — non-fatal */ }
                            console.warn(
                                '[ZERØ] tier_invariant_violated — cached:', cachedTier,
                                'derived:', derivedTier,
                                '(license/trial/preview:', hasValidLicense, hasActiveTrial, hasActivePreview, ')',
                            );
                            // eslint-disable-next-line no-restricted-syntax -- tier-read-ok: invariant safety-net strips the residual field
                            delete this.state.settings.tier;
                            // WR-02 fix (Phase 50 review): await the save
                            // before we install the onChanged listener below.
                            // Otherwise the assert's own save() can be delivered
                            // back to the just-installed listener — the CR-01
                            // nonce guard now filters that too, but awaiting
                            // here keeps boot ordering deterministic.
                            await this.save();
                        }
                    } catch (e) {
                        console.warn('[ZERØ] tier-invariant assert failed (non-fatal):', e?.message);
                    }

                    // D3 (Phase 50-04) — chrome.storage.onChanged listener.
                    // Keeps the content-script in-memory Store.state in sync with
                    // writes from other contexts (background.js license-revalidate
                    // cron, install/update handlers). Closes the gap previously
                    // (and falsely) claimed by the project conventions "License Revalidation at
                    // Boot". When a fact key (license / trial / elitePreview)
                    // changes, dispatches a `zero:state-changed` window event so
                    // HUD modules can re-render. Listener does NOT call save() —
                    // only mutates in-memory state — eliminating infinite-loop
                    // risk. Guarded by _onChangedListenerInstalled to survive
                    // a double Store.load() call.
                    // CR-01 fix (Phase 50 review): the listener must
                    //   (a) filter out same-context self-writes via the
                    //       _saveNonce stamped by save() — otherwise every save
                    //       round-trips the ENCRYPTED license.key back into
                    //       in-memory state, breaking License.revalidate() on
                    //       the next call.
                    //   (b) decrypt the license key the way load() does, in
                    //       case a cross-context write (background.js) delivers
                    //       a fact-update that includes the encrypted key.
                    //   (c) structurally merge only the fact keys (license,
                    //       trial, elitePreview) rather than wholesale replace
                    //       this.state — wholesale replace clobbers in-flight
                    //       session/trade mutations made between save() being
                    //       scheduled and the storage event delivery.
                    //
                    // WR-05 note: each tab installs its own listener (Store is
                    // a per-context singleton). With the nonce guard, each tab
                    // filters its OWN self-writes; cross-context writes (e.g.
                    // background.js license revalidate) legitimately fan out
                    // to every tab — N tabs → N renders, which is acceptable
                    // because the render is idempotent.
                    try {
                        if (typeof chrome !== 'undefined'
                            && chrome.storage?.onChanged?.addListener
                            && !this._onChangedListenerInstalled) {
                            this._onChangedListenerInstalled = true;
                            chrome.storage.onChanged.addListener(async (changes, areaName) => {
                                if (areaName !== 'local') return;
                                const entry = changes[EXT_KEY];
                                if (!entry || !entry.newValue) return;

                                // (a) Self-write guard — ignore our own save().
                                const incomingNonce = entry.newValue._saveNonce;
                                if (incomingNonce && incomingNonce === this._lastSaveNonce) {
                                    return;
                                }

                                const incoming = entry.newValue;

                                // (b) Mirror load()'s decrypt before we touch
                                // in-memory state. Without this, a cross-context
                                // write delivers ciphertext that License.revalidate
                                // would then re-send as if it were a plaintext key.
                                // Same plaintext tolerance as load(): the POPUP path
                                // (background.js activateLicenseKey) writes a PLAINTEXT
                                // mem_/lk_ key. decryptValue() throws on it, so skip
                                // decrypt for recognizable plaintext keys and keep them
                                // intact — this is the live-update twin of the load fix.
                                const _ck = incoming.settings?.license?.key;
                                if (_ck && typeof _ck === 'string'
                                    && !_ck.startsWith('mem_') && !_ck.startsWith('lk_')) {
                                    try {
                                        const decrypted = await decryptValue(_ck);
                                        if (decrypted) incoming.settings.license.key = decrypted;
                                    } catch (_) { /* decrypt is best-effort */ }
                                }

                                const oldFacts = JSON.stringify({
                                    license: this.state?.settings?.license,
                                    trial: this.state?.settings?.trial,
                                    preview: this.state?.settings?.elitePreview,
                                });

                                // (c) Structural merge — only fact keys.
                                if (this.state?.settings && incoming.settings) {
                                    if (incoming.settings.license) {
                                        this.state.settings.license = incoming.settings.license;
                                    }
                                    if (incoming.settings.trial) {
                                        this.state.settings.trial = incoming.settings.trial;
                                    }
                                    if (incoming.settings.elitePreview) {
                                        this.state.settings.elitePreview = incoming.settings.elitePreview;
                                    }
                                }

                                const newFacts = JSON.stringify({
                                    license: this.state?.settings?.license,
                                    trial: this.state?.settings?.trial,
                                    preview: this.state?.settings?.elitePreview,
                                });
                                if (oldFacts !== newFacts) {
                                    try {
                                        window.dispatchEvent(new CustomEvent('zero:state-changed', {
                                            detail: { reason: 'storage-onChanged' },
                                        }));
                                    } catch (_) { /* dispatch best-effort */ }
                                }
                            });
                        }
                    } catch (e) {
                        console.warn('[ZERØ] onChanged listener install failed (non-fatal):', e?.message);
                    }

                    // Always use code version, not persisted version
                    this.state.version = DEFAULTS.version;

                    this.validateState();
                    resolve(this.state);

                    // Phase 39 Plan 03b: fire attribution beacon once on first
                    // boot (soft-fail per D-09). Idempotent — guarded by
                    // settings.attributionMatchAttempted set BEFORE the fetch
                    // (see core/attribution-beacon.js W10 idempotency contract).
                    // Deferred 1.5s so it never blocks boot; runs after
                    // resolve() so callers don't await it.
                    setTimeout(() => {
                        import('./core/attribution-beacon.js').then(({ AttributionBeacon }) => {
                            AttributionBeacon.runOnce().catch((e) => {
                                console.log('[ZERØ] attribution beacon error:', e?.message);
                            });
                        }).catch((e) => {
                            console.log('[ZERØ] attribution beacon import failed:', e?.message);
                        });
                    }, 1500);
                });
            } catch (e) {
                console.error('[ZERØ] Storage load exception:', e);
                if (timeoutId) clearTimeout(timeoutId);
                resolve(JSON.parse(JSON.stringify(DEFAULTS)));
            }
        });

        // Timeout fallback (1 second)
        const timeout = new Promise((resolve) => {
            timeoutId = setTimeout(() => {
                console.warn('[ZERØ] Storage load timed out, using defaults.');
                if (!this.state) this.state = JSON.parse(JSON.stringify(DEFAULTS));
                resolve(this.state);
            }, 1000);
        });

        return Promise.race([loadLogic, timeout]);
    },

    async save() {
        if (!isChromeStorageAvailable() || !this.state) return;

        // Encrypt sensitive fields before saving
        let stateToSave = JSON.parse(JSON.stringify(this.state));
        if (stateToSave.settings?.license?.key) {
            const encrypted = await encryptValue(stateToSave.settings.license.key);
            if (encrypted) stateToSave.settings.license.key = encrypted;
        }

        // BULLETPROOF (license-persistence write-race): save() does a FULL-KEY
        // overwrite with this context's in-memory state. But this Store instance
        // may hold STALE facts — e.g. the content script loaded BEFORE the popup→
        // background activated a license, then fires an incidental save() (market
        // tick, mode switch, session counter) and clobbers the fresher license
        // background just wrote. Re-read the currently-stored background-authoritative
        // facts and keep whichever version is NEWER, so a stale save can never
        // downgrade a paying customer:
        //   • license — by lastVerified. activate/revalidate/applyEntitlement stamp
        //     Date.now(); deactivate() stamps a tombstone (Date.now(), valid:false)
        //     so an intentional logout still wins over the stored valid license.
        //   • trial — by expiresAt. Server trials only ever extend, and "the
        //     timestamp is the fact", so max-expiresAt never wrongly grants elite.
        try {
            const _curRoot = await new Promise((res) => {
                try { chrome.storage.local.get(EXT_KEY, (r) => res(r ? r[EXT_KEY] : null)); }
                catch (_) { res(null); }
            });
            const _curS = _curRoot && _curRoot.settings;
            if (_curS && stateToSave.settings) {
                const curLV = (_curS.license && _curS.license.lastVerified) || 0;
                const memLV = (stateToSave.settings.license && stateToSave.settings.license.lastVerified) || 0;
                if (_curS.license && curLV > memLV) {
                    // Stored license key is already encrypted-at-rest — keep as-is.
                    stateToSave.settings.license = _curS.license;
                }
                const curEx = (_curS.trial && _curS.trial.expiresAt) || 0;
                const memEx = (stateToSave.settings.trial && stateToSave.settings.trial.expiresAt) || 0;
                if (_curS.trial && curEx > memEx) {
                    stateToSave.settings.trial = _curS.trial;
                }
            }
        } catch (_) { /* best-effort fact-preservation; never block a save */ }

        // CR-01 (Phase 50 fix): self-write nonce. Chrome MV3 storage.onChanged
        // fires for SAME-context writes too — the listener uses this nonce to
        // filter out our own saves and avoid double-decrypt + in-flight clobber.
        const nonce = Math.random().toString(36).slice(2) + '_' + Date.now();
        this._lastSaveNonce = nonce;
        stateToSave._saveNonce = nonce;

        return new Promise((resolve) => {
            try {
                chrome.storage.local.set({ [EXT_KEY]: stateToSave }, () => {
                    if (chrome.runtime.lastError) {
                        const msg = chrome.runtime.lastError.message;
                        if (msg && !msg.includes('context invalidated')) {
                            console.warn('[ZERØ] Storage save error:', msg);
                        }
                    }
                    resolve();
                });
            } catch (e) {
                if (!e.message.includes('context invalidated')) {
                    console.error('[ZERØ] Storage save exception:', e);
                }
                resolve();
            }
        });
    },

    // Immediate save for critical operations (trades)
    // No debounce - saves immediately for data integrity
    async saveImmediate() {
        return this.save();
    },

    async clear() {
        if (!isChromeStorageAvailable()) return;
        return new Promise((resolve) => {
            chrome.storage.local.remove(EXT_KEY, () => {
                this.state = JSON.parse(JSON.stringify(DEFAULTS));
                resolve();
            });
        });
    },

    migrateV1toV2(oldState) {
        // Create fresh V2 state
        const newState = JSON.parse(JSON.stringify(DEFAULTS));

        // Migrate Settings
        newState.settings.enabled = oldState.enabled ?? true;
        newState.settings.buyHudDocked = oldState.buyHudDocked ?? true;
        newState.settings.pnlDocked = oldState.pnlDocked ?? true;
        newState.settings.buyHudPos = oldState.buyHudPos ?? { x: 20, y: 120 };
        newState.settings.pnlPos = oldState.pnlPos ?? { x: 20, y: 60 };
        newState.settings.startSol = oldState.startSol ?? 10;
        newState.settings.tutorialCompleted = oldState.tutorialCompleted ?? false;
        newState.settings.onboardingSeen = oldState.onboardingSeen ?? false;
        newState.settings.onboardingVersion = oldState.onboardingVersion ?? null;
        newState.settings.onboardingCompletedAt = oldState.onboardingCompletedAt ?? null;

        // Migrate Session/Balance
        newState.session.balance = oldState.cashSol ?? 10;
        newState.session.equity = oldState.equitySol ?? 10;
        newState.session.realized = oldState.realizedSol ?? 0;
        newState.session.winStreak = oldState.winStreak ?? 0;
        newState.session.lossStreak = oldState.lossStreak ?? 0;
        newState.session.disciplineScore = oldState.disciplineScore ?? 100;

        // Migrate Trades (Array -> Map)
        if (Array.isArray(oldState.trades)) {
            oldState.trades.forEach((t, idx) => {
                const id = t.id || `legacy_${idx}_${Date.now()}`;
                newState.trades[id] = t;
                newState.session.trades.push(id);
            });
        }

        // Migrate Positions
        newState.positions = oldState.positions || {};

        // Defense-in-depth (license-persistence): never drop entitlement facts in a
        // migration, even though Layer 1 now only routes a settings-less v1 state
        // here. If the incoming state happens to carry these (e.g. a partially-shaped
        // object), preserve license/trial/elitePreview/instanceId rather than
        // defaulting them to status:"none"/null.
        const carry = oldState.settings || oldState;
        if (carry && typeof carry === 'object') {
            if (carry.license && typeof carry.license === 'object') {
                newState.settings.license = { ...newState.settings.license, ...carry.license };
            }
            if (carry.trial && typeof carry.trial === 'object') {
                newState.settings.trial = { ...newState.settings.trial, ...carry.trial };
            }
            if (carry.elitePreview && typeof carry.elitePreview === 'object') {
                newState.settings.elitePreview = { ...newState.settings.elitePreview, ...carry.elitePreview };
            }
            if (carry.instanceId) newState.settings.instanceId = carry.instanceId;
        }

        return newState;
    },

    validateState() {
        if (this.state) {
            this.state.settings.startSol = parseFloat(this.state.settings.startSol) || 10;

            // Legacy v1 Pro→Free migration removed in Phase 50 (v14) —
            // settings.tier no longer stored. Tier is derived from facts via
            // Store.isElite() / _derivedTier(). Any residual 'pro' value in
            // older state objects is stripped by the v13→v14 migration above
            // (which deletes the field outright).

            // Migrate old ENTRY/EXIT side values to BUY/SELL
            if (this.state.fills) {
                this.state.fills.forEach(f => {
                    if (f.side === 'ENTRY') f.side = 'BUY';
                    if (f.side === 'EXIT') f.side = 'SELL';
                });
            }
            if (this.state.trades) {
                Object.values(this.state.trades).forEach(t => {
                    if (t.side === 'ENTRY') t.side = 'BUY';
                    if (t.side === 'EXIT') t.side = 'SELL';
                });
            }

            // Ensure session has an ID
            if (!this.state.session.id) {
                this.state.session.id = this.generateSessionId();
                this.state.session.startTime = Date.now();
            }

            // Ensure shadow session has an ID when in shadow mode
            if (
                this.state.settings.tradingMode === 'shadow' &&
                this.state.shadowSession &&
                !this.state.shadowSession.id
            ) {
                this.state.shadowSession.id = this.generateSessionId();
                this.state.shadowSession.startTime = Date.now();
            }

            // Initialize professorSeen for existing users (migration)
            if (!this.state.settings.professorSeen) {
                this.state.settings.professorSeen = {
                    firstRun: null,
                    analysisModeIntro: null,
                    shadowModeIntro: null,
                    replayIntro: null
                };
            }
        }
    },

    generateSessionId() {
        return `session_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    },

    // Start a new session (archive current if it has trades)
    // options.shadow: force shadow session reset (otherwise uses current mode)
    async startNewSession(options = {}) {
        // Trial session counting removed — handled server-side.
        // Server tracks trial usage and returns trialRemaining in entitlement response.
        const isShadow = options.shadow !== undefined ? options.shadow : this.isRealTradingMode();

        const sessionKey = isShadow ? 'shadowSession' : 'session';
        const historyKey = isShadow ? 'shadowSessionHistory' : 'sessionHistory';
        const currentSession = this.state[sessionKey];

        // Archive current session if it has trades
        if (currentSession && currentSession.trades && currentSession.trades.length > 0) {
            // Clear pending behavior alerts before archiving
            currentSession.activeAlerts = [];
            
            currentSession.endTime = Date.now();
            currentSession.status = 'completed';

            if (!this.state[historyKey]) this.state[historyKey] = [];
            this.state[historyKey].push({ ...currentSession });

            // Paper: keep last 10 sessions. Shadow: uncapped.
            if (!isShadow && this.state[historyKey].length > 10) {
                this.state[historyKey] = this.state[historyKey].slice(-10);
            }

            // Plan 37-03 Task 4: paper-cohort recap triggers (D-16).
            // Fires Session-3 or Week-2 milestone modal once per user. Only for
            // paper-mode archives — graduation trigger handles real-mode entry
            // separately. Wrapped in try/catch per the project conventions "Preserve Working
            // Code" — trigger failure must NEVER block session archival.
            if (!isShadow) {
                try {
                    const { evaluateSessionMilestoneTrigger, markRecapTriggerFired } = await import('./core/recap-trigger.js');
                    const cohort = await evaluateSessionMilestoneTrigger();
                    if (cohort) {
                        await markRecapTriggerFired(cohort);
                        const { RecapModal } = await import('./core/recap-modal.js');
                        RecapModal.open({ cohort });
                        console.log('[Store] Paper-cohort recap trigger fired:', cohort);
                    }
                } catch (e) {
                    console.warn('[recap-trigger] session-milestone evaluation failed:', e?.message || e);
                }
            }
        }

        // Create fresh session - both modes use user-specified startSol
        const startBalance = this.state.settings.startSol || 10;
        this.state[sessionKey] = {
            id: this.generateSessionId(),
            startTime: Date.now(),
            endTime: null,
            balance: startBalance,
            equity: startBalance,
            realized: 0,
            trades: [],
            equityHistory: [],
            winStreak: 0,
            lossStreak: 0,
            tradeCount: 0,
            disciplineScore: 100,
            activeAlerts: [],
            status: 'active',
            notes: '',
            tags: [],
            lastActivityTs: Date.now() // Track last activity for idle timeout
        };

        // Reset behavior stats for new session
        const behaviorKey = isShadow ? 'shadowBehavior' : 'behavior';
        this.state[behaviorKey] = {
            tiltFrequency: 0,
            panicSells: 0,
            fomoTrades: 0,
            sunkCostFrequency: 0,
            overtradingFrequency: 0,
            profitNeglectFrequency: 0,
            strategyDriftFrequency: 0,
            profile: 'Disciplined',
            // Clear alert cooldown timestamps
            lastTiltAlertTs: null,
            lastDriftAlertTs: null,
            lastFomoAlertTs: null
        };

        // Clear milestone flags
        const prefix = isShadow ? '_shadow_milestone_' : '_milestone_';
        delete this.state[prefix + '2x'];
        delete this.state[prefix + '3x'];
        delete this.state[prefix + '5x'];
        // Also clean legacy paper milestone keys
        if (!isShadow) {
            delete this.state._milestone_2x;
            delete this.state._milestone_3x;
            delete this.state._milestone_5x;
        }

        // Clear all recorded trades for the mode being reset
        const tradesKey = isShadow ? 'shadowTrades' : 'trades';
        this.state[tradesKey] = {};

        // Clear positions for the mode being reset
        const positionsKey = isShadow ? 'shadowPositions' : 'positions';
        this.state[positionsKey] = {};

        await this.save();
        return this.state[sessionKey];
    },

    // Check for session idle timeout (4 hours)
    // Auto-close session if idle > 4 hours AND no open positions
    checkSessionTimeout(isShadow = false) {
        const sessionKey = isShadow ? 'shadowSession' : 'session';
        const positionsKey = isShadow ? 'shadowPositions' : 'positions';
        const session = this.state[sessionKey];
        
        if (!session || session.status !== 'active') return false;
        
        const IDLE_TIMEOUT_MS = 4 * 60 * 60 * 1000; // 4 hours
        const now = Date.now();
        const idleTime = now - (session.lastActivityTs || session.startTime);
        
        // Check if session has been idle for more than 4 hours
        if (idleTime > IDLE_TIMEOUT_MS) {
            // Check if there are any open positions
            const positions = this.state[positionsKey] || {};
            const hasOpenPositions = Object.keys(positions).length > 0;
            
            // Only auto-close if no open positions
            if (!hasOpenPositions) {
                console.log(`[Store] Session idle for ${Math.floor(idleTime / 60000)} minutes with no open positions. Auto-closing.`);
                session.endTime = now;
                session.status = 'completed';
                return true;
            }
        }
        
        return false;
    },

    // Update session activity timestamp
    updateSessionActivity(isShadow = false) {
        const sessionKey = isShadow ? 'shadowSession' : 'session';
        const session = this.state[sessionKey];
        if (session && session.status === 'active') {
            session.lastActivityTs = Date.now();
        }
    },

    /**
     * Returns true if the user has Elite feature access — INCLUDING Elite Preview users.
     *
     * WARNING: Do NOT use this to gate "preview chrome" (preview badge, preview callout,
     * preview-only nudges, recap triggers gated on "is this user paying yet?"). Preview
     * users return true here, so gating preview UI on isElite() suppresses the very
     * indicators that tell users they ARE in preview. Use isPaidElite() for those gates.
     *
     * Use isElite() for: feature access (Insights, Replay, Coach Tips), analytics tags
     * ("does this user have Elite features unlocked"), and paywall suppression
     * (preview users shouldn't see upgrade modals mid-preview).
     *
     * Use isPaidElite() for: preview badge, preview callout, recap-trigger gates,
     * "post-preview upgrade nudge" suppression, anything that should treat preview
     * as "still a conversion target".
     */
    isElite() {
        return _derivedTier(this.state) === 'elite';
    },

    /**
     * Returns true ONLY when the user is a paid Elite (license-activated server-confirmed).
     * Preview users return false. See isElite() JSDoc for when to use which.
     *
     * D3 (Phase 50): derived from license facts only (License.isValid equivalent
     * inlined as `_hasValidLicense`). Preview and trial both return false here —
     * semantic preservation per the project conventions "Store.isElite() includes Elite Preview
     * users" lesson: isPaidElite is the paid-only conversion-target gate.
     */
    isPaidElite() {
        return _hasValidLicense(this.state);
    },

    /**
     * Analytics / display tier label derived from facts — 'elite' | 'free'.
     *
     * Phase 50 deleted the cached `settings.tier` field, but ~12 read sites
     * survived and silently resolved to 'free' (every PostHog event tagged the
     * user free, breaking the trial→paid funnel; export + a couple of behavioral
     * gates degraded too). This is the faithful replacement: it mirrors isElite()
     * semantics (valid license OR active trial OR active preview ⇒ 'elite') but
     * reads the single derivation surface directly, so call sites don't trip the
     * no-restricted-syntax isElite() lint. Pass an explicit `state` when the
     * caller holds one that may differ from Store.state (e.g. analytics share).
     *
     * @param {object} [state] - explicit state; defaults to Store.state
     * @returns {'elite'|'free'}
     */
    getTierLabel(state = this.state) {
        return _derivedTier(state);
    },

    /**
     * Phase 42 Plan 42-03: returns the user's current entitlement state — exactly
     * ONE of:
     *   { type: 'paid' }                                       — paid Whop license active
     *   { type: 'trial', daysRemaining: N, expired: false }    — active 7-day Elite trial
     *   { type: 'trial', daysRemaining: 0, expired: true }     — trial ended, not yet upgraded
     *   { type: 'preview', tradesRemaining: N }                — v3.3.2 Elite Preview active
     *   { type: 'none' }                                       — free user, no preview/trial
     *
     * Precedence (TOP wins): paid > trial-active > preview > trial-expired > none.
     * Trial-expired ranks above 'none' so the expired-CTA banner still renders.
     *
     * Consumers: src/welcome/trial-banner.js, src/welcome/elite-intro-card.js,
     * src/modules/ui/banner.js (HUD badge gate). Per RESEARCH R-1 this is the SINGLE
     * source of truth that guarantees no welcome-banner + HUD-preview-badge double-render.
     *
     * Product decision (per 42-03 R-1b / PLAN-CHECK Finding A): preview chrome is
     * silently superseded by trial chrome for fresh installs. Intentional — trial is
     * a stronger entitlement than preview. Preview chrome only renders for users who
     * exhaust the trial OR who had preview-only state before Phase 42 shipped.
     *
     * Consumers MUST NOT mutate the returned object.
     */
    getCurrentEntitlement() {
        // D3 (Phase 50): derived from facts (license, trial.expiresAt,
        // elitePreview budget) — no longer consults state.settings.tier.
        // Precedence preserved: paid > trial-active > preview > trial-expired > none.
        const state = this.state;
        if (_hasValidLicense(state)) return { type: 'paid' };
        if (_trialIsActive(state)) {
            const trial = state?.settings?.trial || {};
            const daysRemaining = trial.expiresAt
                ? Math.max(0, Math.ceil((trial.expiresAt - Date.now()) / 86400000))
                : 0;
            return { type: 'trial', daysRemaining, expired: false };
        }
        if (_previewIsActive(state)) {
            const ep = state?.settings?.elitePreview || {};
            // WR-04 fix (Phase 50 review): use ?? consistently with
            // _previewIsActive so `tradesLimit: 0` semantics agree across
            // primitives (?? preserves 0; || would coerce to 10).
            const remaining = Math.max(0, (ep.tradesLimit ?? 10) - (ep.tradesUsed ?? 0));
            return { type: 'preview', tradesRemaining: remaining };
        }
        // Trial-expired = had a trial that elapsed (timestamp in the past).
        // Ranked above 'none' so expired-CTA banner still renders.
        const trial = state?.settings?.trial;
        if (trial?.activated && trial?.expiresAt && Date.now() >= trial.expiresAt) {
            return { type: 'trial', daysRemaining: 0, expired: true };
        }
        return { type: 'none' };
    },

    // Get current session duration in minutes (mode-aware)
    getSessionDuration() {
        const session = this.getActiveSession();
        if (!session || !session.startTime) return 0;
        const endTime = session.endTime || Date.now();
        return Math.floor((endTime - session.startTime) / 60000);
    },

    // Get session summary (mode-aware)
    getSessionSummary() {
        const session = this.getActiveSession();
        const tradesMap = this.getActiveTrades();
        if (!session) return null;

        const tradeIds = session.trades || [];
        const sellTrades = tradeIds.map(id => tradesMap[id]).filter(t => t && t.side === 'SELL');

        const wins = sellTrades.filter(t => (t.realizedPnlSol || 0) > 0).length;
        const losses = sellTrades.filter(t => (t.realizedPnlSol || 0) < 0).length;
        const winRate = sellTrades.length > 0 ? ((wins / sellTrades.length) * 100).toFixed(1) : 0;

        return {
            id: session.id,
            duration: this.getSessionDuration(),
            tradeCount: tradeIds.length,
            wins,
            losses,
            winRate,
            realized: session.realized,
            disciplineScore: session.disciplineScore,
            status: session.status
        };
    },

    // --- Phase 9: Session-close upload queue accessors ---
    getSessionCloseQueue() {
        return Array.isArray(this.state.sessionCloseQueue) ? this.state.sessionCloseQueue : [];
    },

    async enqueueSessionClose(payload) {
        this.state.sessionCloseQueue = [...this.getSessionCloseQueue(), payload];
        await this.save();
    },

    async removeSessionClose(sessionId) {
        this.state.sessionCloseQueue = this.getSessionCloseQueue().filter(p => p.sessionId !== sessionId);
        await this.save();
    },
};
