/**
 * DexScreener Bridge (MAIN World)
 * Covers: dexscreener.com/solana/<mint>
 *         dexscreener.com/bsc/<mint>  → graceful "chain not supported" guard
 * SPA nav handled via pushState/replaceState/popstate + MutationObserver.
 */
import {
    safe,
    send,
    createContext,
    throttleEmit,
    setupMessageListener,
    isLikelySolanaMint,
    tryHandleSwap,
    tryDetectRpcTransaction,
    SWAP_URL_PATTERNS,
    setupWalletAddressCapture,
    tryExtractWalletFromBody,
    debugLog,
} from "../shared/bridge-utils.js";
import { startSnackbarObserver } from "../shared/snackbar-observer.js";

(() => {
    debugLog("[ZERØ] DexScreener Bridge Active (document_start, MAIN world).");
    window.__ZERO_BRIDGE_ACTIVE__ = true;

    const ctx = createContext();

    // Supported chains
    const SUPPORTED_CHAINS = new Set(['solana', 'sol']);

    // URL patterns:
    //   dexscreener.com/solana/<mint>
    //   dexscreener.com/bsc/<mint>  (not supported, guard)
    const parseUrl = (url) => {
        const m = url.match(/dexscreener\.com\/([a-z0-9-]+)\/([1-9A-HJ-NP-Za-km-z0-9]{32,44})(?:[/?#]|$)/);
        if (!m) return null;
        return { chain: m[1], mint: m[2] };
    };

    // Symbol from DOM — DexScreener shows token name in <h1> or title
    const extractSymbolFromDom = () => {
        // Title format: "TOKEN / SOL | DexScreener" or "TOKEN/USDC"
        const title = document.title || '';
        const m = title.match(/^([A-Z0-9$]{1,12})\s*[\/|]/);
        if (m) return m[1].replace('$', '');

        // H1 or primary header
        const h1 = document.querySelector('h1, [data-cy="token-name"], [class*="tokenName"]');
        if (h1) {
            const text = h1.textContent?.trim().split(/[\s\/|]/)[0]?.toUpperCase();
            if (text && /^[A-Z0-9]{2,12}$/.test(text)) return text;
        }
        return null;
    };

    // Price scraping — DexScreener shows USD price prominently
    const scrapeDomPrice = () => {
        try {
            // DexScreener price elements
            const selectors = [
                '[data-cy="token-price"]',
                '[class*="priceUsd"]',
                '[class*="tokenPrice"]',
            ];
            for (const sel of selectors) {
                const el = document.querySelector(sel);
                if (el) {
                    const val = parseFloat(el.textContent?.replace(/[^0-9.]/g, '') || '');
                    if (val > 0 && val < 1000) return val;
                }
            }
            // Title price fallback
            const titleMatches = [...document.title.matchAll(/\$([0-9.,]+)\s*([MBKmbk])?/g)];
            for (const m of titleMatches) {
                if (m[2]) continue;
                const val = parseFloat(m[1].replace(/,/g, ''));
                if (val > 0 && val < 1000) return val;
            }
        } catch {}
        return null;
    };

    let lastEmittedMint = null;
    let lastDomPrice = null;
    let unsupportedChainLogged = false;

    const scanAndEmit = () => {
        const parsed = parseUrl(window.location.href);
        if (!parsed) return;

        const { chain, mint } = parsed;

        // BNB and other chains — guard, don't inject
        if (!SUPPORTED_CHAINS.has(chain)) {
            if (!unsupportedChainLogged) {
                debugLog(`[ZERØ DexScreener] Chain "${chain}" not supported — ZERO is Solana-only for now.`);
                unsupportedChainLogged = true;
            }
            return;
        }
        unsupportedChainLogged = false;

        if (mint !== lastEmittedMint && isLikelySolanaMint(mint)) {
            lastEmittedMint = mint;
            const symbol = extractSymbolFromDom();
            debugLog('[ZERØ DexScreener] Context:', mint, symbol);
            if (throttleEmit(ctx)) {
                send({
                    type: 'PAPER_SET_CONTEXT',
                    mint,
                    symbol: symbol || '',
                });
            }
        }
    };

    // Initial scan
    scanAndEmit();

    // SPA navigation
    const wrapHistory = (method) => {
        const orig = history[method];
        history[method] = function (...args) {
            const result = orig.apply(this, args);
            setTimeout(scanAndEmit, 100);
            return result;
        };
    };
    wrapHistory('pushState');
    wrapHistory('replaceState');
    window.addEventListener('popstate', () => setTimeout(scanAndEmit, 100));

    // MutationObserver — DOM-driven SPA nav
    const observer = new MutationObserver(() => safe(() => scanAndEmit()));
    observer.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true,
    });

    // Periodic price tick — only emit on price change
    setInterval(() => {
        safe(() => {
            const price = scrapeDomPrice();
            if (price && price !== lastDomPrice) {
                lastDomPrice = price;
                send({
                    type: 'PRICE_TICK',
                    source: 'dom',
                    price,
                    confidence: 2,
                    ts: Date.now(),
                });
            }
        });
    }, 1500);

    // --- Network Hooks for Shadow Mode swap detection ---
    const origFetch = window.fetch;
    window.fetch = async (...args) => {
        const res = await origFetch(...args);
        try {
            const url = String(args?.[0]?.url || args?.[0] || '');
            if (SWAP_URL_PATTERNS.test(url)) {
                const clone = res.clone();
                clone.json()
                    .then((json) => {
                        tryHandleSwap(url, json, ctx);
                        // Extract wallet from API response (works for Privy/embedded wallets)
                        try { tryExtractWalletFromBody(JSON.stringify(json).slice(0, 5000)); } catch {}
                    })
                    .catch(() => {});
            }
            // Detect RPC sendTransaction (universal swap detection for any wallet/DEX)
            try {
                const reqBody = args?.[1]?.body || args?.[0]?.body;
                if (reqBody && typeof reqBody === 'string' && reqBody.includes('"sendTransaction"')) {
                    const clone2 = res.clone();
                    clone2.json().then((json) => tryDetectRpcTransaction(url, reqBody, json)).catch(() => {});
                }
            } catch {}

            // Extract wallet from request body (Privy/embedded wallets failover)
            try {
                const reqBody = args?.[1]?.body || args?.[0]?.body;
                if (reqBody && typeof reqBody === 'string') tryExtractWalletFromBody(reqBody);
            } catch {}
        } catch { /* swallowed */ }
        return res;
    };
    const XHROpen = XMLHttpRequest.prototype.open;
    const XHRSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
        this.__paper_url = String(url || '');
        return XHROpen.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.send = function (...args) {
        this.addEventListener('load', function () {
            try {
                const url = this.__paper_url || '';
                const ct = (this.getResponseHeader('content-type') || '').toLowerCase();
                if (ct.includes('json') && SWAP_URL_PATTERNS.test(url)) {
                    const json = JSON.parse(this.responseText);
                    tryHandleSwap(url, json, ctx);
                }
            } catch { /* swallowed */ }
        });
        return XHRSend.apply(this, args);
    };

    setupMessageListener(ctx);
    setupWalletAddressCapture();

    // Shared snackbar trade observer — backup detection layer for SELLs that
    // the fetch/XHR path may miss (Padre proved this critical when token-qty
    // snackbars carry no SOL amount, missed by SWAP_URL_PATTERNS).
    startSnackbarObserver({
        platform: "DexScreener",
        ctx,
        send,
        debugLog,
    });

    debugLog('[ZERØ] DexScreener Bridge initialized.');
})();
