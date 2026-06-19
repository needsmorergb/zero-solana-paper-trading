import { Professor } from '../../modules/ui/professor.js';
import { Store } from '../../modules/store.js';
import { FeatureManager } from '../../modules/featureManager.js';
import { OverlayManager } from '../../modules/ui/overlay.js';
import { Market } from '../../modules/core/market.js';
import { HUD } from '../../modules/ui/hud.js';
import { PnlCalculator } from '../../modules/core/pnl-calculator.js';
import { DiagnosticsStore } from '../../modules/diagnostics-store.js';
import { Logger } from '../../modules/logger.js';
import { TokenContextResolver } from '../../modules/core/token-context.js';
import { License } from '../../modules/license.js';
import { Trial } from '../../modules/trial.js';
import { OnboardingController, PATHS } from '../../modules/core/onboarding-controller.js';
import { maybeShowZeroReadyToast } from '../../modules/ui/zero-ready-toast.js';
import { Paywall } from '../../modules/ui/paywall.js';
import { AnalyticsIntegration } from '../../modules/analytics-integration.js';

(async () => {
    "use strict";
    const PLATFORM = 'Trojan';
    Logger.info(`ZERØ v${chrome.runtime.getManifest().version} (${PLATFORM} Platform)`);
    TokenContextResolver.init(PLATFORM);

    try {
        const state = await Store.load();
        if (!state) throw new Error("Store state is null");
        if (!state.settings.enabled) {
            state.settings.enabled = true;
            await Store.save();
        }
    } catch (e) { Logger.error('Store Load Failed:', e); }

    try {
        if (License.needsRevalidation()) {
            await License.revalidate();
        }
    } catch (e) { Logger.error('License revalidation failed:', e); }

    // D3 (Phase 50): Trial.reconcileLocalExpiry() removed — tier derives from trial.expiresAt.

    try {
        await DiagnosticsStore.load();
        DiagnosticsStore.logEvent('SESSION_STARTED', { platform: 'TROJAN' }, { platform: 'TROJAN' });
    } catch (e) { Logger.error('DiagnosticsStore Init Failed:', e); }

    try {
        const { DiagnosticsManager } = await import('../../modules/diagnostics-manager.js');
        DiagnosticsManager.init();
    } catch (e) { Logger.error('DiagnosticsManager Init Failed:', e); }

    try {
        OverlayManager.init(PLATFORM);
        Professor.init();
    } catch (e) { Logger.error('Overlay Init Failed:', e); }

    try { Market.init(); } catch (e) { Logger.error('Market Init Failed:', e); }
    try { PnlCalculator.init(); } catch (e) { Logger.error('PNL Calculator Init Failed:', e); }
    try { await HUD.init(); } catch (e) { Logger.error('HUD Init Failed:', e); }

    // Analytics — previously NOT initialized on this platform (only axiom/padre
    // wired it), so paywall_impression and every other funnel event silently
    // never fired here. Wiring it makes analytics uniform across all platforms.
    // Idempotent (_initialized guard); respects analyticsConsent. Must run before
    // the boot paywall so the impression event reaches PostHog.
    try { AnalyticsIntegration.init(PLATFORM); } catch (e) { Logger.error('Analytics Init Failed:', e); }

    // Boot-time expiry paywall — show the offer to lapsed-trial users on return
    // (the #1 funnel leak). Self-gated + once-per-UTC-day; safe no-op for paid /
    // active-trial / preview / never-trialed users and when a position is open.
    // See internal planning notes
    try { Paywall.maybeShowExpiredOnBoot(); } catch (e) { Logger.warn('Boot expiry paywall skipped:', e?.message); }

    // Stage 4 #1: Auto-start NEW onboarding path on first DEX visit for fresh
    // installs. Gated to avoid annoying returning users: no existing path, not
    // hard-dismissed, install <7d old, zero trades. Wrapped in try/catch so a
    // throw can never break HUD render.
    try {
        const settings = Store.state?.settings || {};
        const onboarding = settings.onboarding || {};
        const installedAt = settings.installedAt || 0;
        const installAgeMs = Date.now() - installedAt;
        const tradeCount = (Store.getActiveTrades?.() || []).length || 0;
        const isFreshInstall = installedAt > 0 && installAgeMs < 7 * 24 * 3600 * 1000;
        const hasNoTrades = tradeCount === 0;

        if (!onboarding.path && !onboarding.hardDismissed && isFreshInstall && hasNoTrades) {
            Logger.info('Auto-starting NEW onboarding path (fresh install, zero trades)');
            await OnboardingController.selectPath(PATHS.NEW);
        }
    } catch (e) {
        console.warn('[ZERØ] Onboarding auto-start skipped:', e?.message || e);
    }

    // ENTRY-09: ZERØ-ready toast (one-shot per DEX per browser session, mount-aware)
    maybeShowZeroReadyToast();

    // Debug command bridge — disabled in production
    const ENABLE_DEBUG_COMMAND_BRIDGE = false;
    if (ENABLE_DEBUG_COMMAND_BRIDGE) {
        window.addEventListener('message', async (e) => {
            if (e.source !== window || !e.data?.__paper_cmd) return;
            const { type, payload } = e.data;
            // D3 (Phase 50): SET_TIER replaced with fact-based commands.
            if (type === 'SET_LICENSE') {
                const state = Store.state;
                if (state?.settings) { state.settings.license = { ...(state.settings.license || {}), ...(payload || {}) }; await Store.save(); location.reload(); }
            }
            if (type === 'SET_TRIAL_EXPIRY') {
                const state = Store.state;
                if (state?.settings) { state.settings.trial = { ...(state.settings.trial || {}), ...(payload || {}) }; await Store.save(); location.reload(); }
            }
            if (type === 'SET_PREVIEW_ACTIVE') {
                const state = Store.state;
                if (state?.settings) { state.settings.elitePreview = { ...(state.settings.elitePreview || {}), ...(payload || {}) }; await Store.save(); location.reload(); }
            }
            if (type === 'RESET_STORE') { await Store.clear(); location.reload(); }
        });
    }

    try {
        window.__ZERO__ = {
            active: true,
            get version() { return Store.state?.version || chrome.runtime.getManifest().version; },
            get mode() { return Store.state?.settings?.tradingMode || 'paper'; },
            get enabled() { return Store.state?.settings?.enabled !== false; },
            get solPrice() { return PnlCalculator?.lastKnownSolPrice || null; },
            get positions() { return Store.state?.positions || {}; },
            get trades() { return Store.state?.trades || {}; },
            get session() { return Store.state?.session || null; },
            get balance() { return Store.state?.session?.balance ?? null; },
            get sessionPnl() { return Store.state?.session?.realized ?? null; },
            get winStreak() { return Store.state?.session?.winStreak ?? 0; },
            get lossStreak() { return Store.state?.session?.lossStreak ?? 0; },
            get isElite() { return FeatureManager.isElite(Store.state); },
            // CR-02 fix (Phase 50 review): paid-Elite-only signal (excludes preview + trial).
            get isPaidElite() { return typeof Store.isPaidElite === 'function' ? Store.isPaidElite() : false; },
            get platform() { return PLATFORM; },
            get currentMint() { return Market.currentMint || null; },
            get currentSymbol() { return Market.currentSymbol || null; },
            get onTokenPage() { return !!Market.currentMint; },
            getState() { try { return JSON.parse(JSON.stringify(Store.state || {})); } catch { return {}; } },
            async resetOnboarding() {
                try {
                    await OnboardingController.reset();
                    console.log('[ZERØ] Onboarding reset complete. Reload the page to start fresh.');
                    return { ok: true, reloadRequired: true };
                } catch (e) {
                    console.warn('[ZERØ] resetOnboarding failed:', e);
                    return { ok: false, error: String(e?.message || e) };
                }
            },
        };
    } catch (e) { Logger.warn('window.__ZERO__ registration failed:', e); }

    // NOTE: State broadcast removed for security - see SECURITY_REVIEW_PLAN.md #8
    Logger.info('Boot sequence finished.');
})();
