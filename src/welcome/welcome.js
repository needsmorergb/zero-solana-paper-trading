/**
 * ZERØ Welcome Page — entry orchestrator (bundled IIFE).
 *
 * Reframe (2026-05-03): the welcome page is no longer a Trust Score scanner
 * destination. It's a launcher + functional paper-trade demo. The scanner
 * survives as a below-fold sub-view for users who arrived with a CA in
 * clipboard. See `internal planning notes`.
 *
 * Render order:
 *   1. Stats panel (returning users only — sessionHistory.length > 0)
 *   2. Functional paper-trade demo (Grammarly-pattern proof-of-product)
 *   3. Launcher (8 DEX tiles — primary: Axiom + Padre; secondary: 6 others)
 *   4. Scanner (demoted, below fold)
 */

import { Store } from '../modules/store.js';
import { Trial } from '../modules/trial.js';
import { initScanner } from './scanner.js';
import { renderStatsPanel } from './stats-panel.js';
import { renderLauncher } from './launcher.js';
import { renderDemo } from './demo.js';
import { renderTrialBanner } from './trial-banner.js';
import { renderEliteIntroCard } from './elite-intro-card.js';
import { DiagnosticsStore } from '../modules/diagnostics-store.js';
import { analytics } from '../modules/analytics.js';
import { AnalyticsIntegration } from '../modules/analytics-integration.js';
import { EVENTS } from '../modules/analytics-events.js';

(async function init() {
    "use strict";
    console.log('[ZERØ Welcome] boot');
    // Clear toolbar badge — user has opened a ZERØ surface, so the urgency
    // signal (trial <24h or preview ≥8 trades) has been seen. Fire-and-forget;
    // background.js re-evaluates on the next LIVE_SYNC_ALARM tick.
    try { chrome.runtime.sendMessage({ type: 'EXTENSION_OPENED' }); } catch (_) {}
    try {
        await Store.load();
    } catch (e) {
        console.error('[ZERØ Welcome] Store.load failed:', e);
    }
    try {
        await DiagnosticsStore.load();
    } catch (e) {
        console.error('[ZERØ Welcome] DiagnosticsStore.load failed:', e);
    }

    // is_internal: founder/QA can flag this install by opening the welcome page
    // with ?internal=1 once. Persists to settings so analytics (below) and the
    // PostHog test-account filter exclude this machine. Set BEFORE analytics
    // init so the extension_installed payload + person property pick it up.
    try {
        if (new URLSearchParams(location.search).get('internal') === '1'
            && Store.state?.settings?._isInternal !== true) {
            Store.state.settings._isInternal = true;
            await Store.save();
            console.log('[ZERØ Welcome] is_internal flag set for this install');
        }
    } catch (_) { /* non-critical */ }

    // Phase 40 CR-01 fix: initialize analytics on the welcome page so FUNL-04
    // scanner/launcher events (scanner_lookup_performed, scanner_token_clicked,
    // scanner_to_dex_handoff) reach PostHog instead of being dropped by the
    // _initialized=false guard in analytics.track().
    try {
        const clientId = DiagnosticsStore.getClientId();
        // Identity fix: init on instanceId-first (fall back to clientId) so the
        // welcome-surface events (welcome_viewed, trial_auto_started,
        // trial_intro_viewed) key on the SAME instanceId person as the payment
        // webhooks (subscription_activated). Previously this init'd on clientId,
        // so any event firing before AnalyticsIntegration.init re-pointed the
        // distinct_id landed on the clientId person and split the trial→paid
        // funnel. AnalyticsIntegration.init('welcome') below still re-inits +
        // fires the one-shot alias (clientId → instanceId) to merge histories.
        const instanceId = Store.state?.settings?.instanceId || null;
        // D3 (Phase 50): derive tier from facts via Store.isElite() instead of
        // reading the cached state.settings.tier field.
        const tier = Store.isElite() ? 'elite' : 'free';
        analytics.init(instanceId || clientId, {
            platform: 'welcome',
            tier,
            client_id: clientId,
            instance_id: instanceId,
        });
        // AnalyticsIntegration.init also registers _hookPageUnload, which
        // adds a beforeunload flush — closes WR-05 tile-click queue-loss.
        AnalyticsIntegration.init('welcome');

        // welcome_viewed — install → welcome funnel-stage event. Surfaced as 0
        // in the 2026-05-27 baseline snapshot because no code was firing it.
        // Fires once per welcome-tab open; first-install gets `is_first_install: true`.
        try {
            const settings = Store.state?.settings || {};
            const installedAt = settings.installedAt || 0;
            const installAgeDays = installedAt > 0
                ? Math.floor((Date.now() - installedAt) / (24 * 3600_000))
                : null;
            const isFirstInstall = !settings._welcomeViewedFired;
            analytics.track(EVENTS.WELCOME_VIEWED, {
                platform: 'welcome',
                tier,
                is_first_install: isFirstInstall,
                install_age_days: installAgeDays,
            });
            if (isFirstInstall) {
                settings._welcomeViewedFired = true;
                try { await Store.save(); } catch (_) { /* non-critical */ }
            }
        } catch (e) {
            console.warn('[ZERØ Welcome] welcome_viewed emit failed:', e?.message);
        }
    } catch (e) {
        console.warn('[ZERØ Welcome] analytics init failed:', e);
    }

    // Phase 42 Plan 42-02: silently auto-redeem the reserved AUTOTRIAL_WELCOME
    // promo on first welcome view. Guarded by Store.state.settings._trialAutoOffered
    // so it fires at most once per install. Paid Whop users are skipped
    // (isPaidElite() guard inside autoRedeemWelcome). The await blocks first paint
    // by one worker round-trip so the trial banner (Plan 42-03) sees the post-redeem
    // state on initial render — measure timing post-deploy; convert to fire-and-forget
    // if p90 first-paint regresses >300ms (per 42-02 R-new).
    try {
        const result = await Trial.autoRedeemWelcome();
        if (result.ok) {
            analytics.track(EVENTS.TRIAL_AUTO_STARTED, {
                promo_code: 'AUTOTRIAL_WELCOME',
                days_granted: 7,
                source: result.source || 'welcome_first_view',
                platform: 'welcome',
            });
            // Phase 50 D4: non-blocking confirmation toast (one-time only).
            try { renderTrialAutoStartToast(); } catch (e) { console.warn('[ZERØ Welcome] toast render failed:', e?.message); }
        }
    } catch (e) {
        console.warn('[ZERØ Welcome] auto-trial failed:', e);
    }

    if (Store.getActiveSessionHistory().length > 0) {
        renderStatsPanel();
    }

    // Phase 42 Plan 42-03: trial banner + Elite intro card render BEFORE the
    // demo so users land on Elite context before touching the fake-token
    // paper-trade demo. Both consume Store.getCurrentEntitlement() so they
    // never disagree with the HUD badge (src/modules/ui/banner.js).
    renderTrialBanner();
    renderEliteIntroCard();

    renderDemo();
    renderLauncher();
    initScanner();
})();

