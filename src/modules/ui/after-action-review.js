/**
 * After Action Review - Position close recap panel.
 *
 * Displays an 8-second popup after a position is fully closed, showing:
 *   - Token symbol
 *   - Entry and exit prices
 *   - Position size
 *   - Hold time
 *   - Realized P&L
 *   - Coach note based on profit/loss
 *
 * Elite-only feature.
 */

import { Store } from "../store.js";
import { OverlayManager } from "./overlay.js";
import { FeatureManager } from "../featureManager.js";
import { Analytics } from "../core/analytics.js";
import { escapeHtml } from "../../utils/sanitize.js";

const DISPLAY_MS = 8000;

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

/**
 * Format hold time.
 * @param {number} ms - Milliseconds
 * @returns {string}
 */
const formatHoldTime = (ms) => {
    if (!ms || ms < 0) return '< 1m';

    const seconds = Math.floor(ms / 1000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);

    if (hours > 0) {
        const remainingMins = minutes % 60;
        return `${hours}h ${remainingMins}m`;
    }

    if (minutes > 0) {
        return `${minutes}m`;
    }

    return `${seconds}s`;
};

/**
 * Format price with appropriate decimals.
 * @param {number} price
 * @returns {string}
 */
const formatPrice = (price) => {
    if (!price && price !== 0) return '-';

    if (price < 0.00001) return `$${price.toFixed(10)}`;
    if (price < 0.001) return `$${price.toFixed(8)}`;
    if (price < 1) return `$${price.toFixed(6)}`;
    if (price < 100) return `$${price.toFixed(4)}`;
    return `$${price.toFixed(2)}`;
};

