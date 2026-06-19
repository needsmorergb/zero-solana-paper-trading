/**
 * Onboarding Controller - State machine with hard-gated tutorial steps.
 *
 * Two paths:
 *   - NEW: 12 fully-gated steps for traders new to the platform
 *   - EXPERIENCED: 8 steps focused on Elite feature previews
 *
 * Hard gates:
 *   - Gate steps MUST wait for conditions to be met
 *   - No "Continue" button on gate steps
 *   - Polling every 500ms until condition passes
 *   - Can optionally skip if step.skipAllowed = true
 *
 * Copy principles (psych-optimized):
 *   - No contractions
 *   - Calm, structured, caring tone
 *   - Never assume prior knowledge
 *   - Never shame, never hype
 *   - Normalize confusion
 *   - One action at a time
 */

import { Store } from "../store.js";
import { Market } from "./market.js";
import { queryHostElement, isOnTokenPage } from "./selectors.js";
import { OverlayManager, IDS } from "../ui/overlay.js";

export const PATHS = {
    NEW: 'new',
    EXPERIENCED: 'experienced',
    SHADOW: 'shadow'
};

/**
 * Gate condition functions.
 * Each returns true when the condition is met.
 */
const GATE_CONDITIONS = {
    /**
     * User acknowledged login options (always passes - user choice).
     */
    'user-choice': () => true,

    /**
     * User is on a token page (chart visible).
     */
    'on-token-page': () => {
        return Market.currentMint !== null || isOnTokenPage();
    },

    /**
     * Starting SOL is set and > 0.
     */
    'has-starting-sol': () => {
        const startSol = Store.state?.session?.balance;
        return startSol !== undefined && startSol > 0;
    },

    /**
     * Amount input has a valid value > 0.
     */
    'has-amount': () => {
        // Check ZERO's buy HUD input
        const root = OverlayManager.getShadowRoot();
        if (!root) return false;

        const buyHud = root.getElementById(IDS.buyHud);
        if (!buyHud) return false;

        const input = buyHud.querySelector('input[type="number"], input.amount-input, input');
        if (!input) return false;

        const value = parseFloat(input.value);
        return !isNaN(value) && value > 0;
    },

    /**
     * User has an open position (completed a buy).
     */
    'has-open-position': () => {
        const positions = Store.getActivePositions();
        return positions && Object.keys(positions).length > 0;
    },

    /**
     * Position is fully closed (after buy was completed).
     * Checks qtyTokens > 0 since sold positions still exist with qtyTokens = 0.
     */
    'position-closed': () => {
        const onboarding = Store.state?.settings?.onboarding;
        if (!onboarding?.hasCompletedBuy) return false;

        const positions = Store.getActivePositions();
        if (!positions) return false;

        // Check if all positions are closed (qtyTokens === 0)
        const openPositions = Object.values(positions).filter(p => p.qtyTokens > 0);
        return openPositions.length === 0;
    },

    /**
     * User acknowledged a step (always passes).
     */
    'user-ack': () => true
};

/**
 * Step definitions for NEW trader flow.
 *
 * Phase 36 ENTRY-07/08 collapse: STEPS_NEW shrunk from 14 to 8 entries.
 *   - DELETED N1 'create-account' + N2 'account-confirm' (paper trading does not require an Axiom account; D-03 in 36-CONTEXT.md)
 *   - COLLAPSED N3 'terminal-intro' / N4 'wallet-explainer' / N5 'sol-explainer' / N6 'memecoin-explainer'
 *     into a single optional 'What is this?' expandable card on the new entry-point step (formerly N7 'pick-token').
 *   - KEPT N7-N14 (action steps + after-action + elite-showcase), renumbered to indices 0-7.
 *
 * Existing users mid-tutorial are clamped to step 0 by the schemaVersion 8 migration in store.js (Plan 36-01 Task 6).
 *
 * 8 steps, fully gated with psych-optimized copy.
 */
