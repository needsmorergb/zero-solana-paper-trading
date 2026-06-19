/**
 * Live Trade Coaching Banner
 *
 * Non-blocking UI overlay that shows coaching alerts below the
 * BUY/SELL button. Does NOT prevent trade execution.
 *
 * Voice Rules (from spec):
 * - No shaming
 * - No commands
 * - No emotional language
 * - Always reference their own data
 * - Always leave final agency with the trader
 * - Tone = senior risk manager
 */

import { Paywall } from './paywall.js';
import { OverlayManager } from './overlay.js';
import { IDS } from './ids.js';
import { Store } from '../store.js';

export const CoachingBanner = {
    activeTimeout: null,
    currentTriggerId: null,

    /**
     * Show coaching banner
     * Returns immediately - does NOT block trade
     *
     * @param {Object} evaluation - { triggerId, severity, message, confidence }
     * @param {Function} onDismiss - Called when user dismisses
     * @param {Function} onPause - Called when user clicks "Pause 5 min"
     */
    async show(evaluation, onDismiss, onPause) {
        this.hide(); // Clear any existing

        // Find container in shadow DOM — alert-slot (23-01) preferred, then buy-hud, then pnl-hud
        const root = OverlayManager.getShadowRoot();
        const buyHud = root?.getElementById(IDS.buyHud);
        const container = buyHud?.querySelector('.alert-slot') ||
                          buyHud ||
                          root?.getElementById(IDS.pnlHud);
        if (!container) {
            console.warn('[Coaching] No HUD container found in shadow DOM');
            return;
        }

        // Page-document CSS does not cross the shadow DOM boundary. Inject styles
        // into the same shadow root the banner renders into. Idempotent.
        this.injectStyles(root);

        this.currentTriggerId = evaluation.triggerId;

        // Track alerts shown for friction level (21-01).
        // D5 (2026-05): stamp lastAlertAt for FrictionManager decay calculation.
        const session = Store.getActiveSession();
        if (session) {
            session.alertsShownCount = (session.alertsShownCount ?? 0) + 1;
            session.lastAlertAt = Date.now();
        }

        // Pattern naming integration (COACH-05)
        let triggerLabel = evaluation.triggerId.toUpperCase().replace(/_/g, ' ');
        let questionPrefix = '';
        try {
            const { PatternNamer } = await import('../core/pattern-namer.js');
            triggerLabel = PatternNamer.formatAlertLabel(evaluation.triggerId);
            const question = PatternNamer.formatQuestion(evaluation.triggerId);
            if (question) questionPrefix = question + ' ';
        } catch (_) {}

        const severityLevel = evaluation.severity >= 70 ? 'critical' : evaluation.severity >= 40 ? 'warning' : 'info';

        const banner = document.createElement('div');
        banner.className = 'zero-coaching-banner';
        const isCelebrate = evaluation.variant === 'celebrate';
        banner.setAttribute('data-trigger', evaluation.triggerId);
        banner.setAttribute('data-severity', severityLevel);
        if (isCelebrate) banner.setAttribute('data-variant', 'celebrate'); // green/gold trophy chrome
        banner.setAttribute('role', isCelebrate ? 'status' : 'alert');
        banner.setAttribute('aria-live', isCelebrate ? 'polite' : 'assertive');
        banner.setAttribute('tabindex', '-1');

        // Three-level text hierarchy (UI-03): label → stat → detail
        const rawText = evaluation.message.main || '';
        const { stat, detail } = this._extractStat(rawText);
        const mainText = this._escapeHtml(questionPrefix + detail).replace(/\n/g, '<br>');
        const statHtml = stat ? `<div class="coaching-stat">${this._escapeHtml(stat)}</div>` : '';
        const footerHtml = evaluation.message.footer
            ? `<div class="coaching-footer">${this._escapeHtml(evaluation.message.footer)}</div>`
            : '';

        banner.innerHTML = `
            <div class="coaching-content">
                <div class="coaching-icon"></div>
                <div class="coaching-text">
                    <div class="coaching-label" data-severity="${severityLevel}">${this._escapeHtml(triggerLabel)}</div>
                    ${statHtml}
                    <div class="coaching-main">${mainText}</div>
                    ${footerHtml}
                </div>
                <button class="coaching-dismiss" aria-label="Dismiss coaching alert">&times;</button>
            </div>
            <div class="coaching-actions">
                <button class="coaching-pause" aria-label="Pause trading for 5 minutes">Pause 5 min</button>
            </div>
        `;

        // Event handlers
        const dismissBtn = banner.querySelector('.coaching-dismiss');
        dismissBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            // Track dismissal (BEHV-11)
            try {
                import('../core/dismissal-tracker.js').then(({ DismissalTracker }) => {
                    DismissalTracker.record(evaluation.triggerId);
                }).catch(() => {});
            } catch (_) {}
            this.hide();
            if (onDismiss) onDismiss(evaluation.triggerId);
        });

        const pauseBtn = banner.querySelector('.coaching-pause');
        pauseBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this.hide();
            if (onPause) onPause(evaluation.triggerId, 5 * 60 * 1000);
        });

        // Self-exclusion button for high-severity alerts (BEHV-13)
        if (evaluation.severity >= 80) {
            const lockBtn = document.createElement('button');
            lockBtn.className = 'coaching-lock';
            lockBtn.textContent = 'Lock me out 30 min';
            lockBtn.addEventListener('click', async (e) => {
                e.stopPropagation();
                try {
                    const { SelfExclusion } = await import('../core/self-exclusion.js');
                    await SelfExclusion.lock();
                    this.hide();
                } catch (_) {}
            });
            banner.querySelector('.coaching-actions').appendChild(lockBtn);
        }

        // Keyboard accessibility (UI-08)
        banner.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                e.stopPropagation();
                banner.querySelector('.coaching-dismiss')?.click();
            }
        });

        // Add upgrade CTA if footer exists (free tier)
        if (evaluation.message.footer) {
            const upgradeBtn = document.createElement('button');
            upgradeBtn.className = 'coaching-upgrade';
            upgradeBtn.textContent = 'Unlock Live Coaching';
            upgradeBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                Paywall.showUpgradeModal('coaching');
                this.hide();
            });
            banner.querySelector('.coaching-actions').appendChild(upgradeBtn);
        }

        // Celebration / safety CTA — one frictionless primary action (Fogg: pull ability, not motivation).
        if (evaluation.cta && evaluation.cta.kind) {
            const actions = banner.querySelector('.coaching-actions');
            const ctaBtn = document.createElement('button');
            ctaBtn.className = isCelebrate ? 'coaching-cta-win' : 'coaching-cta';
            ctaBtn.textContent = evaluation.cta.label || 'Lock it in';
            ctaBtn.addEventListener('click', async (e) => {
                e.stopPropagation();
                await this._runCta(evaluation.cta.kind);
                this.hide();
            });
            actions.insertBefore(ctaBtn, actions.firstChild); // dominant, first
            if (isCelebrate) {
                // On a win, the secondary action is an un-penalized "Keep trading" (a real one-tap),
                // NOT "Pause 5 min" — never punish the trader for a winning day.
                const pb = actions.querySelector('.coaching-pause');
                if (pb) pb.remove();
                const keep = document.createElement('button');
                keep.className = 'coaching-keep';
                keep.textContent = 'Keep trading';
                keep.addEventListener('click', (ev) => { ev.stopPropagation(); this.hide(); });
                actions.appendChild(keep);
            }
        }

        container.appendChild(banner);
        banner.focus();

        // Audio cue: rising chime for celebrations, warning tone otherwise.
        if (isCelebrate) this._playWinChime();
        else this._playAlertSound(evaluation.severity);

        // Auto-dismiss (server-configurable, default 15s)
        const displayMs = Store?.state?.settings?.remoteConfig?.behavioral?.alertDisplayMs ?? 15000;
        this.activeTimeout = setTimeout(() => {
            this.hide();
        }, displayMs);

        console.log(`[Coaching] Showed ${evaluation.triggerId} alert (severity: ${evaluation.severity})`);
    },

    /**
     * Hide coaching banner
     */
    hide() {
        if (this.activeTimeout) {
            clearTimeout(this.activeTimeout);
            this.activeTimeout = null;
        }
        this.currentTriggerId = null;

        // Remove from shadow DOM
        const root = OverlayManager.getShadowRoot();
        if (root) {
            root.querySelectorAll('.zero-coaching-banner').forEach(el => el.remove());
        }
        // Fallback: also check document in case banner was mounted outside shadow DOM
        document.querySelectorAll('.zero-coaching-banner').forEach(el => {
            el.remove();
        });
    },

    /**
     * Show alert from legacy alert format (Analytics.addAlert)
     * Converts legacy {type, message} to coaching evaluation format
     *
     * @param {string} type - Alert type (TILT, FOMO, PANIC, etc.)
     * @param {string} message - Alert message string
     * @param {string} [severity='medium'] - 'medium', 'high', or 'critical'
     */
    showAlert(type, message, severity = 'medium', opts = {}) {
        const severityMap = { medium: 70, high: 85, critical: 100 };
        const evaluation = {
            triggerId: type.toLowerCase(),
            severity: severityMap[severity] || 70,
            message: { main: message, footer: null },
            confidence: 0.5,
            variant: opts.variant || null,   // 'celebrate' → green/gold trophy chrome
            cta: opts.cta || null,            // { kind: 'bank50'|'endsession'|'closeday'|'setlimit', label }
        };
        this.show(evaluation, null, (triggerId, pauseMs) => {
            try {
                const event = new CustomEvent('zero-coaching-pause', {
                    detail: { triggerId, pauseMs }
                });
                document.dispatchEvent(event);
            } catch (_) {}
        });
    },

    /**
     * Run a celebration/safety CTA. All targets are verified-existing, safe actions:
     *  - bank50    → paper partial sell of the CURRENT in-view position (never bulk)
     *  - endsession→ self-exclusion lock (the "lock in the day / walk away" gesture)
     *  - closeday  → self-exclusion lock (loss-limit "close ZERO for today")
     *  - setlimit  → best-effort open settings so the trader can set their own stop
     */
    async _runCta(kind) {
        try {
            if (kind === 'bank50') {
                // Paper only — shadow trades are real DEX orders ZERO can't place. sell() resolves the
                // position from Market.currentMint + state.positions, so this is inherently single-position.
                if (Store.isShadowMode && Store.isShadowMode()) {
                    const { SelfExclusion } = await import('../core/self-exclusion.js');
                    await SelfExclusion.lock();
                    return;
                }
                const { Trading } = await import('../core/trading.js');
                await Trading.sell(50, 'COACH_PROTECT');
                // Mark the trader's upside commitment honored (recap can report it)
                try {
                    const { SessionContract } = await import('../core/session-contract.js');
                    SessionContract.markUpsideHonored();
                } catch (_) {}
            } else if (kind === 'endsession' || kind === 'closeday') {
                const { SelfExclusion } = await import('../core/self-exclusion.js');
                await SelfExclusion.lock();
                if (kind === 'endsession') {
                    try {
                        const { SessionContract } = await import('../core/session-contract.js');
                        SessionContract.markUpsideHonored();
                    } catch (_) {}
                }
            } else if (kind === 'setlimit') {
                try { document.dispatchEvent(new CustomEvent('zero-open-settings', { detail: { focus: 'dailyLossLimit' } })); } catch (_) {}
            }
        } catch (e) {
            console.warn('[Coaching] CTA failed:', kind, e);
        }
    },

    /**
     * Inject coaching styles into the page
     * Call once during initialization
     */
    _escapeHtml(str) {
        const el = document.createElement('span');
        el.textContent = str || '';
        return el.innerHTML;
    },

    _extractStat(text) {
        if (!text) return { stat: null, detail: text };
        const match = text.match(/[-+]?\d+\.?\d*\s*SOL|\d+%/);
        if (match) {
            const stat = match[0];
            const detail = text.replace(match[0], '').replace(/^\s*[.·—-]\s*/, '').trim();
            return { stat, detail: detail || text };
        }
        const firstSentence = text.split(/[.!?]/)[0];
        if (firstSentence && firstSentence.length < 40 && text.length > firstSentence.length + 1) {
            return { stat: firstSentence.trim(), detail: text.slice(firstSentence.length + 1).trim() };
        }
        return { stat: null, detail: text };
    },

    _playAlertSound(severity) {
        if (!Store.state?.settings?.audioAlerts) return;
        if (severity < 70) return;
        try {
            const ctx = new (window.AudioContext || window.webkitAudioContext)();
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.frequency.value = severity >= 85 ? 440 : 330;
            osc.type = 'sine';
            gain.gain.value = 0.15;
            osc.start();
            gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.08);
            osc.stop(ctx.currentTime + 0.1);
        } catch (_) {}
    },

    // Rising major-third chime for celebrations (C5 -> G5) — the opposite of the warning blip.
    _playWinChime() {
        if (!Store.state?.settings?.audioAlerts) return;
        try {
            const ctx = new (window.AudioContext || window.webkitAudioContext)();
            const notes = [523.25, 783.99];
            notes.forEach((freq, i) => {
                const osc = ctx.createOscillator();
                const gain = ctx.createGain();
                osc.connect(gain);
                gain.connect(ctx.destination);
                osc.type = 'sine';
                osc.frequency.value = freq;
                const t0 = ctx.currentTime + i * 0.1;
                gain.gain.setValueAtTime(0.0001, t0);
                gain.gain.exponentialRampToValueAtTime(0.12, t0 + 0.02);
                gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.12);
                osc.start(t0);
                osc.stop(t0 + 0.14);
            });
        } catch (_) {}
    },

    injectStyles(shadowRoot) {
        const target = shadowRoot || OverlayManager.getShadowRoot();
        if (!target) return;
        if (target.getElementById && target.getElementById('zero-coaching-styles')) return;

        const style = document.createElement('style');
        style.id = 'zero-coaching-styles';
        style.textContent = `
            .zero-coaching-banner {
                margin-top: 8px;
                padding: 12px;
                background: linear-gradient(135deg, #1a1a2e 0%, #16213e 100%);
                border: 1px solid rgba(255, 193, 7, 0.3);
                border-radius: 8px;
                font-size: 12px;
                color: #e0e0e0;
                animation: coachingFadeIn 0.2s ease-out;
                box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
            }

            .zero-coaching-banner[data-severity="high"] {
                border-color: rgba(249, 115, 22, 0.5);
            }

            .zero-coaching-banner[data-severity="critical"] {
                border-color: rgba(239, 68, 68, 0.6);
                background: linear-gradient(135deg, #2a1a1a 0%, #1e1016 100%);
            }

            @keyframes coachingFadeIn {
                from {
                    opacity: 0;
                    transform: translateY(-4px);
                }
                to {
                    opacity: 1;
                    transform: translateY(0);
                }
            }

            .coaching-content {
                display: flex;
                gap: 10px;
                align-items: flex-start;
            }

            .coaching-icon {
                width: 20px;
                height: 20px;
                flex-shrink: 0;
                background: linear-gradient(135deg, #ffc107 0%, #ff9800 100%);
                border-radius: 50%;
                position: relative;
            }

            .coaching-icon::after {
                content: '';
                position: absolute;
                top: 50%;
                left: 50%;
                transform: translate(-50%, -50%);
                width: 2px;
                height: 8px;
                background: #1a1a2e;
                border-radius: 1px;
            }

            .coaching-icon::before {
                content: '';
                position: absolute;
                top: 12px;
                left: 50%;
                transform: translateX(-50%);
                width: 2px;
                height: 2px;
                background: #1a1a2e;
                border-radius: 50%;
            }

            .coaching-text {
                flex: 1;
                min-width: 0;
            }

            .coaching-label {
                font-size: 10px;
                font-weight: 800;
                text-transform: uppercase;
                letter-spacing: 1px;
                margin-bottom: 2px;
            }
            .coaching-label[data-severity="critical"] { color: #ef4444; }
            .coaching-label[data-severity="warning"] { color: #f59e0b; }
            .coaching-label[data-severity="info"] { color: #14b8a6; }

            .coaching-stat {
                font-size: 18px;
                font-weight: 800;
                color: #f8fafc;
                margin-bottom: 4px;
                line-height: 1.2;
            }

            .coaching-main {
                line-height: 1.5;
                color: #94a3b8;
                font-size: 12px;
                font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
            }

            .coaching-footer {
                margin-top: 8px;
                padding-top: 8px;
                border-top: 1px solid rgba(255, 255, 255, 0.1);
                color: #ffc107;
                font-size: 11px;
            }

            .coaching-dismiss {
                background: none;
                border: none;
                color: #666;
                font-size: 20px;
                cursor: pointer;
                padding: 0 4px;
                line-height: 1;
                transition: color 0.15s ease;
            }

            .coaching-dismiss:hover {
                color: #fff;
            }

            .coaching-actions {
                margin-top: 10px;
                display: flex;
                gap: 8px;
                flex-wrap: wrap;
            }

            .coaching-pause {
                background: rgba(255, 193, 7, 0.1);
                border: 1px solid rgba(255, 193, 7, 0.25);
                color: #ffc107;
                padding: 6px 12px;
                border-radius: 4px;
                font-size: 11px;
                cursor: pointer;
                transition: all 0.15s ease;
            }

            .coaching-pause:hover {
                background: rgba(255, 193, 7, 0.2);
                border-color: rgba(255, 193, 7, 0.4);
            }

            .coaching-upgrade {
                background: linear-gradient(135deg, #ffc107 0%, #ff9800 100%);
                border: none;
                color: #1a1a2e;
                padding: 6px 12px;
                border-radius: 4px;
                font-size: 11px;
                font-weight: 600;
                cursor: pointer;
                transition: all 0.15s ease;
            }

            .coaching-upgrade:hover {
                transform: translateY(-1px);
                box-shadow: 0 2px 8px rgba(255, 193, 7, 0.3);
            }

            .coaching-lock {
                background: rgba(239, 68, 68, 0.1);
                border: 1px solid rgba(239, 68, 68, 0.25);
                color: #ef4444;
                padding: 6px 12px;
                border-radius: 4px;
                font-size: 11px;
                cursor: pointer;
            }

            @media (prefers-reduced-motion: reduce) {
                .zero-coaching-banner { animation: none !important; }
            }

            /* ---- Celebration variant: green/gold trophy chrome (NOT a warning) ---- */
            .zero-coaching-banner[data-variant="celebrate"] {
                background: linear-gradient(135deg, #0d2818 0%, #16261a 100%);
                border-color: rgba(212, 175, 55, 0.55);
                box-shadow: 0 6px 20px rgba(212, 175, 55, 0.18);
                animation: coachingWinSettle 0.36s cubic-bezier(.2,.8,.2,1) both;
            }
            @keyframes coachingWinSettle {
                0%   { opacity: 0; transform: scale(0.98); }
                60%  { opacity: 1; transform: scale(1.03); }
                100% { transform: scale(1.0); }
            }
            /* Replace the amber "!" icon with a green/gold trophy */
            .zero-coaching-banner[data-variant="celebrate"] .coaching-icon {
                background: linear-gradient(135deg, #d4af37 0%, #34d399 100%);
            }
            .zero-coaching-banner[data-variant="celebrate"] .coaching-icon::after,
            .zero-coaching-banner[data-variant="celebrate"] .coaching-icon::before {
                content: '';
                width: 0; height: 0; background: transparent;
            }
            .zero-coaching-banner[data-variant="celebrate"] .coaching-icon::after {
                content: '🏆'; font-size: 13px; line-height: 1;
                top: 50%; left: 50%; transform: translate(-50%, -50%);
            }
            .zero-coaching-banner[data-variant="celebrate"] .coaching-label { color: #34d399 !important; }
            .zero-coaching-banner[data-variant="celebrate"] .coaching-stat { color: #f6d365; }

            .coaching-cta-win {
                display: block; width: 100%;
                background: linear-gradient(135deg, #d4af37 0%, #f6d365 100%);
                color: #1a1206; border: none; border-radius: 6px;
                padding: 9px 12px; font-size: 13px; font-weight: 800;
                cursor: pointer; transition: transform 0.15s ease;
                box-shadow: 0 3px 10px rgba(212, 175, 55, 0.3);
            }
            .coaching-cta-win:hover { transform: translateY(-1px); }
            .coaching-cta {
                background: rgba(20, 184, 166, 0.15);
                border: 1px solid rgba(20, 184, 166, 0.35);
                color: #14b8a6; padding: 6px 12px; border-radius: 4px;
                font-size: 11px; font-weight: 700; cursor: pointer;
            }
            .coaching-keep {
                background: none; border: none; color: #64748b;
                font-size: 12px; cursor: pointer; padding: 6px; width: 100%;
                text-align: center;
            }
            .coaching-keep:hover { color: #94a3b8; }
            @media (prefers-reduced-motion: reduce) {
                .zero-coaching-banner[data-variant="celebrate"] { animation: none !important; }
            }
        `;

        target.appendChild(style);
    }
};
