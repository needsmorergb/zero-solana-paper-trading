/**
 * RugCheck API Client
 * Fetches token risk data from RugCheck for a given mint address.
 *
 * Endpoint: GET https://api.rugcheck.xyz/v1/tokens/{mint}/report
 * Returns: RugcheckResult
 *
 * Features:
 * - In-flight request deduplication
 * - In-memory cache with 10-minute TTL
 * - Returns null (never throws) on error
 */

import { proxyFetch } from "../shared/proxy-fetch.js";

const RUGCHECK_API_BASE = "https://api.rugcheck.xyz/v1/tokens";
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

/**
 * @typedef {Object} RugcheckResult
 * @property {boolean} rugged
 * @property {number|null} rugScore
 * @property {boolean} lpLocked
 * @property {boolean} lpBurned
 * @property {number|null} lpLockedPct
 * @property {number|null} lpLockDurationDays
 * @property {number|null} graphInsidersDetected
 * @property {number|null} insiderPct
 * @property {number|null} creatorRuggedTokens
 * @property {number|null} transferFeePct
 * @property {"ok"|"error"|"unavailable"} status
 * @property {string|null} lastFetched
 */

/** @type {Object.<string, { result: RugcheckResult, fetchedTs: number }>} */
const _cache = {};

/** @type {Object.<string, Promise<RugcheckResult|null>>} */
const _inflight = {};

/**
 * Fetch RugCheck report for a given mint address.
 * Returns null on error — never throws.
 *
 * @param {string} mint
 * @returns {Promise<RugcheckResult|null>}
 */
export async function fetchRugcheck(mint) {
  if (!mint) return null;

  // Check in-memory cache
  const cached = _cache[mint];
  if (cached && Date.now() - cached.fetchedTs < CACHE_TTL_MS) {
    return cached.result;
  }

  // Deduplicate in-flight requests
  if (_inflight[mint]) {
    return _inflight[mint];
  }

  const promise = _fetchRugcheckImpl(mint);
  _inflight[mint] = promise;

  try {
    return await promise;
  } finally {
    delete _inflight[mint];
  }
}

/**
 * Internal fetch implementation. Returns null on any error.
 * @param {string} mint
 * @returns {Promise<RugcheckResult|null>}
 */
async function _fetchRugcheckImpl(mint) {
  try {
    const url = `${RUGCHECK_API_BASE}/${encodeURIComponent(mint)}/report`;
    const response = await proxyFetch(url);

    if (!response.ok || !response.data) {
      console.warn("[RugCheck] API response not ok for", mint.slice(0, 8));
      return null;
    }

    const data = response.data;
    const result = _parseReport(data);

    _cache[mint] = { result, fetchedTs: Date.now() };
    console.log("[RugCheck] report loaded", mint.slice(0, 8), "score:", result.rugScore);
    return result;
  } catch (e) {
    console.warn("[RugCheck] Fetch failed:", e?.message || e);
    return null;
  }
}

/**
 * Parse raw RugCheck API response into a RugcheckResult.
 * @param {Object} data - Raw API response
 * @returns {RugcheckResult}
 */
