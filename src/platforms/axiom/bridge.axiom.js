/**
 * Axiom Bridge (MAIN World)
 * Runs in page context on axiom.trade only.
 * Full network interception (fetch/XHR/WebSocket) + Axiom-specific DOM scraping.
 * Chart MCap → Price inference pipeline (matching Padre's approach).
 */
import {
  CHANNEL,
  MAX_SCAN_CHARS,
  safe,
  send,
  createContext,
  throttleEmit,
  looksRelatedByString,
  extractPriceUsd,
  tryHandleJson,
  findTV,
  setupMessageListener,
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
  debugLog("[ZERØ] Axiom Bridge Active (document_start, MAIN world).");

  const ctx = createContext();

  // --- Axiom-Specific DOM Price Scraping ---
  const scrapeDomPrice = () => {
    try {
      // 1. Target the specific Price element with sub-zero support
      // In Axiom, the price is often in an element that looks like $0.0{sub}181
      const priceHeaders = document.querySelectorAll(
        'div[class*="TokenHeader_price"], div[class*="price-display"], div[class*="price_display"]'
      );
      for (const priceHeader of priceHeaders) {
        let fullText = "";
        priceHeader.childNodes.forEach((node) => {
          if (node.nodeType === 3) fullText += node.textContent;
          else if (
            node.tagName === "SUB" ||
            node.classList?.contains("subscript") ||
            (node.tagName === "SPAN" && node.textContent.length <= 2)
          ) {
            const val = node.textContent.trim();
            if (val.match(/^[0-9]$/)) {
              const zeros = parseInt(val) || 0;
              fullText += "0".repeat(zeros);
            } else {
              fullText += val;
            }
          } else {
            fullText += node.textContent;
          }
        });

        if (fullText.includes("$") && !fullText.match(/[MBK]\b/i)) {
          const val = parseFloat(fullText.replace(/[^0-9.]/g, ""));
          // Accept only values < $50 (meme coins are typically < $1)
          // Reject SOL price range and values that look like market caps
          if (val > 0 && val < 50) return val;
        }
      }

      // 2. Title fallback (Axiom: "WOOD wood coin $0.0000181")
      // IMPORTANT: Skip values with K/M/B suffix — those are market caps, not prices
      // e.g. "$2.07K" = $2,070 market cap, NOT $2.07 price
      const mTitle =
        document.title.match(/\$([0-9.]+)([KMBkmb]?)/) || document.title.match(/([0-9.]+) \$/);
      if (mTitle) {
        const suffix = (mTitle[2] || "").toUpperCase();
        if (!suffix) {
          // No suffix = actual price
          const titlePrice = parseFloat(mTitle[1]);
          if (titlePrice > 0 && titlePrice < 100) return titlePrice;
        }
        // Has K/M/B suffix = market cap, skip it
      }

      // 3. Narrow generic fallback — only accept tiny decimals in short, leaf elements
      // Avoid picking up random values from trade lists, order books, etc.
      const els = Array.from(document.querySelectorAll("span, div")).slice(0, 300);
      for (const el of els) {
        if (el.children.length > 5) continue;
        const text = el.textContent.trim();
        if (text.length > 30 || text.length < 3) continue;
        if (text.startsWith("$") && !text.match(/[MBK]\b/i)) {
          // Only accept sub-penny values (typical meme coin prices)
          if (text.includes("0.0")) {
            const val = parseFloat(text.slice(1).replace(/,/g, ""));
            if (val > 0 && val < 0.01) return val;
          }
        }
        // Non-$ tiny decimal values (per-token price like "0.0003152")
        if (/^0\.\d{4,}$/.test(text)) {
          const val = parseFloat(text);
          if (val > 0 && val < 0.01) return val;
        }
      }
    } catch (e) { /* swallowed */ }
    return null;
  };

  let lastDomPrice = 0;
  const pollDomPrice = () => {
    const p = scrapeDomPrice();
    if (p && p !== lastDomPrice) {
      lastDomPrice = p;
      send({
        type: "PRICE_TICK",
        source: "dom",
        price: p,
        confidence: 2,
        ts: Date.now(),
      });
    }
  };

  setInterval(pollDomPrice, 200);

  // --- Chart Value Scraping (handles both Price and MCap modes) ---
  const parseOhlcClose = (text) => {
    if (!text) return null;
    if (!/[OHL]\s*[↓↑]?\s*\$?\s*[0-9]/.test(text)) return null;
    const m = text.match(/C\s*[↓↑]?\s*\$?\s*([0-9,.]+)\s*([KMBkmb])?/);
    if (!m) return null;
    let val = parseFloat(m[1].replace(/,/g, ""));
    if (!val || val <= 0) return null;
    const suffix = (m[2] || "").toUpperCase();
    const hasSuffix = !!suffix;
    if (suffix === "K") val *= 1_000;
    else if (suffix === "M") val *= 1_000_000;
    else if (suffix === "B") val *= 1_000_000_000;
    if (val <= 0 || val > 100_000_000_000) return null;
    return { value: val, hasSuffix };
  };

  const scrapeChartValue = () => {
    try {
      const docs = [document];
      try {
        for (let i = 0; i < window.frames.length; i++) {
          try {
            docs.push(window.frames[i].document);
          } catch (e) { /* swallowed – cross-origin iframe */ }
        }
      } catch (e) { /* swallowed */ }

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
              '[class*="price-axis-last"], [class*="currentPrice"], [class*="pane-legend-line"]'
          );
          for (const el of yAxisEls) {
            const text = (el.textContent || "").trim();
            const m = text.match(/^\$?\s*([0-9,.]+)\s*([KMBkmb])?$/);
            if (m) {
              let val = parseFloat(m[1].replace(/,/g, ""));
              const suffix = (m[2] || "").toUpperCase();
              const hasSuffix = !!suffix;
              if (suffix === "K") val *= 1_000;
              else if (suffix === "M") val *= 1_000_000;
              else if (suffix === "B") val *= 1_000_000_000;
              if (val > 0 && val < 100_000_000_000) {
                return { value: val, hasSuffix };
              }
            }
          }

          const allEls = doc.querySelectorAll("div, span");
          const limit = Math.min(allEls.length, 400);
          for (let i = 0; i < limit; i++) {
            const el = allEls[i];
            if (el.children.length > 10) continue;
            const text = el.textContent;
            if (!text || text.length > 200 || text.length < 3) continue;
            if (!text.includes("C ") && !text.includes("C↑") && !text.includes("C↓")) continue;
            const result = parseOhlcClose(text);
            if (result) return result;
          }
        } catch (e) { /* swallowed */ }
      }
    } catch (e) { /* swallowed */ }
    return null;
  };

  // --- Full Network Hooks (safe on Axiom — no SES lockdown) ---

  // Fetch — clone API responses for price data + swap detection
  const origFetch = window.fetch;
  window.fetch = async (...args) => {
    const res = await origFetch(...args);
    try {
      const url = String(args?.[0]?.url || args?.[0] || "");
      const isApiUrl = /quote|price|ticker|market|candles|kline|chart|pair|swap|route/i.test(url);

      if (isApiUrl || SWAP_URL_PATTERNS.test(url)) {
        const clone = res.clone();
        clone
          .json()
          .then((json) => {
            if (isApiUrl) tryHandleJson(url, json, ctx);
            if (SWAP_URL_PATTERNS.test(url)) tryHandleSwap(url, json, ctx);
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

  // XHR
  const XHROpen = XMLHttpRequest.prototype.open;
  const XHRSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__paper_url = String(url || "");
    return XHROpen.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener("load", function () {
      try {
        const url = this.__paper_url || "";
        const ct = (this.getResponseHeader("content-type") || "").toLowerCase();
        if (ct.includes("json")) {
          const json = JSON.parse(this.responseText);
          if (/quote|price|ticker|market|candles|kline|chart|pair|swap|route/i.test(url)) {
            tryHandleJson(url, json, ctx);
          }
          if (SWAP_URL_PATTERNS.test(url)) tryHandleSwap(url, json, ctx);
        }
      } catch { /* swallowed */ }
    });
    return XHRSend.apply(this, args);
  };

  // WebSocket
  const OrigWS = window.WebSocket;
  window.WebSocket = function (...args) {
    const ws = new OrigWS(...args);
    const url = String(args?.[0] || "");
    ws.addEventListener("message", (ev) => {
      try {
        if (typeof ev.data === "string") {
          const s = ev.data.slice(0, MAX_SCAN_CHARS);
          if ((ctx.mint || ctx.symbol) && !looksRelatedByString(s, ctx)) return;
          const json = safe(() => JSON.parse(s));
          if (json) tryHandleJson(url, json, ctx);
        }
      } catch { /* swallowed */ }
    });
    return ws;
  };
  window.WebSocket.prototype = OrigWS.prototype;

  // --- PostMessage Listener (catch TradingView iframe price data) ---
  window.addEventListener("message", (e) => {
    if (e.data?.__paper) return; // Skip our own messages
    try {
      const raw = typeof e.data === "string" ? e.data : null;
      const obj = typeof e.data === "object" ? e.data : raw ? safe(() => JSON.parse(raw)) : null;
      if (obj && (ctx.mint || ctx.symbol)) {
        const str = raw || JSON.stringify(obj);
        if (looksRelatedByString(str, ctx)) {
          tryHandleJson("postMessage", obj, ctx);
        }
      }
    } catch { /* swallowed */ }
  });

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
      inferredPrice = ctx.refPrice * (value / ctx.refMCap);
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
        inferredPrice = ctx.refPrice * (value / ctx.refMCap);
      } else {
        return;
      }
    }

    if (inferredPrice > 0 && inferredPrice < 1000 && inferredMCap > 0) {
      send({
        type: "PRICE_TICK",
        source: "chart",
        price: inferredPrice,
        chartMCap: inferredMCap,
        confidence: mode ? 3 : 2,
        ts: Date.now(),
      });
    }
  };
  setInterval(pollChartValue, 200);

  // --- TradingView API polling (1000ms) ---
  const pollTvData = async () => {
    if (ctx.refPrice <= 0 || ctx.refMCap <= 0) return;
    const tv = findTV();
    if (!tv || !tv.activeChart) return;
    try {
      const chart = tv.activeChart();
      if (!ctx._tvApiLogged) {
        ctx._tvApiLogged = true;
        try {
          const proto = Object.getPrototypeOf(chart);
          const methods = Object.getOwnPropertyNames(proto).filter(
            (m) => typeof chart[m] === "function"
          );
          debugLog("[ZERØ] TV chart API methods:", methods.join(", "));
        } catch (e) { /* swallowed */ }
      }
      if (typeof chart.exportData !== "function") return;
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
        inferredPrice = ctx.refPrice * (close / ctx.refMCap);
      } else {
        return;
      }

      if (inferredPrice > 0 && inferredPrice < 1000 && inferredMCap > 0) {
        lastExportClose = close;
        send({
          type: "PRICE_TICK",
          source: "chart-api",
          price: inferredPrice,
          chartMCap: inferredMCap,
          confidence: mode ? 3 : 2,
          ts: Date.now(),
        });
      }
    } catch (e) { /* swallowed */ }
  };
  setInterval(pollTvData, 1000);

  // --- Message Listener (shared handlers + price reference) ---
  setupMessageListener(ctx);

  // --- Wallet address capture for Shadow Mode balance ---
  setupWalletAddressCapture();

  // Shared snackbar trade observer — backup detection layer for SELLs that
  // the fetch/XHR path may miss (Padre proved this critical when token-qty
  // snackbars carry no SOL amount, missed by SWAP_URL_PATTERNS).
  startSnackbarObserver({
    platform: "Axiom",
    ctx,
    send,
    debugLog,
  });

  // --- QA Test API — registered in MAIN world for Playwright access ---
  if (typeof window !== 'undefined') {
    window.__ZERO__ = {
      version: chrome?.runtime?.getManifest?.()?.version || 'unknown',
      platform: 'axiom',
      ready: true,
      // Expose price state
      getPrice: () => lastDomPrice || null,
      // Allow tests to inject state directly
      _setTestState: (key, value) => { window.__ZERO__[key] = value; },
      // Ping to verify extension is alive
      ping: () => 'pong',
    };

    // NOTE: State broadcast listener removed for security (see SECURITY_REVIEW_PLAN.md #8)
    // Tests should use CDP or _setTestState() for state injection

    debugLog('[ZERØ] window.__ZERO__ test API registered (MAIN world)');
  }
})();
