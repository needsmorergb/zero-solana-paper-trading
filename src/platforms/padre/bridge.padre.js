/**
 * Padre Bridge (MAIN World)
 * Runs in page context on trade.padre.gg only.
 * SES-safe interception (no XHR/WebSocket hooks), MutationObserver,
 * Chart MCap → Price inference pipeline.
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

(() => {
  debugLog("[ZERØ] Padre Bridge Active (document_start, MAIN world).");

  const ctx = createContext();

  // --- Padre-Specific DOM Price Scraping ---
  const scrapeDomPrice = () => {
    try {
      // 1. Check price display elements with subscript/sub-zero support
      const priceEls = document.querySelectorAll(
        '[class*="price"], [class*="Price"], [class*="token-price"], [class*="tokenPrice"]'
      );
      for (const priceEl of priceEls) {
        let fullText = "";
        priceEl.childNodes.forEach((node) => {
          if (node.nodeType === 3) fullText += node.textContent;
          else if (
            node.tagName === "SUB" ||
            node.classList?.contains("subscript") ||
            (node.tagName === "SPAN" && node.textContent.length <= 2)
          ) {
            const val = node.textContent.trim();
            if (val.match(/^[0-9]$/)) {
              fullText += "0".repeat(parseInt(val) || 0);
            } else {
              fullText += val;
            }
          } else {
            fullText += node.textContent;
          }
        });
        // Reject market cap values (M/B/K suffix)
        if (fullText.includes("$") && !fullText.match(/[MBK]\b/i)) {
          const val = parseFloat(fullText.replace(/[^0-9.]/g, ""));
          if (val > 0 && val < 1000) return val;
        }
      }

      // 2. Title fallback — reject market cap values (M/B/K suffix)
      const titleMatches = [...document.title.matchAll(/\$([0-9.,]+)\s*([MBKmbk])?/g)];
      for (const m of titleMatches) {
        if (m[2]) continue; // Skip market cap: $2.06M, $500K, $1.2B
        const val = parseFloat(m[1].replace(/,/g, ""));
        if (val > 0 && val < 1000) return val;
      }

      // 3. Broad DOM scan — accept any $ value that isn't market cap
      const els = Array.from(document.querySelectorAll("span, div")).slice(0, 500);
      for (const el of els) {
        if (el.children.length > 5) continue;
        const text = el.textContent.trim();
        if (text.length > 30 || text.length < 3) continue;
        if (text.startsWith("$") && !text.match(/[MBK]\b/i)) {
          const val = parseFloat(text.slice(1).replace(/,/g, ""));
          if (val > 0 && val < 100) return val;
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
          } catch (e) { /* swallowed – cross-origin frame */ }
        }
      } catch (e) { /* swallowed – frames access denied */ }

      for (const doc of docs) {
        try {
          // 1. Targeted: TradingView legend/header elements
          const legendEls = doc.querySelectorAll(
            '[class*="valuesWrapper"], [class*="legend"], [class*="headerRow"], ' +
              '[class*="values-"], [class*="mainSeries"], [class*="sourcesWrapper"]'
          );
          for (const el of legendEls) {
            const result = parseOhlcClose(el.textContent);
            if (result) return result;
          }

          // 2. Y-axis current price label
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

          // 3. Broader: scan elements for OHLC pattern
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
        } catch (e) { /* swallowed – doc scrape error */ }
      }
    } catch (e) { /* swallowed */ }
    return null;
  };

  // --- SES-Safe Network Interception ---

  // 1. Try fetch interception (window.fetch is NOT a prototype — SES may allow it)
  try {
    const origFetch = window.fetch;
    window.fetch = async (...args) => {
      const res = await origFetch(...args);
      try {
        const url = String(args?.[0]?.url || args?.[0] || "");
        const isApiUrl = /quote|price|ticker|market|candles|kline|chart|pair|swap|route/i.test(url);

        const isSwapUrl = SWAP_URL_PATTERNS.test(url);
        if (isApiUrl || isSwapUrl) {
          if (isSwapUrl) {
            debugLog(`[ZERØ] Padre fetch: Swap URL intercepted: ${url.slice(0, 120)}`);
          }
          const clone = res.clone();
          clone
            .json()
            .then((json) => {
              if (isApiUrl) tryHandleJson(url, json, ctx);
              if (isSwapUrl) tryHandleSwap(url, json, ctx);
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
    console.log("[ZERØ] Padre: fetch interception active");
  } catch (e) {
    console.warn("[ZERØ] Padre: fetch interception BLOCKED by SES:", e?.message || e);
    console.log("[ZERØ] Padre: Shadow Mode will rely on MutationObserver + RPC polling");
  }

  // 2. Try XHR interception (may be blocked by SES, but worth trying for swap detection)
  try {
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
            const isSwapUrl = SWAP_URL_PATTERNS.test(url);
            if (isSwapUrl) {
              debugLog(`[ZERØ] Padre XHR: Swap URL intercepted: ${url.slice(0, 120)}`);
              tryHandleSwap(url, json, ctx);
            }
            if (/quote|price|ticker|market|candles|kline|chart|pair|swap|route/i.test(url)) {
              tryHandleJson(url, json, ctx);
            }
          }
        } catch { /* swallowed */ }
      });
      return XHRSend.apply(this, args);
    };
    debugLog("[ZERØ] Padre: XHR interception active");
  } catch (e) {
    debugLog("[ZERØ] Padre: XHR interception blocked by SES:", e?.message || e);
  }

  // 2. MutationObserver — instant DOM price detection (SES-safe)
  const setupPriceObserver = () => {
    if (!document.body) return;
    const emitDomPrice = (val) => {
      if (val > 0 && val < 100 && val !== lastDomPrice) {
        lastDomPrice = val;
        send({
          type: "PRICE_TICK",
          source: "dom",
          price: val,
          confidence: 2,
          ts: Date.now(),
        });
      }
    };

    const checkText = (text) => {
      if (!text || text.length < 2 || text.length > 30) return;
      text = text.trim();
      if (text.startsWith("$") && !text.match(/[MBK]\b/i)) {
        const val = parseFloat(text.slice(1).replace(/,/g, ""));
        emitDomPrice(val);
        return;
      }
      if (/^0\.\d{4,}$/.test(text)) {
        const val = parseFloat(text);
        if (val > 0 && val < 0.01) {
          emitDomPrice(val);
        }
      }
    };

    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === "characterData") {
          checkText(m.target.textContent);
        } else if (m.type === "childList") {
          for (const node of m.addedNodes) {
            if (node.nodeType === 3) checkText(node.textContent);
            else if (node.nodeType === 1 && !node.children?.length) {
              checkText(node.textContent);
            }
          }
        }
      }
    });

    observer.observe(document.body, {
      characterData: true,
      childList: true,
      subtree: true,
    });

    // --- Padre Snackbar Trade Observer ---
    // Padre uses snackbar with class "_snackbarItem_*" for trade status
    // Pattern: "Buy/Sell {symbol} for {amount} SOL" → pending
    // Then: "Order Cancelled" or success/tx signature → final status
    let pendingOrder = null;

    const tradeObserver = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type !== "childList") continue;
        for (const node of m.addedNodes) {
          if (node.nodeType !== 1) continue;
          const el = node;
          const text = (el.textContent || "").trim();
          const classes = el.className || "";
          const html = el.innerHTML || "";

          // Skip tiny elements
          if (text.length < 5) continue;

          // Padre snackbar detection - check element AND parents
          const isSnackbar = classes.includes("snackbarItem") || classes.includes("_snackbarItem") ||
                             classes.includes("toast") || classes.includes("notification") ||
                             el.closest?.("[class*='snackbar']") || el.closest?.("[class*='toast']");

          // Log trade-related UI mutations
          const isTradey = /buy|sell|swap|order|trade|sol|confirm|sent|submit/i.test(text);
          if (isTradey && text.length < 200) {
            debugLog(`[ZERØ] Trade UI: "${text.slice(0, 100)}" [snackbar=${!!isSnackbar}]`);
          }

          if (isSnackbar) {
            debugLog(`[ZERØ] Snackbar: "${text}"`);
            debugLog(`[ZERØ] Snackbar HTML: ${html.slice(0, 200)}`);

            // Check for order submission. Padre uses several snackbar shapes:
            //   "Buy X for Y SOL"          ← buy with SOL amount
            //   "Sell X for Y SOL"         ← sell with SOL amount (rare on percent flows)
            //   "Sell 2.41K dolphins"      ← sell with token-quantity + suffix (K/M/B), NO SOL amount  ← observed 2026-05-05
            //   "Sell N% of X"             ← percent-based sell (legacy?)
            //   "Sell X"                   ← bare fallback
            // No ^ anchor — Padre wraps orders in "Executing orders" prefix.
            //
            // Try shapes in order of specificity. If we can't extract a SOL amount,
            // emit with solAmount=0 and let recordShadowSell's snackbar-fallback
            // path close the full position (RPC parse-tx reconciles with exact amounts later).
            let orderMatch = text.match(/(Buy|Sell)\s+(\S+)\s+for\s+([\d.]+)\s*SOL/i);
            let detectedSide = null;
            let detectedSymbol = null;
            let detectedSol = null;
            let detectedTokenQty = null;

            if (orderMatch) {
              detectedSide = orderMatch[1];
              detectedSymbol = orderMatch[2];
              detectedSol = parseFloat(orderMatch[3]);
            } else {
              // Fallback A: token-quantity sell — "Sell 2.41K dolphins" / "Sell 1.2M dolphins"
              const qtyMatch = text.match(/(Buy|Sell)\s+([\d.]+)\s*([KMB])?\s+(\S+)/i);
              if (qtyMatch) {
                const [, side, num, suffix, sym] = qtyMatch;
                const mult = suffix?.toUpperCase() === "K" ? 1e3
                            : suffix?.toUpperCase() === "M" ? 1e6
                            : suffix?.toUpperCase() === "B" ? 1e9
                            : 1;
                detectedSide = side;
                detectedSymbol = sym;
                detectedSol = 0;
                detectedTokenQty = parseFloat(num) * mult;
              } else {
                // Fallback B: percent-based sell — "Sell 100% of dolphins"
                const pctMatch = text.match(/(Buy|Sell)\s+\d+(?:\.\d+)?%\s+(?:of\s+)?(\S+)/i);
                if (pctMatch) {
                  detectedSide = pctMatch[1];
                  detectedSymbol = pctMatch[2];
                  detectedSol = 0;
                } else {
                  // Fallback C: bare "Sell X" / "Buy X"
                  const bareMatch = text.match(/^(Buy|Sell)\s+(\S+)$/i);
                  if (bareMatch) {
                    detectedSide = bareMatch[1];
                    detectedSymbol = bareMatch[2];
                    detectedSol = 0;
                  }
                }
              }
            }

            if (detectedSide) {
              pendingOrder = {
                side: detectedSide.toUpperCase(),
                symbol: (detectedSymbol || "").trim(),
                solAmount: detectedSol || 0,
                ts: Date.now(),
              };
              console.log(`[ZERØ] Order submitted: ${pendingOrder.side} ${pendingOrder.symbol} for ${pendingOrder.solAmount} SOL`);

              // IMMEDIATE EMIT: Don't wait for confirmation snackbar — Padre's
              // confirmation flow is unreliable (SES blocks fetch, snackbar patterns
              // change, success text varies). Emit now with best-effort data.
              // RPC polling will fill in real tx details once wallet is known.
              const immediateSig = `padre_${pendingOrder.side.toLowerCase()}_${Date.now()}`;
              console.log(`[ZERØ] Emitting trade immediately (no-wait): ${pendingOrder.side} ${pendingOrder.symbol}`);
              send({
                type: "SHADOW_TRADE_DETECTED",
                side: pendingOrder.side,
                mint: ctx.mint,
                symbol: pendingOrder.symbol || ctx.symbol,
                solAmount: pendingOrder.solAmount,
                tokenAmount: detectedTokenQty || 0,
                priceUsd: ctx.refPrice || 0,
                signature: immediateSig,
                source: "snackbar-immediate",
                ts: Date.now(),
              });
            }

            // IMPORTANT: Do NOT trust "Order Cancelled" messages from Padre!
            // Padre sends false cancellation messages even when trades succeed on-chain.
            // We only confirm trades via TX signatures or Helius — never cancel based on UI text.
            if (/cancelled|canceled|failed|rejected|error/i.test(text)) {
              if (pendingOrder) {
                const orderAge = Date.now() - pendingOrder.ts;
                // Just log it — do NOT discard pendingOrder
                // Helius polling will tell us if the trade actually succeeded or not
                debugLog(`[ZERØ] Saw "cancelled" snackbar (${orderAge}ms) — IGNORING (Padre sends false cancellations)`);
                // Keep pendingOrder alive — if a TX signature appears, we'll confirm it
              }
            }

            // Check for success indicators - EXPANDED patterns
            // "Success 0" means zero successes — don't match that as a success
            const successWord = /success/i.test(text);
            const successZero = /success\s*0/i.test(text);
            const isSuccess = (!successZero && successWord) ||
              /confirmed|complete|filled|executed|sent\b|submitted|processed/i.test(text);
            const hasTxSig = /[1-9A-HJ-NP-Za-km-z]{80,90}/.test(text);
            // Also check for Solscan/explorer links which indicate success
            const hasExplorerLink = /solscan|solana\.fm|explorer/i.test(html);

            if ((isSuccess || hasTxSig || hasExplorerLink) && pendingOrder) {
              const sigMatch = text.match(/[1-9A-HJ-NP-Za-km-z]{80,90}/);
              const signature = sigMatch ? sigMatch[0] : `snackbar_${pendingOrder.side}_${Date.now()}`;

              console.log(`[ZERØ] Order confirmed! ${pendingOrder.side} ${pendingOrder.symbol} — sig=${signature.slice(0, 20)}...`);

              // Emit trade detected
              send({
                type: "SHADOW_TRADE_DETECTED",
                side: pendingOrder.side,
                mint: ctx.mint,
                symbol: pendingOrder.symbol || ctx.symbol,
                solAmount: pendingOrder.solAmount,
                tokenAmount: 0, // Will be filled by Helius
                priceUsd: 0, // Will be filled by Helius
                signature: signature,
                source: "snackbar",
                ts: Date.now(),
              });

              pendingOrder = null;
            }
          }

          // Backup: check ANY element for tx signature (instant detection)
          const hasTxSignature = /[1-9A-HJ-NP-Za-km-z]{80,90}/.test(text);
          if (hasTxSignature) {
            const sigMatch = text.match(/[1-9A-HJ-NP-Za-km-z]{80,90}/);
            if (sigMatch) {
              debugLog(`[ZERØ] TX Signature detected: ${sigMatch[0].slice(0, 20)}... [pending=${!!pendingOrder}]`);

              // If we have a pending order and see a TX signature anywhere, confirm it
              if (pendingOrder) {
                debugLog(`[ZERØ] Confirming order via TX signature!`);
                send({
                  type: "SHADOW_TRADE_DETECTED",
                  side: pendingOrder.side,
                  mint: ctx.mint,
                  symbol: pendingOrder.symbol || ctx.symbol,
                  solAmount: pendingOrder.solAmount,
                  tokenAmount: 0,
                  priceUsd: 0,
                  signature: sigMatch[0],
                  source: "snackbar",
                  ts: Date.now(),
                });
                pendingOrder = null;
              }
            }
          }
        }
      }
    });

    tradeObserver.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    console.log("[ZERØ] Padre: Snackbar trade observer active (childList + characterData)");
    console.log("[ZERØ] Padre: MutationObserver active for price detection");
  };

  if (document.body) {
    setupPriceObserver();
  } else {
    document.addEventListener("DOMContentLoaded", setupPriceObserver);
  }

  // 3. PostMessage listener — catch TradingView iframe price data (SES-safe)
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

  // 4. Chart Value → Price/MCap Inference (handles both modes dynamically)
  // Padre charts can show Market Cap OR Price on Y-axis.
  // We detect mode and derive the other value accordingly.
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

  // 5. TradingView API fallback — async export of chart data (handles both modes)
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
        } catch (e) { /* swallowed – TV introspection failed */ }
      }
      if (typeof chart.exportData !== "function") return;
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

  // --- TradingView Marker Hook (Primary trade detection for Padre) ---
  // Padre creates execution shapes when trades complete. Hook this to detect trades instantly.
  // This bypasses SES restrictions because we're hooking TV's JS API, not native browser APIs.
  let tvHookAttempts = 0;
  const MAX_TV_HOOK_ATTEMPTS = 30; // Give up after 30 seconds

  const emitTvTrade = (side, chartPrice, time) => {
    // chartPrice is market cap on Padre, need to convert to token price
    const mint = ctx.mint;
    const symbol = ctx.symbol;

    if (!mint) {
      debugLog("[ZERØ] TV Trade: No mint in context, skipping");
      return;
    }

    // If we have reference data, convert chart MCap to token price
    let tokenPrice = 0;
    if (ctx.refPrice > 0 && ctx.refMCap > 0 && chartPrice > 0) {
      tokenPrice = ctx.refPrice * (chartPrice / ctx.refMCap);
    }

    debugLog(`[ZERØ] TV Trade Detected: ${side} ${symbol || mint.slice(0, 8)} @ $${tokenPrice.toFixed(10)}`);

    // Generate a pseudo-signature for deduplication (TV doesn't have real txid)
    const pseudoSig = `tv_${side}_${time}_${Math.floor(chartPrice)}`;

    send({
      type: "SHADOW_TRADE_DETECTED",
      side,
      mint,
      symbol,
      solAmount: 0,        // Unknown from TV marker - Helius will fill in
      tokenAmount: 0,      // Unknown from TV marker - Helius will fill in
      priceUsd: tokenPrice,
      signature: pseudoSig,
      source: "tradingview",
      ts: time * 1000,     // TV time is in seconds
    });
  };

  const setupTvTradeHook = () => {
    tvHookAttempts++;
    const tv = findTV();
    if (!tv || typeof tv.activeChart !== "function") {
      // Retry later if TV not loaded yet
      if (tvHookAttempts < MAX_TV_HOOK_ATTEMPTS) {
        setTimeout(setupTvTradeHook, 1000);
      } else {
        debugLog("[ZERØ] Padre: TV hook gave up after 30 attempts - TV widget not found");
      }
      return;
    }

    // Try to get the active chart - may not be ready yet
    let chart;
    try {
      chart = tv.activeChart();
    } catch (e) {
      // Chart not ready yet - retry
      if (tvHookAttempts < MAX_TV_HOOK_ATTEMPTS) {
        setTimeout(setupTvTradeHook, 1000);
      } else {
        debugLog("[ZERØ] Padre: TV hook gave up - activeChart() threw:", e?.message);
      }
      return;
    }

    if (!chart) {
      // Chart returned but is undefined/null - retry
      if (tvHookAttempts < MAX_TV_HOOK_ATTEMPTS) {
        setTimeout(setupTvTradeHook, 1000);
      } else {
        debugLog("[ZERØ] Padre: TV hook gave up - activeChart() returned null");
      }
      return;
    }

    try {
      if (typeof chart.createExecutionShape !== "function") {
        debugLog("[ZERØ] Padre: TV chart has no createExecutionShape — skipping hook");
        return;
      }

      // Store original method
      const originalCreateExecShape = chart.createExecutionShape.bind(chart);

      // Replace with our hooked version
      chart.createExecutionShape = function(...args) {
        // Log when function is called (helps diagnose if hook fires at all)
        debugLog(`[ZERØ] TV createExecutionShape() CALLED with ${args.length} args`);

        // Check if options object was passed with data already set
        if (args.length > 0 && args[0]) {
          const opts = args[0];
          debugLog(`[ZERØ] TV Execution options:`, JSON.stringify(opts, null, 2));

          // Try to extract data from options (TradingView can accept options in constructor)
          if (opts.direction || opts.side || opts.price || opts.time) {
            const dir = opts.direction || opts.side;
            const side = dir === "buy" ? "BUY" : dir === "sell" ? "SELL" : null;
            const price = opts.price;
            const time = opts.time;

            debugLog(`[ZERØ] TV Marker from options: direction=${dir}, price=${price}, time=${time}`);

            if (side && time) {
              emitTvTrade(side, price, time);
            }
          }
        }

        const shape = originalCreateExecShape.apply(this, args);

        // Log the returned shape's available methods
        if (shape && !ctx._tvShapeLogged) {
          ctx._tvShapeLogged = true;
          const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(shape) || {})
            .filter(m => typeof shape[m] === "function");
          debugLog(`[ZERØ] TV Shape methods: ${methods.join(", ")}`);
        }

        // Wrap shape setter methods to capture trade data
        let capturedSide = null;
        let capturedPrice = null;
        let capturedTime = null;

        const originalSetDirection = shape.setDirection?.bind(shape);
        const originalSetPrice = shape.setPrice?.bind(shape);
        const originalSetTime = shape.setTime?.bind(shape);

        if (originalSetDirection) {
          shape.setDirection = function(dir) {
            capturedSide = dir === "buy" ? "BUY" : dir === "sell" ? "SELL" : null;
            debugLog(`[ZERØ] TV Marker setter: direction=${dir}`);
            return originalSetDirection(dir);
          };
        }

        if (originalSetPrice) {
          shape.setPrice = function(price) {
            capturedPrice = price;
            debugLog(`[ZERØ] TV Marker setter: price=${price}`);
            return originalSetPrice(price);
          };
        }

        if (originalSetTime) {
          shape.setTime = function(time) {
            capturedTime = time;
            debugLog(`[ZERØ] TV Marker setter: time=${time}`);

            // After all setters called, emit trade if we have enough data
            // (setTime is typically called last in the builder pattern)
            if (capturedSide && capturedTime) {
              emitTvTrade(capturedSide, capturedPrice, capturedTime);
            }
            return originalSetTime(time);
          };
        }

        return shape;
      };

      debugLog("[ZERØ] Padre: TradingView createExecutionShape hook active");
    } catch (e) {
      debugLog("[ZERØ] Padre: TV hook failed:", e?.message || e);
    }
  };

  // Start TV hook setup (with retry until TV loads)
  if (document.readyState === "complete") {
    setupTvTradeHook();
  } else {
    window.addEventListener("load", setupTvTradeHook);
  }

  // --- Message Listener (shared handlers + price reference) ---
  setupMessageListener(ctx);

  // --- Wallet address capture for Shadow Mode balance ---
  setupWalletAddressCapture();

  // --- QA Test API — registered in MAIN world for Playwright access ---
  if (typeof window !== 'undefined') {
    window.__ZERO__ = {
      version: chrome?.runtime?.getManifest?.()?.version || 'unknown',
      platform: 'padre',
      ready: true,
      // Expose price state
      getPrice: () => lastDomPrice || null,
      // Expose trade state (will be populated via postMessage from content script)
      _tradeState: {},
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
