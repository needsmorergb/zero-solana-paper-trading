/**
 * Trojan Terminal Bridge (MAIN World)
 * Runs in page context on trojan.com and trojanonsolana.com.
 * SPA nav handled via pushState/replaceState/popstate + MutationObserver.
 */
import {
    CHANNEL,
    MAX_SCAN_CHARS,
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
    debugLog("[ZERØ] Trojan Bridge Active (document_start, MAIN world).");

    const ctx = createContext();

    // --- Mint extraction from URL ---
    // Patterns: ?token=<mint>, ?address=<mint>, ?mint=<mint>, /<mint>
    const extractMintFromUrl = () => {
        const url = window.location.href;
        const qm = url.match(/[?&](?:token|address|mint)=([1-9A-HJ-NP-Za-km-z]{32,44})(?:&|$)/);
        if (qm) return qm[1];
        const pm = url.match(/\/([1-9A-HJ-NP-Za-km-z]{32,44})(?:[/?#]|$)/);
        return pm ? pm[1] : null;
    };

    // --- Symbol from DOM ---
    const extractSymbolFromDom = () => {
        const title = document.title || '';
        const m = title.match(/^([A-Z0-9]{2,10})\s*[\/\-|]/);
        if (m) return m[1];
        const el = document.querySelector('[data-symbol], [class*="tokenSymbol"], [class*="token-symbol"]');
        if (el) {
            const sym = (el.dataset?.symbol || el.textContent || '').trim().toUpperCase();
            if (sym && /^[A-Z0-9]{2,10}$/.test(sym)) return sym;
        }
        return null;
    };

    // --- DOM price scraping ---
    const scrapeDomPrice = () => {
        try {
            const priceEls = document.querySelectorAll(
                '[class*="price"], [class*="Price"], [data-price]'
            );
            for (const el of priceEls) {
                const text = el.textContent || '';
                if (text.includes('$') && !text.match(/[MBK]\b/i)) {
                    const val = parseFloat(text.replace(/[^0-9.]/g, ''));
                    if (val > 0 && val < 1000) return val;
                }
            }
            // Title fallback
            const titleMatches = [...document.title.matchAll(/\$([0-9.,]+)\s*([MBKmbk])?/g)];
            for (const m of titleMatches) {
                if (m[2]) continue;
                const val = parseFloat(m[1].replace(/,/g, ''));
                if (val > 0 && val < 1000) return val;
            }
        } catch {}
        return null;
    };

    // --- DOM MCap scraping (for fallback reference) ---
    const scrapeDomMCap = () => {
        try {
            // Look for MCap label in Trojan UI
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

    const scanAndEmit = () => {
        const mint = extractMintFromUrl();
        const symbol = extractSymbolFromDom();

        if (mint !== lastEmittedMint) {
            lastEmittedMint = mint;
            if (mint && isLikelySolanaMint(mint)) {
                debugLog('[ZERØ Trojan] Context:', mint, symbol);
                if (throttleEmit(ctx)) {
                    send({
                        type: 'PAPER_SET_CONTEXT',
                        mint,
                        symbol: symbol || '',
                    });
                }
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

    // MutationObserver for DOM-driven SPA navigation
    const observer = new MutationObserver(() => safe(() => scanAndEmit()));
    observer.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true,
    });

    // --- Fast DOM price polling (200ms like Axiom) ---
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

    // --- Chart value scraping (handles both Price and MCap modes) ---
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
            const docs = [document];
            try {
                for (let i = 0; i < window.frames.length; i++) {
                    try { docs.push(window.frames[i].document); } catch {}
                }
            } catch {}

            for (const doc of docs) {
                try {
                    const legendEls = doc.querySelectorAll(
                        '[class*="valuesWrapper"], [class*="legend"], [class*="headerRow"], ' +
                        '[class*="values-"], [class*="mainSeries"], [class*="sourcesWrapper"]'
                    );
                    for (const el of legendEls) {
                        const result = parseOhlcClose(el.textContent);
                        if (result) return result;
                    }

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

    // --- Chart Value → Price/MCap Inference (200ms polling) ---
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
            inferredMCap = value;
            inferredPrice = ctx.refPrice;
        } else if (mode === 'price') {
            inferredPrice = value;
            inferredMCap = ctx.refMCap * (value / ctx.refPrice);
        } else {
            const priceRatio = value / ctx.refPrice;
            const mcapRatio = value / ctx.refMCap;
            if (priceRatio > 0.1 && priceRatio < 10) {
                inferredPrice = value;
                inferredMCap = ctx.refMCap * (value / ctx.refPrice);
            } else if (mcapRatio > 0.1 && mcapRatio < 10) {
                inferredMCap = value;
                inferredPrice = ctx.refPrice;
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
            const close = last[4];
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
                inferredPrice = ctx.refPrice;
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

    // Fetch interception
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

    // XHR interception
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

    // --- PostMessage listener for Privy embedded wallet tx signatures ---
    // Privy communicates tx results via postMessage from its iframe.
    // We listen for messages containing Solana tx signatures.
    window.addEventListener('message', (e) => {
        try {
            const d = e.data;
            if (!d || typeof d !== 'object') return;
            // Skip our own messages
            if (d.__paper) return;

            // Privy sends various message formats — look for tx signatures
            // A Solana tx signature is a base58 string, 87-88 chars long
            const sigPattern = /^[1-9A-HJ-NP-Za-km-z]{80,90}$/;

            // Check common fields where Privy might put the signature
            const candidates = [
                d.signature, d.txSignature, d.hash, d.txHash,
                d.result, d.transactionHash, d.sig,
                d.params?.signature, d.params?.result, d.params?.hash,
                d.data?.signature, d.data?.result, d.data?.hash,
                d.payload?.signature, d.payload?.result,
            ].filter(v => typeof v === 'string' && sigPattern.test(v));

            if (candidates.length > 0) {
                const sig = candidates[0];
                debugLog(`[ZERØ] Privy postMessage tx detected: sig=${sig.slice(0, 16)}...`);
                send({
                    type: 'SHADOW_TX_SUBMITTED',
                    signature: sig,
                    source: 'privy-postmessage',
                    ts: Date.now(),
                });
            }
        } catch { /* swallowed */ }
    });

    // --- TradingView chart marker scraping for trade detection ---
    // Trojan shows buy/sell markers on the TradingView chart for real trades.
    // Poll for new shapes appearing on the chart as a fallback detection method.
    let _knownShapeIds = new Set();
    let _tvPollStarted = false;

    function startTvMarkerPolling() {
        if (_tvPollStarted) return;
        _tvPollStarted = true;

        const pollInterval = setInterval(() => {
            try {
                const tv = findTV();
                if (!tv || !tv.activeChart) return;
                const chart = tv.activeChart();
                if (!chart || typeof chart.getAllShapes !== 'function') return;

                const shapes = chart.getAllShapes();
                if (!shapes || shapes.length === 0) return;

                for (const shape of shapes) {
                    const id = shape.id || shape;
                    if (_knownShapeIds.has(id)) continue;
                    _knownShapeIds.add(id);

                    // Try to get shape properties to determine if it's a trade marker
                    try {
                        if (typeof chart.getShapeById === 'function') {
                            const shapeObj = chart.getShapeById(id);
                            if (shapeObj) {
                                // Log shape details for debugging
                                const props = {};
                                for (const method of ['getProperties', 'getPoints', 'getText']) {
                                    try {
                                        if (typeof shapeObj[method] === 'function') {
                                            props[method] = shapeObj[method]();
                                        }
                                    } catch {}
                                }
                                debugLog(`[ZERØ] New TV shape detected: id=${id}`, props);

                                // Check if this looks like a trade execution marker
                                const text = props.getText || '';
                                const points = props.getPoints || [];
                                const properties = props.getProperties || {};

                                // Trojan buy/sell markers typically have direction info
                                const isBuy = /buy/i.test(text) || properties.direction === 'buy';
                                const isSell = /sell/i.test(text) || properties.direction === 'sell';

                                if (isBuy || isSell) {
                                    const time = points[0]?.time || points[0]?.offset;
                                    const price = points[0]?.price;
                                    debugLog(`[ZERØ] Trade marker found: ${isBuy ? 'BUY' : 'SELL'} time=${time} price=${price}`);

                                    send({
                                        type: 'SHADOW_TV_TRADE_DETECTED',
                                        side: isBuy ? 'BUY' : 'SELL',
                                        time,
                                        price,
                                        shapeId: id,
                                        ts: Date.now(),
                                    });
                                }
                            }
                        }
                    } catch (e) {
                        debugLog(`[ZERØ] Shape inspection failed for ${id}:`, e?.message);
                    }
                }
            } catch { /* swallowed */ }
        }, 3000); // Check every 3 seconds
    }

    // Start TV polling after a delay (chart needs to load)
    setTimeout(startTvMarkerPolling, 5000);

    // --- Wallet address capture for Shadow Mode balance ---
    setupWalletAddressCapture();

    // Shared snackbar trade observer — backup detection layer for SELLs that
    // the fetch/XHR path may miss (Padre proved this critical when token-qty
    // snackbars carry no SOL amount, missed by SWAP_URL_PATTERNS).
    startSnackbarObserver({
        platform: "Trojan",
        ctx,
        send,
        debugLog,
    });

    debugLog('[ZERØ] Trojan Bridge initialized.');
})();
