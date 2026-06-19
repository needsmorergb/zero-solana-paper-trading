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
import { AnalyticsIntegration } from '../../modules/analytics-integration.js';
import { OnboardingController, PATHS } from '../../modules/core/onboarding-controller.js';
import { maybeShowZeroReadyToast } from '../../modules/ui/zero-ready-toast.js';
import { AnalyticsDebugStrip } from '../../modules/ui/analytics-debug-strip.js';
import { Paywall } from '../../modules/ui/paywall.js';

(async () => {
    "use strict";
    const PLATFORM = 'Axiom';
    Logger.info(`ZERØ v${chrome.runtime.getManifest().version} (${PLATFORM} Platform)`);
    TokenContextResolver.init(PLATFORM);

    // Initialize Store
    try {
        Logger.info('Loading Store...');
        const state = await Store.load();
        if (!state) throw new Error("Store state is null");

        // BETA FIX: Force enable in case migration left it disabled
        if (!state.settings.enabled) {
            Logger.info('Force-enabling for Beta test...');
            state.settings.enabled = true;
            await Store.save();
        }

        Logger.info('Store loaded:', state.settings?.enabled ? 'Enabled' : 'Disabled');
    } catch (e) {
        Logger.error('Store Load Failed:', e);
    }

    // Revalidate license if stale (>24h since last verification)
    try {
        if (License.needsRevalidation()) {
            Logger.info('License stale, revalidating...');
            await License.revalidate();
            Logger.info('License revalidated, tier:', Store.isElite() ? 'elite' : 'free');
        }
    } catch (e) {
        Logger.error('License revalidation failed:', e);
    }

    // D3 (Phase 50): Trial.reconcileLocalExpiry() removed. Tier derives from
    // trial.expiresAt directly — the timestamp is the fact, no reconcile needed.

    // Initialize Diagnostics Store
    try {
        Logger.info('Loading DiagnosticsStore...');
        await DiagnosticsStore.load();
        DiagnosticsStore.logEvent('SESSION_STARTED', {
            platform: 'AXIOM',
        }, { platform: 'AXIOM' });
    } catch (e) {
        Logger.error('DiagnosticsStore Init Failed:', e);
    }

    // Initialize Diagnostics Manager (Background Uploads)
    try {
        const { DiagnosticsManager } = await import('../../modules/diagnostics-manager.js');
        DiagnosticsManager.init();
    } catch (e) {
        Logger.error('DiagnosticsManager Init Failed:', e);
    }

    // Initialize UI Overlay
    try {
        Logger.info('Init Overlay...');
        OverlayManager.init(PLATFORM);
        Professor.init();
    } catch (e) {
        Logger.error('Overlay Init Failed:', e);
    }

    // Initialize Market (Data)
    try {
        Logger.info('Init Market...');
        Market.init();
    } catch (e) {
        Logger.error('Market Init Failed:', e);
    }

    // Initialize PNL Calculator (Background SOL price fetching)
    try {
        Logger.info('Init PNL Calculator...');
        PnlCalculator.init();
    } catch (e) {
        Logger.error('PNL Calculator Init Failed:', e);
    }

    // Initialize HUD (Render)
    try {
        Logger.info('Init HUD...');
        await HUD.init();
    } catch (e) {
        Logger.error('HUD Init Failed:', e);
    }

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

    // Initialize Analytics Integration
    try {
        Logger.info('Init Analytics...');
        AnalyticsIntegration.init(PLATFORM);
    } catch (e) {
        Logger.error('Analytics Init Failed:', e);
    }

    // Boot-time expiry paywall — make the commercial moment REACHABLE for lapsed
    // trials (the #1 funnel leak: PostHog showed ~0 paywall_impression for real
    // users). Self-gated + once-per-UTC-day; safe no-op for paid / active-trial /
    // preview / never-trialed users and when a position is open. MUST run after
    // AnalyticsIntegration.init() so the paywall_impression wrapper is installed.
    // See internal planning notes
    try {
        Paywall.maybeShowExpiredOnBoot();
    } catch (e) {
        Logger.warn('Boot expiry paywall skipped:', e?.message);
    }

    // Initialize Analytics Debug Strip (Phase 40 FUNL-06) — no-ops unless Settings toggle is ON
    try {
        AnalyticsDebugStrip.init();
    } catch (e) {
        Logger.warn('AnalyticsDebugStrip Init Failed:', e?.message);
    }

    // Command Bridge (for Debugging/Elevated Testing) — disabled in production
    const ENABLE_DEBUG_COMMAND_BRIDGE = false;
    if (ENABLE_DEBUG_COMMAND_BRIDGE) {
        window.addEventListener('message', async (e) => {
            if (e.source !== window || !e.data?.__paper_cmd) return;
            const { type, val } = e.data;

            // D3 (Phase 50): SET_TIER replaced with fact-based commands.
            // Smoketest harness (Plan 50-03) seeds facts; derivation produces tier.
            if (type === 'SET_LICENSE') {
                const state = Store.state;
                if (state?.settings) {
                    Logger.info('Admin: SET_LICENSE', e.data.payload);
                    state.settings.license = { ...(state.settings.license || {}), ...(e.data.payload || {}) };
                    await Store.save();
                    location.reload();
                }
            }

            if (type === 'SET_TRIAL_EXPIRY') {
                const state = Store.state;
                if (state?.settings) {
                    Logger.info('Admin: SET_TRIAL_EXPIRY', e.data.payload);
                    state.settings.trial = { ...(state.settings.trial || {}), ...(e.data.payload || {}) };
                    await Store.save();
                    location.reload();
                }
            }

            if (type === 'SET_PREVIEW_ACTIVE') {
                const state = Store.state;
                if (state?.settings) {
                    Logger.info('Admin: SET_PREVIEW_ACTIVE', e.data.payload);
                    state.settings.elitePreview = { ...(state.settings.elitePreview || {}), ...(e.data.payload || {}) };
                    await Store.save();
                    location.reload();
                }
            }

            if (type === 'RESET_STORE') {
                Logger.warn('Admin: Resetting store...');
                await Store.clear();
                location.reload();
            }
        });
    }

    Logger.info('Boot sequence finished.');

    // ── QA / Playwright Test API ────────────────────────────────────────────
    // window.__ZERO__ is a read-only snapshot getter used by Playwright tests.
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
            // CR-02 fix (Phase 50 review): expose paid-Elite-only signal for
            // smoketest tier-derivation case discrimination. Excludes preview
            // + trial (Store.isPaidElite() reads license.valid only).
            get isPaidElite() { return typeof Store.isPaidElite === 'function' ? Store.isPaidElite() : false; },
            get platform() { return PLATFORM; },
            get currentMint() { return Market.currentMint || null; },
            get currentSymbol() { return Market.currentSymbol || null; },
            get onTokenPage() { return !!Market.currentMint; },
            getState() {
                try { return JSON.parse(JSON.stringify(Store.state || {})); }
                catch { return {}; }
            },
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
        Logger.info('window.__ZERO__ test API registered');
    } catch (e) {
        Logger.warn('window.__ZERO__ registration failed:', e);
    }
    // ── End QA API ──────────────────────────────────────────────────────────

    // NOTE: State broadcast removed for security - see SECURITY_REVIEW_PLAN.md #8

})();
