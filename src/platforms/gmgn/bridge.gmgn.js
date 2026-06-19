/**
 * GMGN Bridge (MAIN World)
 * Covers: gmgn.ai/sol/token/<mint>  — Solana token pages
 *         gmgn.ai/bsc/token/<mint>  — BNB (graceful guard, no injection)
 *         gmgn.ai/eth/token/<mint>  — ETH (graceful guard, no injection)
 * SPA nav handled via pushState/replaceState/popstate + MutationObserver.
 * Note: GMGN uses heavily obfuscated/randomized class names — rely on
 * data attributes, semantic structure, and title for DOM extraction.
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
    debugWarn,
    detectChartMode,
} from "../shared/bridge-utils.js";
import { startSnackbarObserver } from "../shared/snackbar-observer.js";

(() => {
    debugLog("[ZERØ] GMGN Bridge Active (document_start, MAIN world).");
    window.__ZERO_BRIDGE_ACTIVE__ = true;

    const ctx = createContext();

    const SUPPORTED_CHAINS = new Set(['sol', 'solana']);

    // URL pattern: gmgn.ai/<chain>/token/<mint>
    const parseUrl = (url) => {
        const m = url.match(/gmgn\.ai\/([a-z]+)\/token\/([1-9A-HJ-NP-Za-km-z0-9]{32,44})(?:[/?#]|$)/);
        if (!m) return null;
        return { chain: m[1], mint: m[2] };
    };

    // Symbol extraction — GMGN obfuscates class names, use title + data attrs
    const extractSymbolFromDom = () => {
        // Title: "TOKEN | GMGN.AI" or "TOKEN/SOL"
        const title = document.title || '';
        const m = title.match(/^([A-Z0-9$]{1,12})\s*[\/|\-]/);
        if (m) return m[1].replace('$', '');

        // data-* attributes (more stable than class names)
        const candidates = [
            document.querySelector('[data-symbol]'),
            document.querySelector('[data-token-symbol]'),
            document.querySelector('[aria-label*="symbol"]'),
        ];
        for (const el of candidates) {
            if (!el) continue;
            const sym = (el.dataset?.symbol || el.dataset?.tokenSymbol || el.getAttribute('aria-label') || '').trim().toUpperCase();
            if (sym && /^[A-Z0-9]{2,12}$/.test(sym)) return sym;
        }
        return null;
    };

    // Price — GMGN obfuscates classes; use title + numeric patterns in structured elements
    const scrapeDomPrice = () => {
        try {
            // Title price: "$0.000123 | TOKEN | GMGN"
            const titleMatches = [...document.title.matchAll(/\$([0-9.,]+)\s*([MBKmbk])?/g)];
            for (const m of titleMatches) {
                if (m[2]) continue;
                const val = parseFloat(m[1].replace(/,/g, ''));
                if (val > 0 && val < 1000) return val;
            }
            // data-price or data-usd-price attributes
            const priceEl = document.querySelector('[data-price], [data-usd-price], [data-token-price]');
            if (priceEl) {
                const raw = priceEl.dataset?.price || priceEl.dataset?.usdPrice || priceEl.dataset?.tokenPrice || '';
                const val = parseFloat(raw.replace(/[^0-9.]/g, ''));
                if (val > 0 && val < 1000) return val;
            }
        } catch {}
        return null;
    };

    // --- DOM MCap scraping (for fallback reference) ---
    const scrapeDomMCap = () => {
        try {
            // Look for MCap label in GMGN UI
            const mcapEls = document.querySelectorAll(
                '[class*="mcap"], [class*="MCap"], [class*="marketCap"], [class*="market-cap"]'
            );
            for (const el of mcapEls) {
                const text = (el.textContent || '').trim();
                const m = text.match(/\$?\s*([0-9,.]+)\s*([KMBkmb])/);
                if (m) {
                    let val = parseFloat(m[1].replace(/,/g, ''));
                    const suffix = (m[2] || '').toUpperCase();
                    if (suffix === 'K') val *= 1_000;
                    else if (suffix === 'M') val *= 1_000_000;
                    else if (suffix === 'B') val *= 1_000_000_000;
                    if (val > 1000 && val < 100_000_000_000) return val;
                }
            }
            // Also check any element showing $XXK/M/B pattern
            const allEls = document.querySelectorAll('*');
            for (const el of allEls) {
                if (el.children.length > 0) continue; // Only leaf nodes
                const text = (el.textContent || '').trim();
                if (text.length > 20) continue; // Skip long text
                const m = text.match(/^\$?([0-9,.]+)\s*([KMB])$/i);
                if (m) {
                    let val = parseFloat(m[1].replace(/,/g, ''));
                    const suffix = (m[2] || '').toUpperCase();
                    if (suffix === 'K') val *= 1_000;
                    else if (suffix === 'M') val *= 1_000_000;
                    else if (suffix === 'B') val *= 1_000_000_000;
                    if (val > 100_000 && val < 100_000_000_000) return val;
                }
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

        if (!SUPPORTED_CHAINS.has(chain)) {
            if (!unsupportedLogged) {
                debugLog(`[ZERØ GMGN] Chain "${chain}" not supported — Solana only.`);
                unsupportedLogged = true;
            }
            return;
        }
        unsupportedLogged = false;

        if (!isLikelySolanaMint(mint)) return;

        if (mint !== lastEmittedMint) {
            lastEmittedMint = mint;
            const symbol = extractSymbolFromDom();
            debugLog('[ZERØ GMGN] Context:', mint, symbol);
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

    // --- Fast DOM price polling (200ms like Trojan) ---
    // Also sets reference values from DOM if API hasn't provided them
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

            // Set reference from DOM if API reference isn't available
            // This enables chart MCap→Price inference even when API fails
            if (ctx.refPrice <= 0 || ctx.refMCap <= 0) {
                const domPrice = price || scrapeDomPrice();
                const domMCap = scrapeDomMCap();
                if (domPrice > 0 && domMCap > 0) {
                    ctx.refPrice = domPrice;
                    ctx.refMCap = domMCap;
                    debugLog(`[ZERØ] DOM Reference set: price=$${domPrice}, MCap=$${domMCap.toLocaleString()}`);
                }
            }
        });
    }, 200);

    // --- Chart Value scraping (handles both Price and MCap modes) ---
    const parseOhlcClose = (text) => {
        if (!text) return null;
        if (!/[OHL]\s*[↓↑]?\s*\$?\s*[0-9]/.test(text)) return null;
        const m = text.match(/C\s*[↓↑]?\s*\$?\s*([0-9,.]+)\s*([KMBkmb])?/);
        if (!m) return null;
        let val = parseFloat(m[1].replace(/,/g, ''));
        if (!val || val <= 0) return null;
        const suffix = (m[2] || '').toUpperCase();
        const hasSuffix = !!suffix;
        if (suffix === 'K') val *= 1_000;
        else if (suffix === 'M') val *= 1_000_000;
        else if (suffix === 'B') val *= 1_000_000_000;
        if (val <= 0 || val > 100_000_000_000) return null;
        return { value: val, hasSuffix };
    };

    const scrapeChartValue = () => {
        try {
            // Search iframes for TradingView chart
            const docs = [document];
            try {
                for (let i = 0; i < window.frames.length; i++) {
                    try { docs.push(window.frames[i].document); } catch {}
                }
            } catch {}

            for (const doc of docs) {
                try {
                    // TradingView legend elements
                    const legendEls = doc.querySelectorAll(
                        '[class*="valuesWrapper"], [class*="legend"], [class*="headerRow"], ' +
                        '[class*="values-"], [class*="mainSeries"], [class*="sourcesWrapper"]'
                    );
                    for (const el of legendEls) {
                        const result = parseOhlcClose(el.textContent);
                        if (result) return result;
                    }

                    // Y-axis price labels
                    const yAxisEls = doc.querySelectorAll(
                        '[class*="lastPrice"], [class*="lastValue"], [class*="markLine"], ' +
                        '[class*="price-axis-last"], [class*="currentPrice"]'
                    );
                    for (const el of yAxisEls) {
                        const text = (el.textContent || '').trim();
                        const m = text.match(/^\$?\s*([0-9,.]+)\s*([KMBkmb])?$/);
                        if (m) {
                            let val = parseFloat(m[1].replace(/,/g, ''));
                            const suffix = (m[2] || '').toUpperCase();
                            const hasSuffix = !!suffix;
                            if (suffix === 'K') val *= 1_000;
                            else if (suffix === 'M') val *= 1_000_000;
                            else if (suffix === 'B') val *= 1_000_000_000;
                            if (val > 0 && val < 100_000_000_000) {
                                return { value: val, hasSuffix };
                            }
                        }
                    }
                } catch {}
            }
        } catch {}
        return null;
    };

    // --- Chart Value → Price/MCap Inference (200ms polling, handles both modes) ---
    let lastScrapedValue = 0;
    let lastExportClose = 0;

    const pollChartValue = () => {
        if (ctx.refPrice <= 0 || ctx.refMCap <= 0) return;
        const result = scrapeChartValue();
        if (!result || result.value === lastScrapedValue) return;
        lastScrapedValue = result.value;

        const mode = detectChartMode();
        const value = result.value;
        let inferredPrice, inferredMCap;

        if (mode === 'mcap' || result.hasSuffix) {
            // MCap mode - infer price
            inferredMCap = value;
            inferredPrice = ctx.refPrice * (value / ctx.refMCap);
        } else if (mode === 'price') {
            // Price mode - infer MCap
            inferredPrice = value;
            inferredMCap = ctx.refMCap * (value / ctx.refPrice);
        } else {
            // Unknown - use ratio fallback
            const priceRatio = value / ctx.refPrice;
            const mcapRatio = value / ctx.refMCap;

            if (priceRatio > 0.1 && priceRatio < 10) {
                inferredPrice = value;
                inferredMCap = ctx.refMCap * (value / ctx.refPrice);
            } else if (mcapRatio > 0.1 && mcapRatio < 10) {
                inferredMCap = value;
                inferredPrice = ctx.refPrice * (value / ctx.refMCap);
            } else {
                return;
            }
        }

        if (inferredPrice > 0 && inferredPrice < 1000 && inferredMCap > 0) {
            send({
                type: 'PRICE_TICK',
                source: 'chart',
                price: inferredPrice,
                chartMCap: inferredMCap,
                confidence: mode ? 3 : 2,
                ts: Date.now(),
            });
        }
    };
    setInterval(pollChartValue, 200);

    // --- TradingView API MCap polling (1000ms) ---
    const findTV = () => {
        try {
            for (let i = 0; i < window.frames.length; i++) {
                try {
                    const frame = window.frames[i];
                    const chart = frame.chartWidget?.activeChart ||
                                  frame.ChartApiInstance?.activeChart ||
                                  frame.tradingViewApi?.activeChart;
                    if (chart) return { activeChart: chart };
                } catch {}
            }
        } catch {}
        return null;
    };

    const pollTvData = async () => {
        if (ctx.refPrice <= 0 || ctx.refMCap <= 0) return;
        const tv = findTV();
        if (!tv || !tv.activeChart) return;
        try {
            const chart = tv.activeChart();
            if (typeof chart.exportData !== 'function') return;
            const now = Math.floor(Date.now() / 1000);
            const data = await chart.exportData({ from: now - 120, to: now + 60 });
            if (!data?.data?.length) return;

            const last = data.data[data.data.length - 1];
            const close = last[4]; // OHLCV: [time, open, high, low, close, vol]
            if (close === lastExportClose) return;

            const mode = detectChartMode();
            const priceRatio = ctx.refPrice > 0 ? close / ctx.refPrice : 0;
            const mcapRatio = ctx.refMCap > 0 ? close / ctx.refMCap : 0;

            let inferredPrice, inferredMCap;

            if (mode === 'price' || (mode === null && priceRatio > 0.1 && priceRatio < 10)) {
                inferredPrice = close;
                inferredMCap = ctx.refMCap * (close / ctx.refPrice);
            } else if (mode === 'mcap' || (mode === null && mcapRatio > 0.1 && mcapRatio < 10)) {
                inferredMCap = close;
                inferredPrice = ctx.refPrice * (close / ctx.refMCap);
            } else {
                return;
            }

            if (inferredPrice > 0 && inferredPrice < 1000 && inferredMCap > 0) {
                lastExportClose = close;
                send({
                    type: 'PRICE_TICK',
                    source: 'chart-api',
                    price: inferredPrice,
                    chartMCap: inferredMCap,
                    confidence: mode ? 3 : 2,
                    ts: Date.now(),
                });
            }
        } catch {}
    };
    setInterval(pollTvData, 1000);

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
        platform: "GMGN",
        ctx,
        send,
        debugLog,
    });

    debugLog('[ZERØ] GMGN Bridge initialized.');
})();
