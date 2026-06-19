/**
 * ZERO Tilt-Aware Trade Confirmation Overlay
 * Shows a 3-second countdown confirmation when the trader is in a tilt state.
 * Renders INSIDE the Buy HUD (not a separate modal) for maximum visibility.
 * Never blocks — user can always proceed after the countdown.
 */

import { Store } from '../store.js';
import { Analytics } from '../core/analytics.js';
import { DiagnosticsStore } from '../diagnostics-store.js';
import { EventType } from '../schemas.js';

export const TiltOverlay = {
    _active: false,
    _resolveCallback: null,

    /**
     * Check if tilt overlay should be shown before trade execution.
     * @returns {boolean} true if tilt overlay is needed
     */
    shouldShow() {
        const state = Store.state;
        if (!state) return false;
        if (!state.settings?.tiltLockEnabled) return false;
        if (!Store.isElite()) return false;  // Phase 50: derive tier from facts, not removed settings.tier

        const tiltState = Analytics.isTiltState(state);
        return tiltState.tilted;
    },

    /**
     * Show the tilt overlay inside the given container.
     * Returns a promise that resolves to { proceed: boolean }.
     * @param {HTMLElement} container - The Buy HUD body element
     * @returns {Promise<{ proceed: boolean, timeSpentMs: number }>}
     */
    show(container) {
        if (this._active) return Promise.resolve({ proceed: true, timeSpentMs: 0 });
        this._active = true;

        const tiltState = Analytics.isTiltState(Store.state);
        const showTs = Date.now();

        return new Promise((resolve) => {
            this._resolveCallback = resolve;

            const overlay = document.createElement('div');
            overlay.className = 'tilt-overlay';
            overlay.setAttribute('data-testid', 'tilt-overlay');
            overlay.setAttribute('style', `
                position: absolute;
                top: 0; left: 0; right: 0; bottom: 0;
                background: rgba(15, 18, 24, 0.92);
                display: flex;
                flex-direction: column;
                align-items: center;
                justify-content: center;
                z-index: 100;
                border-radius: 10px;
                padding: 20px;
                text-align: center;
                animation: tiltFadeIn 0.2s ease-out;
            `);

            // C2: Escape reasons to prevent XSS from any user-controlled data
            const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
            const reasonsHtml = tiltState.reasons
                .map(r => `<div style="color:#f87171;font-size:11px;margin:2px 0;">${esc(r)}</div>`)
                .join('');

            overlay.innerHTML = `
                <div style="color:#ef4444;font-weight:700;font-size:14px;margin-bottom:8px;">
                    TILT STATE DETECTED
                </div>
                <div style="margin-bottom:12px;">
                    ${reasonsHtml}
                </div>
                <div style="color:#94a3b8;font-size:12px;margin-bottom:16px;line-height:1.5;">
                    This trade has higher risk of being emotional.<br>
                    Take a moment to reconsider.
                </div>
                <div style="display:flex;gap:10px;">
                    <button class="tilt-proceed-btn" data-testid="tilt-proceed-btn" style="
                        background: rgba(239,68,68,0.15);
                        color: #f87171;
                        border: 1px solid rgba(239,68,68,0.3);
                        border-radius: 6px;
                        padding: 8px 18px;
                        font-size: 12px;
                        font-weight: 600;
                        cursor: not-allowed;
                        opacity: 0.5;
                        transition: all 0.3s;
                    " disabled>Proceed (3)</button>
                    <button class="tilt-cancel-btn" data-testid="tilt-cancel-btn" style="
                        background: rgba(20,184,166,0.15);
                        color: #14b8a6;
                        border: 1px solid rgba(20,184,166,0.3);
                        border-radius: 6px;
                        padding: 8px 18px;
                        font-size: 12px;
                        font-weight: 600;
                        cursor: pointer;
                    ">Take a Break</button>
                </div>
            `;

            // Make the container position:relative for the absolute overlay
            const prevPosition = container.style.position;
            container.style.position = 'relative';
            container.appendChild(overlay);

            const proceedBtn = overlay.querySelector('.tilt-proceed-btn');
            const cancelBtn = overlay.querySelector('.tilt-cancel-btn');

            // 3-second countdown
            let countdown = 3;
            const timer = setInterval(() => {
                countdown--;
                if (countdown > 0) {
                    proceedBtn.textContent = `Proceed (${countdown})`;
                } else {
                    clearInterval(timer);
                    proceedBtn.textContent = 'Proceed Anyway';
                    proceedBtn.disabled = false;
                    proceedBtn.style.cursor = 'pointer';
                    proceedBtn.style.opacity = '1';
                }
            }, 1000);

            const cleanup = (proceed) => {
                clearInterval(timer);
                document.removeEventListener('keydown', keyHandler);
                this._active = false;
                overlay.style.opacity = '0';
                container.style.position = prevPosition || '';
                setTimeout(() => overlay.remove(), 200);

                const timeSpentMs = Date.now() - showTs;

                // Log to diagnostics
                try {
                    DiagnosticsStore.logEvent(EventType.SAFEGUARD_TRIGGERED, {
                        type: 'tilt_overlay',
                        action: proceed ? 'proceeded' : 'cancelled',
                        timeSpentMs,
                        reasons: tiltState.reasons,
                        mode: Store.isShadowMode() ? 'shadow' : 'paper',
                    });
                } catch (_) { /* non-critical */ }

                resolve({ proceed, timeSpentMs });
            };

            proceedBtn.addEventListener('click', () => {
                if (!proceedBtn.disabled) cleanup(true);
            });
            cancelBtn.addEventListener('click', () => cleanup(false));

            // M1: Escape to cancel — cleanup() owns the removeEventListener
            const keyHandler = (e) => {
                if (e.key === 'Escape') cleanup(false);
            };
            document.addEventListener('keydown', keyHandler);
        });
    },
};
