/**
 * Platform Selectors - DOM selectors for Axiom and Padre trading terminals.
 *
 * Used by onboarding to locate:
 * - Buy/Sell buttons
 * - Amount input fields
 * - Token list
 * - Wallet/Login areas
 * - Trade panel elements
 *
 * NOTE: These selectors target the HOST PAGE elements, not ZERO's UI.
 * ZERO's UI elements are in shadow DOM and use IDS from overlay.js.
 */

/**
 * Platform-specific selectors.
 * Keys are selector names, values are CSS selector strings.
 */
export const SELECTORS = {
    axiom: {
        // Trade buttons (platform buttons, not ZERO's)
        buyButton: 'button[data-side="buy"], .trade-form button.buy-button, [class*="BuyButton"], button:has-text("Buy")',
        sellButton: 'button[data-side="sell"], .trade-form button.sell-button, [class*="SellButton"], button:has-text("Sell")',

        // Amount/size input
        amountInput: 'input[name="amount"], input[placeholder*="Amount"], input[placeholder*="SOL"], .amount-input input, [class*="AmountInput"] input',

        // Token list / search
        tokenList: '.token-list, .trending-tokens, [class*="TokenList"], [class*="Trending"], .watchlist',
        tokenSearch: 'input[placeholder*="Search"], input[placeholder*="Token"], [class*="SearchInput"]',

        // Wallet / Login area
        walletArea: '[class*="WalletConnect"], [class*="ConnectButton"], button:has-text("Connect"), button:has-text("Connect Wallet"), button:has-text("Sign Up"), button:has-text("Log in"), button:has-text("Login"), button:has-text("Wallets"), button:has-text("Wallet"), .login-btn',
        walletButton: 'button[class*="wallet"], button:has-text("Connect Wallet"), button:has-text("Connect"), button:has-text("Sign Up"), button:has-text("Log in"), button:has-text("Login"), button:has-text("Wallets"), button:has-text("Wallet")',

        // Chart / Token page indicators
        chartContainer: '[class*="TradingView"], [class*="Chart"], .chart-container, #tradingview_widget_wrapper',
        tokenHeader: '[class*="TokenHeader"], .token-info, .token-name',

        // Trade panel container
        tradePanel: '[class*="TradePanel"], [class*="SwapPanel"], .swap-container, .trade-form',

        // Percent buttons (for sell)
        percentButtons: '[class*="PercentButton"], button[data-percent], .percent-btn'
    },

    padre: {
        // Trade buttons
        buyButton: 'button[data-action="buy"], [class*="buy-btn"], button.buy',
        sellButton: 'button[data-action="sell"], [class*="sell-btn"], button.sell',

        // Amount input
        amountInput: 'input[type="number"][name="amount"], input[placeholder*="Amount"], .swap-input input',

        // Token list
        tokenList: '[class*="token-list"], .trending, .watchlist',
        tokenSearch: 'input[placeholder*="Search"], .search-input',

        // Wallet area
        walletArea: '[class*="wallet"], .connect-wallet, button:has-text("Connect"), button:has-text("Connect Wallet"), button:has-text("Sign Up"), button:has-text("Log in"), button:has-text("Login"), button:has-text("Wallets"), button:has-text("Wallet")',
        walletButton: 'button.connect-wallet, [class*="ConnectWallet"], button:has-text("Connect"), button:has-text("Connect Wallet"), button:has-text("Sign Up"), button:has-text("Log in"), button:has-text("Login"), button:has-text("Wallets"), button:has-text("Wallet")',

        // Chart
        chartContainer: '[class*="chart"], .tradingview-widget, iframe[src*="tradingview"]',
        tokenHeader: '[class*="token-info"], .token-header',

        // Trade panel
        tradePanel: '[class*="trade-panel"], .swap-panel',

        // Percent buttons
        percentButtons: '.percent-buttons button, [data-percent]'
    }
};

/**
 * Detect current platform based on hostname.
 * @returns {'axiom'|'padre'|null}
 */
export function detectPlatform() {
    const hostname = window.location.hostname;

    if (hostname.includes('axiom.trade')) {
        return 'axiom';
    }
    if (hostname.includes('padre.gg') || hostname.includes('trade.padre')) {
        return 'padre';
    }

    return null;
}

/**
 * Get selector string for current platform.
 * @param {string} key - Selector key (e.g., 'buyButton', 'amountInput')
 * @returns {string|null} CSS selector or null if not found
 */
export function getSelector(key) {
    const platform = detectPlatform();
    if (!platform) return null;

    return SELECTORS[platform]?.[key] || null;
}

/**
 * Query element from host page using platform selector.
 * @param {string} key - Selector key
 * @returns {HTMLElement|null}
 */
export function queryHostElement(key) {
    const selector = getSelector(key);
    if (!selector) return null;

    // Try each selector in the comma-separated list
    const selectors = selector.split(',').map(s => s.trim());

    for (const sel of selectors) {
        try {
            // Handle :has-text() pseudo-selector (not native CSS)
            if (sel.includes(':has-text(')) {
                const match = sel.match(/(.+):has-text\("([^"]+)"\)/);
                if (match) {
                    const baseSelector = match[1];
                    const text = match[2];
                    const elements = document.querySelectorAll(baseSelector);
                    for (const el of elements) {
                        if (el.textContent?.includes(text)) {
                            return el;
                        }
                    }
                }
                continue;
            }

            const el = document.querySelector(sel);
            if (el) return el;
        } catch (e) {
            // Invalid selector, try next
            continue;
        }
    }

    return null;
}

/**
 * Query all elements from host page using platform selector.
 * @param {string} key - Selector key
 * @returns {HTMLElement[]}
 */
export function queryAllHostElements(key) {
    const selector = getSelector(key);
    if (!selector) return [];

    const results = [];
    const selectors = selector.split(',').map(s => s.trim());

    for (const sel of selectors) {
        try {
            if (sel.includes(':has-text(')) {
                // Handle custom pseudo-selector
                const match = sel.match(/(.+):has-text\("([^"]+)"\)/);
                if (match) {
                    const baseSelector = match[1];
                    const text = match[2];
                    const elements = document.querySelectorAll(baseSelector);
                    for (const el of elements) {
                        if (el.textContent?.includes(text)) {
                            results.push(el);
                        }
                    }
                }
                continue;
            }

            const elements = document.querySelectorAll(sel);
            results.push(...elements);
        } catch (e) {
            continue;
        }
    }

    return results;
}

/**
 * Check if user is on a token page (has chart/token info visible).
 * @returns {boolean}
 */
export function isOnTokenPage() {
    // Check for chart container or token header
    const chart = queryHostElement('chartContainer');
    const header = queryHostElement('tokenHeader');

    return !!(chart || header);
}

/**
 * Check if trade panel is visible.
 * @returns {boolean}
 */
export function isTradePanelVisible() {
    const panel = queryHostElement('tradePanel');
    if (!panel) return false;

    // Check if actually visible (not hidden by CSS)
    const style = window.getComputedStyle(panel);
    return style.display !== 'none' && style.visibility !== 'hidden';
}
