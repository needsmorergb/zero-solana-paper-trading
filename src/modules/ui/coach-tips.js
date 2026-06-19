/**
 * Coach Tips - Toast notification system with behavioral triggers.
 *
 * Triggers:
 *   - overtrading: > 5 trades in 5 minutes
 *   - lossStreak: >= 3 consecutive losses
 *   - sizeIncrease: Position size increased > 15% after a loss
 *   - rapidFire: >= 3 buys in 60 seconds
 *
 * Rate limiting: 30 second cooldown between toasts (bypassed for warn posture).
 * Auto-dismiss: 5 seconds.
 */

import { Store } from "../store.js";
import { OverlayManager } from "./overlay.js";
import { Professor } from "./professor.js";

const RATE_LIMIT_MS = 30000;
const DISMISS_MS = 5000;
const ROLLING_WINDOW_MS = 300000; // 5 minutes

/**
 * Tip definitions with messages and postures.
 */
const TIPS = {
    overtrading: {
        message: 'Five or more trades in five minutes. Quality over quantity.',
        posture: 'warn',
        elite: 'Consider setting a trade limit per session to enforce discipline.'
    },
    lossStreak: {
        message: 'Three losses in a row. Consider stepping back to reassess.',
        posture: 'warn',
        elite: 'Review your last three entries. Was the thesis valid for each?'
    },
    sizeIncrease: {
        message: 'Position size increased after a loss. Be careful.',
        posture: 'warn',
        elite: 'Sizing up after losses is a common tilt behavior. Reset your risk.'
    },
    rapidFire: {
        message: 'You are trading fast. Take a moment between trades.',
        posture: 'thinking',
        elite: 'Rapid entries often mean chasing. Let the setup come to you.'
    }
};

/**
 * Get professor image URL.
 */
const getProfessorImgUrl = () => {
    try {
        return typeof chrome !== 'undefined' && chrome.runtime?.getURL
            ? chrome.runtime.getURL('src/professor.png')
            : '';
    } catch {
        return '';
    }
};

