/**
 * ZERØ Analytics Integration
 * Wires analytics.track() calls into all key extension touchpoints.
 *
 * Usage: import and call `AnalyticsIntegration.init()` once in each boot file,
 * AFTER Store and DiagnosticsStore are loaded.
 *
 * This module monkey-patches / hooks into existing modules so we don't need to
 * scatter track() calls across dozens of files.
 */

import { analytics } from './analytics.js';
import { EVENTS } from './analytics-events.js';
import { Store } from './store.js';
import { DiagnosticsStore } from './diagnostics-store.js';
import { Logger } from './logger.js';
import { buildSessionSummary } from './upload-packet.js';
import { EventType } from './schemas.js';
import { SessionCloseUploader } from './session-close-uploader.js';

// 5ff9 fix: paywall_impression has multiple independent firing sites
// (showUpgradeModal wrapper, showTrialExpiredModal wrapper, showFirstSwapOffer
// inline emit). Without a shared debounce, fresh installs can double-fire
// within ~750ms when paths collide. Module-level state ensures all callers
// share the same gate.
let _lastPaywallImpressionAt = 0;
const PAYWALL_IMPRESSION_DEBOUNCE_MS = 5000;

export function maybeFirePaywallImpression(props) {
    const now = Date.now();
    if (now - _lastPaywallImpressionAt < PAYWALL_IMPRESSION_DEBOUNCE_MS) return;
    _lastPaywallImpressionAt = now;
    // Production log marker — independent second signal for the smoketest harness
    // (D-10 three-signals model) and cheap field debugging of the funnel's most
    // important event. NOT behind debugLog: paywall reachability is the funnel's
    // top leak and must be observable in the field.
    try { console.log('[ZERØ] paywall_impression', props); } catch (_) { /* noop */ }
    try {
        analytics.track(EVENTS.PAYWALL_IMPRESSION, props);
    } catch (_) { /* never block UI on analytics */ }
}

// Shared upgrade-click emitter. Every upgrade/checkout CTA should call this so
// `upgrade_click` fires consistently. Previously only the inline-pricing grid
// emitted it, so paywall / insights / settings / recap CTAs were invisible —
// which is why upgrade_click showed only ~2 persons lifetime vs 10 on paywall.
export function fireUpgradeClick({ locked_feature = 'generic', destination = 'pricing_page', plan_tier = null, payment_method = null, trigger = null } = {}) {
    try {
        // eslint-disable-next-line no-restricted-syntax -- preview-ok: analytics tag, not a feature gate
        const tier = Store.isElite?.() ? 'elite' : 'free';
        analytics.track(EVENTS.UPGRADE_CLICK, { locked_feature, destination, tier, plan_tier, payment_method, trigger });
    } catch (_) { /* never block UI on analytics */ }
}

