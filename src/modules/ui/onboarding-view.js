/**
 * Onboarding View - UI orchestration for the gated tutorial system.
 *
 * Orchestrates:
 *   - TutorialPanel (floating instruction panel)
 *   - Spotlight (non-blocking soft glow)
 *   - ElitePreviewWindow (side panel for Elite features)
 *
 * Uses OnboardingController for state and step definitions.
 * Never blocks Buy/Sell buttons - all spotlights are pointer-events: none.
 */

import { Store } from "../store.js";
import { OverlayManager, IDS } from "./overlay.js";
import { OnboardingController, PATHS } from "../core/onboarding-controller.js";
import { TutorialPanel } from "./tutorial-panel.js";
import { Spotlight } from "./spotlight.js";
import { ElitePreviewWindow } from "./elite-preview-window.js";
import { Professor } from "./professor.js";
import { Market } from "../core/market.js";
import { queryHostElement, isOnTokenPage } from "../core/selectors.js";
import { escapeHtml } from "../../utils/sanitize.js";

/**
 * Phase 36 ENTRY-08: render an optional 'What is this?' expandable card for steps
 * that carry an `expandable` property (currently only the pick-token entry step).
 * Uses native HTML <details>/<summary> for built-in disclosure behavior — no event
 * handlers, no JS state. Returns '' when the step has no expandable so callers can
 * unconditionally interpolate into the panel template.
 *
 * Newlines in section bodies are converted to <br> for readability (matching the
 * tutorial panel body's `\n -> <br>` convention). All user-facing text is escaped
 * via escapeHtml to prevent injection from a future remote-config feed.
 *
 * @param {{ title?: string, sections?: Array<{ title?: string, body?: string }> }} expandable
 * @returns {string} HTML markup or '' when input is missing/invalid
 * @private
 */
function renderExpandable(expandable) {
    if (!expandable || !Array.isArray(expandable.sections) || expandable.sections.length === 0) {
        return '';
    }
    const sections = expandable.sections.map((s, i) => {
        const safeTitle = escapeHtml(s?.title || '');
        const safeBody = escapeHtml(s?.body || '').replace(/\n/g, '<br>');
        return `
            <details class="onboarding-expandable-section" data-testid="onboarding-expandable-section-${i}">
                <summary>${safeTitle}</summary>
                <div class="onboarding-expandable-body">${safeBody}</div>
            </details>
        `;
    }).join('');
    const safeOuterTitle = escapeHtml(expandable.title || 'More info');
    return `
        <details class="onboarding-expandable" data-testid="onboarding-expandable">
            <summary class="onboarding-expandable-title">${safeOuterTitle}</summary>
            <div class="onboarding-expandable-content">${sections}</div>
        </details>
    `;
}

/**
 * Map step spotlight targets to elements.
 * Targets can be ZERO UI elements (in shadow DOM) or host page elements.
 */
const TARGET_MAP = {
    // ZERO UI elements (shadow DOM)
    'banner': () => OverlayManager.getShadowRoot()?.getElementById(IDS.banner),
    'buy-hud': () => OverlayManager.getShadowRoot()?.getElementById(IDS.buyHud),
    'pnl-hud': () => OverlayManager.getShadowRoot()?.getElementById(IDS.pnlHud),
    'scc-input': () => OverlayManager.getShadowRoot()?.getElementById(IDS.buyHud)?.querySelector('input'),
    // Host page elements (via platform selectors)
    'buy-button': () => queryHostElement('buyButton'),
    'sell-button': () => queryHostElement('sellButton'),
    'amount-input': () => queryHostElement('amountInput'),
    'token-list': () => queryHostElement('tokenList'),
    'wallet-area': () => queryHostElement('walletArea')
};

/**
 * Get element for spotlight target.
 * @param {string} targetKey - Target key from step definition
 * @returns {HTMLElement|null}
 */
const getTargetElement = (targetKey) => {
    if (!targetKey) return null;
    const getter = TARGET_MAP[targetKey];
    return getter ? getter() : null;
};