const STEPS_NEW = [
    // Step 1 (was N7): Pick a token (gate) — entry point of the collapsed tutorial.
    // Hosts the optional 'What is this?' expandable that contains the merged content from old N3-N6.
    {
        id: 'pick-token',
        type: 'gate',
        posture: 'instruct',
        title: 'Open any token chart',
        body: 'Click any token from the list to open its chart page.\n\nThis does not place a trade.',
        objective: 'Open a token page so we can practice.',
        gate: {
            fn: 'on-token-page',
            message: 'Waiting for you to open a token page'
        },
        spotlight: { target: 'tokenList', allowNull: true },
        // Phase 36 ENTRY-08: optional info card collapsed from old N3-N6.
        // Bodies preserved verbatim from the deleted step definitions (no paraphrase).
        expandable: {
            title: 'What is this?',
            sections: [
                {
                    title: 'The trading terminal',
                    body: 'This is a trading terminal where tokens are bought and sold.\n\nLeft side shows tokens. Center shows the chart. Right side is the trade panel.\n\nZERO overlays paper trading on top of this terminal.'
                },
                {
                    title: 'Wallets and Phantom',
                    body: 'You may see "Connect Wallet".\n\nA wallet stores crypto keys and signs real transactions.\n\nPhantom is a common Solana wallet.\n\nZERO does not need a wallet to paper trade.'
                },
                {
                    title: 'Solana and SOL',
                    body: 'Solana is a network where tokens trade.\n\nSOL is the base currency used for trade sizing and fees.\n\nZERO uses SOL for your practice balance.'
                },
                {
                    title: 'What is a memecoin',
                    body: 'Many tokens here are memecoins.\n\nTheir price can move quickly and unpredictably.\n\nPaper trading lets you learn without real loss.'
                }
            ]
        }
    },

    // Step 2 (was N8): Starting SOL (gate)
    {
        id: 'starting-sol',
        type: 'gate',
        posture: 'instruct',
        title: 'Set your Starting SOL',
        body: 'Look at the ZERO banner at the top.\n\nYour starting balance is shown there.\n\nThis is your simulated balance. It is not real SOL.',
        objective: 'Confirm your practice balance is set.',
        gate: {
            fn: 'has-starting-sol',
            message: 'Waiting for Starting SOL to be set'
        },
        spotlight: { target: 'banner', zeroEl: true }
    },

    // Step 3 (was N9): Enter amount (gate)
    {
        id: 'enter-amount',
        type: 'gate',
        posture: 'thinking',
        title: 'Set trade size',
        body: 'In the trade panel, enter an amount of SOL to use for a paper buy.\n\nSmaller size keeps learning calm and focused.',
        objective: 'Enter a trade amount.',
        gate: {
            fn: 'has-amount',
            message: 'Waiting for an amount'
        },
        spotlight: { target: 'buy-hud', zeroEl: true }
    },

    // Step 4 (was N10): Paper buy (gate)
    {
        id: 'paper-buy',
        type: 'gate',
        posture: 'encourage',
        title: 'Place your first paper buy',
        body: 'Press Buy.\n\nZERO will simulate the trade.\n\nThis does not send a real transaction.',
        objective: 'Open your first paper position.',
        gate: {
            fn: 'has-open-position',
            message: 'Waiting for your paper buy'
        },
        spotlight: { target: 'buy-hud', zeroEl: true },
        skipAllowed: true,
        onComplete: () => {
            // Mark buy as completed
            if (Store.state?.settings?.onboarding) {
                Store.state.settings.onboarding.hasCompletedBuy = true;
                Store.save();
            }
        }
    },

    // Step 5 (was N11): Watch PnL
    {
        id: 'watch-pnl',
        type: 'info',
        posture: 'thinking',
        title: 'Watch the PnL HUD',
        body: 'Your position is open.\n\nUnrealized PnL changes as price moves.\n\nRealized PnL locks after you sell.',
        objective: 'Watch how price movement changes your position value.',
        spotlight: { target: 'pnl-hud', zeroEl: true },
        buttons: {
            primary: 'I see it changing'
        },
        inContextPreview: 'insights'
    },

    // Step 6 (was N12): Paper sell (gate)
    {
        id: 'paper-sell',
        type: 'gate',
        posture: 'instruct',
        title: 'Close your position',
        body: 'Press Sell to close.\n\nYou can sell partially or fully.\n\nUse 100 percent to close everything for this tutorial.',
        objective: 'Fully close your paper position.',
        gate: {
            fn: 'position-closed',
            message: 'Waiting for your paper sell and full close'
        },
        spotlight: { target: 'buy-hud', zeroEl: true },
        skipAllowed: true,
        inContextPreview: 'behavioral-alert',
        onComplete: () => {
            // Mark sell as completed
            if (Store.state?.settings?.onboarding) {
                Store.state.settings.onboarding.hasCompletedSell = true;
                Store.save();
            }
            // Trigger dashboard-ready banner in PnL HUD
            if (Store.state && !Store.state.settings?.dashboardPromptShown) {
                Store.state._dashboardReadyPending = true;
            }
        }
    },

    // Step 7 (was N13): After Action Review
    {
        id: 'after-action',
        type: 'info',
        posture: 'encourage',
        title: 'After Action Review',
        body: 'Your trade is complete.\n\nZERO recorded entry, exit, hold time, and realized PnL.\n\nThis is how improvement begins.\n\nFocus on repeating clean actions.',
        objective: 'Review results calmly. Focus on process.',
        variant: 'completion'
    },

    // Step 8 (was N14): Elite Showcase (end-of-NEW-path conversion step)
    {
        id: 'elite-showcase',
        type: 'elite-showcase',
        posture: 'elite',
        title: 'Here is what Elite unlocks',
        body: 'You finished the basics. Elite adds the tools that turn practice into edge.\n\nInsights coach you on patterns. Replay reviews every trade. Shadow Mode tracks real trades automatically.\n\nTry Elite free for 7 days.',
        objective: 'See what Elite adds and decide.',
        eliteFeature: 'showcase',
        variant: 'elite-showcase',
        buttons: {
            primary: 'Try Elite Free',
            secondary: 'Continue Free'
        }
    }
];

