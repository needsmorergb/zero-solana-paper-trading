/**
 * Photon Bridge (MAIN World)
 * Covers: photon-sol.tinyastro.io/en/lp/<pair>
 *         photon-sol.tinyastro.io/en/r/<pair>  (referral links)
 * Note: URL contains LP/pair address, NOT the token CA.
 *       Token CA must be scraped from DOM (copyable element near token name).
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
    debugWarn,
    detectChartMode,
    findTV,
} from "../shared/bridge-utils.js";
import { startSnackbarObserver } from "../shared/snackbar-observer.js";

(() => {
    debugLog("[ZERØ] Photon Bridge Active (document_start, MAIN world).");
    window.__ZERO_BRIDGE_ACTIVE__ = true;

    const ctx = createContext();

    // --- Extract Token CA from DOM (not URL!) ---
    // Photon URL contains LP/pair address. The actual token CA is in a copyable element.
    // Returns { mint, method } or null
    const extractMintFromDom = () => {
        try {
            // Get LP address from URL to filter it out in ALL methods
            const urlPath = window.location.pathname;
            const lpMatch = urlPath.match(/\/(?:en\/)?(?:lp|r|token)\/([1-9A-HJ-NP-Za-km-z]{32,44})(?:\/|$)/)
                || urlPath.match(/\/([1-9A-HJ-NP-Za-km-z]{32,44})(?:\/|$)/);
            const lpAddress = lpMatch ? lpMatch[1] : null;

            // Helper to check if address is NOT the LP address
            const isNotLpAddress = (addr) => !lpAddress || addr !== lpAddress;

            // Method 1: Look for copy buttons with data attributes containing the address
            const copyButtons = document.querySelectorAll(
                '[data-clipboard-text], [data-copy], [data-address], [data-mint], [data-ca]'
            );
            for (const btn of copyButtons) {
                const addr = btn.dataset?.clipboardText || btn.dataset?.copy ||
                             btn.dataset?.address || btn.dataset?.mint || btn.dataset?.ca;
                if (addr && isLikelySolanaMint(addr) && isNotLpAddress(addr)) {
                    return { mint: addr, method: 'data-attr' };
                }
            }

            // Method 2: Look for elements with title attribute containing full address
            const titledEls = document.querySelectorAll('[title]');
            for (const el of titledEls) {
                const title = el.getAttribute('title') || '';
                if (isLikelySolanaMint(title) && isNotLpAddress(title)) {
                    return { mint: title, method: 'title' };
                }
            }

            // Method 3: Look for anchor links to Solscan/Solana Explorer with the token address
            const solscanLinks = document.querySelectorAll(
                'a[href*="solscan.io/token/"], a[href*="explorer.solana.com/address/"]'
            );
            for (const link of solscanLinks) {
                const href = link.href || '';
                const m = href.match(/(?:token|address)\/([1-9A-HJ-NP-Za-km-z]{32,44})/);
                if (m && isLikelySolanaMint(m[1]) && isNotLpAddress(m[1])) {
                    return { mint: m[1], method: 'solscan-link' };
                }
            }

            // Method 4: Look for "Token" label followed by address pattern in nearby elements
            const tokenLabels = document.querySelectorAll('*');
            for (const el of tokenLabels) {
                if (el.children.length > 0) continue; // Only leaf nodes
                const text = (el.textContent || '').trim();
                // Match patterns like "Token (ABC...XYZ)" or just a base58 address
                if (text.length >= 32 && text.length <= 44 && isLikelySolanaMint(text) && isNotLpAddress(text)) {
                    return { mint: text, method: 'text-node' };
                }
            }

            // Method 5: Check parent/sibling of "Token" text for the address
            const allText = document.body?.innerText || '';
            const matches = allText.match(/[1-9A-HJ-NP-Za-km-z]{32,44}/g) || [];
            for (const match of matches) {
                if (isLikelySolanaMint(match) && isNotLpAddress(match)) {
                    return { mint: match, method: 'text-scan' };
                }
            }
        } catch (e) {
            debugWarn('[ZERØ Photon] DOM CA extraction error:', e?.message);
        }
        return null;
    };

    // Fallback: URL extraction (may return LP address, not token CA)
    const extractMintFromUrl = () => {
        const path = window.location.pathname;
        const m = path.match(/\/(?:en\/)?(?:lp|r|token)\/([1-9A-HJ-NP-Za-km-z]{32,44})(?:\/|$)/)
            || path.match(/\/([1-9A-HJ-NP-Za-km-z]{32,44})(?:\/|$)/);
        return m ? m[1] : null;
    };

    // Symbol from title or DOM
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

    // Price scraping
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

    // --- DOM MCap scraping (for fallback reference) ---
    const scrapeDomMCap = () => {
        try {
            // Look for MCap label in Photon UI
            const mcapEls = document.querySelectorAll(
                '[class*="mcap"], [class*="MCap"], [class*="marketCap"], [class*="market-cap"], [class*="mkt"]'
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
    let urlFallbackAllowed = false; // Only allow URL fallback after timeout

    const scanAndEmit = (allowUrlFallback = false) => {
        // Try DOM extraction first (preferred)
        const domResult = extractMintFromDom();
        let mint = domResult?.mint || null;
        let source = domResult ? `DOM (${domResult.method})` : null;

        // Only use URL fallback if explicitly allowed (after timeout) and no DOM mint found
        if (!mint && (allowUrlFallback || urlFallbackAllowed)) {
            mint = extractMintFromUrl();
            if (mint) {
                source = 'URL (may be LP address)';
            }
        }

        if (!mint || !isLikelySolanaMint(mint)) return;

        if (mint !== lastEmittedMint) {
            lastEmittedMint = mint;
            const symbol = extractSymbolFromDom();
            debugLog(`[ZERØ Photon] Context via ${source}:`, mint.slice(0, 8) + '...', symbol || '');
            if (throttleEmit(ctx)) {
                send({ type: 'PAPER_SET_CONTEXT', mint, symbol: symbol || '' });
            }
        }
    };

    // Initial scan - try DOM only (no URL fallback yet)
    setTimeout(() => scanAndEmit(false), 500);

    // After 3 seconds, allow URL fallback if DOM extraction never succeeds
    setTimeout(() => {
        urlFallbackAllowed = true;
        if (!lastEmittedMint) {
            debugLog('[ZERØ Photon] DOM extraction timeout - allowing URL fallback');
            scanAndEmit(true);
        }
    }, 3000);

    const wrapHistory = (method) => {
        const orig = history[method];
        history[method] = function (...args) {
            const result = orig.apply(this, args);
            // Reset state on navigation
            lastEmittedMint = null;
            urlFallbackAllowed = false;
            setTimeout(() => scanAndEmit(false), 500);
            setTimeout(() => {
                urlFallbackAllowed = true;
                if (!lastEmittedMint) scanAndEmit(true);
            }, 3000);
            return result;
        };
    };
    wrapHistory('pushState');
    wrapHistory('replaceState');
    window.addEventListener('popstate', () => {
        lastEmittedMint = null;
        urlFallbackAllowed = false;
        setTimeout(() => scanAndEmit(false), 500);
        setTimeout(() => {
            urlFallbackAllowed = true;
            if (!lastEmittedMint) scanAndEmit(true);
        }, 3000);
    });

    // Throttled MutationObserver - only scan every 500ms max
    let lastMutationScan = 0;
    const observer = new MutationObserver(() => {
        const now = Date.now();
        if (now - lastMutationScan < 500) return;
        lastMutationScan = now;
        safe(() => scanAndEmit(false));
    });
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

    // --- Chart value scraping (handles both Price and MCap modes) ---
    // detectChartMode is now imported from bridge-utils.js
    // Parse OHLC legend close value - returns { value, hasSuffix } to help determine mode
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
        // Accept any positive value now (both price and mcap)
        if (val <= 0 || val > 100_000_000_000) return null;
        return { value: val, hasSuffix };
    };

    // Scrape chart value from DOM - works for both Price and MCap modes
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
                    // TradingView legend elements (OHLC values)
                    const legendEls = doc.querySelectorAll(
                        '[class*="valuesWrapper"], [class*="legend"], [class*="headerRow"], ' +
                        '[class*="values-"], [class*="mainSeries"], [class*="sourcesWrapper"]'
                    );
                    for (const el of legendEls) {
                        const result = parseOhlcClose(el.textContent);
                        if (result) return result;
                    }

                    // Y-axis price/mcap labels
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
    // Separate deduplication variables for each polling loop to avoid cross-interference
    let lastScrapedValue = 0;  // For scrapeChartValue() results (can be price OR MCap)
    let lastExportClose = 0;   // For exportData() close values (can be price OR MCap)

    const pollChartValue = () => {
        if (ctx.refPrice <= 0 || ctx.refMCap <= 0) return;
        const result = scrapeChartValue();
        if (!result || result.value === lastScrapedValue) return;
        lastScrapedValue = result.value;

        // Determine mode: use DOM detection first, then hasSuffix hint, then ratio
        const mode = detectChartMode();
        const value = result.value;

        let inferredPrice, inferredMCap;

        if (mode === 'mcap' || result.hasSuffix) {
            // MCap mode (has K/M/B suffix) - infer price
            inferredMCap = value;
            inferredPrice = ctx.refPrice * (value / ctx.refMCap);
        } else if (mode === 'price') {
            // Price mode - infer MCap
            inferredPrice = value;
            inferredMCap = ctx.refMCap * (value / ctx.refPrice);
        } else {
            // Unknown mode - use ratio-based detection
            const priceRatio = value / ctx.refPrice;
            const mcapRatio = value / ctx.refMCap;

            if (priceRatio > 0.1 && priceRatio < 10) {
                // Close to reference price - likely Price mode
                inferredPrice = value;
                inferredMCap = ctx.refMCap * (value / ctx.refPrice);
            } else if (mcapRatio > 0.1 && mcapRatio < 10) {
                // Close to reference MCap - likely MCap mode
                inferredMCap = value;
                inferredPrice = ctx.refPrice * (value / ctx.refMCap);
            } else {
                // Cannot determine - skip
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

    // --- TradingView API polling (1000ms) ---
    // Uses shared findTV() from bridge-utils.js for consistent detection across all platforms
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

            // Detect chart mode dynamically
            const mode = detectChartMode();

            // Calculate ratios to determine value type
            const priceRatio = ctx.refPrice > 0 ? close / ctx.refPrice : 0;
            const mcapRatio = ctx.refMCap > 0 ? close / ctx.refMCap : 0;

            let inferredPrice, inferredMCap;

            if (mode === 'price' || (mode === null && priceRatio > 0.1 && priceRatio < 10)) {
                // Chart is showing PRICE - infer MCap
                inferredPrice = close;
                inferredMCap = ctx.refMCap * (close / ctx.refPrice);
            } else if (mode === 'mcap' || (mode === null && mcapRatio > 0.1 && mcapRatio < 10)) {
                // Chart is showing MCAP - infer Price
                inferredMCap = close;
                inferredPrice = ctx.refPrice * (close / ctx.refMCap);
            } else {
                // Cannot determine mode - skip this tick
                return;
            }

            if (inferredPrice > 0 && inferredPrice < 1000 && inferredMCap > 0) {
                lastExportClose = close;
                send({
                    type: 'PRICE_TICK',
                    source: 'chart-api',
                    price: inferredPrice,
                    chartMCap: inferredMCap,
                    confidence: mode ? 3 : 2, // Higher confidence if mode detected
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
        platform: "Photon",
        ctx,
        send,
        debugLog,
    });

    debugLog('[ZERØ] Photon Bridge initialized.');
})();
