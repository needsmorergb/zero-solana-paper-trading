// Shared snackbar/toast trade observer.
//
// Most DEXs surface trade-submission status via a bottom-corner toast/snackbar.
// The notification text is the most reliable cross-platform signal that a swap
// was submitted: it survives SES restrictions, fetch/XHR opacity, embedded
// wallet flows (Privy), and platform-specific RPC paths that bypass our hooks.
//
// This observer matches 4 distinct snackbar shapes (in priority order):
//   1. "Buy/Sell X for Y SOL"     — buy/sell with SOL amount
//   2. "Buy/Sell 2.41K dolphins"  — buy/sell with token-quantity + K/M/B suffix
//   3. "Buy/Sell 100% of X"       — percent-based
//   4. "Buy/Sell X"                — bare fallback
//
// When SOL amount is missing, emits solAmount=0 and lets recordShadowSell's
// snackbar-fallback close the full position. RPC parse-tx reconciles with
// exact amounts when the on-chain confirmation lands ~30s later.
//
// Usage:
//   import { startSnackbarObserver } from "../shared/snackbar-observer.js";
//   startSnackbarObserver({
//     platform: "Birdeye",
//     ctx,                        // shared context object with .mint / .symbol / .refPrice
//     send,                       // window.postMessage wrapper from this platform's bridge
//     debugLog,                   // optional — defaults to no-op
//     snackbarSelectors,          // optional — array of substrings to match in className/parents
//   });

const DEFAULT_SNACKBAR_HINTS = [
  "snackbarItem", "_snackbarItem",
  "toast", "notification",
  "snackbar", "Toast", "Toastify",
  "alert", "popup",
];

/**
 * Parse a snackbar text into a trade signal.
 * @param {string} text
 * @returns {{side, symbol, solAmount, tokenAmount} | null}
 */
export function parseSnackbarText(text) {
  if (!text || text.length < 5) return null;

  // Pattern 1 — "Buy/Sell X for Y SOL" (most informative)
  let m = text.match(/(Buy|Sell)\s+(\S+)\s+for\s+([\d.]+)\s*SOL/i);
  if (m) {
    return {
      side: m[1].toUpperCase(),
      symbol: m[2].trim(),
      solAmount: parseFloat(m[3]) || 0,
      tokenAmount: 0,
    };
  }

  // Pattern 2 — "Buy/Sell 2.41K dolphins" (token-qty + K/M/B suffix)
  m = text.match(/(Buy|Sell)\s+([\d.]+)\s*([KMB])?\s+(\S+)/i);
  if (m) {
    const [, side, num, suffix, sym] = m;
    const mult =
      suffix?.toUpperCase() === "K" ? 1e3 :
      suffix?.toUpperCase() === "M" ? 1e6 :
      suffix?.toUpperCase() === "B" ? 1e9 : 1;
    return {
      side: side.toUpperCase(),
      symbol: sym.trim(),
      solAmount: 0,
      tokenAmount: parseFloat(num) * mult,
    };
  }

  // Pattern 3 — "Buy/Sell 100% of X" (percent-based)
  m = text.match(/(Buy|Sell)\s+\d+(?:\.\d+)?%\s+(?:of\s+)?(\S+)/i);
  if (m) {
    return {
      side: m[1].toUpperCase(),
      symbol: m[2].trim(),
      solAmount: 0,
      tokenAmount: 0,
    };
  }

  // Pattern 4 — bare "Buy X" / "Sell X"
  m = text.match(/^(Buy|Sell)\s+(\S+)$/i);
  if (m) {
    return {
      side: m[1].toUpperCase(),
      symbol: m[2].trim(),
      solAmount: 0,
      tokenAmount: 0,
    };
  }

  return null;
}

/**
 * Detect whether an element looks like a snackbar/toast notification.
 * Checks the element itself plus its ancestors.
 */
export function isSnackbarElement(el, hints = DEFAULT_SNACKBAR_HINTS) {
  if (!el || el.nodeType !== 1) return false;
  const cls = (el.className || "").toString();
  if (hints.some((h) => cls.includes(h))) return true;
  for (const h of hints) {
    if (el.closest?.(`[class*='${h}']`)) return true;
  }
  return false;
}

/**
 * Start observing the page for snackbar trade notifications.
 * Returns a teardown function (call to stop observing).
 *
 * @param {object} opts
 * @param {string} opts.platform           - Platform label for logs (e.g. "Birdeye").
 * @param {object} opts.ctx                - Shared context with mint/symbol/refPrice.
 * @param {Function} opts.send             - Bridge's send() helper (postMessage wrapper).
 * @param {Function} [opts.debugLog]       - Optional debug logger.
 * @param {string[]} [opts.snackbarHints]  - Optional override for snackbar class hints.
 * @returns {Function} teardown
 */
export function startSnackbarObserver({ platform, ctx, send, debugLog, snackbarHints }) {
  const log = debugLog || (() => {});
  const hints = snackbarHints || DEFAULT_SNACKBAR_HINTS;
  let lastEmitKey = null;
  let lastEmitTs = 0;

  const handleNode = (el) => {
    if (!isSnackbarElement(el, hints)) return;
    const text = (el.textContent || "").trim();
    if (text.length < 5 || text.length > 400) return;

    const parsed = parseSnackbarText(text);
    if (!parsed) return;

    // Dedup window: same side+symbol within 2s = same notification re-rendering
    const key = `${parsed.side}|${parsed.symbol}`;
    if (key === lastEmitKey && Date.now() - lastEmitTs < 2000) return;
    lastEmitKey = key;
    lastEmitTs = Date.now();

    const sig = `${platform.toLowerCase()}_${parsed.side.toLowerCase()}_${Date.now()}`;
    console.log(`[ZERØ] Order submitted: ${parsed.side} ${parsed.symbol} for ${parsed.solAmount} SOL (${platform} snackbar)`);
    console.log(`[ZERØ] Emitting trade immediately (no-wait): ${parsed.side} ${parsed.symbol}`);

    send({
      type: "SHADOW_TRADE_DETECTED",
      side: parsed.side,
      mint: ctx.mint,
      symbol: parsed.symbol || ctx.symbol,
      solAmount: parsed.solAmount,
      tokenAmount: parsed.tokenAmount,
      priceUsd: ctx.refPrice || 0,
      signature: sig,
      source: "snackbar-immediate",
      ts: Date.now(),
    });
  };

  const observer = new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.type === "childList") {
        for (const node of m.addedNodes) {
          if (node.nodeType === 1) handleNode(node);
        }
      } else if (m.type === "characterData") {
        // Text-only updates inside an existing snackbar still count
        const el = m.target.parentElement;
        if (el) handleNode(el);
      }
    }
  });

  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
  });

  console.log(`[ZERØ] ${platform}: Snackbar trade observer active (4-pattern regex + dedup)`);
  log(`[ZERØ] ${platform}: snackbar hints = ${hints.join(", ")}`);

  return () => observer.disconnect();
}
