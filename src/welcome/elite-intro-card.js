/**
 * ZERØ Welcome — "What Elite includes" intro card (Phase 42 Plan 42-03)
 *
 * Renders a 4-cell feature grid below the trial banner so first-install users
 * have explicit vocabulary for Elite features BEFORE encountering any paywall.
 * This is the activation-funnel fix for the 630fe5e8 conversion failure
 * (Handoff §20-28) — the user hit the upgrade button with no prior frame for
 * what Elite was and bounced after clicking.
 *
 * Suppressed for paid-Elite users — they don't need a sales pitch for what
 * they already have. For trial/preview/none users it always renders.
 *
 * Fires TRIAL_INTRO_VIEWED exactly once per welcome page lifetime via
 * IntersectionObserver(threshold=0.5). Module-local boolean is the cheapest
 * guard — no Store write needed (per RESEARCH R-6).
 */

import { Store } from '../modules/store.js';
import { analytics } from '../modules/analytics.js';
import { EVENTS } from '../modules/analytics-events.js';

let _viewedFired = false;

const FEATURES = [
    {
        icon: 'chart-line',
        name: 'PnL HUD',
        desc: 'See realized + unrealized PnL on every position, on every chart.',
    },
    {
        icon: 'shield-check',
        name: 'Trust scores',
        desc: 'Every token gets a safety score from on-chain DEV signals before you click buy.',
    },
    {
        icon: 'eye',
        name: 'Shadow Mode',
        desc: 'Track your real Axiom and Padre trades on-chain with full PnL analytics.',
    },
    {
        icon: 'bell-ringing',
        name: 'Behavioral alerts',
        desc: 'FOMO, tilt, and revenge-sizing warnings before they cost you.',
    },
];

function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
    }[c]));
}

export function renderEliteIntroCard() {
    const root = document.getElementById('elite-intro-root');
    if (!root) return;

    // Suppress for paid Elite (they don't need a pitch for what they already have)
    const ent = Store.getCurrentEntitlement();
    if (ent.type === 'paid') {
        root.innerHTML = '';
        return;
    }

    root.innerHTML = `
        <div class="zero-elite-intro">
            <h3 class="zero-elite-intro__title">What Elite includes</h3>
            <div class="zero-elite-intro__grid">
                ${FEATURES.map((f) => `
                    <div class="zero-elite-intro__cell">
                        <div class="zero-elite-intro__icon" data-icon="${escapeHtml(f.icon)}"></div>
                        <div class="zero-elite-intro__name">${escapeHtml(f.name)}</div>
                        <div class="zero-elite-intro__desc">${escapeHtml(f.desc)}</div>
                    </div>
                `).join('')}
            </div>
        </div>
    `;

    // IntersectionObserver: fire trial_intro_viewed exactly once per page lifetime
    const observer = new IntersectionObserver(
        (entries) => {
            for (const entry of entries) {
                if (entry.isIntersecting && !_viewedFired) {
                    _viewedFired = true;
                    try {
                        const trial = Store.getTrialStatus();
                        analytics.track(EVENTS.TRIAL_INTRO_VIEWED, {
                            tier: Store.getTierLabel(),
                            trial_active: !!trial.active,
                            days_remaining: trial.daysRemaining ?? null,
                        });
                    } catch (e) {
                        console.warn('[ZERØ Welcome] trial_intro_viewed emit failed:', e);
                    }
                    observer.disconnect();
                }
            }
        },
        { threshold: 0.5 },
    );
    observer.observe(root);
}
