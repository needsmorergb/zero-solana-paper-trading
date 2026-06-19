/**
 * DOM Selectors - Platform-agnostic DOM element selectors.
 *
 * These selectors abstract platform-specific DOM structures (Axiom vs Padre)
 * and provide fallback behavior when elements are not found.
 *
 * All methods return null gracefully if elements are missing.
 */

import { OverlayManager } from "../ui/overlay.js";
import { IDS } from "../ui/ids.js";

export const DOMSelectors = {
    /**
     * Get the wallet connect button element.
     * @returns {HTMLElement|null}
     */
    getWalletConnectEl() {
        try {
            // Axiom: data-testid attribute
            let el = document.querySelector('[data-testid="wallet-connect"]');
            if (el) return el;

            // Axiom: class-based fallback
            el = document.querySelector('.wallet-adapter-button, [class*="WalletConnect"]');
            if (el) return el;

            // Padre: class-based
            el = document.querySelector('.wallet-connect-button, [class*="ConnectWallet"]');
            if (el) return el;

            // Generic: any button with "connect" in text
            const buttons = document.querySelectorAll('button');
            for (const btn of buttons) {
                if (btn.textContent?.toLowerCase().includes('connect wallet')) {
                    return btn;
                }
            }

            return null;
        } catch (e) {
            console.warn('[ZERO DOMSelectors] getWalletConnectEl error:', e);
            return null;
        }
    },

    /**
     * Get the ZERO buy button element.
     * @returns {HTMLElement|null}
     */
    getBuyButtonEl() {
        try {
            const root = OverlayManager.getShadowRoot();
            if (!root) return null;

            // Try specific ID first
            let el = root.querySelector('#paper-buy-btn');
            if (el) return el;

            // Try data-act attribute
            el = root.querySelector('[data-act="buy"]');
            if (el) return el;

            // Try class-based
            el = root.querySelector('.buy-btn, .zero-buy-btn');
            return el || null;
        } catch (e) {
            console.warn('[ZERO DOMSelectors] getBuyButtonEl error:', e);
            return null;
        }
    },

    /**
     * Get the ZERO sell button element.
     * @returns {HTMLElement|null}
     */
    getSellButtonEl() {
        try {
            const root = OverlayManager.getShadowRoot();
            if (!root) return null;

            let el = root.querySelector('#paper-sell-btn');
            if (el) return el;

            el = root.querySelector('[data-act="sell"]');
            if (el) return el;

            el = root.querySelector('.sell-btn, .zero-sell-btn');
            return el || null;
        } catch (e) {
            console.warn('[ZERO DOMSelectors] getSellButtonEl error:', e);
            return null;
        }
    },

    /**
     * Get the trade amount input element.
     * @returns {HTMLElement|null}
     */
    getAmountInputEl() {
        try {
            const root = OverlayManager.getShadowRoot();
            if (!root) return null;

            let el = root.querySelector('#paper-amount-input');
            if (el) return el;

            el = root.querySelector('[data-k="amount"]');
            if (el) return el;

            el = root.querySelector('input[type="number"].amount-input');
            return el || null;
        } catch (e) {
            console.warn('[ZERO DOMSelectors] getAmountInputEl error:', e);
            return null;
        }
    },

    /**
     * Get the PnL HUD element.
     * @returns {HTMLElement|null}
     */
    getPnLHudEl() {
        try {
            const root = OverlayManager.getShadowRoot();
            if (!root) return null;

            return root.querySelector('#' + IDS.pnlHud) || null;
        } catch (e) {
            console.warn('[ZERO DOMSelectors] getPnLHudEl error:', e);
            return null;
        }
    },

    /**
     * Get the Buy HUD element.
     * @returns {HTMLElement|null}
     */
    getBuyHudEl() {
        try {
            const root = OverlayManager.getShadowRoot();
            if (!root) return null;

            return root.querySelector('#' + IDS.buyHud) || null;
        } catch (e) {
            console.warn('[ZERO DOMSelectors] getBuyHudEl error:', e);
            return null;
        }
    },

    /**
     * Get the Session Control Panel element.
     * @returns {HTMLElement|null}
     */
    getSessionPanelEl() {
        try {
            const root = OverlayManager.getShadowRoot();
            if (!root) return null;

            return root.querySelector('#session-control-panel') || null;
        } catch (e) {
            console.warn('[ZERO DOMSelectors] getSessionPanelEl error:', e);
            return null;
        }
    },

    /**
     * Get the ZERO banner element.
     * @returns {HTMLElement|null}
     */
    getBannerEl() {
        try {
            const root = OverlayManager.getShadowRoot();
            if (!root) return null;

            return root.querySelector('#' + IDS.banner) || null;
        } catch (e) {
            console.warn('[ZERO DOMSelectors] getBannerEl error:', e);
            return null;
        }
    },

    /**
     * Get an element by onboarding target key.
     * @param {string} targetKey - Key from STEPS[].target
     * @returns {HTMLElement|null}
     */
    getByTargetKey(targetKey) {
        const mapping = {
            'wallet-connect': () => this.getWalletConnectEl(),
            'session-panel': () => this.getSessionPanelEl(),
            'amount-input': () => this.getAmountInputEl(),
            'buy-btn': () => this.getBuyButtonEl(),
            'sell-btn': () => this.getSellButtonEl(),
            'pnl-hud': () => this.getPnLHudEl(),
            'buy-hud': () => this.getBuyHudEl(),
            'banner': () => this.getBannerEl()
        };

        const getter = mapping[targetKey];
        if (getter) {
            return getter();
        }

        console.warn('[ZERO DOMSelectors] Unknown target key:', targetKey);
        return null;
    },

    /**
     * Check if a target element exists in the DOM.
     * @param {string} targetKey - Key from STEPS[].target
     * @returns {boolean}
     */
    targetExists(targetKey) {
        return this.getByTargetKey(targetKey) !== null;
    }
};