export const AnalyticsIntegration = {
    _initialized: false,
    _enabled: false,
    _hooksWired: false,

    /**
     * Initialize analytics and wire all hooks.
     * Call once per page load, after Store.load() and DiagnosticsStore.load().
     * Respects user's analyticsConsent setting — if opted out, does nothing.
     * @param {string} platform - 'Padre' | 'Axiom' | 'Unknown'
     */
    init(platform = 'Unknown') {
        if (this._initialized) return;
        this._initialized = true;

        // Respect user consent
        if (Store.state?.settings?.analyticsConsent === false) {
            Logger.info('[Analytics] User opted out — analytics disabled');
            this._enabled = false;
            return;
        }
        this._enabled = true;

        // Funnel-fix: unify distinct_id to `instanceId` so client-side events
        // (trial_started, etc.) merge with server-side webhook events
        // (subscription_activated) which already key on instanceId. Without this
        // the trial→paid funnel reports 0% because the same user appears as two
        // separate distinct_ids in PostHog.
        const clientId = DiagnosticsStore.getClientId();
        const instanceId = Store.state?.settings?.instanceId || null;
        const tier = Store.getTierLabel();
        const plan = Store.state?.settings?.license?.plan || null;
        const tradingMode = Store.state?.settings?.tradingMode || 'paper';

        const canonicalId = instanceId || clientId;
        analytics.init(canonicalId, {
            platform,
            tier,
            plan,
            trading_mode: tradingMode,
            client_id: clientId,
            instance_id: instanceId,
        });

        // Super-properties: stamp instance_id + client_id on EVERY event so
        // post-hoc joins across the funnel (client + webhook) remain possible.
        try {
            analytics.register?.({
                instance_id: instanceId,
                client_id: clientId,
            });
        } catch (_) { /* register is best-effort */ }

        // One-shot alias: tell PostHog that the historical clientId-based events
        // belong to the same user as the new instanceId. PostHog merges histories.
        // Gated by Store flag to ensure we fire $anon_distinct_id exactly once.
        try {
            if (instanceId && instanceId !== clientId && !Store.state.settings._distinctIdAliasFired) {
                analytics.identify(instanceId, {
                    $anon_distinct_id: clientId,
                    client_id: clientId,
                    instance_id: instanceId,
                    tier,
                    plan,
                });
                Store.state.settings._distinctIdAliasFired = true;
                Store.save();
                Logger.info(`[Analytics] One-shot alias fired: ${clientId.slice(0, 8)}… → ${instanceId.slice(0, 12)}…`);
            }
        } catch (e) {
            console.warn('[Analytics] alias-on-init failed:', e?.message);
        }

        // is_internal: stamp founder/QA installs so PostHog can exclude them via
        // the project test-account filter (is_internal=true) instead of a
        // hand-maintained distinct_id list. Set once per founder/QA machine via
        // a chrome.storage toggle (settings._isInternal) or the ?internal=1
        // first-run param handled on the welcome page. The founder UUIDs are
        // distinct_ids (not instanceIds), so we gate on the toggle, not an
        // instanceId allowlist.
        try {
            if (Store.state?.settings?._isInternal === true) {
                analytics.identify(canonicalId, { is_internal: true });   // person property
                analytics.register?.({ is_internal: true });              // stamp on every event
            }
        } catch (_) { /* is_internal stamping is best-effort */ }

        Logger.info(`[Analytics] Initialized (distinct_id=${canonicalId.slice(0, 12)}…, instance=${instanceId ? 'yes' : 'no(fallback-to-clientId)'}, tier=${tier}, platform=${platform})`);

        // Track user_created + extension_installed once ever (install = user creation in ZERO)
        if (!Store.state.settings._analyticsInstallTracked) {
            const version = typeof chrome !== 'undefined' ? chrome.runtime?.getManifest?.()?.version : 'unknown';
            const browser = navigator.userAgent?.includes('Chrome') ? 'chrome' : 'other';
            analytics.track(EVENTS.USER_CREATED, {
                source: 'install',
                version,
                platform,
                browser,
            });
            const attr = Store.state?.settings?._installAttribution || {};
            const installProps = {
                version,
                platform,
                browser,
                is_internal: Store.state?.settings?._isInternal === true,
                utm_source: attr.utm_source ?? null,
                utm_medium: attr.utm_medium ?? null,
                utm_campaign: attr.utm_campaign ?? null,
                referral_code: attr.referral_code ?? null,
            };
            analytics.track(EVENTS.EXTENSION_INSTALLED, installProps);
            // Persist acquisition source on the person so the whole funnel can be
            // sliced by channel even though the website handoff may race the
            // install event (set_once: first non-null wins).
            try {
                if (attr.utm_source || attr.referral_code) {
                    analytics.identify(canonicalId, {
                        initial_utm_source: attr.utm_source ?? undefined,
                        initial_utm_medium: attr.utm_medium ?? undefined,
                        initial_utm_campaign: attr.utm_campaign ?? undefined,
                        initial_referral_code: attr.referral_code ?? undefined,
                    });
                }
            } catch (_) { /* best-effort */ }
            Store.state.settings._analyticsInstallTracked = true;
            Store.save();
        }

        // Phase 40 D-01..D-04: fire SESSION_STARTED at most once per UTC day per install.
        // Replaces the broken sessionAge<60000 gate which silently dropped day-N+3 returns.
        const today = new Date().toISOString().slice(0, 10);
        const extVersion = chrome.runtime?.getManifest?.()?.version || 'unknown';
        if (Store.state.settings._sessionStartedTrackedDay !== today) {
            const session = Store.getActiveSession?.() || Store.state?.session;
            analytics.track(EVENTS.SESSION_STARTED, {
                session_type: tradingMode,
                starting_balance: session?.balance || Store.state?.settings?.startSol || 10,
                platform,
                extension_version: extVersion,
            });
            Store.state.settings._sessionStartedTrackedDay = today;
            Store.save();  // fire-and-forget — DO NOT await (matches install-tracked pattern above)
        }

        // Wire hooks (only once — monkey-patches must not double-wrap)
        if (!this._hooksWired) {
            this._hooksWired = true;
            this._hookLicense();
            this._hookNewSession();
            this._hookTrades();
            this._hookDashboard();
            this._hookSessionReplay();
            this._hookBehavioralAlerts();
            this._hookTrustScoreView();
            this._hookPaywall();
            this._hookOnboarding();
            this._hookTrial();
        }
        this._hookPageUnload();
    },

    // ──────────────────────────────────────────────────
    // License / Plan Upgrade hooks
    // ──────────────────────────────────────────────────
    _hookLicense() {
        try {
            // We import License lazily to avoid circular deps
            import('./license.js').then(({ License }) => {
                const origActivate = License.activate.bind(License);
                License.activate = async function (key) {
                    const prevTier = Store.getTierLabel();
                    const result = await origActivate(key);
                    if (result.ok) {
                        const newTier = Store.getTierLabel();
                        const newPlan = Store.state?.settings?.license?.plan || null;
                        analytics.track(EVENTS.PLAN_UPGRADED, {
                            from_plan: prevTier,
                            to_plan: newTier,
                            plan: newPlan,
                        });
                        analytics.track(EVENTS.ELITE_ACTIVATED, {
                            plan: newPlan,
                            from_tier: prevTier,
                            method: 'license',
                        });
                        // Re-identify with new plan info
                        analytics.identify(analytics._distinctId, {
                            tier: newTier,
                            plan: newPlan,
                        });
                    }
                    return result;
                };

                const origDeactivate = License.deactivate.bind(License);
                License.deactivate = async function () {
                    const prevPlan = Store.state?.settings?.license?.plan || null;
                    await origDeactivate();
                    analytics.track(EVENTS.PLAN_CANCELLED, {
                        plan: prevPlan,
                    });
                    analytics.identify(analytics._distinctId, {
                        tier: 'free',
                        plan: null,
                    });
                };
            }).catch(() => { /* License module not available */ });
        } catch (_) { /* non-critical */ }
    },

    // ──────────────────────────────────────────────────
    // New Session (reset) hook
    // ──────────────────────────────────────────────────
    _hookNewSession() {
        const origStartNewSession = Store.startNewSession.bind(Store);
        Store.startNewSession = async function (options = {}) {
            // Track session_ended for the outgoing session
            const isShadow = options.shadow !== undefined ? options.shadow : Store.isRealTradingMode?.();
            const currentSession = isShadow ? Store.state.shadowSession : Store.state.session;
            if (currentSession?.startTime && currentSession?.trades?.length > 0) {
                const durationMin = Math.floor((Date.now() - currentSession.startTime) / 60000);
                analytics.track(EVENTS.SESSION_ENDED, {
                    session_type: isShadow ? 'shadow' : 'paper',
                    duration_min: durationMin,
                    trades_count: currentSession.trades.length,
                    pnl: currentSession.realized || 0,
                });

                // Phase 9: capture snapshot BEFORE state reset
                try {
                    const closingSession = Store.getActiveSession();
                    const closingTrades = Store.isShadowMode() ? Store.state.shadowTrades : Store.state.trades;
                    const closingBehavior = Store.getActiveBehavior();
                    const closingMode = Store.isShadowMode() ? 'shadow' : 'paper';
                    if (closingSession && closingSession.id) {
                        await SessionCloseUploader.captureSessionSnapshot(closingSession, closingTrades, closingBehavior, closingMode);
                    }
                } catch (e) {
                    console.warn('[Analytics] SessionCloseUploader capture failed:', e);
                }

                // Log full SESSION_SUMMARY to diagnostics pipeline (dashboard/marketing)
                try {
                    const behaviorKey = isShadow ? 'shadowBehavior' : 'behavior';
                    const tradesKey = isShadow ? 'shadowTrades' : 'trades';
                    const mode = isShadow ? 'shadow' : 'paper';
                    const summary = buildSessionSummary(
                        currentSession,
                        Store.state[behaviorKey],
                        Store.state[tradesKey],
                        mode,
                    );
                    DiagnosticsStore.logEvent(EventType.SESSION_SUMMARY, summary, {
                        sessionId: currentSession.id,
                    });

                    // Flush to D1 via /analytics/behavioral (fire-and-forget)
                    try {
                        const clientId = DiagnosticsStore.getClientId?.() || Store.state?.settings?.instanceId || '';
                        chrome.runtime.sendMessage({
                            type: 'BEHAVIORAL_FLUSH',
                            events: [{
                                type: 'SESSION_SUMMARY',
                                clientId,
                                ts: Date.now(),
                                payload: summary,
                            }],
                        }, () => { if (chrome.runtime.lastError) { /* silent */ } });
                    } catch (_) { /* non-critical — D1 sync is best-effort */ }
                } catch (e) {
                    console.warn('[Analytics] SESSION_SUMMARY logging failed:', e);
                }
            }

            const result = await origStartNewSession(options);

            // Track session_started for the new session
            analytics.track(EVENTS.SESSION_STARTED, {
                session_type: isShadow ? 'shadow' : 'paper',
                starting_balance: result?.balance || Store.state?.settings?.startSol || 10,
            });

            return result;
        };
    },

    // ──────────────────────────────────────────────────
    // Aha Moment helper — fires an event exactly once per user lifetime
    // ──────────────────────────────────────────────────
    _trackAhaOnce(flagName, eventName, properties = {}) {
        try {
            const s = Store.state?.settings;
            if (!s || s[flagName]) return;
            // If analytics not ready yet, retry once after 3s — covers early renders
            // (e.g. trust score renders before init() completes on page load)
            if (!analytics._initialized) {
                setTimeout(() => this._trackAhaOnce(flagName, eventName, properties), 3000);
                return;
            }
            const firstBootAt = s._firstBootAt || Date.now();
            const time_to_aha_sec = Math.floor((Date.now() - firstBootAt) / 1000);
            analytics.track(eventName, { ...properties, time_to_aha_sec });
            s[flagName] = true;
            Store.save();
            console.log('[Analytics] Aha event fired:', eventName);
        } catch (e) {
            console.warn('[Analytics] _trackAhaOnce failed:', e?.message);
        }
    },

    // Phase 40 D-07 dual-emit cutoff: 30 days after expected deploy date 2026-05-20.
    // FOLLOWUP 2026-06-19: drop legacy aha_paper_trade dual-emit; remove this branch + AHA_PAPER_TRADE EVENT constant.
    _AHA_DUAL_EMIT_CUTOFF: '2026-06-19',

    // Phase 40 D-05..D-09: cross-mode AHA helper. Fires aha_first_trade exactly
    // once per install on the first paper OR shadow trade (whichever wins). For
    // paper-mode firings before _AHA_DUAL_EMIT_CUTOFF, also co-emits the legacy
    // aha_paper_trade so the v1.6 baseline series stays continuous for 30 days.
    _trackAhaFirstTrade(mode, tradeSide) {
        try {
            const s = Store.state?.settings;
            if (!s || s._ahaFired) return;
            if (!analytics._initialized) {
                setTimeout(() => this._trackAhaFirstTrade(mode, tradeSide), 3000);
                return;
            }
            const firstBootAt = s._firstBootAt || Date.now();
            const time_to_aha_sec = Math.floor((Date.now() - firstBootAt) / 1000);
            const props = { mode, trade_side: tradeSide, time_to_aha_sec };
            analytics.track(EVENTS.AHA_FIRST_TRADE, props);
            // Dual-emit window — only for paper mode (preserves v1.6 aha_paper_trade series)
            const today = new Date().toISOString().slice(0, 10);
            if (mode === 'paper' && today <= this._AHA_DUAL_EMIT_CUTOFF) {
                analytics.track(EVENTS.AHA_PAPER_TRADE, props);
            }
            s._ahaFired = true;
            Store.save();
            console.log('[Analytics] aha_first_trade fired:', mode, tradeSide);
        } catch (e) {
            console.warn('[Analytics] _trackAhaFirstTrade failed:', e?.message);
        }
    },

    // ──────────────────────────────────────────────────
    // Trade execution hooks (paper trades + coaching intercepts)
    // ──────────────────────────────────────────────────
    _hookTrades() {
        const self = AnalyticsIntegration;
        try {
            import('./ui/buy-hud.js').then(({ BuyHud }) => {
                const origExecuteTrade = BuyHud.executeTrade.bind(BuyHud);
                BuyHud.executeTrade = async function (root) {
                    const tab = BuyHud.buyHudTab || 'buy';
                    const field = root?.querySelector?.('input[data-k="field"]');
                    const val = parseFloat(field?.value || '0');

                    // CR-02 fix: snapshot trades count BEFORE the underlying call so
                    // we can detect whether the trade actually landed in Store.
                    const beforeCount = Object.keys(Store.state?.trades || {}).length;

                    const result = await origExecuteTrade(root);

                    const afterCount = Object.keys(Store.state?.trades || {}).length;
                    const tradeAdded = afterCount > beforeCount;

                    // CR-02 fix: only fire AHA + TRADE_EXECUTED_PAPER when the trade was
                    // actually recorded (Store.state.trades count grew). Failed first
                    // trades must NOT latch _ahaFired. See 40-REVIEW.md CR-02.
                    if (val > 0 && tradeAdded) {
                        const { TokenDetector } = await import('./core/token-detector.js').catch(() => ({ TokenDetector: null }));
                        const tokenInfo = TokenDetector?.getCurrentToken?.();
                        analytics.track(EVENTS.TRADE_EXECUTED_PAPER, {
                            token: tokenInfo?.symbol || tokenInfo?.mint?.slice(0, 8) || 'unknown',
                            size: val,
                            direction: tab === 'buy' ? 'BUY' : 'SELL',
                        });
                        // Phase 40 D-05..D-09: cross-mode AHA via _trackAhaFirstTrade
                        // (legacy aha_paper_trade still co-emits inside the helper during dual-emit window)
                        self._trackAhaFirstTrade('paper', tab === 'buy' ? 'buy' : 'sell');
                    }

                    return result;
                };
            }).catch(() => { /* BuyHud not available */ });

            // Hook coaching evaluator for trade_intercepted
            import('./core/coaching-evaluator.js').then(({ CoachingEvaluator }) => {
                const origEvaluate = CoachingEvaluator.evaluate.bind(CoachingEvaluator);
                CoachingEvaluator.evaluate = function (context, state) {
                    const result = origEvaluate(context, state);
                    if (result) {
                        // A coaching intervention was triggered = trade intercepted
                        analytics.track(EVENTS.TRADE_INTERCEPTED, {
                            token: context?.mint?.slice(0, 8) || 'unknown',
                            trigger: result.triggerId || 'unknown',
                            side: context?.side || 'unknown',
                        });
                    }
                    return result;
                };
            }).catch(() => { /* CoachingEvaluator not available */ });

            // Hook shadow trade ingestion
            import('./core/shadow-trade-ingestion.js').then(({ ShadowTradeIngestion }) => {
                if (ShadowTradeIngestion._origHandleDetectedTrade) return; // Already hooked
                const origHandle = ShadowTradeIngestion.handleDetectedTrade?.bind(ShadowTradeIngestion);
                if (!origHandle) return;

                ShadowTradeIngestion._origHandleDetectedTrade = origHandle;
                ShadowTradeIngestion.handleDetectedTrade = async function (...args) {
                    const result = await origHandle(...args);
                    const swap = args[0];
                    // CR-02 fix: origHandle returns null on dedup/reject. Skip AHA + emit
                    // when null so failed/dedup'd shadow trades don't latch _ahaFired.
                    if (result && swap) {
                        analytics.track(EVENTS.TRADE_EXECUTED_PAPER, {
                            token: swap.tokenSymbol || swap.mint?.slice(0, 8) || 'unknown',
                            size: swap.solAmount || 0,
                            direction: swap.side || 'unknown',
                            mode: 'shadow',
                        });
                        // Phase 40 D-05..D-09: cross-mode AHA via _trackAhaFirstTrade
                        self._trackAhaFirstTrade('shadow', (swap.side || '').toLowerCase());
                    }
                    return result;
                };
            }).catch(() => { /* ShadowTradeIngestion not available */ });
        } catch (_) { /* non-critical */ }
    },

    // ──────────────────────────────────────────────────
    // Behavioral alert hook — wraps Analytics.addAlert
    // ──────────────────────────────────────────────────
    _hookBehavioralAlerts() {
        try {
            import('./core/analytics.js').then((mod) => {
                const Analytics = mod.Analytics || mod.default;
                if (!Analytics?.addAlert || Analytics._analyticsPatched) return;
                Analytics._analyticsPatched = true;
                const orig = Analytics.addAlert.bind(Analytics);
                const self = AnalyticsIntegration;
                Analytics.addAlert = function (state, type, message) {
                    const result = orig(state, type, message);
                    try {
                        const session = Store.getActiveSession?.() || Store.state?.session;
                        const tradesBefore = session?.trades?.length || 0;
                        const sessionType = Store.isShadowMode?.() ? 'shadow' : 'paper';
                        self._trackAhaOnce('_ahaBehavioralAlertSent', EVENTS.AHA_BEHAVIORAL_ALERT, {
                            alert_type: type,
                            session_type: sessionType,
                            trades_before_alert: tradesBefore,
                        });
                    } catch (_) {}
                    return result;
                };
            }).catch(() => {});
        } catch (_) {}
    },

    // ──────────────────────────────────────────────────
    // Trust score view tracking — called directly by MarketContextRenderer
    // ──────────────────────────────────────────────────
    trackTrustScoreView(score, mint, platform) {
        if (typeof score !== 'number' || score == null) return;
        this._trackAhaOnce('_ahaTrustScoreSent', EVENTS.AHA_TRUST_SCORE, {
            score,
            mint: mint?.slice(0, 8) || 'unknown',
            platform: platform || 'unknown',
        });
    },

    /**
     * Per-view trust score telemetry. Fires every render, debounced 30s per mint
     * so a single token doesn't flood the stream. Captures the actual production
     * score distribution so formula changes (v1→v2→v3) are measurable — distinct
     * from the once-per-lifetime AHA_TRUST_SCORE.
     *
     * @param {object} scoring - result object from NarrativeTrust._calculateScore
     * @param {string} mint - token mint
     * @param {string} platform - 'axiom' | 'padre' | 'photon' | etc.
     */
    _trustScoreRenderedDebounce: new Map(), // mint → last-emit timestamp
    _TRUST_SCORE_DEBOUNCE_MS: 30000, // 30s per (mint, instance)
    trackTrustScoreRendered(scoring, mint, platform) {
        try {
            if (!scoring || typeof scoring.score !== 'number') return;
            const now = Date.now();
            const last = this._trustScoreRenderedDebounce.get(mint) || 0;
            if (now - last < this._TRUST_SCORE_DEBOUNCE_MS) return;
            this._trustScoreRenderedDebounce.set(mint, now);
            // Bound the debounce map size — drop oldest if it grows past 500 mints.
            if (this._trustScoreRenderedDebounce.size > 500) {
                const oldestKey = this._trustScoreRenderedDebounce.keys().next().value;
                this._trustScoreRenderedDebounce.delete(oldestKey);
            }
            analytics.track(EVENTS.TRUST_SCORE_RENDERED, {
                score: scoring.score,
                mint: mint?.slice(0, 8) || 'unknown',
                platform: platform || 'unknown',
                band: scoring.band ?? null,
                confidence: scoring.confidence ?? null,
                tier0_reason: scoring.tier0Reason ?? null,
                formula_version: scoring.formulaVersion ?? null,
                multiplier: scoring.multiplier ?? null,
                coverage: scoring.coverage ?? null,
            });
        } catch (e) {
            console.warn('[Analytics] trackTrustScoreRendered failed:', e?.message);
        }
    },

    _hookTrustScoreView() {
        // Renderer calls AnalyticsIntegration.trackTrustScoreView() directly
    },

    // ──────────────────────────────────────────────────
    // Dashboard / Stats / Elite features
    // ──────────────────────────────────────────────────
    _hookDashboard() {
        try {
            import('./ui/dashboard.js').then(({ Dashboard }) => {
                const origOpen = Dashboard.open.bind(Dashboard);
                Dashboard.open = function () {
                    analytics.track(EVENTS.STATS_VIEWED, {
                        stats_type: 'dashboard',
                    });
                    return origOpen();
                };
            }).catch(() => {});

            import('./ui/session-replay.js').then(({ SessionReplay }) => {
                const origOpen = SessionReplay.open.bind(SessionReplay);
                SessionReplay.open = function (sessionId) {
                    analytics.track(EVENTS.REPLAY_USED, {
                        has_session_id: !!sessionId,
                    });
                    return origOpen(sessionId);
                };
            }).catch(() => {});
        } catch (_) { /* non-critical */ }
    },

    // ──────────────────────────────────────────────────
    // Session Replay (Elite feature) hook
    // ──────────────────────────────────────────────────
    _hookSessionReplay() {
        // Already handled in _hookDashboard above
    },

    // ──────────────────────────────────────────────────
    // HUD opened tracking
    // ──────────────────────────────────────────────────
    trackHudOpened(trigger = 'manual', page = '') {
        analytics.track(EVENTS.HUD_OPENED, { trigger, page });
    },

    // ──────────────────────────────────────────────────
    // Edge report viewed
    // ──────────────────────────────────────────────────
    trackEdgeReportViewed(reportType = '') {
        analytics.track(EVENTS.EDGE_REPORT_VIEWED, { report_type: reportType });
    },

    // ──────────────────────────────────────────────────
    // Advanced stats viewed (Elite)
    // ──────────────────────────────────────────────────
    trackAdvancedStatsViewed(section = '') {
        analytics.track(EVENTS.ADVANCED_STATS_VIEWED, { section });
    },

    // ──────────────────────────────────────────────────
    // Professor detailed viewed (Elite)
    // ──────────────────────────────────────────────────
    trackProfessorDetailedViewed(token = '', analysisType = '') {
        analytics.track(EVENTS.PROFESSOR_DETAILED_VIEWED, { token, analysis_type: analysisType });
    },

    // ──────────────────────────────────────────────────
    // Paywall impression hook — wraps Paywall.showUpgradeModal and showTrialExpiredModal
    // ──────────────────────────────────────────────────
    _hookPaywall() {
        try {
            import('./ui/paywall.js').then(({ Paywall }) => {
                if (Paywall._analyticsPatched) return;
                Paywall._analyticsPatched = true;

                const origShow = Paywall.showUpgradeModal.bind(Paywall);
                Paywall.showUpgradeModal = function (lockedFeature) {
                    try {
                        const tier = Store.getTierLabel();
                        const trial_active = Store.isTrialActive?.() || false;
                        maybeFirePaywallImpression({
                            locked_feature: lockedFeature || 'generic',
                            trigger: 'showUpgradeModal',
                            tier,
                            trial_active,
                        });
                    } catch (_) {}
                    return origShow(lockedFeature);
                };

                const origTrialExpired = Paywall.showTrialExpiredModal.bind(Paywall);
                Paywall.showTrialExpiredModal = function () {
                    try {
                        const tier = Store.getTierLabel();
                        maybeFirePaywallImpression({
                            locked_feature: 'trial_expired',
                            trigger: 'showTrialExpiredModal',
                            tier,
                            trial_active: false,
                        });
                    } catch (_) {}
                    return origTrialExpired();
                };
            }).catch(() => { /* Paywall not available */ });
        } catch (_) { /* non-critical */ }
    },

    // ──────────────────────────────────────────────────
    // Onboarding step hook — wraps OnboardingController.advanceStep, previousStep, complete, skip
    // Extended (ONBD-03): also wraps renderCurrentStep for step_viewed, fires step_completed,
    // onboarding_completed, and wires onAbandoned hook. Legacy ONBOARDING_STEP preserved.
    // ──────────────────────────────────────────────────
    _hookOnboarding() {
        try {
            Promise.all([
                import('./core/onboarding-controller.js'),
                import('./ui/onboarding-view.js'),
            ]).then(([{ OnboardingController }, { OnboardingView }]) => {
                if (OnboardingController._analyticsPatched) return;
                OnboardingController._analyticsPatched = true;

                // ── Legacy emit helper (ONBOARDING_STEP — Phase 1 dashboard must not regress) ──
                const _emitLegacyStep = (action) => {
                    try {
                        const o = Store.state?.settings?.onboarding;
                        const path = o?.path || 'unknown';
                        const step_index = o?.step ?? -1;
                        const currentStep = OnboardingController.getCurrentStep?.();
                        const step_id = currentStep?.id || `step_${step_index}`;
                        analytics.track(EVENTS.ONBOARDING_STEP, { path, step_index, step_id, action });
                    } catch (_) {}
                };

                // ── Helper: collect current step identity for events ──
                const _getStepMeta = () => {
                    try {
                        const o = Store.state?.settings?.onboarding;
                        const step_index = o?.step ?? -1;
                        const currentStep = OnboardingController.getCurrentStep?.();
                        const step_name = currentStep?.id || `step_${step_index}`;
                        const path = o?.path || 'unknown';
                        const tier = Store.getTierLabel();
                        const platform = analytics._userProperties?.platform || 'Unknown';
                        return { step_index, step_name, path, tier, platform };
                    } catch (_) {
                        return { step_index: -1, step_name: 'unknown', path: 'unknown', tier: 'free', platform: 'Unknown' };
                    }
                };

                // ── Wrap renderCurrentStep — fire step_viewed AFTER render so wasPreviewShown() is accurate ──
                const origRender = OnboardingView.renderCurrentStep.bind(OnboardingView);
                OnboardingView.renderCurrentStep = function () {
                    const result = origRender();
                    try {
                        const meta = _getStepMeta();
                        const elite_preview_shown = OnboardingView.wasPreviewShown();
                        analytics.track(EVENTS.ONBOARDING_STEP_VIEWED, {
                            ...meta,
                            elite_preview_shown,
                            time_on_step_ms: 0,
                        });
                    } catch (_) {}
                    return result;
                };

                // ── advanceStep — capture state BEFORE calling orig (state changes after) ──
                const origAdvance = OnboardingController.advanceStep.bind(OnboardingController);
                OnboardingController.advanceStep = async function () {
                    _emitLegacyStep('advance');
                    try {
                        const meta = _getStepMeta();
                        const elite_preview_shown = OnboardingView.wasPreviewShown();
                        const time_on_step_ms = OnboardingView.getTimeOnCurrentStepMs?.() ?? 0;
                        analytics.track(EVENTS.ONBOARDING_STEP_COMPLETED, {
                            ...meta,
                            elite_preview_shown,
                            time_on_step_ms,
                        });
                    } catch (_) {}
                    return origAdvance();
                };

                // ── previousStep (back navigation — legacy only) ──
                const origPrevious = OnboardingController.previousStep.bind(OnboardingController);
                OnboardingController.previousStep = async function () {
                    _emitLegacyStep('back');
                    return origPrevious();
                };

                // ── complete — fire step_completed for final step + onboarding_completed ──
                const origComplete = OnboardingController.complete.bind(OnboardingController);
                OnboardingController.complete = async function () {
                    _emitLegacyStep('complete');
                    try {
                        const meta = _getStepMeta();
                        const elite_preview_shown = OnboardingView.wasPreviewShown();
                        const time_on_step_ms = OnboardingView.getTimeOnCurrentStepMs?.() ?? 0;
                        const total_steps = OnboardingController.getTotalSteps?.() ?? 0;
                        // Fire step_completed for the final step
                        analytics.track(EVENTS.ONBOARDING_STEP_COMPLETED, {
                            ...meta,
                            elite_preview_shown,
                            time_on_step_ms,
                        });
                        // Fire onboarding_completed
                        analytics.track(EVENTS.ONBOARDING_COMPLETED, {
                            total_steps,
                            platform: meta.platform,
                            tier: meta.tier,
                            path: meta.path,
                        });
                    } catch (_) {}
                    return origComplete();
                };

                // ── skip (legacy only) ──
                const origSkip = OnboardingController.skip.bind(OnboardingController);
                OnboardingController.skip = async function () {
                    _emitLegacyStep('skip');
                    return origSkip();
                };

                // ── onAbandoned hook — fires when navigation/teardown interrupts mid-flow ──
                OnboardingController.onAbandoned = ({ reason, stepIndex, stepId, path } = {}) => {
                    try {
                        const o = Store.state?.settings?.onboarding;
                        const last_step_index = stepIndex ?? o?.step ?? -1;
                        const last_step_name = stepId || `step_${last_step_index}`;
                        // steps_completed = number of steps fully exited (steps 0..stepIndex-1)
                        const steps_completed = last_step_index;
                        const tier = Store.getTierLabel();
                        const platform = analytics._userProperties?.platform || 'Unknown';
                        const flow_path = path || o?.path || 'unknown';
                        analytics.track(EVENTS.ONBOARDING_ABANDONED, {
                            last_step_index,
                            last_step_name,
                            steps_completed,
                            reason: reason || 'unknown',
                            path: flow_path,
                            tier,
                            platform,
                        });
                    } catch (_) {}
                };
            }).catch(() => { /* OnboardingController/OnboardingView not available */ });
        } catch (_) { /* non-critical */ }
    },

    // ──────────────────────────────────────────────────
    // Trial lifecycle hook — wraps Trial.redeem and Trial.recordSessionStart
    // ──────────────────────────────────────────────────
    _hookTrial() {
        try {
            import('./trial.js').then(({ Trial }) => {
                if (Trial._analyticsPatched) return;
                Trial._analyticsPatched = true;

                const origRedeem = Trial.redeem.bind(Trial);
                Trial.redeem = async function (code) {
                    const result = await origRedeem(code);
                    if (result?.ok === true) {
                        try {
                            const trialStatus = Store.getTrialStatus?.();
                            analytics.track(EVENTS.TRIAL_STARTED, {
                                promo_code: String(code).toUpperCase().trim(),
                                days_limit: trialStatus?.daysLimit ?? trialStatus?.daysRemaining ?? 7,
                            });
                        } catch (_) {}
                    }
                    return result;
                };

                const origRecordSession = Trial.recordSessionStart.bind(Trial);
                Trial.recordSessionStart = async function () {
                    const result = await origRecordSession();
                    if (result?.expired === true) {
                        try {
                            const trialStatus = Store.getTrialStatus?.();
                            analytics.track(EVENTS.TRIAL_EXPIRED, {
                                days_used: 7,
                            });
                        } catch (_) {}
                    }
                    return result;
                };
            }).catch(() => { /* Trial not available */ });
        } catch (_) { /* non-critical */ }
    },

    // ──────────────────────────────────────────────────
    // Page unload → flush
    // ──────────────────────────────────────────────────
    _hookPageUnload() {
        window.addEventListener('beforeunload', () => {
            analytics.flush();
        });

        // Also handle visibility change (mobile / tab switch)
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden') {
                analytics.flush();
            }
        });
    },

    // ──────────────────────────────────────────────────
    // Runtime opt-in / opt-out (called from Settings toggle)
    // ──────────────────────────────────────────────────

    /**
     * Enable or disable analytics at runtime.
     * Updates Store and either initializes or shuts down the tracker.
     * @param {boolean} enabled
     * @param {string} [platform]
     */
    async setEnabled(enabled, platform = 'Unknown') {
        Store.state.settings.analyticsConsent = enabled;
        await Store.save();

        if (enabled && !this._enabled) {
            // Re-initialize
            this._enabled = true;
            this._initialized = false; // Allow re-init
            this.init(platform);
            Logger.info('[Analytics] Opted in — analytics enabled');
        } else if (!enabled && this._enabled) {
            // Shut down and clear queued data
            this._enabled = false;
            await analytics.shutdown();
            // Clear any stored queue
            try {
                if (typeof chrome !== 'undefined' && chrome.storage?.local) {
                    chrome.storage.local.remove('zero_analytics');
                }
            } catch (_) {}
            Logger.info('[Analytics] Opted out — analytics disabled, queue cleared');
        }
    },

    /**
     * Check if analytics is currently enabled.
     * @returns {boolean}
     */
    isEnabled() {
        return this._enabled;
    },
};
