(() => {
  // src/platforms/shared/bridge-utils.js
  console.log("[ZER\xD8 Bridge] v3.4.1 loaded (exportData-based marker Y positioning)");
  var DEBUG = false;
  var debugLog = (...args) => {
    if (DEBUG)
      console.log(...args);
  };
  var debugWarn = (...args) => {
    if (DEBUG)
      console.warn(...args);
  };
  var CHANNEL = "__paper";
  var MAX_SCAN_CHARS = 2e5;
  var safe = (fn) => {
    try {
      return fn();
    } catch {
      return void 0;
    }
  };
  var send = (payload) => {
    const targetOrigin = window.location.origin;
    window.postMessage({ [CHANNEL]: true, ...payload }, targetOrigin);
  };
  var isLikelySolanaMint = (s) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(s || ""));
  var normalizeSymbol = (s) => String(s || "").trim().toUpperCase();
  function createContext() {
    return {
      mint: null,
      symbol: null,
      lastEmitAt: 0,
      minEmitGapMs: 150,
      refPrice: 0,
      refMCap: 0
    };
  }
  function throttleEmit(ctx) {
    const t = Date.now();
    if (t - ctx.lastEmitAt < ctx.minEmitGapMs)
      return false;
    ctx.lastEmitAt = t;
    return true;
  }
  function looksRelatedByString(rawStr, ctx) {
    if (!rawStr)
      return false;
    const s = rawStr.slice(0, MAX_SCAN_CHARS);
    const mint = ctx.mint;
    const sym = ctx.symbol;
    if (mint && s.includes(mint))
      return true;
    if (sym && s.toUpperCase().includes(sym.toUpperCase()))
      return true;
    if (s.length < 500 && s.match(/"p":\s*0\.0/))
      return true;
    if (s.length < 500 && s.match(/"price":\s*0\.0/))
      return true;
    return false;
  }
  function extractPriceUsd(obj) {
    if (!obj || typeof obj !== "object")
      return null;
    const preferred = [
      "priceUsd",
      "usdPrice",
      "price_usd",
      "markPriceUsd",
      "lastPriceUsd",
      "closeUsd"
    ];
    const common = ["price", "last", "lastPrice", "markPrice", "close", "c", "p"];
    let found = null;
    let steps = 0;
    const MAX_STEPS = 500;
    const walk = (x) => {
      if (!x || found || steps > MAX_STEPS || typeof x !== "object")
        return;
      steps++;
      if (Array.isArray(x)) {
        for (const it of x)
          walk(it);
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
        if (found)
          return;
        walk(v);
      }
    };
    walk(obj);
    return found;
  }
  function tryHandleJson(url, json, ctx) {
    const isRelated = looksRelatedByString(JSON.stringify(json), ctx);
    const r = extractPriceUsd(json);
    if (r && isRelated) {
      if (!throttleEmit(ctx))
        return;
      debugLog(`[ZER\xD8] Price Intercepted (Network): $${r.price} (from ${url})`);
      send({
        type: "PRICE_TICK",
        source: "site",
        url,
        price: r.price,
        confidence: r.confidence,
        key: r.key || null,
        ts: Date.now()
      });
    }
  }
  var SOL_MINTS = [
    "So11111111111111111111111111111111111111112",
    // Wrapped SOL
    "So11111111111111111111111111111111111111111"
    // Native SOL (rare in swap responses)
  ];
  var isSolMint = (mint) => SOL_MINTS.some((m) => mint === m);
  var SWAP_URL_PATTERNS = /swap|execute|submit|send-?tx|confirm-?tx|transaction\/send|order\/place/i;
  function tryHandleSwap(url, json, ctx) {
    if (!json || typeof json !== "object") {
      if (SWAP_URL_PATTERNS.test(url)) {
        debugLog(`[ZER\xD8] tryHandleSwap: invalid json type \u2014 url=${url.slice(0, 80)}`);
      }
      return;
    }
    const data = json.data || json.result || json;
    const txid = data.txid || data.signature || data.txSignature || data.transactionId || data.tx || data.hash || data.sig || data.txHash || data.transactionHash || data.transaction_signature || data.txn || data.txSig;
    if (!txid || typeof txid !== "string" || txid.length < 30) {
      const hasSwapFields = data.inputMint || data.outputMint || data.inAmount || data.outAmount || data.fromMint || data.toMint || data.tokenIn || data.tokenOut;
      if (hasSwapFields) {
        console.log(`[ZER\xD8] swap detection skip: missing valid txid. Available keys: ${Object.keys(data).join(", ")} \u2014 url=${url.slice(0, 80)}`);
      }
      return;
    }
    const inputMint = data.inputMint || data.fromMint || data.tokenIn || data.sourceMint || data.sellMint || data.tokenSold || data.inMint || data.mintIn || data.soldMint || data.tokenA;
    const outputMint = data.outputMint || data.toMint || data.tokenOut || data.destMint || data.buyMint || data.tokenBought || data.outMint || data.mintOut || data.boughtMint || data.tokenB;
    if (!inputMint || !outputMint) {
      console.log(`[ZER\xD8] swap detection skip: txid=${txid.slice(0, 12)} but missing mints. Available keys: ${Object.keys(data).join(", ")} \u2014 url=${url.slice(0, 80)}`);
      return;
    }
    const isSolInput = isSolMint(inputMint);
    const isSolOutput = isSolMint(outputMint);
    if (!isSolInput && !isSolOutput) {
      debugLog(`[ZER\xD8] Swap has no SOL side \u2014 skipping (${inputMint} \u2192 ${outputMint})`);
      return;
    }
    const side = isSolInput ? "BUY" : "SELL";
    const mint = isSolInput ? outputMint : inputMint;
    const inAmount = parseFloat(
      data.inAmount || data.inputAmount || data.amountIn || data.sellAmount || data.fromAmount || data.tokenInAmount || data.soldAmount || data.amountSold || data.spentAmount || 0
    );
    const outAmount = parseFloat(
      data.outAmount || data.outputAmount || data.amountOut || data.buyAmount || data.toAmount || data.tokenOutAmount || data.receivedAmount || data.boughtAmount || data.amountReceived || 0
    );
    if (inAmount === 0 && outAmount === 0) {
      debugLog(`[ZER\xD8] Swap has mints but zero amounts \u2014 url=${url.slice(0, 80)}`);
      debugLog(`[ZER\xD8] Amount-related keys: ${Object.keys(data).filter(
        (k) => k.toLowerCase().includes("amount") || k.toLowerCase().includes("sol") || k.toLowerCase().includes("token") || k.toLowerCase().includes("qty")
      ).join(", ")}`);
    }
    const solLamports = isSolInput ? inAmount : outAmount;
    const tokenRaw = isSolInput ? outAmount : inAmount;
    const solAmount = solLamports > 1e3 ? solLamports / 1e9 : solLamports;
    const priceUsd = parseFloat(data.priceUsd || data.price || data.tokenPriceUsd || 0);
    const symbol = data.symbol || (side === "SELL" ? data.inputSymbol || data.fromSymbol || data.tokenInSymbol : null) || (side === "BUY" ? data.outputSymbol || data.toSymbol || data.tokenOutSymbol : null) || data.outputSymbol || data.inputSymbol || ctx.symbol || null;
    console.log(
      `[ZER\xD8] Swap Detected: ${side} ${symbol || mint.slice(0, 8)} \u2014 ${solAmount.toFixed(4)} SOL, tx=${txid.slice(0, 12)}...`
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
      ts: Date.now()
    });
  }
  function tryDetectRpcTransaction(url, requestBody, responseJson) {
    try {
      const body = typeof requestBody === "string" ? JSON.parse(requestBody) : requestBody;
      if (body?.method !== "sendTransaction")
        return;
      const txSignature = responseJson?.result;
      if (!txSignature || typeof txSignature !== "string" || txSignature.length < 60)
        return;
      debugLog(`[ZER\xD8] RPC sendTransaction detected: sig=${txSignature.slice(0, 16)}...`);
      send({
        type: "SHADOW_TX_SUBMITTED",
        signature: txSignature,
        rpcUrl: url,
        ts: Date.now()
      });
    } catch {
    }
  }
  var _capturedWalletAddr = null;
  var WALLET_FIELD_PATTERN = /"(?:wallet|walletAddress|owner|signer|payer|authority|publicKey|account|userWallet|feePayer)"\s*:\s*"([1-9A-HJ-NP-Za-km-z]{32,44})"/;
  function tryExtractWalletFromBody(bodyStr) {
    if (!bodyStr || typeof bodyStr !== "string" || bodyStr.length > 5e4)
      return;
    try {
      const match = bodyStr.match(WALLET_FIELD_PATTERN);
      if (match && match[1] !== _capturedWalletAddr) {
        _capturedWalletAddr = match[1];
        console.log(`[ZER\xD8] Wallet extracted from network: ${match[1].slice(0, 8)}...`);
        send({ type: "WALLET_ADDRESS_DETECTED", walletAddress: match[1] });
      }
    } catch {
    }
  }
  function setupWalletAddressCapture() {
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
          const privyState = window.__PRIVY_STATE__ || window.__privy;
          if (privyState?.wallets?.[0]?.address)
            return { publicKey: privyState.wallets[0].address };
          for (const store of [sessionStorage, localStorage]) {
            try {
              for (let i = 0; i < store.length; i++) {
                const key = store.key(i);
                if (!key || !key.includes("privy"))
                  continue;
                const val = store.getItem(key);
                if (!val)
                  continue;
                const addrMatch = val.match(/[1-9A-HJ-NP-Za-km-z]{32,44}/);
                if (addrMatch)
                  return { publicKey: addrMatch[0] };
              }
            } catch {
            }
          }
        } catch {
        }
        return null;
      },
      // DOM-based wallet extraction (last resort — works for any platform showing wallet in UI)
      "dom.wallet": () => {
        try {
          const candidates = document.querySelectorAll('[class*="wallet"], [class*="address"], [class*="account"], [class*="user"] button, header button');
          for (const el of candidates) {
            const dataAddr = el.getAttribute("data-address") || el.getAttribute("data-wallet") || el.getAttribute("data-clipboard-text");
            if (dataAddr && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(dataAddr))
              return { publicKey: dataAddr };
            const title = el.getAttribute("title") || el.getAttribute("aria-label") || "";
            const titleMatch = title.match(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
            if (titleMatch)
              return { publicKey: titleMatch[0] };
          }
        } catch {
        }
        return null;
      }
    };
    let _pollCount = 0;
    const tryCapture = () => {
      _pollCount++;
      const verbose = _pollCount <= 3;
      for (const [name, getP] of Object.entries(providerMap)) {
        try {
          const p = getP();
          if (!p)
            continue;
          const pk = p.publicKey;
          if (!pk) {
            if (verbose)
              debugLog(`[ZER\xD8] WalletCapture: ${name} found but publicKey is null (not connected?)`);
            continue;
          }
          const addr = typeof pk === "string" ? pk : pk.toBase58?.() || pk.toString?.();
          if (addr && addr.length >= 32 && addr.length <= 44) {
            if (!_capturedWalletAddr) {
              debugLog(`[ZER\xD8] Wallet address captured via ${name}: ${addr.slice(0, 8)}...`);
            }
            _capturedWalletAddr = addr;
            return addr;
          } else if (verbose) {
            debugLog(`[ZER\xD8] WalletCapture: ${name} publicKey invalid (${String(addr).slice(0, 20)})`);
          }
        } catch (err) {
          if (verbose)
            debugLog(`[ZER\xD8] WalletCapture: ${name} error: ${err?.message || err}`);
        }
      }
      if (_pollCount === 1) {
        const walletGlobals = ["solana", "phantom", "solflare", "backpack", "coin98", "glow", "braveSolana", "exodus"].filter((k) => !!window[k]).join(", ");
        console.log(`[ZER\xD8] WalletCapture: wallet globals: [${walletGlobals || "none"}]`);
        console.log(`[ZER\xD8] WalletCapture: checking Privy storage + DOM...`);
      }
      return null;
    };
    const poll = setInterval(() => {
      const addr = _capturedWalletAddr || tryCapture();
      if (addr) {
        send({ type: "WALLET_ADDRESS_DETECTED", walletAddress: addr });
      }
    }, 3e3);
    tryCapture();
    const listenForConnect = (providerGetter, name) => {
      try {
        const p = providerGetter();
        if (p && typeof p.on === "function") {
          p.on("connect", (pk) => {
            try {
              const addr = typeof pk === "string" ? pk : pk?.toBase58?.() || pk?.toString?.();
              if (addr && addr.length >= 32 && addr.length <= 44 && !_capturedWalletAddr) {
                debugLog(`[ZER\xD8] Wallet connected via ${name} event: ${addr.slice(0, 8)}...`);
                _capturedWalletAddr = addr;
                send({ type: "WALLET_ADDRESS_DETECTED", walletAddress: addr });
              }
            } catch {
            }
          });
          p.on("accountChanged", (pk) => {
            try {
              const addr = typeof pk === "string" ? pk : pk?.toBase58?.() || pk?.toString?.();
              if (addr && addr.length >= 32 && addr.length <= 44 && addr !== _capturedWalletAddr) {
                debugLog(`[ZER\xD8] Wallet ACCOUNT CHANGED via ${name}: ${addr.slice(0, 8)}...`);
                _capturedWalletAddr = addr;
                send({ type: "WALLET_ADDRESS_DETECTED", walletAddress: addr, accountChanged: true });
              }
            } catch {
            }
          });
        }
      } catch {
      }
    };
    listenForConnect(() => window.solana, "solana");
    listenForConnect(() => window.phantom?.solana, "phantom");
    listenForConnect(() => window.solflare, "solflare");
    listenForConnect(() => window.backpack?.solana, "backpack");
    setTimeout(() => {
      listenForConnect(() => window.solana, "solana-delayed");
      listenForConnect(() => window.phantom?.solana, "phantom-delayed");
      listenForConnect(() => window.solflare, "solflare-delayed");
    }, 2e3);
    setTimeout(() => {
      clearInterval(poll);
      if (!_capturedWalletAddr) {
        debugWarn("[ZER\xD8] WalletCapture: No wallet address found after 60s of polling");
      }
    }, 6e4);
  }
  var findTV = () => {
    try {
      if (window.tvWidget && typeof window.tvWidget.activeChart === "function")
        return window.tvWidget;
    } catch (e) {
    }
    try {
      if (window.tradingViewApi && typeof window.tradingViewApi.activeChart === "function")
        return window.tradingViewApi;
    } catch (e) {
    }
    try {
      if (window.TradingView?.widget && typeof window.TradingView.widget.activeChart === "function")
        return window.TradingView.widget;
    } catch (e) {
    }
    try {
      if (window.widget && typeof window.widget.activeChart === "function")
        return window.widget;
    } catch (e) {
    }
    try {
      for (let i = 0; i < window.frames.length; i++) {
        try {
          const frame = window.frames[i];
          if (!frame)
            continue;
          if (frame.tradingViewApi && typeof frame.tradingViewApi.activeChart === "function") {
            debugLog("[ZER\xD8] Found tradingViewApi in iframe[" + i + "]");
            return frame.tradingViewApi;
          }
          if (frame.tvWidget && typeof frame.tvWidget.activeChart === "function") {
            debugLog("[ZER\xD8] Found tvWidget in iframe[" + i + "]");
            return frame.tvWidget;
          }
          if (frame.chartWidget && typeof frame.chartWidget.activeChart === "function") {
            debugLog("[ZER\xD8] Found chartWidget in iframe[" + i + "] (Trojan/Photon)");
            return frame.chartWidget;
          }
          if (frame.ChartApiInstance && typeof frame.ChartApiInstance.activeChart === "function") {
            debugLog("[ZER\xD8] Found ChartApiInstance in iframe[" + i + "] (Trojan/Photon)");
            return frame.ChartApiInstance;
          }
        } catch (e) {
        }
      }
    } catch (e) {
      debugLog("[ZER\xD8] Error searching iframes:", e);
    }
    return null;
  };
  var cachedChartMode = null;
  var lastModeCheckTs = 0;
  var detectChartMode = () => {
    const now = Date.now();
    if (cachedChartMode && now - lastModeCheckTs < 2e3) {
      return cachedChartMode;
    }
    try {
      const docs = [document];
      try {
        for (let i = 0; i < window.frames.length; i++) {
          try {
            docs.push(window.frames[i].document);
          } catch {
          }
        }
      } catch {
      }
      for (const doc of docs) {
        try {
          const yAxisEls = doc.querySelectorAll(
            '[class*="lastPrice"], [class*="lastValue"], [class*="markLine"], [class*="price-axis-last"], [class*="currentPrice"], [class*="pane-legend"]'
          );
          for (const el of yAxisEls) {
            const text = (el.textContent || "").trim();
            if (/\$?\s*[0-9,.]+\s*[KMBkmb]\s*$/.test(text)) {
              cachedChartMode = "mcap";
              lastModeCheckTs = now;
              return "mcap";
            }
            if (/\$?\s*0\.0{2,}[0-9]+/.test(text)) {
              cachedChartMode = "price";
              lastModeCheckTs = now;
              return "price";
            }
            const smallPriceMatch = text.match(/\$?\s*(0\.[0-9]+)\s*$/);
            if (smallPriceMatch) {
              const val = parseFloat(smallPriceMatch[1]);
              if (val > 0 && val < 1) {
                cachedChartMode = "price";
                lastModeCheckTs = now;
                return "price";
              }
            }
          }
        } catch {
        }
      }
    } catch {
    }
    return null;
  };
  var activeMarkers = [];
  var markerGeneration = 0;
  var drawMarker = (trade) => {
    console.log("[ZER\xD8] drawMarker() called for", trade.side, trade.symbol);
    const myGeneration = markerGeneration;
    let attempts = 0;
    const maxAttempts = 100;
    const tryDraw = async () => {
      attempts++;
      if (myGeneration !== markerGeneration) {
        clearInterval(pollInterval);
        return;
      }
      const tv = findTV();
      if (!tv || !tv.activeChart) {
        if (attempts >= maxAttempts) {
          console.warn(`[ZER\xD8] TradingView widget not found after ${maxAttempts} attempts (10s)`);
          clearInterval(pollInterval);
        } else if (attempts % 20 === 0) {
          debugLog(`[ZER\xD8] Still looking for TradingView widget... attempt ${attempts}/${maxAttempts}`);
        }
        return;
      }
      if (attempts > 1) {
        debugLog(`[ZER\xD8] TradingView widget found after ${attempts} attempts`);
      }
      try {
        const chart = tv.activeChart();
        const side = (trade.side || "").toUpperCase();
        const isBuy = side === "BUY";
        const rawTs = trade.ts || Date.now();
        let tsSeconds = rawTs > 1e12 ? Math.floor(rawTs / 1e3) : Math.floor(rawTs);
        tsSeconds = tsSeconds - 5;
        const ts = tsSeconds;
        debugLog(`[ZER\xD8] Drawing marker: side=${side}, rawTs=${rawTs}, tsSeconds=${ts}, date=${new Date(ts * 1e3).toISOString()}`);
        let chartPrice;
        try {
          if (typeof chart.exportData === "function") {
            let candleData;
            try {
              candleData = await chart.exportData({ from: ts - 300, to: ts + 300 });
            } catch {
            }
            if (!candleData?.data?.length) {
              try {
                candleData = await chart.exportData();
              } catch {
              }
            }
            if (candleData?.data?.length > 0) {
              let closestCandle = candleData.data[0];
              let minDiff = Math.abs(closestCandle[0] - ts);
              for (const candle of candleData.data) {
                const diff = Math.abs(candle[0] - ts);
                if (diff < minDiff) {
                  minDiff = diff;
                  closestCandle = candle;
                }
              }
              const candleHigh = closestCandle[2];
              const candleLow = closestCandle[3];
              const candleClose = closestCandle[4];
              if (candleHigh > 0 && candleLow > 0 && candleLow <= candleHigh) {
                chartPrice = isBuy ? candleLow : candleHigh;
                debugLog(`[ZER\xD8] Marker Y from exportData: ${isBuy ? "LOW" : "HIGH"}=${chartPrice}, close=${candleClose}, high=${candleHigh}, low=${candleLow}`);
              }
            }
          }
        } catch (e) {
          debugLog(`[ZER\xD8] exportData failed:`, e?.message);
        }
        if (!chartPrice || chartPrice <= 0) {
          const chartMode = detectChartMode();
          if (chartMode === "mcap" && trade.marketCap > 0) {
            chartPrice = trade.marketCap;
            debugLog(`[ZER\xD8] Marker Y fallback: MCap mode, using marketCap=${chartPrice}`);
          } else if (chartMode === "price" && trade.priceUsd > 0) {
            chartPrice = trade.priceUsd;
            debugLog(`[ZER\xD8] Marker Y fallback: Price mode, using priceUsd=${chartPrice}`);
          } else {
            let visRange;
            try {
              const panes = typeof chart.getPanes === "function" && chart.getPanes();
              if (panes && panes[0]) {
                const ps = panes[0].getMainSourcePriceScale?.();
                if (ps && typeof ps.getVisiblePriceRange === "function") {
                  visRange = ps.getVisiblePriceRange();
                }
              }
            } catch {
            }
            if (!visRange) {
              try {
                if (typeof chart.getVisiblePriceRange === "function") {
                  visRange = chart.getVisiblePriceRange();
                }
              } catch {
              }
            }
            if (visRange && typeof visRange.minValue === "number") {
              const range = visRange.maxValue - visRange.minValue;
              chartPrice = isBuy ? visRange.minValue + range * 0.25 : visRange.maxValue - range * 0.25;
              debugLog(`[ZER\xD8] Marker Y fallback: visibleRange [${visRange.minValue}, ${visRange.maxValue}], placed at ${chartPrice}`);
            } else {
              chartPrice = trade.priceUsd || trade.marketCap;
              debugLog(`[ZER\xD8] Marker Y fallback: raw trade data, using ${chartPrice}`);
            }
          }
        }
        if (!chartPrice || chartPrice <= 0) {
          console.warn(`[ZER\xD8] No valid chartPrice for marker (priceUsd=${trade.priceUsd}, marketCap=${trade.marketCap}), skipping`);
          clearInterval(pollInterval);
          return;
        }
        debugLog(`[ZER\xD8] Marker price: chartPrice=${chartPrice}, trade.marketCap=${trade.marketCap}, trade.priceUsd=${trade.priceUsd}`);
        const color = isBuy ? "#10b981" : "#ef4444";
        if (typeof chart.getVisibleRange === "function") {
          try {
            const visRange = chart.getVisibleRange();
            if (visRange) {
              debugLog(`[ZER\xD8] Chart visible range: from=${visRange.from}, to=${visRange.to}`);
              const rangeIsMillis = visRange.from > 1e12;
              debugLog(`[ZER\xD8] Chart timestamp format: ${rangeIsMillis ? "MILLISECONDS" : "SECONDS"}`);
            }
          } catch (e) {
          }
        }
        if (typeof chart.getVisibleRange === "function") {
          let range;
          try {
            range = chart.getVisibleRange();
          } catch (e) {
            range = true;
          }
          if (!range) {
            if (attempts >= maxAttempts) {
              debugWarn("[ZER\xD8] Chart never became ready (getVisibleRange always null)");
              clearInterval(pollInterval);
            }
            return;
          }
        }
        const isTrojanHost = typeof window !== "undefined" && window.location.hostname.includes("trojan");
        const isGmgnHost = typeof window !== "undefined" && window.location.hostname.includes("gmgn");
        const isPhotonHost = typeof window !== "undefined" && window.location.hostname.includes("photon");
        if (!isTrojanHost && !isGmgnHost && !isPhotonHost && typeof chart.createExecutionShape === "function") {
          const shape = chart.createExecutionShape().setTime(ts).setPrice(chartPrice).setDirection(isBuy ? "buy" : "sell").setText(isBuy ? "BUY" : "SELL").setTextColor("#ffffff").setArrowColor(color).setArrowSpacing(8).setArrowHeight(22);
          try {
            shape.setFont("bold 12px Inter");
          } catch (e) {
          }
          activeMarkers.push({ fmt: "exec", ref: shape });
        } else {
          let priceOffset;
          try {
            const panes = typeof chart.getPanes === "function" && chart.getPanes();
            if (panes && panes.length > 0) {
              const priceScale = panes[0].getMainSourcePriceScale?.();
              if (priceScale && typeof priceScale.getVisiblePriceRange === "function") {
                const visRange = priceScale.getVisiblePriceRange();
                if (visRange && typeof visRange.minValue === "number" && typeof visRange.maxValue === "number") {
                  const priceSpan = visRange.maxValue - visRange.minValue;
                  priceOffset = priceSpan * 0.01;
                  debugLog(`[ZER\xD8] Dynamic offset (panes): priceSpan=${priceSpan.toFixed(2)}, offset=${priceOffset.toFixed(2)}`);
                }
              }
            }
            if (!priceOffset && typeof chart.priceScale === "function") {
              const rightScale = chart.priceScale("right");
              if (rightScale && typeof rightScale.getVisiblePriceRange === "function") {
                const visRange = rightScale.getVisiblePriceRange();
                if (visRange && typeof visRange.minValue === "number" && typeof visRange.maxValue === "number") {
                  const priceSpan = visRange.maxValue - visRange.minValue;
                  priceOffset = priceSpan * 0.01;
                  debugLog(`[ZER\xD8] Dynamic offset (priceScale): priceSpan=${priceSpan.toFixed(2)}, offset=${priceOffset.toFixed(2)}`);
                }
              }
            }
            if (!priceOffset && typeof chart.getVisiblePriceRange === "function") {
              const visRange = chart.getVisiblePriceRange();
              if (visRange && visRange.from && visRange.to) {
                const priceSpan = visRange.to - visRange.from;
                priceOffset = priceSpan * 0.03;
                debugLog(`[ZER\xD8] Dynamic offset (chartRange): priceSpan=${priceSpan.toFixed(2)}, offset=${priceOffset.toFixed(2)}`);
              }
            }
            if (!priceOffset) {
              const methods = Object.keys(chart).filter((k) => typeof chart[k] === "function").slice(0, 20);
              debugLog(`[ZER\xD8] Chart methods available:`, methods.join(", "));
            }
          } catch (e) {
            debugLog("[ZER\xD8] Could not get price range:", e?.message);
          }
          if (!priceOffset || priceOffset <= 0) {
            priceOffset = chartPrice * 0.03;
            debugLog(`[ZER\xD8] Using fallback offset (8%): ${priceOffset.toFixed(2)}`);
          }
          const buyMult = isTrojanHost ? 3 : isGmgnHost ? 3 : 2;
          const sellMult = isTrojanHost ? 6 : isGmgnHost ? 6 : 4;
          const adjustedOffset = isBuy ? priceOffset * buyMult : priceOffset * sellMult;
          const offsetPrice = isBuy ? chartPrice - adjustedOffset : chartPrice + adjustedOffset;
          debugLog(`[ZER\xD8] Marker Y position: chartPrice=${chartPrice}, offsetPrice=${offsetPrice.toFixed(2)}, offset=${isBuy ? "BELOW" : "ABOVE"}`);
          const label = isBuy ? "\u25B2\nBUY" : "SELL\n\u25BC";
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
                bold: true
              }
            }
          );
          if (idOrPromise && typeof idOrPromise.then === "function") {
            idOrPromise.then((resolvedId) => {
              if (resolvedId) {
                activeMarkers.push({ fmt: "std", id: resolvedId });
                debugLog("[ZER\xD8] Tracked marker ID (async):", resolvedId, "total:", activeMarkers.length);
              }
            }).catch(() => {
            });
          } else if (idOrPromise) {
            activeMarkers.push({ fmt: "std", id: idOrPromise });
            debugLog("[ZER\xD8] Tracked marker ID (sync):", idOrPromise, "total:", activeMarkers.length);
          }
        }
        clearInterval(pollInterval);
        debugLog("[ZER\xD8] Marker drawn successfully.");
      } catch (e) {
        debugLog(`[ZER\xD8] Draw attempt ${attempts} failed (${e?.message}), retrying...`);
        if (attempts >= maxAttempts) {
          debugWarn("[ZER\xD8] Gave up drawing marker after max attempts:", e?.message);
          clearInterval(pollInterval);
        }
      }
    };
    const pollInterval = setInterval(tryDraw, 100);
    tryDraw();
  };
  function setupMessageListener(ctx, opts = {}) {
    const { onPriceReference } = opts;
    window.addEventListener("message", (e) => {
      if (e.source !== window || !e.data?.[CHANNEL])
        return;
      const d = e.data;
      if (d.type === "PAPER_SET_CONTEXT") {
        const mint = isLikelySolanaMint(d.mint) ? d.mint : null;
        const sym = normalizeSymbol(d.symbol);
        ctx.mint = mint;
        ctx.symbol = sym || null;
        ctx.refPrice = 0;
        ctx.refMCap = 0;
        debugLog("[ZER\xD8] Bridge Context Updated:", ctx.mint, ctx.symbol);
      }
      if (d.type === "PAPER_PRICE_REFERENCE") {
        ctx.refPrice = d.priceUsd || 0;
        ctx.refMCap = d.marketCapUsd || 0;
        debugLog(`[ZER\xD8] Price Reference: $${ctx.refPrice}, MCap: $${ctx.refMCap}`);
        if (onPriceReference)
          onPriceReference(ctx);
      }
      if (d.type === "PAPER_DRAW_MARKER") {
        drawMarker(d.trade);
      }
      if (d.type === "PAPER_DRAW_ALL") {
        markerGeneration++;
        const myGeneration = markerGeneration;
        debugLog("[ZER\xD8] Drawing", (d.trades || []).length, "markers");
        if (window.__zeroRedrawSub) {
          try {
            window.__zeroRedrawSub.unsub();
          } catch (e2) {
          }
          window.__zeroRedrawSub = null;
        }
        const tradesToDraw = d.trades || [];
        tradesToDraw.forEach(drawMarker);
        try {
          const tv = findTV();
          if (tv && tv.activeChart) {
            const chart = tv.activeChart();
            if (chart.onDataLoaded && typeof chart.onDataLoaded === "function") {
              const sub = chart.onDataLoaded();
              if (sub && typeof sub.subscribe === "function") {
                const redrawOnLoad = () => {
                  try {
                    sub.unsubscribe(null, redrawOnLoad);
                  } catch (e2) {
                  }
                  if (window.__zeroRedrawSub?.gen === myGeneration)
                    window.__zeroRedrawSub = null;
                  if (myGeneration !== markerGeneration) {
                    debugLog("[ZER\xD8] Skipping redraw \u2014 generation superseded");
                    return;
                  }
                  if (tradesToDraw.length > 0) {
                    try {
                      if (chart.removeAllShapes) {
                        chart.removeAllShapes();
                        debugLog("[ZER\xD8] Cleared shapes before redraw");
                      }
                    } catch (e2) {
                    }
                    activeMarkers.length = 0;
                    tradesToDraw.forEach(drawMarker);
                  }
                };
                sub.subscribe(null, redrawOnLoad);
                window.__zeroRedrawSub = { gen: myGeneration, unsub: () => sub.unsubscribe(null, redrawOnLoad) };
              }
            }
          }
        } catch (e2) {
        }
      }
      if (d.type === "PAPER_CLEAR_MARKERS") {
        markerGeneration++;
        if (window.__zeroRedrawSub) {
          try {
            window.__zeroRedrawSub.unsub();
          } catch (e2) {
          }
          window.__zeroRedrawSub = null;
          debugLog("[ZER\xD8] Cancelled redraw subscription");
        }
        console.log("[ZER\xD8] PAPER_CLEAR_MARKERS received");
        const tv = findTV();
        debugLog("[ZER\xD8] findTV result:", tv ? "found" : "not found");
        if (tv && tv.activeChart) {
          try {
            const chart = tv.activeChart();
            if (typeof chart.getAllShapes === "function") {
              try {
                const allShapes = chart.getAllShapes();
                debugLog("[ZER\xD8] getAllShapes() returned:", allShapes?.length || 0, "shapes");
                if (allShapes && allShapes.length > 0) {
                  allShapes.forEach((shape) => {
                    try {
                      const id = shape.id || shape;
                      if (typeof chart.removeEntity === "function") {
                        chart.removeEntity(id);
                        debugLog("[ZER\xD8] Removed shape via removeEntity:", id);
                      }
                    } catch (e2) {
                    }
                  });
                }
              } catch (e2) {
                debugLog("[ZER\xD8] getAllShapes failed:", e2?.message);
              }
            }
            debugLog("[ZER\xD8] removeAllShapes available:", !!chart.removeAllShapes);
            if (chart.removeAllShapes) {
              chart.removeAllShapes();
              debugLog("[ZER\xD8] removeAllShapes() called");
            }
            debugLog("[ZER\xD8] Removing", activeMarkers.length, "tracked markers individually");
            activeMarkers.forEach((m) => {
              try {
                if (m.fmt === "exec" && m.ref && m.ref.remove) {
                  m.ref.remove();
                  debugLog("[ZER\xD8] Removed exec marker");
                }
                if (m.fmt === "std" && m.id && typeof chart.removeEntity === "function") {
                  chart.removeEntity(m.id);
                  debugLog("[ZER\xD8] Removed std marker via removeEntity:", m.id);
                }
              } catch (err) {
              }
            });
            activeMarkers.length = 0;
            debugLog("[ZER\xD8] Markers cleared.");
          } catch (err) {
            debugWarn("[ZER\xD8] Failed to clear markers:", err);
          }
        }
      }
    });
  }

  // src/platforms/padre/bridge.padre.js
  (() => {
    debugLog("[ZER\xD8] Padre Bridge Active (document_start, MAIN world).");
    const ctx = createContext();
    const scrapeDomPrice = () => {
      try {
        const priceEls = document.querySelectorAll(
          '[class*="price"], [class*="Price"], [class*="token-price"], [class*="tokenPrice"]'
        );
        for (const priceEl of priceEls) {
          let fullText = "";
          priceEl.childNodes.forEach((node) => {
            if (node.nodeType === 3)
              fullText += node.textContent;
            else if (node.tagName === "SUB" || node.classList?.contains("subscript") || node.tagName === "SPAN" && node.textContent.length <= 2) {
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
          if (fullText.includes("$") && !fullText.match(/[MBK]\b/i)) {
            const val = parseFloat(fullText.replace(/[^0-9.]/g, ""));
            if (val > 0 && val < 1e3)
              return val;
          }
        }
        const titleMatches = [...document.title.matchAll(/\$([0-9.,]+)\s*([MBKmbk])?/g)];
        for (const m of titleMatches) {
          if (m[2])
            continue;
          const val = parseFloat(m[1].replace(/,/g, ""));
          if (val > 0 && val < 1e3)
            return val;
        }
        const els = Array.from(document.querySelectorAll("span, div")).slice(0, 500);
        for (const el of els) {
          if (el.children.length > 5)
            continue;
          const text = el.textContent.trim();
          if (text.length > 30 || text.length < 3)
            continue;
          if (text.startsWith("$") && !text.match(/[MBK]\b/i)) {
            const val = parseFloat(text.slice(1).replace(/,/g, ""));
            if (val > 0 && val < 100)
              return val;
          }
          if (/^0\.\d{4,}$/.test(text)) {
            const val = parseFloat(text);
            if (val > 0 && val < 0.01)
              return val;
          }
        }
      } catch (e) {
      }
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
          ts: Date.now()
        });
      }
    };
    setInterval(pollDomPrice, 200);
    const parseOhlcClose = (text) => {
      if (!text)
        return null;
      if (!/[OHL]\s*[↓↑]?\s*\$?\s*[0-9]/.test(text))
        return null;
      const m = text.match(/C\s*[↓↑]?\s*\$?\s*([0-9,.]+)\s*([KMBkmb])?/);
      if (!m)
        return null;
      let val = parseFloat(m[1].replace(/,/g, ""));
      if (!val || val <= 0)
        return null;
      const suffix = (m[2] || "").toUpperCase();
      const hasSuffix = !!suffix;
      if (suffix === "K")
        val *= 1e3;
      else if (suffix === "M")
        val *= 1e6;
      else if (suffix === "B")
        val *= 1e9;
      if (val <= 0 || val > 1e11)
        return null;
      return { value: val, hasSuffix };
    };
    const scrapeChartValue = () => {
      try {
        const docs = [document];
        try {
          for (let i = 0; i < window.frames.length; i++) {
            try {
              docs.push(window.frames[i].document);
            } catch (e) {
            }
          }
        } catch (e) {
        }
        for (const doc of docs) {
          try {
            const legendEls = doc.querySelectorAll(
              '[class*="valuesWrapper"], [class*="legend"], [class*="headerRow"], [class*="values-"], [class*="mainSeries"], [class*="sourcesWrapper"]'
            );
            for (const el of legendEls) {
              const result = parseOhlcClose(el.textContent);
              if (result)
                return result;
            }
            const yAxisEls = doc.querySelectorAll(
              '[class*="lastPrice"], [class*="lastValue"], [class*="markLine"], [class*="price-axis-last"], [class*="currentPrice"], [class*="pane-legend-line"]'
            );
            for (const el of yAxisEls) {
              const text = (el.textContent || "").trim();
              const m = text.match(/^\$?\s*([0-9,.]+)\s*([KMBkmb])?$/);
              if (m) {
                let val = parseFloat(m[1].replace(/,/g, ""));
                const suffix = (m[2] || "").toUpperCase();
                const hasSuffix = !!suffix;
                if (suffix === "K")
                  val *= 1e3;
                else if (suffix === "M")
                  val *= 1e6;
                else if (suffix === "B")
                  val *= 1e9;
                if (val > 0 && val < 1e11) {
                  return { value: val, hasSuffix };
                }
              }
            }
            const allEls = doc.querySelectorAll("div, span");
            const limit = Math.min(allEls.length, 400);
            for (let i = 0; i < limit; i++) {
              const el = allEls[i];
              if (el.children.length > 10)
                continue;
              const text = el.textContent;
              if (!text || text.length > 200 || text.length < 3)
                continue;
              if (!text.includes("C ") && !text.includes("C\u2191") && !text.includes("C\u2193"))
                continue;
              const result = parseOhlcClose(text);
              if (result)
                return result;
            }
          } catch (e) {
          }
        }
      } catch (e) {
      }
      return null;
    };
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
              debugLog(`[ZER\xD8] Padre fetch: Swap URL intercepted: ${url.slice(0, 120)}`);
            }
            const clone = res.clone();
            clone.json().then((json) => {
              if (isApiUrl)
                tryHandleJson(url, json, ctx);
              if (isSwapUrl)
                tryHandleSwap(url, json, ctx);
              try {
                tryExtractWalletFromBody(JSON.stringify(json).slice(0, 5e3));
              } catch {
              }
            }).catch(() => {
            });
          }
          try {
            const reqBody = args?.[1]?.body || args?.[0]?.body;
            if (reqBody && typeof reqBody === "string" && reqBody.includes('"sendTransaction"')) {
              const clone2 = res.clone();
              clone2.json().then((json) => tryDetectRpcTransaction(url, reqBody, json)).catch(() => {
              });
            }
          } catch {
          }
          try {
            const reqBody = args?.[1]?.body || args?.[0]?.body;
            if (reqBody && typeof reqBody === "string")
              tryExtractWalletFromBody(reqBody);
          } catch {
          }
        } catch {
        }
        return res;
      };
      console.log("[ZER\xD8] Padre: fetch interception active");
    } catch (e) {
      console.warn("[ZER\xD8] Padre: fetch interception BLOCKED by SES:", e?.message || e);
      console.log("[ZER\xD8] Padre: Shadow Mode will rely on MutationObserver + RPC polling");
    }
    try {
      const XHROpen = XMLHttpRequest.prototype.open;
      const XHRSend = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.open = function(method, url, ...rest) {
        this.__paper_url = String(url || "");
        return XHROpen.call(this, method, url, ...rest);
      };
      XMLHttpRequest.prototype.send = function(...args) {
        this.addEventListener("load", function() {
          try {
            const url = this.__paper_url || "";
            const ct = (this.getResponseHeader("content-type") || "").toLowerCase();
            if (ct.includes("json")) {
              const json = JSON.parse(this.responseText);
              const isSwapUrl = SWAP_URL_PATTERNS.test(url);
              if (isSwapUrl) {
                debugLog(`[ZER\xD8] Padre XHR: Swap URL intercepted: ${url.slice(0, 120)}`);
                tryHandleSwap(url, json, ctx);
              }
              if (/quote|price|ticker|market|candles|kline|chart|pair|swap|route/i.test(url)) {
                tryHandleJson(url, json, ctx);
              }
            }
          } catch {
          }
        });
        return XHRSend.apply(this, args);
      };
      debugLog("[ZER\xD8] Padre: XHR interception active");
    } catch (e) {
      debugLog("[ZER\xD8] Padre: XHR interception blocked by SES:", e?.message || e);
    }
    const setupPriceObserver = () => {
      if (!document.body)
        return;
      const emitDomPrice = (val) => {
        if (val > 0 && val < 100 && val !== lastDomPrice) {
          lastDomPrice = val;
          send({
            type: "PRICE_TICK",
            source: "dom",
            price: val,
            confidence: 2,
            ts: Date.now()
          });
        }
      };
      const checkText = (text) => {
        if (!text || text.length < 2 || text.length > 30)
          return;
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
              if (node.nodeType === 3)
                checkText(node.textContent);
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
        subtree: true
      });
      let pendingOrder = null;
      const tradeObserver = new MutationObserver((mutations) => {
        for (const m of mutations) {
          if (m.type !== "childList")
            continue;
          for (const node of m.addedNodes) {
            if (node.nodeType !== 1)
              continue;
            const el = node;
            const text = (el.textContent || "").trim();
            const classes = el.className || "";
            const html = el.innerHTML || "";
            if (text.length < 5)
              continue;
            const isSnackbar = classes.includes("snackbarItem") || classes.includes("_snackbarItem") || classes.includes("toast") || classes.includes("notification") || el.closest?.("[class*='snackbar']") || el.closest?.("[class*='toast']");
            const isTradey = /buy|sell|swap|order|trade|sol|confirm|sent|submit/i.test(text);
            if (isTradey && text.length < 200) {
              debugLog(`[ZER\xD8] Trade UI: "${text.slice(0, 100)}" [snackbar=${!!isSnackbar}]`);
            }
            if (isSnackbar) {
              debugLog(`[ZER\xD8] Snackbar: "${text}"`);
              debugLog(`[ZER\xD8] Snackbar HTML: ${html.slice(0, 200)}`);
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
                const qtyMatch = text.match(/(Buy|Sell)\s+([\d.]+)\s*([KMB])?\s+(\S+)/i);
                if (qtyMatch) {
                  const [, side, num, suffix, sym] = qtyMatch;
                  const mult = suffix?.toUpperCase() === "K" ? 1e3 : suffix?.toUpperCase() === "M" ? 1e6 : suffix?.toUpperCase() === "B" ? 1e9 : 1;
                  detectedSide = side;
                  detectedSymbol = sym;
                  detectedSol = 0;
                  detectedTokenQty = parseFloat(num) * mult;
                } else {
                  const pctMatch = text.match(/(Buy|Sell)\s+\d+(?:\.\d+)?%\s+(?:of\s+)?(\S+)/i);
                  if (pctMatch) {
                    detectedSide = pctMatch[1];
                    detectedSymbol = pctMatch[2];
                    detectedSol = 0;
                  } else {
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
                  ts: Date.now()
                };
                console.log(`[ZER\xD8] Order submitted: ${pendingOrder.side} ${pendingOrder.symbol} for ${pendingOrder.solAmount} SOL`);
                const immediateSig = `padre_${pendingOrder.side.toLowerCase()}_${Date.now()}`;
                console.log(`[ZER\xD8] Emitting trade immediately (no-wait): ${pendingOrder.side} ${pendingOrder.symbol}`);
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
                  ts: Date.now()
                });
              }
              if (/cancelled|canceled|failed|rejected|error/i.test(text)) {
                if (pendingOrder) {
                  const orderAge = Date.now() - pendingOrder.ts;
                  debugLog(`[ZER\xD8] Saw "cancelled" snackbar (${orderAge}ms) \u2014 IGNORING (Padre sends false cancellations)`);
                }
              }
              const successWord = /success/i.test(text);
              const successZero = /success\s*0/i.test(text);
              const isSuccess = !successZero && successWord || /confirmed|complete|filled|executed|sent\b|submitted|processed/i.test(text);
              const hasTxSig = /[1-9A-HJ-NP-Za-km-z]{80,90}/.test(text);
              const hasExplorerLink = /solscan|solana\.fm|explorer/i.test(html);
              if ((isSuccess || hasTxSig || hasExplorerLink) && pendingOrder) {
                const sigMatch = text.match(/[1-9A-HJ-NP-Za-km-z]{80,90}/);
                const signature = sigMatch ? sigMatch[0] : `snackbar_${pendingOrder.side}_${Date.now()}`;
                console.log(`[ZER\xD8] Order confirmed! ${pendingOrder.side} ${pendingOrder.symbol} \u2014 sig=${signature.slice(0, 20)}...`);
                send({
                  type: "SHADOW_TRADE_DETECTED",
                  side: pendingOrder.side,
                  mint: ctx.mint,
                  symbol: pendingOrder.symbol || ctx.symbol,
                  solAmount: pendingOrder.solAmount,
                  tokenAmount: 0,
                  // Will be filled by Helius
                  priceUsd: 0,
                  // Will be filled by Helius
                  signature,
                  source: "snackbar",
                  ts: Date.now()
                });
                pendingOrder = null;
              }
            }
            const hasTxSignature = /[1-9A-HJ-NP-Za-km-z]{80,90}/.test(text);
            if (hasTxSignature) {
              const sigMatch = text.match(/[1-9A-HJ-NP-Za-km-z]{80,90}/);
              if (sigMatch) {
                debugLog(`[ZER\xD8] TX Signature detected: ${sigMatch[0].slice(0, 20)}... [pending=${!!pendingOrder}]`);
                if (pendingOrder) {
                  debugLog(`[ZER\xD8] Confirming order via TX signature!`);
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
                    ts: Date.now()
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
        characterData: true
      });
      console.log("[ZER\xD8] Padre: Snackbar trade observer active (childList + characterData)");
      console.log("[ZER\xD8] Padre: MutationObserver active for price detection");
    };
    if (document.body) {
      setupPriceObserver();
    } else {
      document.addEventListener("DOMContentLoaded", setupPriceObserver);
    }
    window.addEventListener("message", (e) => {
      if (e.data?.__paper)
        return;
      try {
        const raw = typeof e.data === "string" ? e.data : null;
        const obj = typeof e.data === "object" ? e.data : raw ? safe(() => JSON.parse(raw)) : null;
        if (obj && (ctx.mint || ctx.symbol)) {
          const str = raw || JSON.stringify(obj);
          if (looksRelatedByString(str, ctx)) {
            tryHandleJson("postMessage", obj, ctx);
          }
        }
      } catch {
      }
    });
    let lastScrapedValue = 0;
    let lastExportClose = 0;
    const pollChartValue = () => {
      if (ctx.refPrice <= 0 || ctx.refMCap <= 0)
        return;
      const result = scrapeChartValue();
      if (!result || result.value === lastScrapedValue)
        return;
      lastScrapedValue = result.value;
      const mode = detectChartMode();
      const value = result.value;
      let inferredPrice, inferredMCap;
      if (mode === "mcap" || result.hasSuffix) {
        inferredMCap = value;
        inferredPrice = ctx.refPrice * (value / ctx.refMCap);
      } else if (mode === "price") {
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
      if (inferredPrice > 0 && inferredPrice < 1e3 && inferredMCap > 0) {
        send({
          type: "PRICE_TICK",
          source: "chart",
          price: inferredPrice,
          chartMCap: inferredMCap,
          confidence: mode ? 3 : 2,
          ts: Date.now()
        });
      }
    };
    setInterval(pollChartValue, 200);
    const pollTvData = async () => {
      if (ctx.refPrice <= 0 || ctx.refMCap <= 0)
        return;
      const tv = findTV();
      if (!tv || !tv.activeChart)
        return;
      try {
        const chart = tv.activeChart();
        if (!ctx._tvApiLogged) {
          ctx._tvApiLogged = true;
          try {
            const proto = Object.getPrototypeOf(chart);
            const methods = Object.getOwnPropertyNames(proto).filter(
              (m) => typeof chart[m] === "function"
            );
            debugLog("[ZER\xD8] TV chart API methods:", methods.join(", "));
          } catch (e) {
          }
        }
        if (typeof chart.exportData !== "function")
          return;
        const now = Math.floor(Date.now() / 1e3);
        const data = await chart.exportData({ from: now - 120, to: now + 60 });
        if (!data?.data?.length)
          return;
        const last = data.data[data.data.length - 1];
        const close = last[4];
        if (close === lastExportClose)
          return;
        const mode = detectChartMode();
        const priceRatio = ctx.refPrice > 0 ? close / ctx.refPrice : 0;
        const mcapRatio = ctx.refMCap > 0 ? close / ctx.refMCap : 0;
        let inferredPrice, inferredMCap;
        if (mode === "price" || mode === null && priceRatio > 0.1 && priceRatio < 10) {
          inferredPrice = close;
          inferredMCap = ctx.refMCap * (close / ctx.refPrice);
        } else if (mode === "mcap" || mode === null && mcapRatio > 0.1 && mcapRatio < 10) {
          inferredMCap = close;
          inferredPrice = ctx.refPrice * (close / ctx.refMCap);
        } else {
          return;
        }
        if (inferredPrice > 0 && inferredPrice < 1e3 && inferredMCap > 0) {
          lastExportClose = close;
          send({
            type: "PRICE_TICK",
            source: "chart-api",
            price: inferredPrice,
            chartMCap: inferredMCap,
            confidence: mode ? 3 : 2,
            ts: Date.now()
          });
        }
      } catch (e) {
      }
    };
    setInterval(pollTvData, 1e3);
    let tvHookAttempts = 0;
    const MAX_TV_HOOK_ATTEMPTS = 30;
    const emitTvTrade = (side, chartPrice, time) => {
      const mint = ctx.mint;
      const symbol = ctx.symbol;
      if (!mint) {
        debugLog("[ZER\xD8] TV Trade: No mint in context, skipping");
        return;
      }
      let tokenPrice = 0;
      if (ctx.refPrice > 0 && ctx.refMCap > 0 && chartPrice > 0) {
        tokenPrice = ctx.refPrice * (chartPrice / ctx.refMCap);
      }
      debugLog(`[ZER\xD8] TV Trade Detected: ${side} ${symbol || mint.slice(0, 8)} @ $${tokenPrice.toFixed(10)}`);
      const pseudoSig = `tv_${side}_${time}_${Math.floor(chartPrice)}`;
      send({
        type: "SHADOW_TRADE_DETECTED",
        side,
        mint,
        symbol,
        solAmount: 0,
        // Unknown from TV marker - Helius will fill in
        tokenAmount: 0,
        // Unknown from TV marker - Helius will fill in
        priceUsd: tokenPrice,
        signature: pseudoSig,
        source: "tradingview",
        ts: time * 1e3
        // TV time is in seconds
      });
    };
    const setupTvTradeHook = () => {
      tvHookAttempts++;
      const tv = findTV();
      if (!tv || typeof tv.activeChart !== "function") {
        if (tvHookAttempts < MAX_TV_HOOK_ATTEMPTS) {
          setTimeout(setupTvTradeHook, 1e3);
        } else {
          debugLog("[ZER\xD8] Padre: TV hook gave up after 30 attempts - TV widget not found");
        }
        return;
      }
      let chart;
      try {
        chart = tv.activeChart();
      } catch (e) {
        if (tvHookAttempts < MAX_TV_HOOK_ATTEMPTS) {
          setTimeout(setupTvTradeHook, 1e3);
        } else {
          debugLog("[ZER\xD8] Padre: TV hook gave up - activeChart() threw:", e?.message);
        }
        return;
      }
      if (!chart) {
        if (tvHookAttempts < MAX_TV_HOOK_ATTEMPTS) {
          setTimeout(setupTvTradeHook, 1e3);
        } else {
          debugLog("[ZER\xD8] Padre: TV hook gave up - activeChart() returned null");
        }
        return;
      }
      try {
        if (typeof chart.createExecutionShape !== "function") {
          debugLog("[ZER\xD8] Padre: TV chart has no createExecutionShape \u2014 skipping hook");
          return;
        }
        const originalCreateExecShape = chart.createExecutionShape.bind(chart);
        chart.createExecutionShape = function(...args) {
          debugLog(`[ZER\xD8] TV createExecutionShape() CALLED with ${args.length} args`);
          if (args.length > 0 && args[0]) {
            const opts = args[0];
            debugLog(`[ZER\xD8] TV Execution options:`, JSON.stringify(opts, null, 2));
            if (opts.direction || opts.side || opts.price || opts.time) {
              const dir = opts.direction || opts.side;
              const side = dir === "buy" ? "BUY" : dir === "sell" ? "SELL" : null;
              const price = opts.price;
              const time = opts.time;
              debugLog(`[ZER\xD8] TV Marker from options: direction=${dir}, price=${price}, time=${time}`);
              if (side && time) {
                emitTvTrade(side, price, time);
              }
            }
          }
          const shape = originalCreateExecShape.apply(this, args);
          if (shape && !ctx._tvShapeLogged) {
            ctx._tvShapeLogged = true;
            const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(shape) || {}).filter((m) => typeof shape[m] === "function");
            debugLog(`[ZER\xD8] TV Shape methods: ${methods.join(", ")}`);
          }
          let capturedSide = null;
          let capturedPrice = null;
          let capturedTime = null;
          const originalSetDirection = shape.setDirection?.bind(shape);
          const originalSetPrice = shape.setPrice?.bind(shape);
          const originalSetTime = shape.setTime?.bind(shape);
          if (originalSetDirection) {
            shape.setDirection = function(dir) {
              capturedSide = dir === "buy" ? "BUY" : dir === "sell" ? "SELL" : null;
              debugLog(`[ZER\xD8] TV Marker setter: direction=${dir}`);
              return originalSetDirection(dir);
            };
          }
          if (originalSetPrice) {
            shape.setPrice = function(price) {
              capturedPrice = price;
              debugLog(`[ZER\xD8] TV Marker setter: price=${price}`);
              return originalSetPrice(price);
            };
          }
          if (originalSetTime) {
            shape.setTime = function(time) {
              capturedTime = time;
              debugLog(`[ZER\xD8] TV Marker setter: time=${time}`);
              if (capturedSide && capturedTime) {
                emitTvTrade(capturedSide, capturedPrice, capturedTime);
              }
              return originalSetTime(time);
            };
          }
          return shape;
        };
        debugLog("[ZER\xD8] Padre: TradingView createExecutionShape hook active");
      } catch (e) {
        debugLog("[ZER\xD8] Padre: TV hook failed:", e?.message || e);
      }
    };
    if (document.readyState === "complete") {
      setupTvTradeHook();
    } else {
      window.addEventListener("load", setupTvTradeHook);
    }
    setupMessageListener(ctx);
    setupWalletAddressCapture();
    if (typeof window !== "undefined") {
      window.__ZERO__ = {
        version: chrome?.runtime?.getManifest?.()?.version || "unknown",
        platform: "padre",
        ready: true,
        // Expose price state
        getPrice: () => lastDomPrice || null,
        // Expose trade state (will be populated via postMessage from content script)
        _tradeState: {},
        // Allow tests to inject state directly
        _setTestState: (key, value) => {
          window.__ZERO__[key] = value;
        },
        // Ping to verify extension is alive
        ping: () => "pong"
      };
      debugLog("[ZER\xD8] window.__ZERO__ test API registered (MAIN world)");
    }
  })();
})();
