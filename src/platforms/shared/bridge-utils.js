/**
 * Shared Bridge Utilities
 * Platform-independent helpers used by both Axiom and Padre bridges.
 * Runs in MAIN world (page context).
 */

// VERSION MARKER - helps verify which code is running.
// Hardcoded because bridge scripts run in page context (no chrome.runtime API).
// Bump manually when manifest version bumps (the project conventions "Version Synchronization").
console.log("[ZERØ Bridge] v3.4.1 loaded (exportData-based marker Y positioning)");

// Set to true for verbose logging during development
const DEBUG = false;
export const debugLog = (...args) => { if (DEBUG) console.log(...args); };
export const debugWarn = (...args) => { if (DEBUG) console.warn(...args); };

export const CHANNEL = "__paper";

export const MAX_SCAN_CHARS = 200_000;

export const safe = (fn) => {
  try {
    return fn();
  } catch {
    return undefined;
  }
};

export const send = (payload) => {
  // Restrict to current page origin instead of wildcard for security
  // Prevents cross-origin iframe message injection
  const targetOrigin = window.location.origin;
  window.postMessage({ [CHANNEL]: true, ...payload }, targetOrigin);
};

export const isLikelySolanaMint = (s) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(s || ""));

export const normalizeSymbol = (s) =>
  String(s || "")
    .trim()
    .toUpperCase();

export function createContext() {
  return {
    mint: null,
    symbol: null,
    lastEmitAt: 0,
    minEmitGapMs: 150,
    refPrice: 0,
    refMCap: 0,
  };
}

export function throttleEmit(ctx) {
  const t = Date.now();
  if (t - ctx.lastEmitAt < ctx.minEmitGapMs) return false;
  ctx.lastEmitAt = t;
  return true;
}

export function looksRelatedByString(rawStr, ctx) {
  if (!rawStr) return false;
  const s = rawStr.slice(0, MAX_SCAN_CHARS);
  const mint = ctx.mint;
  const sym = ctx.symbol;

  if (mint && s.includes(mint)) return true;
  if (sym && s.toUpperCase().includes(sym.toUpperCase())) return true;

  if (s.length < 500 && s.match(/"p":\s*0\.0/)) return true;
  if (s.length < 500 && s.match(/"price":\s*0\.0/)) return true;

  return false;
}

export function extractPriceUsd(obj) {
  if (!obj || typeof obj !== "object") return null;

  const preferred = [
    "priceUsd",
    "usdPrice",
    "price_usd",
    "markPriceUsd",
    "lastPriceUsd",
    "closeUsd",
  ];
  const common = ["price", "last", "lastPrice", "markPrice", "close", "c", "p"];

  let found = null;
  let steps = 0;
  const MAX_STEPS = 500;

  const walk = (x) => {
    if (!x || found || steps > MAX_STEPS || typeof x !== "object") return;
    steps++;

    if (Array.isArray(x)) {
      for (const it of x) walk(it);
      return;
    }

    for (const k of preferred) {
      const v = x[k];
      const n = typeof v === "string" ? Number(v) : v;
      if (Number.isFinite(n) && n > 0) {
        found = { price: n, confidence: 3, key: k };
        return;
      }
    }

    for (const k of common) {
      const v = x[k];
      const n = typeof v === "string" ? Number(v) : v;
      if (Number.isFinite(n) && n > 0) {
        found = { price: n, confidence: 1, key: k };
        return;
      }
    }

    for (const v of Object.values(x)) {
      if (found) return;
      walk(v);
    }
  };

  walk(obj);
  return found;
}

export function tryHandleJson(url, json, ctx) {
  const isRelated = looksRelatedByString(JSON.stringify(json), ctx);
  const r = extractPriceUsd(json);

  if (r && isRelated) {
    if (!throttleEmit(ctx)) return;

    debugLog(`[ZERØ] Price Intercepted (Network): $${r.price} (from ${url})`);
    send({
      type: "PRICE_TICK",
      source: "site",
      url,
      price: r.price,
      confidence: r.confidence,
      key: r.key || null,
      ts: Date.now(),
    });
  }
}

// --- Swap/Trade Detection for Shadow Mode ---

const SOL_MINTS = [
  "So11111111111111111111111111111111111111112", // Wrapped SOL
  "So11111111111111111111111111111111111111111", // Native SOL (rare in swap responses)
];

const isSolMint = (mint) => SOL_MINTS.some((m) => mint === m);

export const SWAP_URL_PATTERNS =
  /swap|execute|submit|send-?tx|confirm-?tx|transaction\/send|order\/place/i;

