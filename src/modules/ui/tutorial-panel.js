/**
 * Tutorial Panel - Floating instruction panel for onboarding.
 *
 * Features:
 * - Draggable by header
 * - Collapsible to icon
 * - Never blocks page interactions (panel itself is interactive)
 * - Position persists to Store
 * - Contains Professor image, step info, progress dots, buttons
 * - CTA buttons for Elite upgrade flow
 * - Confirmation dialog for dismissal
 */

import { Store } from "../store.js";
import { OverlayManager } from "./overlay.js";
import { ICONS } from "./icons.js";
import { escapeHtml } from "../../utils/sanitize.js";

// Get professor image URL
const getProfessorImgUrl = () => {
    try {
        return typeof chrome !== 'undefined' && chrome.runtime?.getURL
            ? chrome.runtime.getURL('src/professor.png')
            : '';
    } catch {
        return '';
    }
};

const PANEL_ID = 'zero-tutorial-panel';
const DIALOG_ID = 'zero-tutorial-dialog';

export const TutorialPanel = {
    _handlers: null,
    _currentOptions: null,

    /**
     * Mount and render the tutorial panel.
     * @param {object} options - Panel configuration
     * @param {number} options.step - Current step number (1-based)
     * @param {number} options.totalSteps - Total number of steps
     * @param {string} options.title - Step title
     * @param {string} options.body - Step body text
     * @param {string} [options.objective] - Optional objective text
     * @param {string} [options.posture] - Professor posture
     * @param {boolean} [options.showBack] - Show back button
     * @param {boolean} [options.showNext] - Show next button
     * @param {string} [options.nextLabel] - Label for next button
     * @param {boolean} [options.waiting] - Show waiting indicator
     * @param {string} [options.waitingMessage] - Waiting indicator message
     * @param {Array} [options.ctaButtons] - CTA button definitions
     * @param {boolean} [options.ctaInline] - Render CTA buttons alongside nav
     * @param {Function} [options.onNext] - Next button handler
     * @param {Function} [options.onBack] - Back button handler
     * @param {Function} [options.onDismiss] - Dismiss handler
     * @param {Function} [options.onCtaClick] - CTA button handler
     * @returns {HTMLElement|null}
     */
    mount(options = {}) {
        const container = OverlayManager.getContainer();
        if (!container) return null;

        this._currentOptions = options;
        this._handlers = {
            onNext: options.onNext,
            onBack: options.onBack,
            onDismiss: options.onDismiss,
            onCtaClick: options.onCtaClick
        };

        let panel = container.querySelector(`#${PANEL_ID}`);
        if (!panel) {
            panel = document.createElement('div');
            panel.id = PANEL_ID;
            panel.className = 'tutorial-panel';

            // Get persisted position
            const pos = Store.state?.settings?.ui?.tutorialPanelPos || { x: 24, y: 120 };
            panel.style.left = `${pos.x}px`;
            panel.style.top = `${pos.y}px`;

            container.appendChild(panel);
            this._bindDrag(panel);
            this._bindResize(panel);
        }

        // Check if collapsed
        const isCollapsed = Store.state?.settings?.ui?.tutorialPanelCollapsed || false;
        if (isCollapsed) {
            this._renderCollapsed(panel);
        } else {
            this._renderExpanded(panel, options);
        }

        return panel;
    },

    /**
     * Unmount the tutorial panel.
     */
    unmount() {
        const container = OverlayManager.getContainer();
        if (!container) return;

        const panel = container.querySelector(`#${PANEL_ID}`);
        if (panel) {
            panel.remove();
        }

        const dialog = container.querySelector(`#${DIALOG_ID}`);
        if (dialog) {
            dialog.remove();
        }

        this._handlers = null;
        this._currentOptions = null;
    },

    /**
     * Render expanded panel state.
     * @private
     */
    _renderExpanded(panel, options) {
        const {
            step = 1,
            totalSteps = 1,
            title = '',
            body = '',
            objective,
            // Phase 36 ENTRY-08: pre-rendered HTML for an optional 'What is this?' expandable card.
            // Produced by onboarding-view.js renderExpandable(). Empty string when no expandable.
            expandableHtml = '',
            posture = 'neutral',
            showBack = false,
            showNext = true,
            nextLabel = 'Continue',
            waiting = false,
            waitingMessage = 'Waiting...',
            ctaButtons,
            ctaInline = false
        } = options;

        const professorImgUrl = getProfessorImgUrl();

        // Format body with line breaks
        const formattedBody = (body || '').replace(/\n/g, '<br>');

        // Build progress dots
        const progressDots = Array.from({ length: totalSteps }, (_, i) =>
            `<span class="progress-dot ${i === step - 1 ? 'active' : ''} ${i < step - 1 ? 'completed' : ''}"></span>`
        ).join('');

        // Build action buttons
        let buttonsHtml = '';
        if (waiting) {
            buttonsHtml = `
                <div class="panel-wait-indicator">
                    <span class="wait-dot"></span>
                    <span class="wait-text">${escapeHtml(waitingMessage)}</span>
                </div>
            `;
        } else if (ctaButtons && ctaButtons.length > 0) {
            // CTA buttons (upgrade flow)
            const ctaHtml = ctaButtons.map(btn => `
                <button class="panel-btn ${btn.primary ? 'primary' : 'secondary'}" data-act="cta" data-cta-action="${escapeHtml(btn.action)}">
                    ${escapeHtml(btn.label)}
                </button>
            `).join('');

            if (ctaInline && (showBack || showNext)) {
                let navHtml = '';
                if (showBack) {
                    navHtml += `<button class="panel-btn secondary" data-act="prev">${ICONS.CHEVRON_LEFT || '<'} Back</button>`;
                }
                if (showNext) {
                    navHtml += `<button class="panel-btn primary" data-act="next">${nextLabel}</button>`;
                }

                buttonsHtml = `
                    <div class="panel-cta">${ctaHtml}</div>
                    <div class="panel-nav">${navHtml}</div>
                `;
            } else {
                buttonsHtml = ctaHtml;
            }
        } else {
            // Standard nav buttons
            if (showBack) {
                buttonsHtml += `<button class="panel-btn secondary" data-act="prev">${ICONS.CHEVRON_LEFT || '<'} Back</button>`;
            }
            if (showNext) {
                buttonsHtml += `<button class="panel-btn primary" data-act="next">${nextLabel}</button>`;
            }
        }

        panel.innerHTML = `
            <div class="panel-header" data-drag="true">
                <div class="panel-drag-handle">
                    <span class="drag-dots"></span>
                </div>
                <div class="panel-controls">
                    <button class="panel-control collapse" data-act="collapse" title="Minimize">
                        ${ICONS.MINIMIZE || '−'}
                    </button>
                    <button class="panel-control close" data-act="dismiss" title="Exit walkthrough">
                        ${ICONS.CLOSE || '×'}
                    </button>
                </div>
            </div>
            <div class="panel-content">
                <div class="panel-professor">
                    ${professorImgUrl ? `<img class="professor-img posture-${posture}" src="${escapeHtml(professorImgUrl)}" alt="Professor ZERO">` : ''}
                </div>
                <div class="panel-text">
                    <div class="panel-step-label">Step ${escapeHtml(String(step))} of ${escapeHtml(String(totalSteps))}</div>
                    <h3 class="panel-title">${escapeHtml(title)}</h3>
                    <p class="panel-body">${formattedBody}</p>
                    ${expandableHtml || ''}
                    ${objective ? `<div class="panel-objective"><span class="objective-label">Objective:</span> ${escapeHtml(objective)}</div>` : ''}
                </div>
            </div>
            <div class="panel-footer">
                <div class="panel-progress">${progressDots}</div>
                <div class="panel-actions">${buttonsHtml}</div>
            </div>
        `;

        this._bindPanelEvents(panel);
    },

    /**
     * Render collapsed state (minimized icon).
     * @private
     */
    _renderCollapsed(panel) {
        const professorImgUrl = getProfessorImgUrl();

        panel.innerHTML = `
            <div class="panel-collapsed" data-act="expand" title="Resume walkthrough">
                ${professorImgUrl ? `<img class="collapsed-professor" src="${escapeHtml(professorImgUrl)}" alt="Professor ZERO">` : ''}
                <span class="collapsed-badge">?</span>
            </div>
        `;

        panel.querySelector('[data-act="expand"]')?.addEventListener('click', () => {
            this.expand();
        });
    },

    /**
     * Show a confirmation dialog.
     * @param {object} options - Dialog options
     * @param {string} options.title - Dialog title
     * @param {string} options.body - Dialog body
     * @param {string} [options.confirmLabel] - Confirm button label
     * @param {string} [options.cancelLabel] - Cancel button label
     * @param {Function} options.onConfirm - Confirm handler
     * @param {Function} options.onCancel - Cancel handler
     */
    showConfirm(options) {
        const container = OverlayManager.getContainer();
        if (!container) return;

        // Remove existing dialog
        const existing = container.querySelector(`#${DIALOG_ID}`);
        if (existing) {
            existing.remove();
        }

        const {
            title = 'Confirm',
            body = '',
            confirmLabel = 'Confirm',
            cancelLabel = 'Cancel',
            onConfirm,
            onCancel
        } = options;

        const dialog = document.createElement('div');
        dialog.id = DIALOG_ID;
        dialog.className = 'tutorial-dialog-overlay';
        dialog.innerHTML = `
            <div class="tutorial-dialog">
                <h4 class="dialog-title">${escapeHtml(title)}</h4>
                <p class="dialog-body">${body}</p>
                <div class="dialog-actions">
                    <button class="dialog-btn secondary" data-act="cancel">${escapeHtml(cancelLabel)}</button>
                    <button class="dialog-btn primary" data-act="confirm">${escapeHtml(confirmLabel)}</button>
                </div>
            </div>
        `;

        container.appendChild(dialog);

        dialog.querySelector('[data-act="cancel"]')?.addEventListener('click', () => {
            dialog.remove();
            if (onCancel) onCancel();
        });

        dialog.querySelector('[data-act="confirm"]')?.addEventListener('click', () => {
            dialog.remove();
            if (onConfirm) onConfirm();
        });
    },

    /**
     * Collapse panel to minimized icon.
     */
    collapse() {
        if (Store.state?.settings?.ui) {
            Store.state.settings.ui.tutorialPanelCollapsed = true;
            Store.save();
        }

        const container = OverlayManager.getContainer();
        const panel = container?.querySelector(`#${PANEL_ID}`);
        if (panel) {
            this._renderCollapsed(panel);
        }
    },

    /**
     * Expand panel from minimized icon.
     */
    expand() {
        if (Store.state?.settings?.ui) {
            Store.state.settings.ui.tutorialPanelCollapsed = false;
            Store.save();
        }

        // Re-render with current options
        if (this._currentOptions) {
            const container = OverlayManager.getContainer();
            const panel = container?.querySelector(`#${PANEL_ID}`);
            if (panel) {
                this._renderExpanded(panel, this._currentOptions);
            }
        }
    },

    /**
     * Set panel position.
     * @param {number} x - X position (px from left)
     * @param {number} y - Y position (px from top)
     */
    setPosition(x, y) {
        const panel = OverlayManager.getContainer()?.querySelector(`#${PANEL_ID}`);
        if (panel) {
            panel.style.left = `${x}px`;
            panel.style.top = `${y}px`;
        }

        if (Store.state?.settings?.ui) {
            Store.state.settings.ui.tutorialPanelPos = { x, y };
            Store.save();
        }
    },

    /**
     * Bind panel button events.
     * @private
     */
    _bindPanelEvents(panel) {
        panel.querySelector('[data-act="next"]')?.addEventListener('click', () => {
            if (this._handlers?.onNext) this._handlers.onNext();
        });

        panel.querySelector('[data-act="prev"]')?.addEventListener('click', () => {
            if (this._handlers?.onBack) this._handlers.onBack();
        });

        panel.querySelector('[data-act="collapse"]')?.addEventListener('click', () => {
            this.collapse();
        });

        panel.querySelector('[data-act="dismiss"]')?.addEventListener('click', () => {
            if (this._handlers?.onDismiss) {
                this._handlers.onDismiss();
            }
        });

        // CTA buttons
        panel.querySelectorAll('[data-act="cta"]').forEach(btn => {
            btn.addEventListener('click', () => {
                const action = btn.dataset.ctaAction;
                if (this._handlers?.onCtaClick) {
                    this._handlers.onCtaClick(action);
                }
            });
        });
    },

    /**
     * Bind drag functionality.
     * @private
     */
    _bindDrag(panel) {
        let isDragging = false;
        let startX, startY, startLeft, startTop;

        const onMouseDown = (e) => {
            // Only drag from header
            if (!e.target.closest('[data-drag="true"]')) return;

            isDragging = true;
            startX = e.clientX;
            startY = e.clientY;
            startLeft = panel.offsetLeft;
            startTop = panel.offsetTop;

            panel.classList.add('dragging');
            e.preventDefault();
        };

        const onMouseMove = (e) => {
            if (!isDragging) return;

            const dx = e.clientX - startX;
            const dy = e.clientY - startY;

            const newLeft = Math.max(0, Math.min(window.innerWidth - panel.offsetWidth, startLeft + dx));
            const newTop = Math.max(0, Math.min(window.innerHeight - panel.offsetHeight, startTop + dy));

            panel.style.left = `${newLeft}px`;
            panel.style.top = `${newTop}px`;
        };

        const onMouseUp = () => {
            if (!isDragging) return;

            isDragging = false;
            panel.classList.remove('dragging');

            // Persist position
            this.setPosition(panel.offsetLeft, panel.offsetTop);
        };

        panel.addEventListener('mousedown', onMouseDown);
        document.addEventListener('mousemove', onMouseMove);
        document.addEventListener('mouseup', onMouseUp);
    },

    /**
     * Bind resize listener to reposition panel if it goes offscreen.
     * @private
     */
    _bindResize(panel) {
        const onResize = () => {
            const rect = panel.getBoundingClientRect();

            // If panel is off screen, reposition
            if (rect.right > window.innerWidth) {
                panel.style.left = `${Math.max(0, window.innerWidth - panel.offsetWidth - 20)}px`;
            }
            if (rect.bottom > window.innerHeight) {
                panel.style.top = `${Math.max(0, window.innerHeight - panel.offsetHeight - 20)}px`;
            }
        };

        window.addEventListener('resize', onResize);
    }
};