/**
 * Phase 50 D4: post-auto-redeem confirmation toast.
 *
 * Renders a non-blocking, slide-in toast confirming the Elite trial activated.
 * - Auto-dismisses after 5s.
 * - Dismissible via X button.
 * - One-time only: gated by `Store.state.settings._trialAutoStartToastShown`.
 * - Mounted in `#welcome-toast-root` (sits between the static hero and the
 *   trial-banner mount point in welcome.html), so it never blocks the banner.
 */
function renderTrialAutoStartToast() {
    if (Store.state?.settings?._trialAutoStartToastShown) return;
    const mount = document.getElementById('welcome-toast-root');
    if (!mount) return;

    // Stamp the flag immediately so refreshes / re-entries cannot re-show.
    try {
        Store.state.settings._trialAutoStartToastShown = true;
        Store.save();
    } catch (_) { /* persistence best-effort */ }

    const toast = document.createElement('div');
    toast.className = 'welcome-toast welcome-toast--trial';
    toast.setAttribute('data-testid', 'welcome-trial-toast');
    toast.setAttribute('role', 'status');
    toast.style.cssText = [
        'position:relative',
        'margin:12px auto 0',
        'max-width:560px',
        'padding:12px 40px 12px 16px',
        'background:linear-gradient(90deg, rgba(16,185,129,0.18), rgba(96,165,250,0.18))',
        'border:1px solid rgba(16,185,129,0.45)',
        'border-radius:10px',
        'color:#f8fafc',
        'font-size:14px',
        'font-weight:500',
        'box-shadow:0 8px 24px rgba(0,0,0,0.35)',
        'opacity:0',
        'transform:translateY(-8px)',
        'transition:opacity 180ms ease, transform 180ms ease',
    ].join(';');
    toast.innerHTML = '✨ Your Elite trial is live — 7 days, no card needed.';

    const close = document.createElement('button');
    close.type = 'button';
    close.setAttribute('aria-label', 'Dismiss');
    close.textContent = '×';
    close.style.cssText = [
        'position:absolute',
        'top:6px',
        'right:8px',
        'background:transparent',
        'border:0',
        'color:#94a3b8',
        'font-size:18px',
        'line-height:1',
        'cursor:pointer',
        'padding:4px 8px',
    ].join(';');
    let dismissed = false;
    const dismiss = () => {
        if (dismissed) return;
        dismissed = true;
        toast.style.opacity = '0';
        toast.style.transform = 'translateY(-8px)';
        setTimeout(() => { try { toast.remove(); } catch (_) {} }, 220);
    };
    close.addEventListener('click', dismiss);
    toast.appendChild(close);

    mount.appendChild(toast);
    // Slide-in next frame
    requestAnimationFrame(() => {
        toast.style.opacity = '1';
        toast.style.transform = 'translateY(0)';
    });
    // Auto-dismiss after 5s
    setTimeout(dismiss, 5000);
}
