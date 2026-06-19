/**
 * BullX Bridge (MAIN World)
 * Covers: bullx.io/terminal?chainId=solana&address=<mint>
 *         neo.bullx.io/terminal?chainId=solana&address=<mint>
 * BNB/other chains: graceful guard — no injection.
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
    debugLog("[ZERØ] BullX Bridge Active (document_start, MAIN world).");
    window.__ZERO_BRIDGE_ACTIVE__ = true;

    const ctx = createContext();

    const SUPPORTED_CHAIN_IDS = new Set(['solana', '1399811149']); // solana mainnet chain id

    // URL pattern: ?chainId=solana&address=<mint> or ?address=<mint>&chainId=solana
    const parseUrl = (url) => {
        try {
            const u = new URL(url);
            const chainId = u.searchParams.get('chainId') || '';
            const address = u.searchParams.get('address') || '';
            return { chainId, mint: address };
        } catch {
            return { chainId: '', mint: '' };
        }
    };

    const extractSymbolFromDom = () => {
        const title = document.title || '';
        const m = title.match(/^([A-Z0-9$]{1,12})\s*[\/\-|]/);
        if (m) return m[1].replace('$', '');
        const el = document.querySelector('[class*="tokenSymbol"], [class*="token-symbol"], h1');
        if (el) {
            const sym = (el.textContent || '').trim().split(/\s/)[0].toUpperCase();
            if (/^[A-Z0-9]{2,12}$/.test(sym)) return sym;
        }
        return null;
    };

    const scrapeDomPrice = () => {
        try {
            const priceEls = document.querySelectorAll('[class*="price"], [class*="Price"]');
            for (const el of priceEls) {
                const text = el.textContent || '';
                if (text.includes('$') && !text.match(/[MBK]\b/i)) {
                    const val = parseFloat(text.replace(/[^0-9.]/g, ''));
                    if (val > 0 && val < 1000) return val;
                }
            }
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
    let unsupportedLogged = false;

    const scanAndEmit = () => {
        const { chainId, mint } = parseUrl(window.location.href);

        if (!mint) return;

        // Chain guard — BNB and others not supported
        if (chainId && !SUPPORTED_CHAIN_IDS.has(chainId.toLowerCase())) {
            if (!unsupportedLogged) {
                debugLog(`[ZERØ BullX] Chain "${chainId}" not supported — Solana only.`);
                unsupportedLogged = true;
            }
            return;
        }
        unsupportedLogged = false;

        if (!isLikelySolanaMint(mint)) return;

        if (mint !== lastEmittedMint) {
            lastEmittedMint = mint;
            const symbol = extractSymbolFromDom();
            debugLog('[ZERØ BullX] Context:', mint, symbol);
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
        platform: "BullX",
        ctx,
        send,
        debugLog,
    });

    debugLog('[ZERØ] BullX Bridge initialized.');
})();