/**
 * Elite feature IDs for preview window.
 */
const ELITE_FEATURES = ['stats', 'insights', 'replay', 'context', 'controls', 'showcase'];

export const OnboardingView = {
    _pollingInterval: null,
    _resizeHandler: null,
    _scrollHandler: null,
    _previewShownThisStep: false,
    _stepEntryTimestamp: 0,

    /**
     * Initialize onboarding view.
     * Checks if onboarding should be shown and renders appropriate UI.
     * @returns {boolean} True if onboarding is active
     */
    init() {
        // Check if we should show onboarding
        const onboarding = Store.state?.settings?.onboarding;
        if (!onboarding) return false;

        // Skip if completed, skipped, or hard dismissed
        if (onboarding.completed || onboarding.skipped || onboarding.hardDismissed) {
            return false;
        }

        // If no path selected yet, wait for welcome tab flow
        if (!onboarding.path) {
            return false;
        }

        // If phase is 'outside', user is in welcome tab - do not show DEX UI
        if (onboarding.phase === 'outside') {
            return false;
        }

        // Show the tutorial UI
        this.renderCurrentStep();
        return true;
    },

    /**
     * Render the current step based on controller state.
     */
    renderCurrentStep() {
        const step = OnboardingController.getCurrentStep();

        if (!step) {
            // No more steps - complete onboarding
            this.cleanup();
            OnboardingController.complete();
            this._showCompletionToast();
            return;
        }

        // Reset preview shown flag for each new step
        this._resetPreviewShownFlag();
        this._stepEntryTimestamp = Date.now(); // ONBD-03: track step entry for time_on_step_ms

        // Set professor posture
        if (step.posture) {
            Professor.setPosture(step.posture);
        }

        // Render based on step type
        switch (step.type) {
            case 'info':
                this._renderInfoStep(step);
                break;
            case 'gate':
                this._renderGateStep(step);
                break;
            case 'elite':
                this._renderElitePreviewStep(step);
                break;
            case 'elite-showcase':
                this._renderEliteShowcaseStep(step);
                break;
            case 'cta':
                this._renderCtaStep(step);
                break;
            default:
                console.warn('[ZERO Onboarding] Unknown step type:', step.type);
                this._renderInfoStep(step);
        }

        // After main step render, inject in-context Elite previews if marker is set
        if (step.inContextPreview === 'behavioral-alert') {
            this._renderInContextBehavioralAlertPreview(step);
        } else if (step.inContextPreview === 'insights') {
            this._renderInContextInsightsPreview(step);
        }
    },

    /**
     * Render an informational step (no gating).
     * @param {object} step - Step definition
     * @private
     */
    _renderInfoStep(step) {
        const stepIndex = OnboardingController.getCurrentStepIndex();
        const totalSteps = OnboardingController.getTotalSteps();

        // Show spotlight if target specified
        if (step.spotlight?.target) {
            const targetEl = getTargetElement(step.spotlight.target);
            if (targetEl || step.spotlight.allowNull) {
                Spotlight.show(targetEl, {
                    padding: step.spotlight.padding || 12,
                    breathe: true
                });
                this._setupRepositionHandlers();
            }
        } else {
            Spotlight.hide();
        }

        // Show tutorial panel
        TutorialPanel.mount({
            step: stepIndex + 1,
            totalSteps,
            title: step.title,
            body: step.body,
            objective: step.objective,
            // Phase 36 ENTRY-08: optional 'What is this?' expandable card.
            expandableHtml: renderExpandable(step.expandable),
            posture: step.posture || 'neutral',
            showBack: stepIndex > 0,
            showNext: true,
            nextLabel: stepIndex === totalSteps - 1 ? 'Finish' : 'Next',
            ctaButtons: step.ctaButtons,
            ctaInline: !!step.ctaInline,
            onCtaClick: (action) => this._handleInfoCta(action),
            onNext: () => this._handleNext(),
            onBack: () => this._handleBack(),
            onDismiss: () => this._handleDismiss()
        });
    },

    /**
     * Render a gated step (waits for user action).
     * @param {object} step - Step definition with gate property
     * @private
     */
    _renderGateStep(step) {
        const stepIndex = OnboardingController.getCurrentStepIndex();
        const totalSteps = OnboardingController.getTotalSteps();

        // Show spotlight if target specified
        if (step.spotlight?.target) {
            const targetEl = getTargetElement(step.spotlight.target);
            if (targetEl || step.spotlight.allowNull) {
                Spotlight.show(targetEl, {
                    padding: step.spotlight.padding || 12,
                    breathe: true
                });
                this._setupRepositionHandlers();
            }
        } else {
            Spotlight.hide();
        }

        // Check if gate is already satisfied
        if (OnboardingController.checkGate(step.gate?.fn)) {
            // Gate passed - auto advance after brief delay
            setTimeout(() => {
                OnboardingController.advanceStep();
                this.renderCurrentStep();
            }, 300);
            return;
        }

        // Show tutorial panel with waiting indicator
        TutorialPanel.mount({
            step: stepIndex + 1,
            totalSteps,
            title: step.title,
            body: step.body,
            objective: step.objective,
            // Phase 36 ENTRY-08: optional 'What is this?' expandable card.
            // The pick-token entry step carries this; other gate steps pass through ''.
            expandableHtml: renderExpandable(step.expandable),
            posture: step.posture || 'instruct',
            showBack: stepIndex > 0,
            showNext: false,
            waiting: true,
            waitingMessage: step.gate?.message || 'Complete the action to continue',
            onBack: () => this._handleBack(),
            onDismiss: () => this._handleDismiss()
        });

        // Start polling for gate condition
        this._startGatePolling(step);
    },

    /**
     * Render an Elite preview step.
     * @param {object} step - Step definition with preview property
     * @private
     */
    _renderElitePreviewStep(step) {
        const stepIndex = OnboardingController.getCurrentStepIndex();
        const totalSteps = OnboardingController.getTotalSteps();
        const featureId = step.eliteFeature || 'stats';
        const featureIndex = ELITE_FEATURES.indexOf(featureId);

        // Hide spotlight for Elite previews
        Spotlight.hide();

        // Show Elite preview window
        ElitePreviewWindow.show(featureId, {
            onClose: () => this._handleNext(),
            onNext: featureIndex < ELITE_FEATURES.length - 1 ? () => this._handleNext() : null,
            onPrev: featureIndex > 0 ? () => this._handleBack() : null
        });

        // Show tutorial panel
        TutorialPanel.mount({
            step: stepIndex + 1,
            totalSteps,
            title: step.title,
            body: step.body,
            posture: 'elite',
            showBack: stepIndex > 0,
            showNext: true,
            nextLabel: stepIndex === totalSteps - 1 ? 'Finish' : 'Next',
            onNext: () => this._handleNext(),
            onBack: () => this._handleBack(),
            onDismiss: () => this._handleDismiss()
        });
    },

    /**
     * Render the final CTA step.
     * @param {object} step - Step definition
     * @private
     */
    _renderCtaStep(step) {
        const stepIndex = OnboardingController.getCurrentStepIndex();
        const totalSteps = OnboardingController.getTotalSteps();

        // Hide spotlight and Elite preview
        Spotlight.hide();
        ElitePreviewWindow.hide();

        // Show tutorial panel with CTA buttons
        TutorialPanel.mount({
            step: stepIndex + 1,
            totalSteps,
            title: step.title,
            body: step.body,
            posture: step.posture || 'elite',
            showBack: stepIndex > 0,
            showNext: false,
            ctaButtons: [
                { label: 'Get Elite', action: 'upgrade', primary: true },
                { label: 'Continue Free', action: 'continue-free', primary: false }
            ],
            onCtaClick: (action) => this._handleCtaClick(action),
            onBack: () => this._handleBack(),
            onDismiss: () => this._handleDismiss()
        });
    },

    /**
     * Render the Elite Showcase step — recaps all 4 Elite features with a paywall CTA.
     * @param {object} step - Step definition
     * @private
     */
    _renderEliteShowcaseStep(step) {
        const stepIndex = OnboardingController.getCurrentStepIndex();
        const totalSteps = OnboardingController.getTotalSteps();

        // Hide spotlight for showcase
        Spotlight.hide();

        // Show Elite preview window with showcase aggregate
        ElitePreviewWindow.show('showcase', {
            onClose: () => this._handleNext()
        });

        // Mark preview as shown for 04-03 analytics
        this.markPreviewShown();

        // Show tutorial panel with paywall CTA
        TutorialPanel.mount({
            step: stepIndex + 1,
            totalSteps,
            title: step.title,
            body: step.body,
            objective: step.objective,
            posture: 'elite',
            showBack: stepIndex > 0,
            showNext: false,
            ctaButtons: [
                { label: step.buttons?.primary || 'Try Elite Free', action: 'upgrade-showcase', primary: true },
                { label: step.buttons?.secondary || 'Continue Free', action: 'continue-free', primary: false }
            ],
            onCtaClick: async (action) => {
                if (action === 'upgrade-showcase') {
                    await OnboardingController.complete();
                    this.cleanup();
                    try {
                        const { Paywall } = await import('./paywall.js');
                        Paywall.showUpgradeModal('onboarding_elite_showcase');
                    } catch (e) {
                        console.warn('[ZERO Onboarding] Could not open paywall:', e);
                    }
                } else {
                    await OnboardingController.complete();
                    this.cleanup();
                }
                if (window.ZeroHUD?.renderAll) {
                    window.ZeroHUD.renderAll();
                }
            },
            onBack: () => this._handleBack(),
            onDismiss: () => this._handleDismiss()
        });
    },

    /**
     * Render an in-context behavioral alert preview card injected into the tutorial panel body.
     * Shows a real recent alert from the active session, or a scripted fallback.
     * @param {object} step - Step definition
     * @private
     */
    _renderInContextBehavioralAlertPreview(step) {
        const container = OverlayManager.getContainer();
        if (!container) {
            console.warn('[ZERO Onboarding] behavioral alert preview: no overlay container');
            return;
        }

        const panel = container.querySelector('#zero-tutorial-panel');
        if (!panel) {
            console.warn('[ZERO Onboarding] behavioral alert preview: no tutorial panel found');
            return;
        }

        const panelBody = panel.querySelector('.panel-body');
        if (!panelBody) {
            console.warn('[ZERO Onboarding] behavioral alert preview: no panel-body element found');
            return;
        }

        // Get real alert from active session (within last 30s), or use scripted fallback
        const session = Store.getActiveSession();
        const recentAlert = session?.activeAlerts?.find(a => Date.now() - a.ts < 30000);
        const alert = recentAlert || { type: 'FOMO', message: "You're trading fast — slow down and check your plan." };

        // Find the elite_showcase step index for jump CTA
        const showcaseIndex = this._findEliteShowcaseIndex();

        const previewCard = document.createElement('div');
        previewCard.className = 'onboarding-in-context-preview behavioral-alert-preview';
        previewCard.style.cssText = 'margin-top:12px;padding:10px 12px;background:rgba(255,180,0,0.1);border:1px solid rgba(255,180,0,0.35);border-radius:6px;font-size:12px;line-height:1.4;';
        previewCard.innerHTML = `
            <div style="display:flex;align-items:center;gap:6px;margin-bottom:6px;">
                <span style="font-size:10px;font-weight:600;color:#f0a800;letter-spacing:0.05em;text-transform:uppercase;">Elite: Behavioral Alert</span>
                <span style="font-size:9px;padding:1px 5px;background:rgba(255,180,0,0.2);border-radius:3px;color:#f0a800;">Preview</span>
            </div>
            <p style="margin:0 0 8px;color:#e0c97a;">${alert.type ? `<strong>${alert.type}:</strong> ` : ''}${alert.message}</p>
            <button data-act="jump-to-showcase" style="font-size:11px;padding:4px 10px;background:rgba(255,180,0,0.2);border:1px solid rgba(255,180,0,0.4);border-radius:4px;color:#f0a800;cursor:pointer;">Jump to Elite &rarr;</button>
        `;

        previewCard.querySelector('[data-act="jump-to-showcase"]')?.addEventListener('click', () => {
            this._jumpToEliteShowcase(showcaseIndex);
        });

        panelBody.appendChild(previewCard);

        // Mark preview as shown for 04-03 analytics
        this.markPreviewShown();
    },

    /**
     * Render an in-context Insights preview card injected into the tutorial panel body.
     * Shows the real discipline score from the active session, or a scripted fallback.
     * @param {object} step - Step definition
     * @private
     */
    _renderInContextInsightsPreview(step) {
        const container = OverlayManager.getContainer();
        if (!container) {
            console.warn('[ZERO Onboarding] insights preview: no overlay container');
            return;
        }

        const panel = container.querySelector('#zero-tutorial-panel');
        if (!panel) {
            console.warn('[ZERO Onboarding] insights preview: no tutorial panel found');
            return;
        }

        const panelBody = panel.querySelector('.panel-body');
        if (!panelBody) {
            console.warn('[ZERO Onboarding] insights preview: no panel-body element found');
            return;
        }

        // Get real discipline score, or use scripted fallback
        const session = Store.getActiveSession();
        const score = session?.disciplineScore ?? 72;
        const scoreColor = score >= 80 ? '#4ade80' : score >= 60 ? '#f0a800' : '#f87171';

        // Find the elite_showcase step index for jump CTA
        const showcaseIndex = this._findEliteShowcaseIndex();

        const previewCard = document.createElement('div');
        previewCard.className = 'onboarding-in-context-preview insights-preview';
        previewCard.style.cssText = 'margin-top:12px;padding:10px 12px;background:rgba(100,150,255,0.1);border:1px solid rgba(100,150,255,0.3);border-radius:6px;font-size:12px;line-height:1.4;';
        previewCard.innerHTML = `
            <div style="display:flex;align-items:center;gap:6px;margin-bottom:6px;">
                <span style="font-size:10px;font-weight:600;color:#7aa8f0;letter-spacing:0.05em;text-transform:uppercase;">Elite: Insights</span>
                <span style="font-size:9px;padding:1px 5px;background:rgba(100,150,255,0.2);border-radius:3px;color:#7aa8f0;">Preview</span>
            </div>
            <div style="display:flex;align-items:center;gap:10px;margin-bottom:8px;">
                <span style="font-size:28px;font-weight:700;color:${scoreColor};line-height:1;">${score}</span>
                <div>
                    <div style="font-size:11px;font-weight:600;color:#b0c4e8;">Discipline Score</div>
                    <div style="font-size:10px;color:#7a90b0;">Elite tracks patterns that cost you money</div>
                </div>
            </div>
            <button data-act="jump-to-showcase" style="font-size:11px;padding:4px 10px;background:rgba(100,150,255,0.2);border:1px solid rgba(100,150,255,0.4);border-radius:4px;color:#7aa8f0;cursor:pointer;">See full Insights &rarr;</button>
        `;

        previewCard.querySelector('[data-act="jump-to-showcase"]')?.addEventListener('click', () => {
            this._jumpToEliteShowcase(showcaseIndex);
        });

        panelBody.appendChild(previewCard);

        // Mark preview as shown for 04-03 analytics
        this.markPreviewShown();
    },

    /**
     * Find the index of the elite-showcase step in the current path's steps array.
     * @returns {number} Step index, or -1 if not found
     * @private
     */
    _findEliteShowcaseIndex() {
        const onboarding = Store.state?.settings?.onboarding;
        if (!onboarding?.path) return -1;

        // Scan steps via controller — temporarily mutate step index, always restore
        const total = OnboardingController.getTotalSteps();
        const savedIndex = onboarding.step;

        for (let i = 0; i < total; i++) {
            onboarding.step = i;
            const s = OnboardingController.getCurrentStep();
            onboarding.step = savedIndex;
            if (s?.id === 'elite-showcase') return i;
        }
        return -1;
    },

    /**
     * Jump to the elite_showcase step (used by in-context CTA buttons).
     * @param {number} targetIndex - Index of elite_showcase step
     * @private
     */
    _jumpToEliteShowcase(targetIndex) {
        if (targetIndex < 0) {
            // Fallback: advance through remaining steps
            this._handleNext();
            return;
        }

        const onboarding = Store.state?.settings?.onboarding;
        if (!onboarding) return;

        this._stopGatePolling();
        onboarding.step = targetIndex;
        onboarding.lastSeenAt = Date.now();
        Store.save();
        this.renderCurrentStep();
    },

    /**
     * Mark that an in-context Elite preview was shown for the current step.
     * Called from preview rendering paths. Read by 04-03 analytics integration.
     */
    markPreviewShown() {
        this._previewShownThisStep = true;
    },

    /**
     * Check if an in-context Elite preview was shown for the current step.
     * @returns {boolean}
     */
    wasPreviewShown() {
        return this._previewShownThisStep;
    },

    /**
     * Get elapsed time on the current step in milliseconds.
     * Used by 04-03 analytics integration for time_on_step_ms calculation.
     * @returns {number} Milliseconds since step entry, or 0 if not tracking
     */
    getTimeOnCurrentStepMs() {
        if (!this._stepEntryTimestamp) return 0;
        return Date.now() - this._stepEntryTimestamp;
    },

    /**
     * Reset the per-step preview shown flag.
     * Called at the start of each renderCurrentStep() call.
     * @private
     */
    _resetPreviewShownFlag() {
        this._previewShownThisStep = false;
    },

    /**
     * Handle Next button click.
     * @private
     */
    async _handleNext() {
        this._stopGatePolling();
        await OnboardingController.advanceStep();
        this.renderCurrentStep();
    },

    /**
     * Handle Back button click.
     * @private
     */
    async _handleBack() {
        this._stopGatePolling();
        await OnboardingController.previousStep();
        this.renderCurrentStep();
    },

    /**
     * Handle dismiss (X button) with confirmation.
     * @private
     */
    async _handleDismiss() {
        // Show confirmation in tutorial panel
        TutorialPanel.showConfirm({
            title: 'Exit Tutorial?',
            body: 'You can restart the tutorial anytime from Settings.',
            confirmLabel: 'Exit',
            cancelLabel: 'Stay',
            onConfirm: async () => {
                await OnboardingController.hardDismiss();
                this.cleanup();
                if (window.ZeroHUD?.renderAll) {
                    window.ZeroHUD.renderAll();
                }
            },
            onCancel: () => {
                // Re-render current step
                this.renderCurrentStep();
            }
        });
    },

    /**
     * Handle CTA clicks on info steps (non-elite flow)
     * @param {string} action
     * @private
     */
    _handleInfoCta(action) {
        if (!action) return;

        if (action === 'skip') {
            this._handleNext();
            return;
        }

        const map = {
            'show-wallet': 'wallet-area',
            'open-wallet': 'wallet-area',
            'open-signup': 'wallet-area',
            'open-login': 'wallet-area'
        };

        const targetKey = map[action];
        if (!targetKey) return;

        const el = getTargetElement(targetKey);
        if (el) {
            try {
                el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            } catch {}

            Spotlight.show(el, { padding: 12, breathe: true });

            if (action.startsWith('open')) {
                try { el.click(); } catch {}
            }
        }
    },

    /**
     * Handle CTA button click.
     * @param {string} action - 'upgrade' or 'continue-free'
     * @private
     */
    async _handleCtaClick(action) {
        await OnboardingController.complete();
        this.cleanup();

        if (action === 'upgrade') {
            // Open upgrade flow
            try {
                const { Paywall } = await import('./paywall.js');
                Paywall.showUpgradeModal('elite-onboarding');
            } catch (e) {
                console.warn('[ZERO Onboarding] Could not open paywall:', e);
            }
        }

        if (window.ZeroHUD?.renderAll) {
            window.ZeroHUD.renderAll();
        }
    },

    /**
     * Start polling for gate condition.
     * @param {object} step - Step with gate definition
     * @private
     */
    _startGatePolling(step) {
        this._stopGatePolling();

        this._pollingInterval = setInterval(() => {
            if (OnboardingController.checkGate(step.gate?.fn)) {
                this._stopGatePolling();
                // Gate passed - advance
                OnboardingController.advanceStep();
                this.renderCurrentStep();
            }
        }, 500);
    },

    /**
     * Stop gate polling.
     * @private
     */
    _stopGatePolling() {
        if (this._pollingInterval) {
            clearInterval(this._pollingInterval);
            this._pollingInterval = null;
        }
    },

    /**
     * Setup handlers to reposition spotlight on scroll/resize.
     * @private
     */
    _setupRepositionHandlers() {
        this._cleanupRepositionHandlers();

        this._resizeHandler = () => Spotlight.reposition();
        this._scrollHandler = () => Spotlight.reposition();

        window.addEventListener('resize', this._resizeHandler);
        window.addEventListener('scroll', this._scrollHandler, true);
    },

    /**
     * Cleanup reposition handlers.
     * @private
     */
    _cleanupRepositionHandlers() {
        if (this._resizeHandler) {
            window.removeEventListener('resize', this._resizeHandler);
            this._resizeHandler = null;
        }
        if (this._scrollHandler) {
            window.removeEventListener('scroll', this._scrollHandler, true);
            this._scrollHandler = null;
        }
    },

    /**
     * Show completion toast.
     * @private
     */
    _showCompletionToast() {
        const root = OverlayManager.getShadowRoot();
        if (!root) return;

        const toast = document.createElement('div');
        toast.className = 'onboarding-toast';
        toast.innerHTML = `
            <span class="toast-message">You are ready. Good luck!</span>
        `;

        (root.getElementById("paper-shadow-container") || root).appendChild(toast);

        // Auto-remove after 4s
        setTimeout(() => {
            toast.classList.add('fade-out');
            setTimeout(() => toast.remove(), 300);
        }, 4000);
    },

    /**
     * Clean up all onboarding UI.
     * @param {string} [reason] - Why cleanup is being called ('navigation' | 'teardown' | undefined).
     *   Propagated to OnboardingController.stopGatePolling so the onAbandoned hook fires
     *   with the correct reason when cleanup originates from navigation.
     */
    cleanup(reason) {
        this._stopGatePolling();
        this._cleanupRepositionHandlers();
        try {
            OnboardingController.stopGatePolling(reason);
        } catch (e) {
            console.warn('[ZERØ Onboarding] cleanup: controller.stopGatePolling failed', e);
        }
        TutorialPanel.unmount();
        Spotlight.hide();
        ElitePreviewWindow.hide();
    },

    /**
     * Force refresh the current step (e.g., after page navigation).
     */
    refresh() {
        if (this.isActive()) {
            this.renderCurrentStep();
        }
    },

    /**
     * Check if onboarding is currently active.
     * @returns {boolean}
     */
    isActive() {
        const onboarding = Store.state?.settings?.onboarding;
        if (!onboarding) return false;

        return (
            onboarding.path &&
            !onboarding.completed &&
            !onboarding.skipped &&
            !onboarding.hardDismissed &&
            onboarding.phase !== 'outside'
        );
    }
};
