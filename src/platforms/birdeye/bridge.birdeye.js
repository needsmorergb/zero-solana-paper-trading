/**
 * Birdeye Bridge (MAIN World)
 * Covers: birdeye.so/token/<mint>?chain=solana
 * Non-Solana chains (?chain=bsc, ?chain=ethereum): graceful guard.
 * Note: Birdeye uses iframes for charts — bridge runs in top-level page context only.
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
    debugLog("[ZERØ] Birdeye Bridge Active (document_start, MAIN world).");
    window.__ZERO_BRIDGE_ACTIVE__ = true;

    const ctx = createContext();

    const SOLANA_CHAINS = new Set(['solana', 'sol']);

    // URL patterns:
    //   birdeye.so/token/<mint>?chain=solana
    //   birdeye.so/token/<mint>  (chain param optional — defaults to solana)
    const parseUrl = (url) => {
        try {
            const u = new URL(url);
            const pathMatch = u.pathname.match(/\/token\/([1-9A-HJ-NP-Za-km-z]{32,44})(?:\/|$)/);
            if (!pathMatch) return null;
            const chain = u.searchParams.get('chain') || 'solana'; // default solana
            return { chain, mint: pathMatch[1] };
        } catch {
            return null;
        }
    };

    // Symbol extraction — Birdeye shows token symbol in title and header
    const extractSymbolFromDom = () => {
        // Title: "TOKEN Price | Birdeye" or "TOKEN/SOL | Birdeye"
        const title = document.title || '';
        const m = title.match(/^([A-Z0-9$]{1,12})\s*(?:Price|\/)/);
        if (m) return m[1].replace('$', '');

        // Header elements — Birdeye has stable aria-labels and data-testid
        const candidates = [
            document.querySelector('[data-testid="token-symbol"]'),
            document.querySelector('[aria-label*="token symbol"]'),
            document.querySelector('h1'),
        ];
        for (const el of candidates) {
            if (!el) continue;
            const sym = (el.textContent || '').trim().split(/[\s\/]/)[0].toUpperCase();
            if (sym && /^[A-Z0-9]{2,12}$/.test(sym)) return sym;
        }
        return null;
    };

    // Price — Birdeye shows price in title and dedicated price display
    const scrapeDomPrice = () => {
        try {
            // Title: "$0.001234 | TOKEN | Birdeye"
            const titleMatches = [...document.title.matchAll(/\$([0-9.,]+)\s*([MBKmbk])?/g)];
            for (const m of titleMatches) {
                if (m[2]) continue;
                const val = parseFloat(m[1].replace(/,/g, ''));
                if (val > 0 && val < 1000) return val;
            }
            // data-testid price elements
            const priceEl = document.querySelector(
                '[data-testid="token-price"], [data-testid="price-display"]'
            );
            if (priceEl) {
                const val = parseFloat((priceEl.textContent || '').replace(/[^0-9.]/g, ''));
                if (val > 0 && val < 1000) return val;
            }
        } catch {}
        return null;
    };

    let lastEmittedMint = null;
    let lastDomPrice = null;
    let unsupportedLogged = false;

    const scanAndEmit = () => {
        const parsed = parseUrl(window.location.href);
        if (!parsed) return;

        const { chain, mint } = parsed;

        if (!SOLANA_CHAINS.has(chain.toLowerCase())) {
            if (!unsupportedLogged) {
                debugLog(`[ZERØ Birdeye] Chain "${chain}" not supported — Solana only.`);
                unsupportedLogged = true;
            }
            return;
        }
        unsupportedLogged = false;

        if (!isLikelySolanaMint(mint)) return;

        if (mint !== lastEmittedMint) {
            lastEmittedMint = mint;
            const symbol = extractSymbolFromDom();
            debugLog('[ZERØ Birdeye] Context:', mint, symbol);
            if (throttleEmit(ctx)) {
                send({ type: 'PAPER_SET_CONTEXT', mint, symbol: symbol || '' });
            }
        }
    };

    scanAndEmit();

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

    const observer = new MutationObserver(() => safe(() => scanAndEmit()));
    observer.observe(document.body || document.documentElement, { childList: true, subtree: true });

    setInterval(() => {
        safe(() => {
            const price = scrapeDomPrice();
            if (price && price !== lastDomPrice) {
                lastDomPrice = price;
                send({ type: 'PRICE_TICK', source: 'dom', price, confidence: 2, ts: Date.now() });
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
        platform: "Birdeye",
        ctx,
        send,
        debugLog,
    });

    debugLog('[ZERØ] Birdeye Bridge initialized.');
})();
