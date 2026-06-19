/**
 * Spotlight - Non-blocking soft highlight system.
 *
 * Features:
 * - pointer-events: none (never blocks clicks)
 * - No full-screen backdrop dimming
 * - Soft pulsing glow around target element
 * - Auto-repositions on scroll/resize
 * - Auto-hides if target not found
 */

import { OverlayManager } from "./overlay.js";
import { Store } from "../store.js";

const SPOTLIGHT_ID = 'zero-spotlight';

export const Spotlight = {
    _targetEl: null,
    _scrollHandler: null,
    _resizeHandler: null,
    _animationFrame: null,

    /**
     * Show spotlight around a target element.
     * @param {HTMLElement} targetEl - Element to highlight
     * @param {object} options - Configuration options
     * @returns {boolean} True if spotlight shown, false if target not found
     */
    show(targetEl, options = {}) {
        // Check if spotlight is enabled in settings
        if (Store.state?.settings?.ui?.spotlightEnabled === false) {
            return false;
        }

        if (!targetEl) {
            console.warn('[ZERØ Spotlight] Target element not found');
            return false;
        }

        this._targetEl = targetEl;
        this._createSpotlight(options);
        this._bindRepositioning();
        this._reposition();

        return true;
    },

    /**
     * Hide and remove the spotlight.
     */
    hide() {
        const container = OverlayManager.getContainer();
        if (!container) return;

        const spotlight = container.querySelector(`#${SPOTLIGHT_ID}`);
        if (spotlight) {
            spotlight.remove();
        }

        this._unbindRepositioning();
        this._targetEl = null;
    },

    /**
     * Check if spotlight is currently visible.
     * @returns {boolean}
     */
    isVisible() {
        const container = OverlayManager.getContainer();
        return !!container?.querySelector(`#${SPOTLIGHT_ID}`);
    },

    /**
     * Manually trigger reposition (e.g., after DOM changes).
     */
    reposition() {
        this._reposition();
    },

    /**
     * Create the spotlight element.
     * @private
     */
    _createSpotlight(options) {
        const container = OverlayManager.getContainer();
        if (!container) return;

        // Remove existing spotlight
        const existing = container.querySelector(`#${SPOTLIGHT_ID}`);
        if (existing) existing.remove();

        const { variant = 'default' } = options;
        const variantClass = variant === 'elite' ? 'spotlight-elite' : '';

        const spotlight = document.createElement('div');
        spotlight.id = SPOTLIGHT_ID;
        spotlight.className = `spotlight-glow ${variantClass}`;
        spotlight.innerHTML = `
            <div class="spotlight-ring"></div>
            <div class="spotlight-pulse"></div>
        `;

        container.appendChild(spotlight);
    },

    /**
     * Reposition spotlight around target element.
     * @private
     */
    _reposition() {
        const container = OverlayManager.getContainer();
        if (!container || !this._targetEl) return;

        const spotlight = container.querySelector(`#${SPOTLIGHT_ID}`);
        if (!spotlight) return;

        // Check if target is still in DOM
        if (!document.body.contains(this._targetEl) && !OverlayManager.getShadowRoot()?.contains(this._targetEl)) {
            console.warn('[ZERØ Spotlight] Target element removed from DOM');
            this.hide();
            return;
        }

        const rect = this._targetEl.getBoundingClientRect();
        const padding = 8; // Padding around target

        spotlight.style.top = `${rect.top - padding}px`;
        spotlight.style.left = `${rect.left - padding}px`;
        spotlight.style.width = `${rect.width + padding * 2}px`;
        spotlight.style.height = `${rect.height + padding * 2}px`;
    },

    /**
     * Bind scroll and resize handlers for repositioning.
     * @private
     */
    _bindRepositioning() {
        this._unbindRepositioning();

        // Throttled reposition on scroll/resize
        const throttledReposition = () => {
            if (this._animationFrame) return;
            this._animationFrame = requestAnimationFrame(() => {
                this._reposition();
                this._animationFrame = null;
            });
        };

        this._scrollHandler = throttledReposition;
        this._resizeHandler = throttledReposition;

        window.addEventListener('scroll', this._scrollHandler, true);
        window.addEventListener('resize', this._resizeHandler);
    },

    /**
     * Unbind scroll and resize handlers.
     * @private
     */
    _unbindRepositioning() {
        if (this._scrollHandler) {
            window.removeEventListener('scroll', this._scrollHandler, true);
            this._scrollHandler = null;
        }

        if (this._resizeHandler) {
            window.removeEventListener('resize', this._resizeHandler);
            this._resizeHandler = null;
        }

        if (this._animationFrame) {
            cancelAnimationFrame(this._animationFrame);
            this._animationFrame = null;
        }
    }
};