/**
 * Step definitions for EXPERIENCED trader flow.
 * 8 steps focused on Elite feature previews.
 */
const STEPS_EXPERIENCED = [
    // Step E1: Core tools overview
    {
        id: 'core-tools',
        type: 'info',
        posture: 'instruct',
        title: 'Core tools',
        body: 'ZERO simulates execution on top of your terminal.\n\nBuy and Sell become paper actions.\n\nPnL HUD tracks open and closed results.\n\nTrade log records your history automatically.',
        objective: 'Confirm where core tools live.'
    },

    // Step E2: Core highlights
    {
        id: 'core-highlights',
        type: 'info',
        posture: 'instruct',
        title: 'Core highlights',
        body: 'The banner shows your mode and balance.\n\nThe trade panel handles paper orders.\n\nThe PnL display tracks your session.\n\nThese are available in Free.',
        objective: 'Locate core controls.',
        spotlight: { target: 'banner', zeroEl: true }
    },

    // Step E3: Elite preview - Stats
    {
        id: 'elite-stats',
        type: 'elite',
        posture: 'elite',
        title: 'Elite preview: Stats',
        body: 'Elite adds advanced statistics to measure edge.\n\nWin rate by time block. Hold time distribution. Size patterns.\n\nThese are paid Elite features for performance refinement.',
        objective: 'See what Elite adds.',
        eliteFeature: 'stats'
    },

    // Step E4: Elite preview - Insights
    {
        id: 'elite-insights',
        type: 'elite',
        posture: 'elite',
        title: 'Elite preview: Insights',
        body: 'Elite identifies behavioral patterns.\n\nLoss streak detection. Overtrading alerts. Size escalation warnings.\n\nThis is a paid Elite feature designed for discipline improvement.',
        objective: 'See behavioral coaching tools.',
        eliteFeature: 'insights'
    },

    // Step E5: Elite preview - Replays
    {
        id: 'elite-replays',
        type: 'elite',
        posture: 'thinking',
        title: 'Elite preview: Replays',
        body: 'Replay lets you review trades and decision timing.\n\nIt turns history into study material.\n\nThis is a paid Elite feature.',
        objective: 'Understand replay value.',
        eliteFeature: 'replay'
    },

    // Step E6: Elite preview - Context
    {
        id: 'elite-context',
        type: 'elite',
        posture: 'elite',
        title: 'Elite preview: Market Context',
        body: 'Market Context overlays volatility shifts and session patterns.\n\nIt adds structure when decisions feel noisy.\n\nThis is a paid Elite feature.',
        objective: 'See context layer.',
        eliteFeature: 'context'
    },

    // Step E7: Elite preview - Controls
    {
        id: 'elite-controls',
        type: 'elite',
        posture: 'elite',
        title: 'Elite preview: Trade controls',
        body: 'Elite can enforce daily loss limits, cooldown periods, and trade frequency limits.\n\nThese are paid features built to protect decision quality.',
        objective: 'See discipline controls.',
        eliteFeature: 'controls'
    },

    // Step E8: CTA
    {
        id: 'elite-cta',
        type: 'cta',
        posture: 'neutral',
        title: 'Continue',
        body: 'You can continue using Free immediately.\n\nIf you want deeper analytics and discipline tools, Elite is available as a paid upgrade.',
        objective: 'Return to trading.'
    }
];

