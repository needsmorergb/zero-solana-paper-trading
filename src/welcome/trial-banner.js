/**
 * ZERØ Welcome — Trial Banner (Phase 42 Plan 42-03)
 *
 * Renders a 3-state trial banner above the demo section. Reads exclusively from
 * Store.getCurrentEntitlement() so the visible state never disagrees with the
 * HUD banner (src/modules/ui/banner.js) — both consume the same single source
 * of truth, eliminating the R-1 double-chrome regression class.
 *
 * Copy uses DAYS remaining, not sessions, because the worker /promo/redeem
 * handler creates a 7-day time-based trial and ignores the legacy `sessions`
 * field in the promo JSON (Plan 42-01 §42; RESEARCH OQ-1).
 *
 * Banner states:
 *   - trial active, just redeemed (daysRemaining >= 7): welcome copy
 *   - trial active, mid-trial:                          "N day(s) remaining"
 *   - trial expired:                                    upgrade CTA
 *   - paid / preview / none:                            renders nothing
 *
 * Dismissability: non-dismissable for the first 3 welcome page views, then a
 * close (×) button appears. Existing users were pre-stamped to 3 in the
 * v10→v11 store migration so they never see the non-dismissable treatment.
 */

import { Store } from '../modules/store.js';

let _rendered = false; // module-local guard: increment view counter once per page lifetime

export function renderTrialBanner() {
    const root = document.getElementById('trial-banner-root');
    if (!root) return;

    const ent = Store.getCurrentEntitlement();

    // Suppress for paid + preview (preview keeps its own chrome elsewhere) + none
    if (ent.type === 'paid' || ent.type === 'preview' || ent.type === 'none') {
        root.innerHTML = '';
        return;
    }

    // Increment view counter exactly once per page lifetime
    if (!_rendered) {
        Store.state.settings._welcomeBannerViews =
            (Store.state.settings._welcomeBannerViews || 0) + 1;
        Store.save();
        _rendered = true;
    }

    const views = Store.state.settings._welcomeBannerViews || 0;
    const dismissable = views > 3;

    let copy = '';
    let ctaHtml = '';
    let variant = 'active';

    if (ent.type === 'trial' && !ent.expired) {
        // Phase 48 — referral-extended trials run 30 days; any daysRemaining
        // past the standard 7-day ceiling indicates the extended path.
        if (ent.daysRemaining >= 14) {
            copy = 'Welcome to Elite — 30 days on the house, courtesy of your referral. Use them on any chart below.';
        } else if (ent.daysRemaining >= 7) {
            copy = 'Welcome to Elite — 7 days on the house. Use them on any chart below.';
        } else {
            const dayWord = ent.daysRemaining === 1 ? 'day' : 'days';
            copy = `Your Elite trial is active — ${ent.daysRemaining} ${dayWord} remaining.`;
        }
    } else if (ent.type === 'trial' && ent.expired) {
        copy = 'Your Elite trial has ended. Upgrade to keep your features.';
        ctaHtml = '<button class="zero-trial-banner__cta" data-action="upgrade">Upgrade</button>';
        variant = 'expired';
    }

    const closeHtml = dismissable
        ? '<button class="zero-trial-banner__close" data-action="dismiss" aria-label="Dismiss">&times;</button>'
        : '';

    root.innerHTML = `
        <div class="zero-trial-banner zero-trial-banner--${variant}">
            <span class="zero-trial-banner__copy">${copy}</span>
            ${ctaHtml}
            ${closeHtml}
        </div>
    `;

    root.querySelector('[data-action="upgrade"]')?.addEventListener('click', () => {
        try {
            chrome.runtime.sendMessage({
                type: 'OPEN_UPGRADE_MODAL',
                source: 'welcome_trial_expired_banner',
            });
        } catch (e) {
            console.warn('[ZERØ Welcome] upgrade message failed:', e);
        }
    });

    root.querySelector('[data-action="dismiss"]')?.addEventListener('click', () => {
        root.innerHTML = '';
    });
}

// Phase 48 — AttributionBeacon dispatches `zero:trial-extended` after a
// successful referral match. Re-render so the "30 days" copy replaces the
// stale "7 days" copy in-place. Listener attached at module load; safe in
// browser contexts only (no-op under unit-test Node).
if (typeof globalThis !== 'undefined' && typeof globalThis.addEventListener === 'function') {
    try {
        globalThis.addEventListener('zero:trial-extended', () => renderTrialBanner());
    } catch (_) { /* non-fatal */ }
}
