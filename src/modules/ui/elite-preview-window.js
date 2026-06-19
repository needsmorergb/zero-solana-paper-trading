/**
 * Elite Preview Window - Floating side panel for Elite feature previews.
 *
 * Features:
 * - Slides in from right edge
 * - Scrollable content
 * - Locked cards with subtle frosted backgrounds (card-level blur only)
 * - Lock icon + "Elite Feature" tag
 * - Close button
 * - Auto-removes when walkthrough ends
 */

import { OverlayManager } from "./overlay.js";
import { ICONS } from "./icons.js";

const WINDOW_ID = 'zero-elite-preview-window';

/**
 * Elite feature preview content definitions.
 */
const FEATURE_PREVIEWS = {
    stats: {
        title: 'Advanced Statistics',
        description: 'Win rate by time block. Average hold time. Position size distribution. These metrics reveal your edge over time.',
        mockData: [
            { label: 'Win Rate', value: '67%' },
            { label: 'Avg Hold', value: '4.2m' },
            { label: 'Best Hour', value: '10-11 AM' }
        ]
    },
    insights: {
        title: 'Behavioral Insights',
        description: 'Loss streak detection. Overtrading alerts. Size escalation warnings. Identify patterns that cost you money.',
        mockData: [
            { label: 'Tilt Events', value: '3' },
            { label: 'FOMO Trades', value: '12%' },
            { label: 'Discipline', value: '85' }
        ]
    },
    replay: {
        title: 'Session Replay',
        description: 'Review entry timing and exit decisions. Turn every trade into study material.',
        mockData: [
            { label: 'Sessions', value: '24' },
            { label: 'Reviewed', value: '18' },
            { label: 'Insights', value: '7' }
        ]
    },
    context: {
        title: 'Market Context',
        description: 'Volatility overlays and session structure. Frame decisions with environment awareness.',
        mockData: [
            { label: 'Volatility', value: 'High' },
            { label: 'Session', value: 'US Open' },
            { label: 'Trend', value: 'Bullish' }
        ]
    },
    controls: {
        title: 'Risk Controls',
        description: 'Daily loss limits. Cooldown periods. Trade frequency limits. Tools that protect discipline.',
        mockData: [
            { label: 'Loss Limit', value: '10%' },
            { label: 'Cooldown', value: '5m' },
            { label: 'Max Trades', value: '20/day' }
        ]
    },
    showcase: {
        title: 'Here is what Elite unlocks',
        description: 'You finished the basics. Elite adds the tools that turn practice into edge.',
        mockData: [
            { label: 'Insights', value: 'Behavioral coaching' },
            { label: 'Replay', value: 'Trade-by-trade review' },
            { label: 'Shadow Mode', value: 'Track real trades' },
            { label: 'Risk controls', value: 'Discipline guardrails' }
        ]
    }
};

export const ElitePreviewWindow = {
    _currentFeature: null,

    /**
     * Show the Elite preview window with a specific feature.
     * @param {string} featureId - Feature to preview ('stats', 'insights', 'replay', 'context', 'controls')
     * @param {object} options - Additional options
     */
    show(featureId, options = {}) {
        const { onClose, onNext, onPrev } = options;

        this._currentFeature = featureId;
        const feature = FEATURE_PREVIEWS[featureId];

        if (!feature) {
            console.warn('[ZERØ] Unknown Elite feature:', featureId);
            return;
        }

        const container = OverlayManager.getContainer();
        if (!container) return;

        // Remove existing window
        this.hide();

        const window = document.createElement('div');
        window.id = WINDOW_ID;
        window.className = 'elite-preview-window';

        // Build mock data cards
        const mockCardsHtml = feature.mockData.map(item => `
            <div class="preview-stat-card">
                <span class="stat-label">${item.label}</span>
                <span class="stat-value">${item.value}</span>
            </div>
        `).join('');

        window.innerHTML = `
            <div class="preview-window-header">
                <div class="preview-badge">
                    ${ICONS.LOCK || '🔒'}
                    <span>ELITE FEATURE</span>
                </div>
                <button class="preview-close" data-act="close" title="Close preview">
                    ${ICONS.CLOSE || '×'}
                </button>
            </div>
            <div class="preview-window-content">
                <h3 class="preview-title">${feature.title}</h3>
                <p class="preview-description">${feature.description}</p>
                <div class="preview-mock-panel">
                    <div class="preview-stats-grid">
                        ${mockCardsHtml}
                    </div>
                    <div class="preview-blur-overlay"></div>
                </div>
            </div>
            <div class="preview-window-footer">
                <div class="preview-nav">
                    ${onPrev ? `<button class="preview-btn secondary" data-act="prev">${ICONS.CHEVRON_LEFT || '<'} Previous</button>` : ''}
                    ${onNext ? `<button class="preview-btn primary" data-act="next">Next ${ICONS.CHEVRON_RIGHT || '>'}</button>` : ''}
                </div>
            </div>
        `;

        container.appendChild(window);
        this._bindEvents(window, { onClose, onNext, onPrev });
    },

    /**
     * Update the preview window with a different feature.
     * @param {string} featureId - New feature to display
     * @param {object} options - Additional options
     */
    update(featureId, options = {}) {
        // Just re-render with new feature
        this.show(featureId, options);
    },

    /**
     * Hide and remove the preview window.
     */
    hide() {
        const container = OverlayManager.getContainer();
        if (!container) return;

        const window = container.querySelector(`#${WINDOW_ID}`);
        if (window) {
            window.classList.add('hiding');
            setTimeout(() => window.remove(), 300);
        }

        this._currentFeature = null;
    },

    /**
     * Check if preview window is visible.
     * @returns {boolean}
     */
    isVisible() {
        const container = OverlayManager.getContainer();
        return !!container?.querySelector(`#${WINDOW_ID}`);
    },

    /**
     * Get current feature being previewed.
     * @returns {string|null}
     */
    getCurrentFeature() {
        return this._currentFeature;
    },

    /**
     * Bind event handlers.
     * @private
     */
    _bindEvents(window, handlers) {
        const { onClose, onNext, onPrev } = handlers;

        window.querySelector('[data-act="close"]')?.addEventListener('click', () => {
            if (onClose) {
                onClose();
            } else {
                this.hide();
            }
        });

        window.querySelector('[data-act="next"]')?.addEventListener('click', () => {
            if (onNext) onNext();
        });

        window.querySelector('[data-act="prev"]')?.addEventListener('click', () => {
            if (onPrev) onPrev();
        });
    }
};