export function tryHandleSwap(url, json, ctx) {
  if (!json || typeof json !== "object") {
    // Only log for swap-like URLs to avoid noise
    if (SWAP_URL_PATTERNS.test(url)) {
      debugLog(`[ZERØ] tryHandleSwap: invalid json type — url=${url.slice(0, 80)}`);
    }
    return;
  }

  // Unwrap common response wrappers
  const data = json.data || json.result || json;

  // Must have a transaction signature (proof of on-chain execution)
  // Expanded fallbacks for different DEX response formats
  const txid =
    data.txid || data.signature || data.txSignature || data.transactionId ||
    data.tx || data.hash || data.sig || data.txHash || data.transactionHash ||
    data.transaction_signature || data.txn || data.txSig;

  if (!txid || typeof txid !== "string" || txid.length < 30) {
    // Log if this looks like a swap response (has swap-related fields)
    const hasSwapFields = data.inputMint || data.outputMint || data.inAmount ||
                          data.outAmount || data.fromMint || data.toMint ||
                          data.tokenIn || data.tokenOut;
    if (hasSwapFields) {
      console.log(`[ZERØ] swap detection skip: missing valid txid. Available keys: ${Object.keys(data).join(", ")} — url=${url.slice(0, 80)}`);
    }
    return;
  }

  // Look for mint info — expanded fallbacks for different DEX formats
  const inputMint = data.inputMint || data.fromMint || data.tokenIn || data.sourceMint ||
                    data.sellMint || data.tokenSold || data.inMint || data.mintIn ||
                    data.soldMint || data.tokenA;
  const outputMint = data.outputMint || data.toMint || data.tokenOut || data.destMint ||
                     data.buyMint || data.tokenBought || data.outMint || data.mintOut ||
                     data.boughtMint || data.tokenB;

  if (!inputMint || !outputMint) {
    console.log(`[ZERØ] swap detection skip: txid=${txid.slice(0, 12)} but missing mints. Available keys: ${Object.keys(data).join(", ")} — url=${url.slice(0, 80)}`);
    return;
  }

  // Determine side: SOL in = BUY token, SOL out = SELL token
  const isSolInput = isSolMint(inputMint);
  const isSolOutput = isSolMint(outputMint);

  if (!isSolInput && !isSolOutput) {
    debugLog(`[ZERØ] Swap has no SOL side — skipping (${inputMint} → ${outputMint})`);
    return;
  }

  const side = isSolInput ? "BUY" : "SELL";
  const mint = isSolInput ? outputMint : inputMint;

  // Amounts (typically in lamports / smallest token units)
  // Expanded fallbacks for different DEX response formats
  const inAmount = parseFloat(
    data.inAmount || data.inputAmount || data.amountIn ||
    data.sellAmount || data.fromAmount || data.tokenInAmount ||
    data.soldAmount || data.amountSold || data.spentAmount || 0
  );
  const outAmount = parseFloat(
    data.outAmount || data.outputAmount || data.amountOut ||
    data.buyAmount || data.toAmount || data.tokenOutAmount ||
    data.receivedAmount || data.boughtAmount || data.amountReceived || 0
  );

  // Log if we found mints but no amounts (useful for debugging)
  if (inAmount === 0 && outAmount === 0) {
    debugLog(`[ZERØ] Swap has mints but zero amounts — url=${url.slice(0, 80)}`);
    debugLog(`[ZERØ] Amount-related keys: ${Object.keys(data).filter(k =>
      k.toLowerCase().includes('amount') || k.toLowerCase().includes('sol') ||
      k.toLowerCase().includes('token') || k.toLowerCase().includes('qty')
    ).join(", ")}`);
  }

  // SOL amount: lamports → SOL (1 SOL = 1e9 lamports)
  const solLamports = isSolInput ? inAmount : outAmount;
  const tokenRaw = isSolInput ? outAmount : inAmount;
  const solAmount = solLamports > 1000 ? solLamports / 1e9 : solLamports; // Auto-detect if already in SOL vs lamports

  // Price info (optional — may be enriched later by content script)
  const priceUsd = parseFloat(data.priceUsd || data.price || data.tokenPriceUsd || 0);

  // Symbol (optional) — for SELL, the token symbol is the input; for BUY, it's the output
  const symbol = data.symbol ||
    (side === "SELL" ? (data.inputSymbol || data.fromSymbol || data.tokenInSymbol) : null) ||
    (side === "BUY" ? (data.outputSymbol || data.toSymbol || data.tokenOutSymbol) : null) ||
    data.outputSymbol || data.inputSymbol || ctx.symbol || null;

  console.log(
    `[ZERØ] Swap Detected: ${side} ${symbol || mint.slice(0, 8)} — ${solAmount.toFixed(4)} SOL, tx=${txid.slice(0, 12)}...`
  );

  send({
    type: "SHADOW_TRADE_DETECTED",
    side,
    mint,
    symbol,
    solAmount,
    tokenAmount: tokenRaw,
    priceUsd,
    signature: txid,
    url,
    ts: Date.now(),
  });
}

// --- RPC sendTransaction Interception (Universal Swap Detection) ---

/**
 * Detects Solana JSON-RPC `sendTransaction` calls in fetch responses.
 * Works for ANY wallet provider (Phantom, Privy, Backpack, etc.) and ANY DEX.
 * Captures the tx signature so the worker can parse swap details + signing wallet.
 */
export function tryDetectRpcTransaction(url, requestBody, responseJson) {
  try {
    const body = typeof requestBody === 'string' ? JSON.parse(requestBody) : requestBody;
    if (body?.method !== 'sendTransaction') return;

    const txSignature = responseJson?.result;
    if (!txSignature || typeof txSignature !== 'string' || txSignature.length < 60) return;

    debugLog(`[ZERØ] RPC sendTransaction detected: sig=${txSignature.slice(0, 16)}...`);
    send({
      type: 'SHADOW_TX_SUBMITTED',
      signature: txSignature,
      rpcUrl: url,
      ts: Date.now(),
    });
  } catch {}
}

// --- Wallet Address Detection for Shadow Mode Balance ---

let _capturedWalletAddr = null;

/**
 * Extract wallet address from a fetch request/response body string.
 * Call this inside every platform's fetch hook to ensure Shadow Mode
 * can always detect the wallet — even with embedded wallets like Privy
 * that don't expose standard window.solana providers.
 *
 * This is the primary failover for wallet detection when provider-based
 * capture fails. Without a wallet address, RPC polling never starts
 * and Shadow Mode is completely blind.
 */