export const AfterActionReview = {
    _activePanel: null,

    /**
     * Show the After Action Review panel.
     *
     * @param {object} data - Trade data
     * @param {string} data.symbol - Token symbol
     * @param {number} data.entryPrice - Entry price in USD
     * @param {number} data.exitPrice - Exit price in USD
     * @param {number} data.size - Position size in SOL
     * @param {number} data.holdTime - Hold time in milliseconds
     * @param {number} data.realizedPnl - Realized P&L in SOL
     */
    show(data) {
        // Elite-only feature check
        // eslint-disable-next-line no-restricted-syntax -- preview-ok: AAR feature access — preview users get it
        if (!Store.isElite()) {
            return;
        }

        // Also check feature manager
        const flags = FeatureManager.resolveFlags(Store.state, 'SESSION_REPLAY');
        if (!flags?.enabled) {
            return;
        }

        // Attach directly to document.body to escape any CSS transform ancestors
        // (position:fixed breaks inside transformed elements — Trojan, Photon etc have them)

        // Guard: body may not exist yet in document_start contexts
        if (!document.body) {
            document.addEventListener('DOMContentLoaded', () => this.show(data));
            return;
        }

        // Validate cached host is still in the live DOM (SPA full-rerenders detach it)
        if (this._shadowHost && !document.body.contains(this._shadowHost)) {
            this._shadowHost = null;
            this._shadowRoot = null;
        }

        if (!this._shadowHost) {
            // Remove any stale host from a previous extension load (id collision guard)
            document.getElementById('zero-aar-host')?.remove();
            const host = document.createElement('div');
            host.id = 'zero-aar-host';
            // No all:unset — fresh element has no inherited styles; explicit props only
            host.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;pointer-events:none;z-index:2147483647;';
            document.body.appendChild(host);
            this._shadowHost = host;
            this._shadowRoot = host.attachShadow({ mode: 'open' });
            // Inject styles into our own shadow root (no CSS vars used — no inheritance needed)
            const styleEl = document.createElement('style');
            styleEl.textContent = AFTER_ACTION_REVIEW_CSS;
            this._shadowRoot.appendChild(styleEl);
        }
        const root = this._shadowRoot;

        // Remove any existing panel
        if (this._activePanel) {
            this._activePanel.remove();
            this._activePanel = null;
        }

        const { symbol, entryPrice, exitPrice, size, holdTime, realizedPnl } = data;
        const isProfit = (realizedPnl || 0) >= 0;
        // Phase 39 VIRAL-02 S2: only show Share button on a profitable close (D-14: any positive realizedPnl).
        const showShare = (realizedPnl || 0) > 0;
        const professorImgUrl = getProfessorImgUrl();

        // Generate coach note
        const coachNote = isProfit
            ? 'Good exit. Record what you saw and why you executed.'
            : 'Losses are tuition. Focus on process, not outcome.';

        const panel = document.createElement('div');
        panel.className = `aar-panel ${isProfit ? 'profit' : 'loss'}`;
        panel.setAttribute('data-testid', 'aar-panel');
        panel.innerHTML = `
            <div class="aar-header">
                <span class="aar-title">Position Closed</span>
                <button class="aar-close">&times;</button>
            </div>
            <div class="aar-body">
                <div class="aar-row">
                    <span class="aar-label">Token</span>
                    <span class="aar-value">${escapeHtml(symbol || 'Unknown')}</span>
                </div>
                <div class="aar-row">
                    <span class="aar-label">Entry</span>
                    <span class="aar-value">${formatPrice(entryPrice)}</span>
                </div>
                <div class="aar-row">
                    <span class="aar-label">Exit</span>
                    <span class="aar-value">${formatPrice(exitPrice)}</span>
                </div>
                <div class="aar-row">
                    <span class="aar-label">Size</span>
                    <span class="aar-value">${(size || 0).toFixed(4)} SOL</span>
                </div>
                <div class="aar-row">
                    <span class="aar-label">Hold Time</span>
                    <span class="aar-value">${formatHoldTime(holdTime)}</span>
                </div>
                <div class="aar-row highlight ${isProfit ? 'profit' : 'loss'}">
                    <span class="aar-label">P&L</span>
                    <span class="aar-value">${isProfit ? '+' : ''}${(realizedPnl || 0).toFixed(4)} SOL</span>
                </div>
                <div class="aar-coach">
                    ${professorImgUrl ? `<img class="aar-professor" src="${escapeHtml(professorImgUrl)}" alt="">` : ''}
                    <span class="aar-coach-text">${coachNote}</span>
                </div>
                ${this._getAlertDebriefHtml()}
                ${showShare ? `<button class="aar-share-btn" data-action="share">Share to X</button>` : ''}
            </div>
        `;

        root.appendChild(panel);
        this._activePanel = panel;

        // Restore saved position or clamp to viewport (setTimeout gives shadow DOM time to layout)
        setTimeout(() => {
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            const w = panel.offsetWidth || 300;
            const h = panel.offsetHeight || 320;
            panel.style.right = 'auto';
            panel.style.bottom = 'auto';
            try {
                chrome.storage.local.get('aarPanelPos', (res) => {
                    if (res?.aarPanelPos?.left && res?.aarPanelPos?.top) {
                        const savedLeft = parseInt(res.aarPanelPos.left, 10);
                        const savedTop = parseInt(res.aarPanelPos.top, 10);
                        panel.style.left = `${Math.max(0, Math.min(vw - w, savedLeft))}px`;
                        panel.style.top = `${Math.max(0, Math.min(vh - h, savedTop))}px`;
                    } else {
                        panel.style.left = `${Math.max(16, vw - w - 24)}px`;
                        panel.style.top = `${Math.max(16, vh - h - 24)}px`;
                    }
                });
            } catch {
                panel.style.left = `${Math.max(16, vw - w - 24)}px`;
                panel.style.top = `${Math.max(16, vh - h - 24)}px`;
            }
        });

        // Make draggable via header
        this._makeDraggable(panel, panel.querySelector('.aar-header'));

        // Bind close button
        panel.querySelector('.aar-close')?.addEventListener('click', () => {
            this._dismiss(panel);
        });

        // Phase 39 VIRAL-02 S2: profitable-sell Share button → ShareCardModal
        panel.querySelector('.aar-share-btn')?.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            // Lazy-import; modal renders into document.body (escapes AAR shadow root cleanly).
            import('./share-card-modal.js').then(({ ShareCardModal }) => {
                ShareCardModal.open({
                    trigger: 'profitable_sell',
                    session: Store.getActiveSession(),
                    tradesMap: Store.getActiveTrades(),
                    isShadow: Store.isShadowMode(),
                    // eslint-disable-next-line no-restricted-syntax -- preview-ok: analytics tag for share-card
                    isElite: Store.isElite ? Store.isElite() : false,
                    solUsdPrice: Store.state?.solUsdPrice || 0,
                });
            }).catch(err => console.warn('[AAR] ShareCardModal load failed:', err?.message || err));
        });

        // Auto-dismiss after 8 seconds
        setTimeout(() => {
            this._dismiss(panel);
        }, DISPLAY_MS);
    },


    /** Tear down the shadow host — call on extension disconnect/unload */
    destroy() {
        try {
            if (this._activePanel) { this._activePanel.remove(); this._activePanel = null; }
            if (this._shadowHost) { this._shadowHost.remove(); this._shadowHost = null; }
            this._shadowRoot = null;
        } catch {}
    },

    /** @private Make panel draggable by a handle element */
    _makeDraggable(panel, handle) {
        if (!handle) handle = panel;
        handle.style.cursor = 'grab';
        // Use top-level document for move/up so drag works over shadow DOM content
        const doc = (panel.getRootNode && panel.getRootNode().host)
            ? panel.getRootNode().host.ownerDocument
            : document;
        let startX, startY, startLeft, startTop, dragging = false;

        const onMouseMove = (e) => {
            if (!dragging) return;
            const dx = e.clientX - startX;
            const dy = e.clientY - startY;
            const vw = doc.documentElement.clientWidth || window.innerWidth;
            const vh = doc.documentElement.clientHeight || window.innerHeight;
            const w = panel.offsetWidth || 300;
            const h = panel.offsetHeight || 320;
            panel.style.left = `${Math.max(0, Math.min(vw - w, startLeft + dx))}px`;
            panel.style.top = `${Math.max(0, Math.min(vh - h, startTop + dy))}px`;
        };

        const onMouseUp = () => {
            if (!dragging) return;
            dragging = false;
            handle.style.cursor = 'grab';
            doc.removeEventListener('mousemove', onMouseMove);
            doc.removeEventListener('mouseup', onMouseUp);
            // Persist position
            try {
                chrome.storage.local.set({ aarPanelPos: { left: panel.style.left, top: panel.style.top } });
            } catch {}
        };

        handle.addEventListener('mousedown', (e) => {
            if (e.target.classList.contains('aar-close')) return;
            e.preventDefault();
            dragging = true;
            handle.style.cursor = 'grabbing';
            startX = e.clientX;
            startY = e.clientY;
            const rect = panel.getBoundingClientRect();
            startLeft = rect.left;
            startTop = rect.top;
            panel.style.right = 'auto';
            panel.style.bottom = 'auto';
            panel.style.left = `${startLeft}px`;
            panel.style.top = `${startTop}px`;
            doc.addEventListener('mousemove', onMouseMove);
            doc.addEventListener('mouseup', onMouseUp);
        });
    },

    /** @private Dismiss panel with animation */
    _dismiss(panel) {
        if (!panel || !panel.parentNode) return;

        panel.classList.add('fade-out');
        setTimeout(() => {
            panel.remove();
            if (this._activePanel === panel) {
                this._activePanel = null;
            }
        }, 300);
    },

    /** @private Generate alert debrief HTML if data available */
    _getAlertDebriefHtml() {
        try {
            const summary = Analytics.generateAlertAccuracySummary(Store.state);
            if (!summary || summary.alertsFired < 2) return '';
            return `<div class="aar-debrief" data-testid="aar-alert-debrief">
                <div class="aar-debrief-label">Session Alerts</div>
                <div class="aar-debrief-stat">${escapeHtml(String(summary.alertsFired))} alerts fired · ${escapeHtml(String(summary.correctWarnings))} validated by losses · ${escapeHtml(String(summary.accuracyPct))}% accuracy</div>
            </div>`;
        } catch (_) {
            return '';
        }
    },

};

