/**
 * Progressive Friction Manager (BEHV-08, rewritten 2026-05 per clinical re-review)
 *
 * History: the original ladder peaked at a 10-second countdown then escalated to
 * type-to-confirm ("I want to trade"). Three independent psychology reviews
 * (Marquez/behavioral-econ, Reilly/clinical-addiction, Tanaka/cognitive-UX)
 * converged on three failures:
 *   1. 10-second countdown crosses the Brehm reactance threshold — trains
 *      users to resent and dismiss the tool, undermining the whole alert system.
 *   2. Type-to-confirm with affirmational phrasing ("I want to trade") is a
 *      known commitment-escalation pattern that *increases* follow-through —
 *      accidentally amplifies tilt rather than dampening it.
 *   3. Three different countdown durations (3s tilt overlay / 10s friction /
 *      60s self-exclusion) teach users that countdown length is arbitrary.
 *
 * New ladder — fewer levels, consistent 3s primitive matching TiltOverlay:
 * 0 — No alerts: pass-through.
 * 1 — 1 alert: confirm dialog (no countdown). Asks acknowledgement, no time tax.
 * 2+ — 2+ alerts: 3-second countdown matching TiltOverlay's primitive.
 *      Includes a "Lock me out for 30 min" escape preserved from old Level 3.
 *
 * D2: This module is invoked from buy-hud only on BUY clicks. SELL is never gated.
 */

import { Store } from '../store.js';

const FRICTION_COUNTDOWN_S = 3; // unified with TiltOverlay's primitive
const DECAY_HALF_LIFE_MS = 15 * 60 * 1000; // 15-min exponential half-life
const CLEAN_WINDOW_MS = 10 * 60 * 1000;    // 10-min no-trade window → full reset

/**
 * D5: Compute the effective alert count, accounting for decay.
 * Without decay, a user who hits 3 alerts in the first 20 minutes stays at
 * friction Level 2 for the entire 4-hour session — including on perfectly
 * disciplined trades. This trains learned helplessness (Seligman 1972):
 * punishment becomes uncoupled from current behavior and the user stops
 * trying to modify it.
 *
 * Two mechanisms:
 *   1. Full reset after a 10-minute clean window (no trades, no new alerts).
 *      Disciplined patience earns a clean slate.
 *   2. Exponential decay (15-min half-life) from the last alert timestamp.
 *      Behavior change is rewarded as it happens, not just on the round number.
 */
function effectiveAlertCount(session) {
    const raw = session?.alertsShownCount ?? 0;
    if (raw <= 0) return 0;

    const lastAlertAt = session?.lastAlertAt || 0;
    const now = Date.now();

    // Find most recent trade timestamp (paper or shadow — accessor handles it).
    let lastTradeAt = 0;
    try {
        const trades = Store.getActiveTrades?.() || {};
        for (const t of Object.values(trades)) {
            if (t?.ts && t.ts > lastTradeAt) lastTradeAt = t.ts;
        }
    } catch (_) { /* fall through to decay-only path */ }

    const lastActivityAt = Math.max(lastAlertAt, lastTradeAt);
    if (lastActivityAt > 0 && (now - lastActivityAt) >= CLEAN_WINDOW_MS) {
        // Full reset — user has earned it. Persist the reset so the counter
        // doesn't silently re-inflate after a reload. Fire-and-forget save;
        // getLevel() is sync and called from the hot path.
        session.alertsShownCount = 0;
        session.lastAlertAt = 0;
        try { Store.save?.(); } catch (_) {}
        return 0;
    }

    if (lastAlertAt <= 0) return raw;
    const elapsed = now - lastAlertAt;
    const decayed = raw * Math.pow(0.5, elapsed / DECAY_HALF_LIFE_MS);
    return decayed;
}

export const FrictionManager = {
    getLevel() {
        const session = Store.getActiveSession();
        const alertCount = effectiveAlertCount(session);
        if (alertCount >= 2) return 2;
        if (alertCount >= 1) return 1;
        return 0;
    },

    async applyFriction(container) {
        const level = this.getLevel();
        if (level === 0) return true;

        if (level === 1) return this._confirmDialog(container);
        return this._countdown(container, FRICTION_COUNTDOWN_S);
    },

    _confirmDialog(container) {
        return new Promise((resolve) => {
            const session = Store.getActiveSession();
            const alertCount = Math.max(1, Math.round(effectiveAlertCount(session)));

            const el = document.createElement('div');
            el.className = 'friction-confirm';
            el.innerHTML = `
                <div class="friction-msg">You've received ${alertCount} alert${alertCount > 1 ? 's' : ''} this session. Continue trading?</div>
                <div class="friction-btns">
                    <button class="friction-btn-primary" data-act="pause">Pause 5 min</button>
                    <button class="friction-btn-secondary" data-act="continue">Continue</button>
                </div>
            `;

            el.querySelector('[data-act="continue"]').addEventListener('click', (e) => {
                e.stopPropagation();
                el.remove();
                resolve(true);
            });

            el.querySelector('[data-act="pause"]').addEventListener('click', (e) => {
                e.stopPropagation();
                el.remove();
                try {
                    const event = new CustomEvent('zero-coaching-pause', {
                        detail: { triggerId: 'friction', pauseMs: 5 * 60 * 1000 }
                    });
                    document.dispatchEvent(event);
                } catch (_) {}
                resolve(false);
            });

            container.appendChild(el);
        });
    },

    _countdown(container, seconds) {
        return new Promise((resolve) => {
            let remaining = seconds;
            const session = Store.getActiveSession();
            const alertCount = Math.max(2, Math.round(effectiveAlertCount(session)));

            const el = document.createElement('div');
            el.className = 'friction-countdown';
            el.innerHTML = `
                <div class="friction-msg" style="margin-bottom:6px;font-size:11px;color:#94a3b8;">
                    ${alertCount} alerts this session.
                </div>
                <div class="countdown-num">${remaining}</div>
                <div class="countdown-label">Buy available in ${remaining}s</div>
                <button class="friction-btn-secondary" data-act="cancel">Cancel</button>
                <div class="friction-lock-link" style="margin-top:6px;font-size:10px;color:#94a3b8;">
                    Or: <a href="#" data-act="lockout" style="color:#ef4444;text-decoration:underline;">Lock me out for 30 min</a>
                </div>
            `;

            const numEl = el.querySelector('.countdown-num');
            const labelEl = el.querySelector('.countdown-label');

            el.querySelector('[data-act="cancel"]').addEventListener('click', (e) => {
                e.stopPropagation();
                clearInterval(timer);
                el.remove();
                resolve(false);
            });

            el.querySelector('[data-act="lockout"]').addEventListener('click', async (e) => {
                e.preventDefault();
                e.stopPropagation();
                clearInterval(timer);
                try {
                    const { SelfExclusion } = await import('./self-exclusion.js');
                    await SelfExclusion.lock();
                } catch (_) {}
                el.remove();
                resolve(false);
            });

            container.appendChild(el);

            const timer = setInterval(() => {
                remaining--;
                numEl.textContent = remaining;
                labelEl.textContent = `Buy available in ${remaining}s`;

                if (remaining <= 0) {
                    clearInterval(timer);
                    el.remove();
                    resolve(true);
                }
            }, 1000);
        });
    },
};
