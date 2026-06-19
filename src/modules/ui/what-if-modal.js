/**
 * ZERO What-If Scenario Modal
 * Displays side-by-side actual vs what-if PnL comparisons.
 * Accessed from session replay or dashboard.
 */

import { Store } from '../store.js';
import { OverlayManager } from './overlay.js';
import { WhatIfEngine } from '../core/what-if-engine.js';
import { ICONS } from './icons.js';

/** Escape HTML entities to prevent XSS from trade data (symbols, strategy names). */
function esc(s) {
    if (typeof s !== 'string') return String(s ?? '');
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export const WhatIfModal = {
    isOpen: false,
    _escHandler: null,

    /**
     * Open the what-if modal for a specific session.
     * @param {Object} session - Completed session object
     * @param {Object} [tradesMap] - Optional trades map (defaults to mode-aware accessor)
     */
    open(session, tradesMap) {
        if (!session) return;

        // H2: Clean up any existing listener before creating a new one
        if (this._escHandler) {
            document.removeEventListener('keydown', this._escHandler);
            this._escHandler = null;
        }

        this.isOpen = true;
        const trades = tradesMap || Store.getActiveTrades();
        const scenarios = WhatIfEngine.analyze(session, trades);
        this._render(session, scenarios);
    },

    close() {
        this.isOpen = false;
        if (this._escHandler) {
            document.removeEventListener('keydown', this._escHandler);
            this._escHandler = null;
        }
        const root = OverlayManager.getShadowRoot();
        if (!root) return;
        const overlay = root.querySelector('.whatif-overlay');
        if (overlay) overlay.remove();
    },

    _render(session, scenarios) {
        const root = OverlayManager.getShadowRoot();
        if (!root) return;

        // Remove existing
        const existing = root.querySelector('.whatif-overlay');
        if (existing) existing.remove();

        const overlay = document.createElement('div');
        overlay.className = 'whatif-overlay';
        overlay.setAttribute('style', `
            position: fixed; top: 0; left: 0; right: 0; bottom: 0;
            background: rgba(0,0,0,0.7); backdrop-filter: blur(4px);
            z-index: 2147483647; display: flex; align-items: center; justify-content: center;
            pointer-events: auto;
        `);

        const actualPnl = session.realized || 0;
        const pnlColor = actualPnl >= 0 ? '#10b981' : '#ef4444';

        let cardsHtml = '';
        if (scenarios.length === 0) {
            cardsHtml = `
                <div style="text-align:center;color:#64748b;padding:32px;">
                    <div style="font-size:14px;margin-bottom:8px;">Not enough data for what-if analysis.</div>
                    <div style="font-size:12px;">Need at least 4 trades with varied strategies or stops defined.</div>
                </div>
            `;
        } else {
            // C1: All dynamic content escaped via esc() to prevent XSS
            cardsHtml = scenarios.map(s => {
                const deltaColor = s.delta > 0 ? '#10b981' : s.delta < 0 ? '#ef4444' : '#64748b';
                const deltaSign = s.delta > 0 ? '+' : '';
                const whatIfColor = s.whatIfPnl >= 0 ? '#10b981' : '#ef4444';

                return `
                    <div style="
                        background: rgba(30,41,59,0.6); border: 1px solid rgba(148,163,184,0.1);
                        border-radius: 10px; padding: 16px; margin-bottom: 12px;
                    ">
                        <div style="color:#a78bfa;font-weight:600;font-size:13px;margin-bottom:8px;">${esc(s.question)}</div>
                        <div style="display:flex;gap:24px;margin-bottom:10px;">
                            <div>
                                <div style="color:#64748b;font-size:10px;text-transform:uppercase;">Actual</div>
                                <div style="color:${pnlColor};font-size:18px;font-weight:700;">${actualPnl >= 0 ? '+' : ''}${actualPnl.toFixed(3)} SOL</div>
                            </div>
                            <div style="display:flex;align-items:center;color:#475569;font-size:16px;">\u2192</div>
                            <div>
                                <div style="color:#64748b;font-size:10px;text-transform:uppercase;">What If</div>
                                <div style="color:${whatIfColor};font-size:18px;font-weight:700;">${s.whatIfPnl >= 0 ? '+' : ''}${s.whatIfPnl.toFixed(3)} SOL</div>
                            </div>
                            <div>
                                <div style="color:#64748b;font-size:10px;text-transform:uppercase;">Delta</div>
                                <div style="color:${deltaColor};font-size:18px;font-weight:700;">${deltaSign}${s.delta.toFixed(3)}</div>
                            </div>
                        </div>
                        <div style="color:#94a3b8;font-size:12px;line-height:1.5;">${esc(s.insight)}</div>
                        <div style="color:#475569;font-size:10px;margin-top:6px;">${esc(String(s.tradesAffected))} trade${s.tradesAffected !== 1 ? 's' : ''} affected</div>
                    </div>
                `;
            }).join('');
        }

        overlay.innerHTML = `
            <div style="
                background: linear-gradient(135deg, #0f1218, #1a1f2e);
                border: 1px solid rgba(139,92,246,0.2);
                border-radius: 14px; width: 520px; max-height: 85vh;
                overflow-y: auto; padding: 24px;
            ">
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;">
                    <div style="display:flex;align-items:center;gap:8px;">
                        <span style="color:#a78bfa;font-size:16px;">${ICONS.BRAIN || ''}</span>
                        <span style="color:#f8fafc;font-weight:700;font-size:16px;">What If?</span>
                    </div>
                    <button class="whatif-close" style="
                        background:none;border:none;color:#64748b;cursor:pointer;
                        font-size:18px;padding:4px 8px;
                    ">${ICONS.X || 'X'}</button>
                </div>
                <div style="color:#94a3b8;font-size:12px;margin-bottom:16px;">
                    How would this session look with different decisions?
                </div>
                ${cardsHtml}
                <div style="color:#475569;font-size:10px;text-align:center;margin-top:8px;">
                    ${ICONS.BRAIN || ''} ELITE FEATURE \u2014 Based on your actual trading data
                </div>
            </div>
        `;

        // Events
        const closeBtn = overlay.querySelector('.whatif-close');
        if (closeBtn) {
            closeBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.close();
            });
        }
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) this.close();
        });

        // Escape key
        this._escHandler = (e) => {
            if (e.key === 'Escape') this.close();
        };
        document.addEventListener('keydown', this._escHandler);

        (root.getElementById('paper-shadow-container') || root).appendChild(overlay);
    },
};