export const CoachTips = {
    _lastShownAt: 0,
    _activeToast: null,

    /**
     * Show a coach tip toast.
     * @param {string} tipKey - One of: overtrading, lossStreak, sizeIncrease, rapidFire
     */
    show(tipKey) {
        // Check if coach tips are enabled
        if (!Store.state?.settings?.professor?.coachTipsEnabled) {
            return;
        }

        // Rate limiting (bypass for warn posture)
        const tip = TIPS[tipKey];
        if (!tip) {
            console.warn('[ZERO CoachTips] Unknown tip:', tipKey);
            return;
        }

        const now = Date.now();
        if (tip.posture !== 'warn' && now - this._lastShownAt < RATE_LIMIT_MS) {
            return;
        }

        this._lastShownAt = now;
        this._renderToast(tipKey, tip);

        // Update professor posture
        if (tip.posture && window.Professor?.setPosture) {
            window.Professor.setPosture(tip.posture);

            // Reset posture after 2 seconds for warn
            if (tip.posture === 'warn') {
                setTimeout(() => {
                    if (window.Professor?.setPosture) {
                        window.Professor.setPosture('neutral');
                    }
                }, 2000);
            }
        }
    },

    /** @private Render toast */
    _renderToast(tipKey, tip) {
        const root = OverlayManager.getShadowRoot();
        if (!root) return;

        // Remove existing toast
        if (this._activeToast) {
            this._activeToast.remove();
            this._activeToast = null;
        }

        const professorImgUrl = getProfessorImgUrl();
        // eslint-disable-next-line no-restricted-syntax -- preview-ok: coach-tip styling for users with Elite features
        const isElite = Store.isElite();

        const toast = document.createElement('div');
        toast.className = `coach-toast ${tip.posture}`;
        toast.setAttribute('data-testid', 'coach-tip-toast');
        toast.innerHTML = `
            ${professorImgUrl ? `<img class="toast-professor posture-${tip.posture}" src="${professorImgUrl}" alt="">` : ''}
            <div class="toast-content">
                <span class="toast-message" data-testid="coach-tip-message">${tip.message}</span>
                ${isElite && tip.elite ? `<span class="toast-elite">${tip.elite}</span>` : ''}
            </div>
            <button class="toast-close" data-testid="coach-tip-close">&times;</button>
        `;

        (root.getElementById("paper-shadow-container") || root).appendChild(toast);
        this._activeToast = toast;

        // Bind close button
        toast.querySelector('.toast-close')?.addEventListener('click', () => {
            this._dismissToast(toast);
        });

        // Auto-dismiss
        setTimeout(() => {
            this._dismissToast(toast);
        }, DISMISS_MS);
    },

    /** @private Dismiss toast with animation */
    _dismissToast(toast) {
        if (!toast || !toast.parentNode) return;

        toast.classList.add('fade-out');
        setTimeout(() => {
            toast.remove();
            if (this._activeToast === toast) {
                this._activeToast = null;
            }
        }, 300);
    },

    /**
     * Show a discipline penalty toast.
     * @param {number} penalty - Total points deducted
     * @param {string[]} reasons - Human-readable reason strings
     */
    showDisciplinePenalty(penalty, reasons) {
        if (!Store.state?.settings?.professor?.coachTipsEnabled) return;
        if (!penalty || !reasons?.length) return;

        // Rate limit (but allow warn-level penalties)
        const now = Date.now();
        if (penalty < 15 && now - this._lastShownAt < RATE_LIMIT_MS) return;
        this._lastShownAt = now;

        // Format reasons for display
        const reasonStr = reasons.map(r => {
            // Clean up reason strings for user display
            if (r.startsWith("FOMO")) return "FOMO (rapid entry)";
            if (r.startsWith("Oversizing")) return "Oversized position";
            if (r === "No Strategy") return "No strategy tagged";
            if (r === "No Stop Loss Defined") return "No stop loss";
            if (r.startsWith("Stop Violated")) return "Stop loss violated";
            if (r.startsWith("Early Exit")) return "Early exit (left gains)";
            return r;
        }).join(", ");

        // First-time explainer
        const seenExplainer = Store.state?.settings?.seenDisciplineExplainer;
        const explainerText = !seenExplainer
            ? " Your score starts at 100 each session and drops for risky behaviors. Tap the score to see details."
            : "";
        if (!seenExplainer && Store.state?.settings) {
            Store.state.settings.seenDisciplineExplainer = true;
            Store.save();
        }

        const message = `Discipline -${penalty}: ${reasonStr}.${explainerText}`;

        // Render using the existing toast system
        this._renderToast("discipline", {
            message,
            posture: penalty >= 15 ? "warn" : "thinking",
            elite: null
        });

        // Update professor posture
        const posture = penalty >= 15 ? "warn" : "thinking";
        if (window.Professor?.setPosture) {
            window.Professor.setPosture(posture);
            if (posture === "warn") {
                setTimeout(() => {
                    if (window.Professor?.setPosture) window.Professor.setPosture("neutral");
                }, 2000);
            }
        }
    },

    /**
     * Check behavioral triggers after a trade.
     * Call this from order-execution.js after recording a trade.
     *
     * @param {object} trade - Trade data with { side, solAmount, realizedPnlSol }
     */
    checkTriggers(trade) {
        const flags = Store.state?.behaviorFlags;
        if (!flags) return;

        const now = Date.now();
        const { side, solAmount, realizedPnlSol } = trade;

        // Update rolling window
        if (!flags.tradeTimestamps) flags.tradeTimestamps = [];
        flags.tradeTimestamps = flags.tradeTimestamps.filter(t => now - t < ROLLING_WINDOW_MS);
        flags.tradeTimestamps.push(now);
        flags.tradesLast5Min = flags.tradeTimestamps.length;

        // 1. Overtrading: > 5 trades in 5 minutes
        if (flags.tradesLast5Min > 5) {
            this.show('overtrading');
        }

        // 2. Rapid fire: >= 3 buys in 60 seconds
        if (side === 'BUY') {
            const recentBuys = flags.tradeTimestamps.filter(t => now - t < 60000);
            if (recentBuys.length >= 3) {
                flags.rapidFireCount++;
                if (flags.rapidFireCount >= 3) {
                    this.show('rapidFire');
                    flags.rapidFireCount = 0;
                }
            }
        }

        // 3. Loss streak tracking
        if (side === 'SELL') {
            if (realizedPnlSol !== undefined) {
                if (realizedPnlSol < 0) {
                    flags.lossStreak++;
                    if (flags.lossStreak >= 3) {
                        this.show('lossStreak');
                    }
                } else if (realizedPnlSol > 0) {
                    flags.lossStreak = 0;
                }
            }
        }

        // 4. Size increase after loss
        if (side === 'BUY' && flags.lastTradePnL < 0 && solAmount) {
            if (flags.lastTradeSize > 0 && solAmount > flags.lastTradeSize * 1.15) {
                flags.sizeIncreaseCount++;
                this.show('sizeIncrease');
            }
        }

        // Update flags
        flags.lastTradeAt = now;
        if (side === 'SELL' && realizedPnlSol !== undefined) {
            flags.lastTradePnL = realizedPnlSol;
        }
        if (side === 'BUY' && solAmount) {
            flags.lastTradeSize = solAmount;
        }

        Store.save();
    },

    /**
     * Reset behavioral flags (call on session start).
     */
    resetFlags() {
        if (Store.state?.behaviorFlags) {
            Store.state.behaviorFlags = {
                tradesLast5Min: 0,
                sizeIncreaseCount: 0,
                rapidFireCount: 0,
                lossStreak: 0,
                lastTradeAt: 0,
                lastTradePnL: 0,
                lastTradeSize: 0,
                tradeTimestamps: []
            };
            Store.save();
        }
    }
};