function _parseReport(data) {
  const now = new Date();

  // --- rugged ---
  const rugged = data.rugged === true;

  // --- rugScore ---
  const rugScore = typeof data.score === "number" ? data.score : null;

  // --- LP lock/burn signals ---
  const lockers = Array.isArray(data.lockers) ? data.lockers : [];
  const markets = Array.isArray(data.markets) ? data.markets : [];
  const firstMarket = markets[0] || null;
  const lp = firstMarket?.lp || null;

  // null  = no market data available; status unknown — do NOT score as a negative
  // false = market data present, confirmed not locked/burned
  // true  = confirmed locked/burned
  let lpLocked = null;
  let lpBurned = null;
  let lpLockedPct = null;
  let lpLockDurationDays = null;

  if (lp != null) {
    // Market data is present — we can make a determination. Default to not-locked/not-burned
    // and upgrade to true only when positive evidence is found.
    lpLocked = false;
    lpBurned = false;

    if (lockers.length > 0) {
      const activeLockers = lockers.filter((l) => (l.lockedPct || 0) > 0);
      if (activeLockers.length > 0) {
        lpLocked = true;
        lpLockedPct = activeLockers.reduce((sum, l) => sum + (l.lockedPct || 0), 0);

        // Find the minimum future unlock date
        const futureDates = activeLockers
          .filter((l) => l.unlockDate)
          .map((l) => new Date(l.unlockDate))
          .filter((d) => !isNaN(d.getTime()) && d > now);

        if (futureDates.length > 0) {
          const minUnlock = futureDates.reduce((min, d) => (d < min ? d : min), futureDates[0]);
          lpLockDurationDays = Math.round((minUnlock - now) / (1000 * 60 * 60 * 24));
        }
      }
    }

    // When lockers is empty (API returns object {} instead of array),
    // check direct lp.lpLockedPct field. If >= 99%, treat as burned/locked.
    if (!lpLocked && !lpBurned) {
      const directLpLockedPct = lp.lpLockedPct || 0;
      if (directLpLockedPct >= 99) {
        lpBurned = true;
        lpLocked = true;
        lpLockedPct = directLpLockedPct;
      }
    }

    // Burned if market LP is 100% locked AND (burn address in lockers OR lockers empty) AND burnedPct > 90
    const burnedPct = lp.burnedPct || 0;
    const marketLpLockedPct = lp.lpLockedPct || 0;
    const BURN_ADDRESSES = new Set([
      "1nc1nerator11111111111111111111111111111111",
      "burnAddressFFfnmkSfZkdBDGph6iZMKnXiGrAL3E",
      "So11111111111111111111111111111111111111112", // null/zero address
    ]);
    const hasBurnLocker =
      lockers.length === 0 ||
      lockers.some((l) => l.address && BURN_ADDRESSES.has(l.address));

    if (marketLpLockedPct === 100 && hasBurnLocker && burnedPct > 90) {
      lpBurned = true;
      lpLocked = true; // burned implies locked
    }
  }

  // --- Insider signals ---
  let graphInsidersDetected = null;
  let insiderPct = null;

  if (Array.isArray(data.insiderNetworks)) {
    graphInsidersDetected = data.insiderNetworks.length;
    insiderPct = data.insiderNetworks.reduce((sum, n) => sum + (n.pct || 0), 0);
  } else if (Array.isArray(data.topHolders)) {
    // Fallback: count topHolders flagged as insider
    const insiderHolders = data.topHolders.filter((h) => h.insider === true || h.isInsider === true);
    graphInsidersDetected = insiderHolders.length;
    insiderPct = insiderHolders.reduce((sum, h) => sum + (h.pct || h.amount || 0), 0);
  }

  // --- Creator rugged tokens ---
  let creatorRuggedTokens = null;

  if (Array.isArray(data.creatorTokens)) {
    creatorRuggedTokens = data.creatorTokens.filter((t) => t.rugged === true).length;
  } else if (Array.isArray(data.creatorRisks)) {
    creatorRuggedTokens = data.creatorRisks.filter(
      (r) => typeof r === "string" && r.toLowerCase().includes("rugged")
    ).length;
  }

  // --- Transfer fee ---
  let transferFeePct = null;
  if (data.transferFee?.transferFeeBasisPoints != null) {
    transferFeePct = data.transferFee.transferFeeBasisPoints / 100;
  } else if (data.transferFee?.pct != null) {
    transferFeePct = data.transferFee.pct;
  }

  return {
    rugged,
    rugScore,
    lpLocked,
    lpBurned,
    lpLockedPct,
    lpLockDurationDays,
    graphInsidersDetected,
    insiderPct,
    creatorRuggedTokens,
    transferFeePct,
    status: "ok",
    lastFetched: now.toISOString(),
  };
}