const WALLET_FIELD_PATTERN = /"(?:wallet|walletAddress|owner|signer|payer|authority|publicKey|account|userWallet|feePayer)"\s*:\s*"([1-9A-HJ-NP-Za-km-z]{32,44})"/;

export function tryExtractWalletFromBody(bodyStr) {
  if (!bodyStr || typeof bodyStr !== 'string' || bodyStr.length > 50000) return;
  try {
    const match = bodyStr.match(WALLET_FIELD_PATTERN);
    if (match && match[1] !== _capturedWalletAddr) {
      _capturedWalletAddr = match[1];
      console.log(`[ZERØ] Wallet extracted from network: ${match[1].slice(0, 8)}...`);
      send({ type: 'WALLET_ADDRESS_DETECTED', walletAddress: match[1] });
    }
  } catch {}
}

export function setupWalletAddressCapture() {
  const providerMap = {
    "window.solana": () => window.solana,
    "phantom.solana": () => window.phantom?.solana,
    "solflare": () => window.solflare,
    "backpack.solana": () => window.backpack?.solana,
    "coin98.sol": () => window.coin98?.sol,
    "glow": () => window.glow,
    "brave.solana": () => window.braveSolana,
    "exodus": () => window.exodus?.solana,
    // Privy embedded wallet (used by Padre and others)
    "privy.embedded": () => {
      try {
        // Check Privy SDK state objects
        const privyState = window.__PRIVY_STATE__ || window.__privy;
        if (privyState?.wallets?.[0]?.address) return { publicKey: privyState.wallets[0].address };
        // Check Privy session/local storage keys
        for (const store of [sessionStorage, localStorage]) {
          try {
            for (let i = 0; i < store.length; i++) {
              const key = store.key(i);
              if (!key || !key.includes('privy')) continue;
              const val = store.getItem(key);
              if (!val) continue;
              const addrMatch = val.match(/[1-9A-HJ-NP-Za-km-z]{32,44}/);
              if (addrMatch) return { publicKey: addrMatch[0] };
            }
          } catch {}
        }
      } catch {}
      return null;
    },
    // DOM-based wallet extraction (last resort — works for any platform showing wallet in UI)
    "dom.wallet": () => {
      try {
        // Look for truncated wallet addresses in common UI patterns (e.g., "AbCd...XyZw")
        const candidates = document.querySelectorAll('[class*="wallet"], [class*="address"], [class*="account"], [class*="user"] button, header button');
        for (const el of candidates) {
          // Check data attributes first (most reliable)
          const dataAddr = el.getAttribute('data-address') || el.getAttribute('data-wallet') || el.getAttribute('data-clipboard-text');
          if (dataAddr && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(dataAddr)) return { publicKey: dataAddr };
          // Check tooltip/title
          const title = el.getAttribute('title') || el.getAttribute('aria-label') || '';
          const titleMatch = title.match(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
          if (titleMatch) return { publicKey: titleMatch[0] };
        }
      } catch {}
      return null;
    },
  };

  let _pollCount = 0;

  const tryCapture = () => {
    _pollCount++;
    const verbose = _pollCount <= 3; // Log details for first 3 attempts

    for (const [name, getP] of Object.entries(providerMap)) {
      try {
        const p = getP();
        if (!p) continue;
        const pk = p.publicKey;
        if (!pk) {
          if (verbose) debugLog(`[ZERØ] WalletCapture: ${name} found but publicKey is null (not connected?)`);
          continue;
        }
        const addr = typeof pk === "string" ? pk : pk.toBase58?.() || pk.toString?.();
        if (addr && addr.length >= 32 && addr.length <= 44) {
          if (!_capturedWalletAddr) {
            debugLog(`[ZERØ] Wallet address captured via ${name}: ${addr.slice(0, 8)}...`);
          }
          _capturedWalletAddr = addr;
          return addr;
        } else if (verbose) {
          debugLog(`[ZERØ] WalletCapture: ${name} publicKey invalid (${String(addr).slice(0, 20)})`);
        }
      } catch (err) {
        if (verbose) debugLog(`[ZERØ] WalletCapture: ${name} error: ${err?.message || err}`);
      }
    }

    if (_pollCount === 1) {
      // Log wallet globals on first attempt (always visible for Shadow Mode debugging)
      const walletGlobals = ["solana", "phantom", "solflare", "backpack", "coin98", "glow", "braveSolana", "exodus"]
        .filter(k => !!window[k])
        .join(", ");
      console.log(`[ZERØ] WalletCapture: wallet globals: [${walletGlobals || "none"}]`);
      console.log(`[ZERØ] WalletCapture: checking Privy storage + DOM...`);
    }

    return null;
  };

  // Keep broadcasting the address for 60 seconds so the content script catches it
  // regardless of when it registers its listener. The content script deduplicates.
  const poll = setInterval(() => {
    const addr = _capturedWalletAddr || tryCapture();
    if (addr) {
      send({ type: "WALLET_ADDRESS_DETECTED", walletAddress: addr });
    }
  }, 3000);

  // Try immediately
  tryCapture();

  // Also listen for wallet adapter 'connect' and 'accountChanged' events
  const listenForConnect = (providerGetter, name) => {
    try {
      const p = providerGetter();
      if (p && typeof p.on === "function") {
        p.on("connect", (pk) => {
          try {
            const addr = typeof pk === "string" ? pk : pk?.toBase58?.() || pk?.toString?.();
            if (addr && addr.length >= 32 && addr.length <= 44 && !_capturedWalletAddr) {
              debugLog(`[ZERØ] Wallet connected via ${name} event: ${addr.slice(0, 8)}...`);
              _capturedWalletAddr = addr;
              send({ type: "WALLET_ADDRESS_DETECTED", walletAddress: addr });
            }
          } catch { /* swallowed */ }
        });

        // Listen for account switches (user changes wallet in provider)
        p.on("accountChanged", (pk) => {
          try {
            const addr = typeof pk === "string" ? pk : pk?.toBase58?.() || pk?.toString?.();
            if (addr && addr.length >= 32 && addr.length <= 44 && addr !== _capturedWalletAddr) {
              debugLog(`[ZERØ] Wallet ACCOUNT CHANGED via ${name}: ${addr.slice(0, 8)}...`);
              _capturedWalletAddr = addr;
              send({ type: "WALLET_ADDRESS_DETECTED", walletAddress: addr, accountChanged: true });
            }
          } catch { /* swallowed */ }
        });
      }
    } catch { /* swallowed */ }
  };

  // Register connect listeners (safe — no-op if provider doesn't exist yet)
  listenForConnect(() => window.solana, "solana");
  listenForConnect(() => window.phantom?.solana, "phantom");
  listenForConnect(() => window.solflare, "solflare");
  listenForConnect(() => window.backpack?.solana, "backpack");

  // Retry registering connect listeners after 2s (providers may inject late)
  setTimeout(() => {
    listenForConnect(() => window.solana, "solana-delayed");
    listenForConnect(() => window.phantom?.solana, "phantom-delayed");
    listenForConnect(() => window.solflare, "solflare-delayed");
  }, 2000);

  // Stop polling after 60 seconds (extended from 30 — some DApps lazy-connect)
  // Connect event listeners stay active indefinitely
  setTimeout(() => {
    clearInterval(poll);
    if (!_capturedWalletAddr) {
      debugWarn("[ZERØ] WalletCapture: No wallet address found after 60s of polling");
    }
  }, 60000);
}

export const findTV = () => {
  // 1. Check main window (Standard & Padre)
  try {
    if (window.tvWidget && typeof window.tvWidget.activeChart === "function") return window.tvWidget;
  } catch (e) { /* tvWidget access failed */ }

  try {
    if (window.tradingViewApi && typeof window.tradingViewApi.activeChart === "function")
      return window.tradingViewApi;
  } catch (e) { /* tradingViewApi access failed */ }

  try {
    if (window.TradingView?.widget && typeof window.TradingView.widget.activeChart === "function")
      return window.TradingView.widget;
  } catch (e) { /* TradingView.widget access failed */ }

  try {
    if (window.widget && typeof window.widget.activeChart === "function") return window.widget;
  } catch (e) { /* widget access failed */ }

  // 2. Check iframes (Axiom/Trojan/Photon/GMGN)
  try {
    for (let i = 0; i < window.frames.length; i++) {
      try {
        const frame = window.frames[i];
        if (!frame) continue;

        if (frame.tradingViewApi && typeof frame.tradingViewApi.activeChart === "function") {
          debugLog("[ZERØ] Found tradingViewApi in iframe[" + i + "]");
          return frame.tradingViewApi;
        }
        if (frame.tvWidget && typeof frame.tvWidget.activeChart === "function") {
          debugLog("[ZERØ] Found tvWidget in iframe[" + i + "]");
          return frame.tvWidget;
        }
        // Trojan/Photon: TradingView Charting Library in blob iframe
        // exposes chartWidget and ChartApiInstance instead of the standard globals.
        if (frame.chartWidget && typeof frame.chartWidget.activeChart === "function") {
          debugLog("[ZERØ] Found chartWidget in iframe[" + i + "] (Trojan/Photon)");
          return frame.chartWidget;
        }
        if (frame.ChartApiInstance && typeof frame.ChartApiInstance.activeChart === "function") {
          debugLog("[ZERØ] Found ChartApiInstance in iframe[" + i + "] (Trojan/Photon)");
          return frame.ChartApiInstance;
        }
      } catch (e) {
        /* Cross-origin iframe, skip */
      }
    }
  } catch (e) {
    debugLog("[ZERØ] Error searching iframes:", e);
  }

  return null;
};

// --- Dynamic Chart Mode Detection (Price vs MCap) ---
// Detects whether the TradingView chart Y-axis is showing Price or Market Cap
// by examining Y-axis labels for K/M/B suffixes (MCap) or decimal places (Price)
// Shared across all platform bridges for consistent behavior
let cachedChartMode = null;
let lastModeCheckTs = 0;

export const detectChartMode = () => {
  // Cache mode detection for 2 seconds to avoid excessive DOM queries
  const now = Date.now();
  if (cachedChartMode && now - lastModeCheckTs < 2000) {
    return cachedChartMode;
  }

  try {
    // Check main document and iframes for TradingView
    const docs = [document];
    try {
      for (let i = 0; i < window.frames.length; i++) {
        try { docs.push(window.frames[i].document); } catch {}
      }
    } catch {}

    for (const doc of docs) {
      try {
        // Y-axis labels - check for K/M/B suffix (MCap) or many decimals (Price)
        const yAxisEls = doc.querySelectorAll(
          '[class*="lastPrice"], [class*="lastValue"], [class*="markLine"], ' +
          '[class*="price-axis-last"], [class*="currentPrice"], [class*="pane-legend"]'
        );
        for (const el of yAxisEls) {
          const text = (el.textContent || '').trim();
          // K/M/B suffix = MCap mode (e.g., "$50K", "$1.2M", "$800K")
          if (/\$?\s*[0-9,.]+\s*[KMBkmb]\s*$/.test(text)) {
            cachedChartMode = 'mcap';
            lastModeCheckTs = now;
            return 'mcap';
          }
          // Many decimal places starting with 0. = Price mode (e.g., "$0.00001234")
          if (/\$?\s*0\.0{2,}[0-9]+/.test(text)) {
            cachedChartMode = 'price';
            lastModeCheckTs = now;
            return 'price';
          }
          // Value between $0.01 and $1 without suffix = likely Price mode
          const smallPriceMatch = text.match(/\$?\s*(0\.[0-9]+)\s*$/);
          if (smallPriceMatch) {
            const val = parseFloat(smallPriceMatch[1]);
            if (val > 0 && val < 1) {
              cachedChartMode = 'price';
              lastModeCheckTs = now;
              return 'price';
            }
          }
        }
      } catch {}
    }
  } catch {}

  // Unknown - don't cache, use ratio fallback
  return null;
};

// Reset cached mode on context change (new token)
export const resetChartModeCache = () => {
  cachedChartMode = null;
  lastModeCheckTs = 0;
};

export const activeMarkers = [];
let markerGeneration = 0;

export const drawMarker = (trade) => {
  // Always log marker calls (not just in debug mode) for troubleshooting
  console.log("[ZERØ] drawMarker() called for", trade.side, trade.symbol);

  const myGeneration = markerGeneration;
  let attempts = 0;
  const maxAttempts = 100; // 10s total — Photon/Trojan blob iframe TV loads slower

  const tryDraw = async () => {
    attempts++;

    // Bail if a new token context has started (orphan prevention)
    if (myGeneration !== markerGeneration) {
      clearInterval(pollInterval);
      return;
    }

    // Phase 1: find the TV widget. Keep polling until found or exhausted.
    const tv = findTV();
    if (!tv || !tv.activeChart) {
      if (attempts >= maxAttempts) {
        console.warn(`[ZERØ] TradingView widget not found after ${maxAttempts} attempts (10s)`);
        clearInterval(pollInterval);
      } else if (attempts % 20 === 0) {
        // Log progress every 2 seconds
        debugLog(`[ZERØ] Still looking for TradingView widget... attempt ${attempts}/${maxAttempts}`);
      }
      return;
    }

    // Found TV widget - log success
    if (attempts > 1) {
      debugLog(`[ZERØ] TradingView widget found after ${attempts} attempts`);
    }

    try {
      const chart = tv.activeChart();
      const side = (trade.side || "").toUpperCase();
      const isBuy = side === "BUY";

      // Get timestamp - Trojan's TradingView needs SECONDS format
      const rawTs = trade.ts || Date.now();
      // Convert to seconds if in milliseconds
      let tsSeconds = rawTs > 1_000_000_000_000 ? Math.floor(rawTs / 1000) : Math.floor(rawTs);

      // Offset LEFT by ~5 seconds to align marker with the candle where user clicked
      // (accounts for async processing delay between click and marker placement)
      tsSeconds = tsSeconds - 5;

      const ts = tsSeconds;
      debugLog(`[ZERØ] Drawing marker: side=${side}, rawTs=${rawTs}, tsSeconds=${ts}, date=${new Date(ts * 1000).toISOString()}`);

      // Determine Y-position for marker using the chart's ACTUAL coordinate system.
      // The chart's internal values (what createShape uses) may be price OR mcap,
      // and may differ from what detectChartMode() infers from DOM labels.
      // Best approach: read the candle data directly from exportData to get the
      // chart's native Y values, then use candle LOW (BUY) or HIGH (SELL).
      let chartPrice;

      // Primary: use exportData to get chart's native Y coordinate at trade time
      try {
        if (typeof chart.exportData === "function") {
          let candleData;
          // Attempt 1: Wide window around trade time (10 min)
          try { candleData = await chart.exportData({ from: ts - 300, to: ts + 300 }); } catch {}
          // Attempt 2: No arguments (returns all loaded candles on some TV builds)
          if (!candleData?.data?.length) {
            try { candleData = await chart.exportData(); } catch {}
          }
          if (candleData?.data?.length > 0) {
            // Find the candle closest to our timestamp
            let closestCandle = candleData.data[0];
            let minDiff = Math.abs(closestCandle[0] - ts);
            for (const candle of candleData.data) {
              const diff = Math.abs(candle[0] - ts);
              if (diff < minDiff) {
                minDiff = diff;
                closestCandle = candle;
              }
            }
            // OHLCV format: [time, open, high, low, close, volume]
            const candleHigh = closestCandle[2];
            const candleLow = closestCandle[3];
            const candleClose = closestCandle[4];
            if (candleHigh > 0 && candleLow > 0 && candleLow <= candleHigh) {
              // Use LOW for BUY (marker goes below), HIGH for SELL (marker goes above)
              chartPrice = isBuy ? candleLow : candleHigh;
              debugLog(`[ZERØ] Marker Y from exportData: ${isBuy ? 'LOW' : 'HIGH'}=${chartPrice}, close=${candleClose}, high=${candleHigh}, low=${candleLow}`);
            }
          }
        }
      } catch (e) {
        debugLog(`[ZERØ] exportData failed:`, e?.message);
      }

      // Fallback: detect chart mode from DOM and use trade data
      if (!chartPrice || chartPrice <= 0) {
        const chartMode = detectChartMode();
        if (chartMode === 'mcap' && trade.marketCap > 0) {
          chartPrice = trade.marketCap;
          debugLog(`[ZERØ] Marker Y fallback: MCap mode, using marketCap=${chartPrice}`);
        } else if (chartMode === 'price' && trade.priceUsd > 0) {
          chartPrice = trade.priceUsd;
          debugLog(`[ZERØ] Marker Y fallback: Price mode, using priceUsd=${chartPrice}`);
        } else {
          // Last resort: use visible price range to place marker in-view
          let visRange;
          try {
            const panes = typeof chart.getPanes === 'function' && chart.getPanes();
            if (panes && panes[0]) {
              const ps = panes[0].getMainSourcePriceScale?.();
              if (ps && typeof ps.getVisiblePriceRange === 'function') {
                visRange = ps.getVisiblePriceRange();
              }
            }
          } catch {}
          if (!visRange) {
            try {
              if (typeof chart.getVisiblePriceRange === 'function') {
                visRange = chart.getVisiblePriceRange();
              }
            } catch {}
          }
          if (visRange && typeof visRange.minValue === 'number') {
            const range = visRange.maxValue - visRange.minValue;
            chartPrice = isBuy
              ? visRange.minValue + range * 0.25
              : visRange.maxValue - range * 0.25;
            debugLog(`[ZERØ] Marker Y fallback: visibleRange [${visRange.minValue}, ${visRange.maxValue}], placed at ${chartPrice}`);
          } else {
            chartPrice = trade.priceUsd || trade.marketCap;
            debugLog(`[ZERØ] Marker Y fallback: raw trade data, using ${chartPrice}`);
          }
        }
      }

      // Validate we have a usable price
      if (!chartPrice || chartPrice <= 0) {
        console.warn(`[ZERØ] No valid chartPrice for marker (priceUsd=${trade.priceUsd}, marketCap=${trade.marketCap}), skipping`);
        clearInterval(pollInterval);
        return;
      }

      debugLog(`[ZERØ] Marker price: chartPrice=${chartPrice}, trade.marketCap=${trade.marketCap}, trade.priceUsd=${trade.priceUsd}`);
      const color = isBuy ? "#10b981" : "#ef4444";

      // Phase 2: chart readiness check + timestamp format detection
      // Log the visible range to understand what timestamp format the chart uses
      if (typeof chart.getVisibleRange === "function") {
        try {
          const visRange = chart.getVisibleRange();
          if (visRange) {
            debugLog(`[ZERØ] Chart visible range: from=${visRange.from}, to=${visRange.to}`);
            // Check if range values are in seconds or milliseconds
            // If from > 1 trillion, it's milliseconds
            const rangeIsMillis = visRange.from > 1_000_000_000_000;
            debugLog(`[ZERØ] Chart timestamp format: ${rangeIsMillis ? 'MILLISECONDS' : 'SECONDS'}`);
          }
        } catch (e) { /* ok */ }
      }
      if (typeof chart.getVisibleRange === "function") {
        let range;
        try { range = chart.getVisibleRange(); } catch (e) { range = true; /* proceed */ }
        if (!range) {
          if (attempts >= maxAttempts) {
            debugWarn("[ZERØ] Chart never became ready (getVisibleRange always null)");
            clearInterval(pollInterval);
          }
          return; // keep polling — interval continues
        }
      }

      // Phase 3: draw the shape.
      // Trojan's blob-iframe TV build doesn't support arrow_up/arrow_down shapes
      // and createExecutionShape() renders incorrectly. Use text markers on Trojan.
      const isTrojanHost =
        typeof window !== "undefined" && window.location.hostname.includes("trojan");

      // GMGN also has non-standard TV build where createExecutionShape().setTime is not a function
      const isGmgnHost =
        typeof window !== "undefined" && window.location.hostname.includes("gmgn");

      // Photon also has non-standard TV build (createExecutionShape is only available on Trading Platform)
      const isPhotonHost =
        typeof window !== "undefined" && window.location.hostname.includes("photon");

      if (!isTrojanHost && !isGmgnHost && !isPhotonHost && typeof chart.createExecutionShape === "function") {
        // ExecutionShape for Axiom/Padre (renders correctly)
        const shape = chart
          .createExecutionShape()
          .setTime(ts)
          .setPrice(chartPrice)
          .setDirection(isBuy ? "buy" : "sell")
          .setText(isBuy ? "BUY" : "SELL")
          .setTextColor("#ffffff")
          .setArrowColor(color)
          .setArrowSpacing(8)
          .setArrowHeight(22);

        try { shape.setFont("bold 12px Inter"); } catch (e) { /* swallowed */ }
        activeMarkers.push({ fmt: "exec", ref: shape });
      } else {
        // Text-based markers for Trojan (arrow shapes not supported)
        // Place marker BELOW candle for BUY, ABOVE candle for SELL
        // Try multiple TradingView APIs to get visible price range for consistent visual offset
        let priceOffset;
        try {
          // Method 1: Try getPanes() -> getMainSourcePriceScale() -> getVisiblePriceRange()
          const panes = typeof chart.getPanes === "function" && chart.getPanes();
          if (panes && panes.length > 0) {
            const priceScale = panes[0].getMainSourcePriceScale?.();
            if (priceScale && typeof priceScale.getVisiblePriceRange === "function") {
              const visRange = priceScale.getVisiblePriceRange();
              if (visRange && typeof visRange.minValue === "number" && typeof visRange.maxValue === "number") {
                const priceSpan = visRange.maxValue - visRange.minValue;
                priceOffset = priceSpan * 0.01; // 1% of visible range
                debugLog(`[ZERØ] Dynamic offset (panes): priceSpan=${priceSpan.toFixed(2)}, offset=${priceOffset.toFixed(2)}`);
              }
            }
          }

          // Method 2: Try priceScale('right') directly
          if (!priceOffset && typeof chart.priceScale === "function") {
            const rightScale = chart.priceScale("right");
            if (rightScale && typeof rightScale.getVisiblePriceRange === "function") {
              const visRange = rightScale.getVisiblePriceRange();
              if (visRange && typeof visRange.minValue === "number" && typeof visRange.maxValue === "number") {
                const priceSpan = visRange.maxValue - visRange.minValue;
                priceOffset = priceSpan * 0.01;
                debugLog(`[ZERØ] Dynamic offset (priceScale): priceSpan=${priceSpan.toFixed(2)}, offset=${priceOffset.toFixed(2)}`);
              }
            }
          }

          // Method 3: Try to get price from visible bars
          if (!priceOffset && typeof chart.getVisiblePriceRange === "function") {
            const visRange = chart.getVisiblePriceRange();
            if (visRange && visRange.from && visRange.to) {
              const priceSpan = visRange.to - visRange.from;
              priceOffset = priceSpan * 0.03; // 3% of visible range
              debugLog(`[ZERØ] Dynamic offset (chartRange): priceSpan=${priceSpan.toFixed(2)}, offset=${priceOffset.toFixed(2)}`);
            }
          }

          // Log available chart methods for debugging
          if (!priceOffset) {
            const methods = Object.keys(chart).filter(k => typeof chart[k] === "function").slice(0, 20);
            debugLog(`[ZERØ] Chart methods available:`, methods.join(", "));
          }
        } catch (e) {
          debugLog("[ZERØ] Could not get price range:", e?.message);
        }

        // Fallback: 3% of chart price
        if (!priceOffset || priceOffset <= 0) {
          priceOffset = chartPrice * 0.03;
          debugLog(`[ZERØ] Using fallback offset (8%): ${priceOffset.toFixed(2)}`);
        }

        // BUY: half offset below candle
        // SELL: more offset above candle (stacked "SELL\n▼" label needs clearance)
        // Per-platform offset multipliers
        const buyMult = isTrojanHost ? 3.0 : isGmgnHost ? 3.0 : 2.0;
        const sellMult = isTrojanHost ? 6.0 : isGmgnHost ? 6.0 : 4.0;
        const adjustedOffset = isBuy ? priceOffset * buyMult : priceOffset * sellMult;
        const offsetPrice = isBuy
          ? chartPrice - adjustedOffset  // BUY: below candle LOW
          : chartPrice + adjustedOffset; // SELL: above candle HIGH
        debugLog(`[ZERØ] Marker Y position: chartPrice=${chartPrice}, offsetPrice=${offsetPrice.toFixed(2)}, offset=${isBuy ? 'BELOW' : 'ABOVE'}`);

        // BUY: arrow on top, text below | SELL: text on top, arrow below
        const label = isBuy ? "▲\nBUY" : "SELL\n▼";
        const idOrPromise = chart.createShape(
          { time: ts, price: offsetPrice },
          {
            shape: "text",
            text: label,
            lock: true,
            disableSelection: true,
            overrides: {
              color,
              fontsize: 12,
              bold: true,
            },
          }
        );

        // Handle both sync (returns ID) and async (returns Promise) createShape
        // Trojan's TradingView build returns a Promise
        if (idOrPromise && typeof idOrPromise.then === "function") {
          idOrPromise.then((resolvedId) => {
            if (resolvedId) {
              activeMarkers.push({ fmt: "std", id: resolvedId });
              debugLog("[ZERØ] Tracked marker ID (async):", resolvedId, "total:", activeMarkers.length);
            }
          }).catch(() => { /* swallowed */ });
        } else if (idOrPromise) {
          activeMarkers.push({ fmt: "std", id: idOrPromise });
          debugLog("[ZERØ] Tracked marker ID (sync):", idOrPromise, "total:", activeMarkers.length);
        }
      }

      // Success — stop polling.
      clearInterval(pollInterval);
      debugLog("[ZERØ] Marker drawn successfully.");

    } catch (e) {
      // Shape creation threw (chart series not ready yet). Keep polling.
      debugLog(`[ZERØ] Draw attempt ${attempts} failed (${e?.message}), retrying...`);
      if (attempts >= maxAttempts) {
        debugWarn("[ZERØ] Gave up drawing marker after max attempts:", e?.message);
        clearInterval(pollInterval);
      }
    }
  };

  const pollInterval = setInterval(tryDraw, 100);
  tryDraw();
};

export function setupMessageListener(ctx, opts = {}) {
  const { onPriceReference } = opts;

  window.addEventListener("message", (e) => {
    if (e.source !== window || !e.data?.[CHANNEL]) return;
    const d = e.data;

    if (d.type === "PAPER_SET_CONTEXT") {
      const mint = isLikelySolanaMint(d.mint) ? d.mint : null;
      const sym = normalizeSymbol(d.symbol);
      ctx.mint = mint;
      ctx.symbol = sym || null;
      ctx.refPrice = 0;
      ctx.refMCap = 0;
      debugLog("[ZERØ] Bridge Context Updated:", ctx.mint, ctx.symbol);
    }

    if (d.type === "PAPER_PRICE_REFERENCE") {
      ctx.refPrice = d.priceUsd || 0;
      ctx.refMCap = d.marketCapUsd || 0;
      debugLog(`[ZERØ] Price Reference: $${ctx.refPrice}, MCap: $${ctx.refMCap}`);
      if (onPriceReference) onPriceReference(ctx);
    }

    if (d.type === "PAPER_DRAW_MARKER") {
      drawMarker(d.trade);
    }
    if (d.type === "PAPER_DRAW_ALL") {
      markerGeneration++;
      const myGeneration = markerGeneration;
      debugLog("[ZERØ] Drawing", (d.trades || []).length, "markers");

      // Clear any existing redraw subscription first
      if (window.__zeroRedrawSub) {
        try { window.__zeroRedrawSub.unsub(); } catch (e) { /* ok */ }
        window.__zeroRedrawSub = null;
      }

      const tradesToDraw = d.trades || [];
      tradesToDraw.forEach(drawMarker);

      // TradingView clears all shapes when it finishes loading symbol data.
      // Subscribe to onDataLoaded() once so we can redraw after TV wipes our markers.
      try {
        const tv = findTV();
        if (tv && tv.activeChart) {
          const chart = tv.activeChart();
          if (chart.onDataLoaded && typeof chart.onDataLoaded === "function") {
            const sub = chart.onDataLoaded();
            if (sub && typeof sub.subscribe === "function") {
              const redrawOnLoad = () => {
                try { sub.unsubscribe(null, redrawOnLoad); } catch (e) { /* ok */ }
                if (window.__zeroRedrawSub?.gen === myGeneration) window.__zeroRedrawSub = null;
                // Bail if a newer PAPER_DRAW_ALL or PAPER_CLEAR_MARKERS has superseded this generation
                if (myGeneration !== markerGeneration) {
                  debugLog("[ZERØ] Skipping redraw — generation superseded");
                  return;
                }
                if (tradesToDraw.length > 0) {
                  // Clear ALL shapes first to remove any orphaned markers from first draw
                  try {
                    if (chart.removeAllShapes) {
                      chart.removeAllShapes();
                      debugLog("[ZERØ] Cleared shapes before redraw");
                    }
                  } catch (e) { /* ok */ }
                  activeMarkers.length = 0; // reset tracker
                  tradesToDraw.forEach(drawMarker);
                }
              };
              sub.subscribe(null, redrawOnLoad);
              // Store reference so we can unsubscribe on RESET
              window.__zeroRedrawSub = { gen: myGeneration, unsub: () => sub.unsubscribe(null, redrawOnLoad) };
            }
          }
        }
      } catch (e) { /* swallowed — onDataLoaded not available in this TV build */ }
    }
    if (d.type === "PAPER_CLEAR_MARKERS") {
      markerGeneration++;
      // Cancel any pending redraw subscription
      if (window.__zeroRedrawSub) {
        try { window.__zeroRedrawSub.unsub(); } catch (e) { /* ok */ }
        window.__zeroRedrawSub = null;
        debugLog("[ZERØ] Cancelled redraw subscription");
      }
      console.log("[ZERØ] PAPER_CLEAR_MARKERS received");
      const tv = findTV();
      debugLog("[ZERØ] findTV result:", tv ? "found" : "not found");
      if (tv && tv.activeChart) {
        try {
          const chart = tv.activeChart();

          // Method 1: Try getAllShapes() and remove each one
          if (typeof chart.getAllShapes === "function") {
            try {
              const allShapes = chart.getAllShapes();
              debugLog("[ZERØ] getAllShapes() returned:", allShapes?.length || 0, "shapes");
              if (allShapes && allShapes.length > 0) {
                allShapes.forEach((shape) => {
                  try {
                    const id = shape.id || shape;
                    if (typeof chart.removeEntity === "function") {
                      chart.removeEntity(id);
                      debugLog("[ZERØ] Removed shape via removeEntity:", id);
                    }
                  } catch (e) { /* swallowed */ }
                });
              }
            } catch (e) {
              debugLog("[ZERØ] getAllShapes failed:", e?.message);
            }
          }

          // Method 2: removeAllShapes() as backup
          debugLog("[ZERØ] removeAllShapes available:", !!chart.removeAllShapes);
          if (chart.removeAllShapes) {
            chart.removeAllShapes();
            debugLog("[ZERØ] removeAllShapes() called");
          }

          // Method 3: Try removing our tracked markers
          debugLog("[ZERØ] Removing", activeMarkers.length, "tracked markers individually");
          activeMarkers.forEach((m) => {
            try {
              if (m.fmt === "exec" && m.ref && m.ref.remove) {
                m.ref.remove();
                debugLog("[ZERØ] Removed exec marker");
              }
              if (m.fmt === "std" && m.id && typeof chart.removeEntity === "function") {
                chart.removeEntity(m.id);
                debugLog("[ZERØ] Removed std marker via removeEntity:", m.id);
              }
            } catch (err) { /* swallowed */ }
          });

          activeMarkers.length = 0;
          debugLog("[ZERØ] Markers cleared.");
        } catch (err) {
          debugWarn("[ZERØ] Failed to clear markers:", err);
        }
      }
    }
  });
}