/**
 * Step definitions for SHADOW trader flow.
 * 2 steps for real traders detected at install (wallet with on-chain history).
 * Skips the paper trading tutorial and routes to Shadow Mode intro.
 */
const STEPS_SHADOW = [
    // Step S1: Shadow Mode intro for real traders
    {
        id: 'shadow-intro',
        type: 'info',
        posture: 'instruct',
        title: 'We noticed you already trade on Solana',
        body: 'Your wallet has on-chain history.\n\nZERO Shadow Mode silently watches your real trades and tracks PnL, behavioral patterns, and discipline — without paper trading.\n\nNothing is sent. Nothing is automated. ZERO only observes.',
        objective: 'Understand what Shadow Mode does for real traders.'
    },

    // Step S2: Shadow Mode CTA
    {
        id: 'shadow-cta',
        type: 'info',
        posture: 'encourage',
        title: 'Open any token to begin',
        body: 'Shadow Mode is already enabled.\n\nMake a real buy or sell on this terminal — ZERO will record it automatically.\n\nYou can switch to paper trading any time from Settings.',
        objective: 'Make your first real trade with ZERO observing.',
        variant: 'completion'
    }
];

/**
 * Step definitions by path.
 */
export const STEPS = {
    new: STEPS_NEW,
    experienced: STEPS_EXPERIENCED,
    shadow: STEPS_SHADOW
};

/**
 * Onboarding state machine controller with hard gating.
 */