/**
 * CSS for After Action Review panel.
 * Added to styles.js.
 */
export const AFTER_ACTION_REVIEW_CSS = `
/* ===== After Action Review Panel ===== */
.aar-panel {
  position: fixed;
  top: 24px;
  right: 24px;
  width: 300px;
  background: linear-gradient(145deg, #1e293b, #0f172a);
  border: 1px solid rgba(20, 184, 166, 0.3);
  border-radius: 14px;
  pointer-events: auto;
  z-index: 2147483647;
  animation: aarSlideIn 0.4s ease-out;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.5);
  font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
}

.aar-panel * {
  box-sizing: border-box;
}

.aar-panel.profit {
  border-color: rgba(34, 197, 94, 0.3);
}

.aar-panel.loss {
  border-color: rgba(239, 68, 68, 0.3);
}

.aar-panel.fade-out {
  animation: aarFadeOut 0.3s ease-out forwards;
}

/* Header */
.aar-panel .aar-header {
  cursor: grab;
  user-select: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 14px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.06);
}

.aar-panel .aar-title {
  font-size: 12px;
  font-weight: 700;
  color: #94a3b8;
  text-transform: uppercase;
  letter-spacing: 0.5px;
}

.aar-panel .aar-close {
  background: none;
  border: none;
  color: #64748b;
  font-size: 18px;
  cursor: pointer;
  padding: 0 4px;
  line-height: 1;
  transition: color 0.2s;
}

.aar-panel .aar-close:hover {
  color: #94a3b8;
}

/* Body */
.aar-panel .aar-body {
  padding: 12px 14px;
}

.aar-panel .aar-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 6px 0;
}

.aar-panel .aar-row.highlight {
  margin-top: 8px;
  padding: 10px 12px;
  background: rgba(0, 0, 0, 0.2);
  border-radius: 8px;
}

.aar-panel .aar-row.highlight.profit {
  background: rgba(34, 197, 94, 0.1);
}

.aar-panel .aar-row.highlight.loss {
  background: rgba(239, 68, 68, 0.1);
}

.aar-panel .aar-label {
  font-size: 11px;
  color: #64748b;
  text-transform: uppercase;
  letter-spacing: 0.5px;
}

.aar-panel .aar-value {
  font-size: 13px;
  font-weight: 600;
  color: #e2e8f0;
}

.aar-panel .aar-row.highlight.profit .aar-value {
  color: #22c55e;
}

.aar-panel .aar-row.highlight.loss .aar-value {
  color: #ef4444;
}

/* Coach note */
.aar-panel .aar-coach {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid rgba(255, 255, 255, 0.06);
}

.aar-panel .aar-professor {
  width: 36px;
  height: 36px;
  border-radius: 50%;
  object-fit: cover;
  border: 2px solid #14b8a6;
  flex-shrink: 0;
}

.aar-panel .aar-coach-text {
  font-size: 12px;
  color: #94a3b8;
  line-height: 1.4;
}

/* Alert debrief */
.aar-debrief {
  margin-top: 8px;
  padding: 8px 10px;
  background: rgba(139, 92, 246, 0.06);
  border: 1px solid rgba(139, 92, 246, 0.12);
  border-radius: 6px;
}
.aar-debrief-label {
  font-size: 9px;
  font-weight: 700;
  color: #8b5cf6;
  letter-spacing: 0.8px;
  text-transform: uppercase;
  margin-bottom: 4px;
}
.aar-debrief-stat {
  font-size: 11px;
  color: #94a3b8;
}

/* Phase 39 VIRAL-02 S2: profitable-sell Share to X button */
.aar-panel .aar-share-btn {
  margin-top: 12px;
  width: 100%;
  padding: 9px 14px;
  border-radius: 8px;
  background: rgba(0, 212, 170, 0.18);
  border: 1px solid rgba(0, 212, 170, 0.4);
  color: #00d4aa;
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
  font-family: inherit;
  letter-spacing: 0.3px;
  transition: background 0.15s;
}
.aar-panel .aar-share-btn:hover {
  background: rgba(0, 212, 170, 0.28);
}

/* Animations */
@keyframes aarSlideIn {
  from {
    opacity: 0;
    transform: translateY(20px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

@keyframes aarFadeOut {
  from {
    opacity: 1;
  }
  to {
    opacity: 0;
  }
}
`;
