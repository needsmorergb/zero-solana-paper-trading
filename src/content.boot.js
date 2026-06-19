import { Professor } from './modules/ui/professor.js';
import { Store } from './modules/store.js';
import { FeatureManager } from './modules/featureManager.js';
import { OverlayManager } from './modules/ui/overlay.js';
import { Market } from './modules/core/market.js';
import { HUD } from './modules/ui/hud.js';
import { PnlCalculator } from './modules/core/pnl-calculator.js';
import { DiagnosticsStore } from './modules/diagnostics-store.js';
import { Logger } from './modules/logger.js';
import { License } from './modules/license.js';
import { Trial } from './modules/trial.js';
import { AnalyticsIntegration } from './modules/analytics-integration.js';

(async () => {
    "use strict";
    Logger.info('ZERØ v2.2.14 (API-Driven Architecture)');

    // Support forced platform for testing (via localStorage)
    const FORCE_PLATFORM = localStorage.getItem('ZERO_FORCE_PLATFORM');
    const PLATFORM = {
        isAxiom: FORCE_PLATFORM === 'axiom' || window.location.hostname.includes('axiom.trade'),
        isPadre: FORCE_PLATFORM === 'padre' || window.location.hostname.includes('padre.gg'),
        name: FORCE_PLATFORM || (window.location.hostname.includes('axiom.trade') ? 'Axiom' : 'Padre')
    };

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
    // trial.expiresAt directly via Store.isElite() / _trialIsActive() — the
    // timestamp is the fact. No reconcile pass needed at boot.

    // Initialize Diagnostics Store
    try {
        Logger.info('Loading DiagnosticsStore...');
        await DiagnosticsStore.load();
        DiagnosticsStore.logEvent('SESSION_STARTED', {
            platform: PLATFORM.isAxiom ? 'AXIOM' : PLATFORM.isPadre ? 'PADRE' : 'UNKNOWN',
        }, { platform: PLATFORM.isAxiom ? 'AXIOM' : PLATFORM.isPadre ? 'PADRE' : 'UNKNOWN' });
    } catch (e) {
        Logger.error('DiagnosticsStore Init Failed:', e);
    }

    // Initialize Diagnostics Manager (Background Uploads)
    try {
        const { DiagnosticsManager } = await import('./modules/diagnostics-manager.js');
        DiagnosticsManager.init();
    } catch (e) {
        Logger.error('DiagnosticsManager Init Failed:', e);
    }

    // Initialize Analytics Integration
    try {
        Logger.info('Init Analytics...');
        AnalyticsIntegration.init(PLATFORM.name);
    } catch (e) {
        Logger.error('Analytics Init Failed:', e);
    }

    // Initialize UI Overlay
    try {
        Logger.info('Init Overlay...');
        OverlayManager.init(PLATFORM.name);
        Professor.init(); // Init Onboarding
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

    // Command Bridge (for Debugging — Production: Only RESET_STORE allowed)
    // SET_TIER removed for security — tier is server-authoritative via Whop
    window.addEventListener('message', async (e) => {
        if (e.source !== window || !e.data?.__paper_cmd) return;
        const { type } = e.data;

        if (type === 'RESET_STORE') {
            Logger.warn('Admin: Resetting store...');
            await Store.clear();
            location.reload();
        }
    });

    Logger.info('Boot sequence finished.');

    // ── QA / Playwright Test API ────────────────────────────────────────────
    // window.__ZERO__ is a read-only snapshot getter used by Playwright tests.
    // It is injected after all modules initialize so all fields are available.
    // DO NOT use this for production logic — test introspection only.
    try {
        window.__ZERO__ = {
            /** Injected marker — always true when extension is running */
            active: true,

            /** Extension version string (e.g. "2.2.14") */
            get version() {
                return Store.state?.version || 'unknown';
            },

            /** Current trading mode: 'paper' | 'paper-elite' | 'analysis' | 'shadow' */
            get mode() {
                return Store.state?.settings?.tradingMode || 'paper';
            },

            /** Whether the extension is enabled (banner green dot) */
            get enabled() {
                return Store.state?.settings?.enabled !== false;
            },

            /** Current SOL/USD price detected from page (number, or null if unknown) */
            get solPrice() {
                return PnlCalculator?.lastKnownSolPrice || null;
            },

            /** Active paper-trading positions map: { [mint|symbol]: positionObject } */
            get positions() {
                return Store.getActivePositions?.() || Store.state?.positions || {};
            },

            /** Active paper-trading trades map: { [tradeId]: tradeObject } */
            get trades() {
                return Store.getActiveTrades?.() || Store.state?.trades || {};
            },

            /** Current session object (balance, equity, winStreak, etc.) */
            get session() {
                return Store.getActiveSession?.() || Store.state?.session || null;
            },

            /** Cash balance in SOL */
            get balance() {
                const s = Store.getActiveSession?.() || Store.state?.session;
                return s?.balance ?? null;
            },

            /** Realized session P&L in SOL */
            get sessionPnl() {
                const s = Store.getActiveSession?.() || Store.state?.session;
                return s?.realized ?? null;
            },

            /** Current win streak count */
            get winStreak() {
                const s = Store.getActiveSession?.() || Store.state?.session;
                return s?.winStreak ?? 0;
            },

            /** Current loss streak count */
            get lossStreak() {
                const s = Store.getActiveSession?.() || Store.state?.session;
                return s?.lossStreak ?? 0;
            },

            /** Discipline score (0-100) */
            get disciplineScore() {
                const s = Store.getActiveSession?.() || Store.state?.session;
                return s?.disciplineScore ?? null;
            },

            /** Whether user has Elite tier */
            get isElite() {
                return FeatureManager.isElite(Store.state);
            },

            /** Whether user has paid-Elite (license-backed) — excludes preview/trial */
            get isPaidElite() {
                return Store.isPaidElite();
            },

            /** Current platform: 'Axiom' | 'Padre' | 'unknown' */
            get platform() {
                return PLATFORM.name || 'unknown';
            },

            /** Current token mint address from Market module (null if not on token page) */
            get currentMint() {
                return Market.currentMint || null;
            },

            /** Current token symbol (null if not on token page) */
            get currentSymbol() {
                return Market.currentSymbol || null;
            },

            /** Whether user is on a token/trade page */
            get onTokenPage() {
                return !!Market.currentMint;
            },

            /** Shadow mode session state (for shadow/analysis modes) */
            get shadowSession() {
                return Store.state?.shadowSession || null;
            },

            /** Shadow mode positions */
            get shadowPositions() {
                return Store.state?.shadowPositions || {};
            },

            /** Shadow mode trades */
            get shadowTrades() {
                return Store.state?.shadowTrades || {};
            },

            /** Full raw state snapshot (deep copy, safe for serialization) */
            getState() {
                try {
                    return JSON.parse(JSON.stringify(Store.state || {}));
                } catch {
                    return {};
                }
            },

            /** Force-refresh all HUDs (useful after setting state externally in tests) */
            forceRender() {
                try { window.ZeroHUD?.renderAll?.(); } catch {}
            },
        };
        Logger.info('window.__ZERO__ test API registered');
    } catch (e) {
        Logger.warn('window.__ZERO__ registration failed:', e);
    }
    // ── End QA API ──────────────────────────────────────────────────────────

    // NOTE: State broadcast to MAIN world removed for security (exposed sensitive
    // trading data via wildcard postMessage). Playwright tests should use Chrome
    // DevTools Protocol (CDP) instead. See SECURITY_REVIEW_PLAN.md finding #8.

})();