export const OnboardingController = {
    _pollingInterval: null,
    _pollingCallback: null,
    onAbandoned: null, // Optional hook: function({ reason, stepIndex, stepId, path }) — set by analytics integration in 04-03

    /**
     * Get the current onboarding state from Store.
     * @returns {object}
     */
    getState() {
        return Store.state?.settings?.onboarding || {
            completed: false,
            path: null,
            chosenTerminal: null,
            phase: 'outside',
            skipped: false,
            step: 0,
            lastSeenAt: 0,
            hardDismissed: false,
            hasCompletedBuy: false,
            hasCompletedSell: false,
            pendingTraderCheck: false
        };
    },

    /**
     * Check if onboarding should be shown.
     * @returns {boolean}
     */
    shouldShow() {
        const o = this.getState();
        return !o.completed && !o.skipped && !o.hardDismissed;
    },

    /**
     * Check if onboarding is in progress (path selected but not complete).
     * @returns {boolean}
     */
    isInProgress() {
        const o = this.getState();
        return o.path !== null && !o.completed && !o.skipped && !o.hardDismissed;
    },

    /**
     * Get the current step configuration.
     * @returns {object|null}
     */
    getCurrentStep() {
        const o = this.getState();
        // Return null if no path selected or onboarding is finished
        if (!o.path || o.completed || o.skipped || o.hardDismissed) return null;
        const steps = STEPS[o.path];
        return steps?.[o.step] || null;
    },

    /**
     * Get the current step index (0-based).
     * @returns {number}
     */
    getCurrentStepIndex() {
        return this.getState().step || 0;
    },

    /**
     * Get total steps for the current path.
     * @returns {number}
     */
    getTotalSteps() {
        const path = this.getState().path;
        if (!path) return 0;
        return STEPS[path]?.length || 0;
    },

    /**
     * Route to Shadow Mode onboarding path (real trader detected at install).
     * Called from shadow-trade-ingestion.js when CHECK_WALLET_HISTORY returns isRealTrader: true.
     * Sets mode to shadow if Elite/trial, resets step to beginning of shadow path.
     */
    async routeToShadowPath() {
        const onboarding = Store.state?.settings?.onboarding;
        if (!onboarding) return;

        onboarding.path = PATHS.SHADOW;
        onboarding.step = 0;
        onboarding.phase = 'dex';
        onboarding.lastSeenAt = Date.now();
        onboarding.completed = false;
        onboarding.skipped = false;
        onboarding.pendingTraderCheck = false;

        // Enable Shadow Mode if user has Elite-equivalent access.
        // D3 (Phase 50): settings.tier was stripped — derive from facts. isElite()
        // covers license + trial + preview, which is the set that previously read
        // tier === 'elite' || 'trial' (preview also resolved to 'elite' pre-strip).
        // eslint-disable-next-line no-restricted-syntax -- preview-ok: Shadow-path enablement is feature access; including preview users is correct
        if (Store.isElite()) {
            Store.state.settings.tradingMode = 'shadow';
        }

        await Store.save();
        console.log('[ZERØ Onboarding] Routed to Shadow path (real trader detected)');
    },

    /**
     * Select a path and start onboarding.
     * @param {string} path - PATHS.NEW or PATHS.EXPERIENCED
     */
    async selectPath(path) {
        if (!STEPS[path]) {
            console.warn('[ZERØ Onboarding] Invalid path:', path);
            return;
        }

        const onboarding = Store.state.settings.onboarding;
        onboarding.path = path;
        onboarding.step = 0;
        onboarding.phase = 'dex';
        onboarding.lastSeenAt = Date.now();
        onboarding.completed = false;
        onboarding.skipped = false;
        await Store.save();

        console.log('[ZERØ Onboarding] Path selected:', path);
    },

    /**
     * Advance to the next step.
     * @returns {object|null} The new step, or null if completed
     */
    async advanceStep() {
        this.stopGatePolling('advance');

        const onboarding = Store.state.settings.onboarding;
        const steps = STEPS[onboarding.path];
        const currentStep = steps?.[onboarding.step];

        // Call onComplete callback if exists
        if (currentStep?.onComplete) {
            currentStep.onComplete();
        }

        if (!steps) return null;

        if (onboarding.step < steps.length - 1) {
            onboarding.step++;
            onboarding.lastSeenAt = Date.now();
            await Store.save();
            console.log('[ZERØ Onboarding] Advanced to step:', onboarding.step);
            return this.getCurrentStep();
        }

        // On last step - complete
        return this.complete();
    },

    /**
     * Go back to the previous step.
     * @returns {object|null} The new step, or null if at beginning
     */
    async previousStep() {
        this.stopGatePolling('previous');

        const onboarding = Store.state.settings.onboarding;

        if (onboarding.step > 0) {
            onboarding.step--;
            onboarding.lastSeenAt = Date.now();
            await Store.save();
            return this.getCurrentStep();
        }
        return null;
    },

    /**
     * Complete onboarding.
     * @returns {null}
     */
    async complete() {
        this.stopGatePolling('complete');

        const onboarding = Store.state.settings.onboarding;
        onboarding.completed = true;
        onboarding.phase = 'complete';
        onboarding.lastSeenAt = Date.now();
        await Store.save();

        console.log('[ZERØ Onboarding] Completed. Path:', onboarding.path);
        return null;
    },

    /**
     * Skip onboarding (user chose to skip).
     */
    async skip() {
        this.stopGatePolling('skip');

        const onboarding = Store.state.settings.onboarding;
        onboarding.skipped = true;
        onboarding.lastSeenAt = Date.now();
        await Store.save();

        console.log('[ZERØ Onboarding] Skipped');
    },

    /**
     * Hard dismiss onboarding (never show again).
     */
    async hardDismiss() {
        this.stopGatePolling('hard-dismiss');

        const onboarding = Store.state.settings.onboarding;
        onboarding.hardDismissed = true;
        await Store.save();

        console.log('[ZERØ Onboarding] Hard dismissed');
    },

    /**
     * Reset onboarding state (for testing/debugging).
     * Also clears aha tracking flags so AHA_* analytics events re-fire on next qualifying action.
     * Passes 'reset' lifecycle reason to stopGatePolling so onAbandoned hook does NOT fire.
     * Does NOT clear license, trial, session, trades, or any unrelated user data.
     */
    async reset() {
        this.stopGatePolling('reset');

        Store.state.settings.onboarding = {
            completed: false,
            path: null,
            chosenTerminal: null,
            phase: 'outside',
            skipped: false,
            step: 0,
            lastSeenAt: 0,
            hardDismissed: false,
            hasCompletedBuy: false,
            hasCompletedSell: false,
            pendingTraderCheck: false
        };

        // Clear aha tracking flags so AHA_* events re-fire on next qualifying action.
        // These live directly on Store.state.settings (set by analytics-integration.js _trackAhaOnce).
        const s = Store.state.settings;
        if (s) {
            s._ahaPaperTradeSent = false;
            s._ahaShadowTradeSent = false;
            s._ahaBehavioralAlertSent = false;
            s._ahaTrustScoreSent = false;
        }

        await Store.save();

        console.log('[ZERØ Onboarding] Reset (including aha flags) — reload to re-trigger onboarding flow');
    },

    // ===== Gate System =====

    /**
     * Check if current step is a gated step.
     * @returns {boolean}
     */
    isGatedStep() {
        const step = this.getCurrentStep();
        return step?.type === 'gate';
    },

    /**
     * Check if the current gate condition is met.
     * @returns {boolean}
     */
    isGatePassed() {
        const step = this.getCurrentStep();
        if (!step?.gate?.fn) return true;

        return this.checkGate(step.gate.fn);
    },

    /**
     * Check a specific gate condition by name.
     * @param {string} gateFn - Gate function name
     * @returns {boolean}
     */
    checkGate(gateFn) {
        if (!gateFn) return true;

        const conditionFn = GATE_CONDITIONS[gateFn];
        if (!conditionFn) {
            console.warn('[ZERØ Onboarding] Unknown gate condition:', gateFn);
            return true;
        }

        return conditionFn();
    },

    /**
     * Get the waiting message for the current gate.
     * @returns {string}
     */
    getGateMessage() {
        const step = this.getCurrentStep();
        return step?.gate?.message || 'Waiting...';
    },

    /**
     * Start polling for gate condition.
     * @param {function} onPass - Callback when gate passes
     */
    startGatePolling(onPass) {
        this.stopGatePolling('restart');

        if (!this.isGatedStep()) return;

        this._pollingCallback = onPass;
        this._pollingInterval = setInterval(() => {
            if (this.isGatePassed()) {
                const cb = this._pollingCallback;
                this.stopGatePolling('advance');
                if (cb) {
                    cb();
                }
            }
        }, 500);

        console.log('[ZERØ Onboarding] Started gate polling');
    },

    /**
     * Stop gate polling.
     * @param {string} [reason] - Why polling is being stopped. Lifecycle callers pass explicit reasons
     *   ('advance', 'previous', 'complete', 'skip', 'hard-dismiss', 'reset', 'restart').
     *   External callers (navigation, teardown) pass 'navigation'/'teardown' or omit for unknown.
     *   Only non-lifecycle stops fire the onAbandoned hook.
     */
    stopGatePolling(reason) {
        const wasPolling = !!this._pollingInterval;
        if (this._pollingInterval) {
            clearInterval(this._pollingInterval);
            this._pollingInterval = null;
        }
        this._pollingCallback = null;

        // Lifecycle-originated stops do NOT count as abandonment
        const lifecycleReasons = new Set(['advance', 'previous', 'complete', 'skip', 'hard-dismiss', 'reset', 'restart']);
        if (lifecycleReasons.has(reason)) return;

        // External stop (navigation, teardown, manual cleanup) — fire abandoned hook if onboarding is still in progress
        try {
            if (wasPolling && typeof this.onAbandoned === 'function' && this.isInProgress()) {
                const o = this.getState();
                const currentStep = this.getCurrentStep();
                this.onAbandoned({
                    reason: reason || 'unknown',
                    stepIndex: o.step ?? -1,
                    stepId: currentStep?.id || `step_${o.step ?? -1}`,
                    path: o.path || 'unknown',
                });
            }
        } catch (e) {
            console.warn('[ZERØ Onboarding] onAbandoned hook error:', e);
        }
    },

    // ===== Choice Handling =====

    /**
     * Handle user choice on choice-based steps.
     * @param {number} choiceIndex - Index of chosen option
     */
    async handleChoice(choiceIndex) {
        const step = this.getCurrentStep();
        if (!step?.buttons?.choices) return;

        // Special handling for Elite CTA
        if (step.variant === 'elite-cta' && choiceIndex === 1) {
            // "View Elite options" - would open paywall
            console.log('[ZERØ Onboarding] User chose to view Elite options');
            // Complete onboarding first, then paywall opens
        }

        await this.advanceStep();
    },

    // ===== Utility Methods =====

    /**
     * Mark that user has seen Elite preview.
     */
    async markElitePreviewSeen() {
        if (Store.state?.settings?.professor) {
            Store.state.settings.professor.elitePreviewSeen = true;
            await Store.save();
        }
    },

    /**
     * Check if Elite preview has been seen.
     * @returns {boolean}
     */
    hasSeenElitePreview() {
        return Store.state?.settings?.professor?.elitePreviewSeen || false;
    },

    /**
     * Set starting SOL balance.
     * @param {number|string} value - SOL amount (1-100)
     * @returns {Promise<boolean>} True if valid and saved
     */
    async setStartSol(value) {
        const parsed = parseFloat(value);
        if (isNaN(parsed) || parsed < 1 || parsed > 100) {
            console.warn('[ZERØ Onboarding] Invalid startSol:', value);
            return false;
        }
        Store.state.settings.startSol = parsed;

        // Also update session balance if needed
        if (Store.state.session) {
            Store.state.session.balance = parsed;
            Store.state.session.equity = parsed;
        }

        await Store.save();
        console.log('[ZERØ Onboarding] Starting SOL set to:', parsed);
        return true;
    },

    /**
     * Get current starting SOL value.
     * @returns {number}
     */
    getStartSol() {
        return Store.state?.settings?.startSol || 10;
    },

    /**
     * Set chosen terminal.
     * @param {'axiom'|'padre'} terminal
     */
    async setChosenTerminal(terminal) {
        if (Store.state?.settings?.onboarding) {
            Store.state.settings.onboarding.chosenTerminal = terminal;
            await Store.save();
        }
    },

    /**
     * Get chosen terminal.
     * @returns {'axiom'|'padre'|null}
     */
    getChosenTerminal() {
        return Store.state?.settings?.onboarding?.chosenTerminal || null;
    },

    /**
     * Notify that a trade action occurred (for legacy compatibility).
     * Now handled by gate polling system.
     * @param {'buy'|'sell'} action
     * @returns {Promise<boolean>}
     */
    async notifyAction(action) {
        // This is now handled by gate polling
        // But we can still use it to mark completion flags
        if (action === 'buy') {
            if (Store.state?.settings?.onboarding) {
                Store.state.settings.onboarding.hasCompletedBuy = true;
                await Store.save();
            }
        } else if (action === 'sell') {
            if (Store.state?.settings?.onboarding) {
                Store.state.settings.onboarding.hasCompletedSell = true;
                await Store.save();
            }
        }
        return true;
    }
};
