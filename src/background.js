const CACHE_MS = 5 * 60 * 1000;
const ZERO_STATE_KEY = "zero_state";
const EXT_KEY = "sol_paper_trader_v1";
// Current storage schema version. MUST stay aligned with CURRENT_SCHEMA_VERSION
// in src/modules/store.js (the migration-ladder target). Every background write
// of EXT_KEY stamps this so store.js never mis-classifies a settings-bearing
// state as legacy-v1 and rebuilds it from DEFAULTS (which wiped paid licenses).
const CURRENT_SCHEMA_VERSION = 14;
const UPLOAD_ALARM = "zero_upload";
const LICENSE_ALARM = "zero_license_revalidation";
const LIVE_SYNC_ALARM = "zero_live_sync";
const SESSION_CLOSE_ALARM = "zero-session-close-drain";
const UPLOAD_INTERVAL_MIN = 15;
const LICENSE_CHECK_INTERVAL_MIN = 360; // 6 hours
const LICENSE_REVALIDATION_MS = 24 * 60 * 60 * 1000; // 24 hours
const LIVE_SYNC_INTERVAL_MIN = 0.5; // 30 seconds
const VERIFY_ENDPOINT = "https://zero-context-api.zerodata1.workers.dev/verify-membership";
const LIVE_SYNC_ENDPOINT = "https://zero-context-api.zerodata1.workers.dev/extension/live-state";
const SESSION_CLOSE_ENDPOINT = "https://zero-context-api.zerodata1.workers.dev/extension/session-close";
const BACKOFF_STEPS = [60000, 300000, 900000, 3600000]; // 1m, 5m, 15m, 60m

// Background service worker has no access to Store synchronously. Mirrors
// buildExtensionUrl from src/modules/upgrade-url.js using direct chrome.storage
// reads, since the service worker can't import from src/modules/. See Phase 30
// D-01..D-03 (instanceId in URL for cross-surface PostHog stitching).
async function buildDashboardUrl(path) {
  const normalized = path.startsWith("/") ? path : `/${path}`;
  const base = `https://get-zero.xyz${normalized}`;
  try {
    const data = await chrome.storage.local.get(EXT_KEY);
    const instanceId = data?.[EXT_KEY]?.instanceId;
    if (!instanceId) {
      console.warn("[background] instanceId missing — opening URL without ?instance=", base);
      return base;
    }
    const sep = base.includes("?") ? "&" : "?";
    return `${base}${sep}instance=${encodeURIComponent(instanceId)}`;
  } catch (e) {
    console.warn("[background] failed to read instanceId:", e?.message);
    return base;
  }
}

// Allow content scripts to read/write chrome.storage.session
// Must run at module scope (not inside a listener) so it applies before any message arrives
chrome.storage.session.setAccessLevel({
  accessLevel: chrome.storage.AccessLevel.TRUSTED_AND_UNTRUSTED_CONTEXTS
});

let cache = { price: null, feedCount: 0, ts: 0 };

// --- License key decryption (for dashboard hash-fragment auth) ---
const _LEGACY_PEPPER = "z3ro_5ecure_v1";
const _LEGACY_SALT = "zero_salt_2024";
const _ENC_VERSION = 3;
const _PEPPER_STORAGE_KEY = "zero_encryption_pepper";

async function _getOrCreatePepper() {
  try {
    const data = await chrome.storage.local.get([_PEPPER_STORAGE_KEY]);
    if (data[_PEPPER_STORAGE_KEY]) {
      return data[_PEPPER_STORAGE_KEY];
    }
    const pepper = crypto.getRandomValues(new Uint8Array(32));
    const pepperBase64 = btoa(String.fromCharCode(...pepper));
    await chrome.storage.local.set({ [_PEPPER_STORAGE_KEY]: pepperBase64 });
    console.log("[Background] Generated new per-user encryption pepper");
    return pepperBase64;
  } catch (e) {
    console.error("[Background] Failed to generate/retrieve pepper:", e);
    return _LEGACY_PEPPER;
  }
}

async function _deriveKey(salt, pepper = null) {
  const pepperToUse = pepper || _LEGACY_PEPPER;
  const km = await crypto.subtle.importKey("raw", new TextEncoder().encode(pepperToUse), "PBKDF2", false, ["deriveBits", "deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" }, km, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

async function decryptLicenseKey(cipher) {
  if (!cipher || typeof cipher !== "string") return null;
  // If it looks like a plaintext key (not base64 encrypted), return as-is
  if (cipher.startsWith("lk_") || cipher.startsWith("mem_")) return cipher;
  try {
    const binary = atob(cipher);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const version = bytes[0];
    let salt, iv, data, pepper;
    if (version === _ENC_VERSION) {
      salt = bytes.slice(1, 17); iv = bytes.slice(17, 29); data = bytes.slice(29);
      pepper = await _getOrCreatePepper();
    } else if (version === 2) {
      salt = bytes.slice(1, 17); iv = bytes.slice(17, 29); data = bytes.slice(29);
      pepper = _LEGACY_PEPPER;
    } else {
      salt = new TextEncoder().encode(_LEGACY_SALT); iv = bytes.slice(0, 12); data = bytes.slice(12);
      pepper = _LEGACY_PEPPER;
    }
    const key = await _deriveKey(salt, pepper);
    const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, data);
    return new TextDecoder().decode(decrypted);
  } catch {
    return null;
  }
}

/**
 * Shared license activation: stores key, verifies with server, applies entitlement.
 * Used by both internal (popup) and external (website) ACTIVATE_LICENSE handlers.
 */
async function activateLicenseKey(key) {
  // Observability (license-persistence incident): this path had NO logging, so a
  // failed activation left zero trace. Production-level logs (not debugLog) — a
  // paying-customer-critical path must be diagnosable from the SW console in the
  // field. Key masked (prefix+length) — never log a full key.
  const _mask = (k) => (typeof k === "string" ? `${k.slice(0, 6)}…(${k.length})` : String(k));
  console.log(`[License] activateLicenseKey called key=${_mask(key)}`);
  if (!key || typeof key !== "string" || key.trim().length < 4) {
    console.warn("[License] rejected: invalid_key (too short/empty)");
    return { ok: false, error: "invalid_key" };
  }
  try {
    const data = await chrome.storage.local.get([EXT_KEY]);
    const state = data[EXT_KEY] || {};
    state.settings = state.settings || {};
    state.settings.license = state.settings.license || {};
    if (!state.schemaVersion) state.schemaVersion = CURRENT_SCHEMA_VERSION;
    state.settings.license.key = key.trim();
    state.settings.license.status = "pending";
    await chrome.storage.local.set({ [EXT_KEY]: state });
    console.log(`[License] wrote pending key; verifying at ${VERIFY_ENDPOINT} instanceId=${state.settings.instanceId || "unknown"}`);

    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 10000);
    const instanceId = state.settings.instanceId || "unknown";
    const r = await fetch(VERIFY_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ licenseKey: key.trim(), instanceId }),
      signal: ctrl.signal,
    });
    clearTimeout(t);
    const result = await r.json();
    console.log(`[License] worker responded http=${r.status} ok=${result?.ok} membership.valid=${result?.membership?.valid} tier=${result?.tier} fromCache=${result?.fromCache} error=${result?.error || "none"}`);

    // Grant Elite when the worker says ok AND (membership is valid OR tier==='elite').
    // CRITICAL: do NOT gate on `result.tier` alone. The worker's CACHED verify
    // response (fromCache:true) OMITS the top-level `tier` field and carries only
    // `membership.valid`. Gating on result.tier therefore failed on every
    // cache-warm re-verify and ran the else branch below, which wiped the key —
    // so a paid user activated once, the badge flipped to Elite, then it reverted
    // to Free on refresh and could NEVER re-activate (the KV cache stays warm 24h).
    // This mirrors License.revalidate() in license.js, which correctly uses
    // membership.valid. See store.js derived-tier (Phase 50).
    const m = result.membership || {};
    const grantsElite = result.ok && (m.valid === true || result.tier === "elite");
    const hardInvalid = result.error === "invalid_key" || result.error === "invalid_product";
    console.log(`[License] branch: ${grantsElite ? "GRANT_ELITE" : hardInvalid ? "HARD_INVALID(clear key)" : "TRANSIENT(keep key, not valid)"}`);

    // Last-moment re-read + license-only patch. We re-read the freshest stored
    // state immediately before writing and mutate ONLY the license subtree (plus
    // elitePreview deactivation + server entitlement) — never a stale whole-state
    // snapshot. This way the activation write can't clobber a concurrent
    // content-script write (session tick, promo redeem) that landed during the
    // verify round-trip, mirroring Store.save()'s fact-preservation discipline
    // for the reverse (background → content) direction.
    const freshData = await chrome.storage.local.get([EXT_KEY]);
    const freshState = freshData[EXT_KEY] || state;
    freshState.settings = freshState.settings || {};
    freshState.settings.license = freshState.settings.license || {};
    if (!freshState.schemaVersion) freshState.schemaVersion = CURRENT_SCHEMA_VERSION;
    const lic = freshState.settings.license;
    if (grantsElite) {
      lic.valid = true;
      lic.status = m.status || "active";
      lic.plan = m.plan || lic.plan || null;
      lic.expiresAt = m.expiresAt ?? lic.expiresAt ?? null;
      lic.lastVerified = Date.now();
      if (freshState.settings.elitePreview) freshState.settings.elitePreview.active = false;
      // Hydrate server entitlement so capability gates that read
      // settings.entitlement.features / featureOverrides / remoteConfig work
      // immediately on THIS activation path — parity with License.revalidate().
      // Without this, a popup/website activation left these unset until the next
      // client-side revalidate (≤24h later), so remote kill-switches + behavioral
      // thresholds were ignored in the interim.
      if (m && typeof m === "object") {
        freshState.settings.entitlement = {
          features: m.features || {},
          featureOverrides: m.featureOverrides || {},
          remoteConfig: m.remoteConfig || {},
          subscriptionStatus: m.subscriptionStatus || m.status || null,
          trialRemaining: m.trialRemaining || 0,
          plan: m.plan || null,
          expiresAt: m.expiresAt || null,
          cachedAt: result.cachedAt || Date.now(),
        };
        if (m.featureOverrides && typeof m.featureOverrides === "object") {
          freshState.settings.featureOverrides = {
            ...(freshState.settings.featureOverrides || {}),
            ...m.featureOverrides,
          };
        }
        if (m.remoteConfig && typeof m.remoteConfig === "object") {
          freshState.settings.remoteConfig = {
            ...(freshState.settings.remoteConfig || {}),
            ...m.remoteConfig,
          };
        }
      }
    } else if (hardInvalid) {
      // Worker definitively rejected the key — clear it.
      lic.key = null;
      lic.valid = false;
      lic.status = "error";
    } else {
      // Ambiguous/transient (network, rate-limit, server error). KEEP the key so
      // a later revalidation can recover; just mark not-currently-valid.
      lic.valid = false;
      lic.status = "error";
    }
    await chrome.storage.local.set({ [EXT_KEY]: freshState });
    try {
      const verify = await chrome.storage.local.get([EXT_KEY]);
      const vl = verify?.[EXT_KEY]?.settings?.license || {};
      console.log(`[License] post-write storage: valid=${vl.valid} status=${vl.status} plan=${vl.plan} lastVerified=${vl.lastVerified} keyPresent=${!!vl.key}`);
    } catch (_) { /* verify-read best-effort */ }
    return result;
  } catch (e) {
    console.error("[License] activation threw:", e?.message || e);
    // Clean up stored key on network error to avoid dangling pending state
    try {
      const errData = await chrome.storage.local.get([EXT_KEY]);
      const errState = errData[EXT_KEY];
      if (errState?.settings?.license?.status === "pending") {
        errState.settings.license.key = null;
        errState.settings.license.status = "error";
        await chrome.storage.local.set({ [EXT_KEY]: errState });
      }
    } catch (_) { /* storage cleanup best-effort */ }
    return { ok: false, error: e.toString() };
  }
}

/**
 * Shared email subscription: calls Worker, stores email, applies bonus trades if server grants them.
 * Used by both internal (content script/popup) and external (website) SUBMIT_EMAIL handlers.
 */
async function submitEmailToWorker(email, source) {
  if (!email || typeof email !== "string") {
    return { ok: false, error: "missing_email" };
  }
  try {
    const data = await chrome.storage.local.get([EXT_KEY]);
    const instanceId = data?.[EXT_KEY]?.settings?.instanceId || null;

    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 10000);
    const r = await fetch("https://zero-context-api.zerodata1.workers.dev/email/subscribe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, source: source || "extension", instanceId }),
      signal: ctrl.signal,
    });
    clearTimeout(t);
    const responseData = await r.json();

    // Store email + apply server-granted bonus trades
    if (responseData.ok) {
      const storeData = await chrome.storage.local.get([EXT_KEY]);
      const st = storeData[EXT_KEY] || {};
      st.settings = st.settings || {};
      st.settings.email = email.trim();

      // Server-authoritative bonus trades — re-activate completed preview
      if (responseData.bonusTrades > 0 && st.settings?.elitePreview?.completedAt) {
        const ep = st.settings.elitePreview;
        ep.tradesLimit = (ep.tradesLimit || 5) + responseData.bonusTrades;
        ep.active = true;
        ep.completedAt = null;
        // D3 (Phase 50): tier derives from elitePreview.active=true → 'elite'.
        st.settings.tradingMode = 'paper-elite';  // NOT 'paper' — FeatureManager requires 'paper-elite'
      }

      await chrome.storage.local.set({ [EXT_KEY]: st });
    }

    return responseData;
  } catch (e) {
    return { ok: false, error: e.toString() };
  }
}

/**
 * Fetches JSON from a URL with a 4.5s timeout
 * @param {string} url - The URL to fetch from
 * @returns {Promise<object|null>} Parsed JSON or null on error
 */
async function fetchJson(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 4500);
  try {
    const r = await fetch(url, { cache: "no-store", signal: ctrl.signal });
    if (!r.ok) return null;
    return await r.json();
  } catch (e) {
    console.warn(`[Background] fetchJson error (${url}):`, e.message);
    return null;
  } finally {
    clearTimeout(t);
  }
}

/**
 * Fetches SOL/USD price from Coinbase API
 * @returns {Promise<number|null>} Price in USD or null on error
 */
async function getCoinbaseSolUsd() {
  const j = await fetchJson("https://api.coinbase.com/v2/prices/SOL-USD/spot");
  const v = Number(j?.data?.amount);
  return Number.isFinite(v) ? v : null;
}

/**
 * Fetches SOL/USD price from Kraken API
 * @returns {Promise<number|null>} Price in USD or null on error
 */
async function getKrakenSolUsd() {
  const j = await fetchJson("https://api.kraken.com/0/public/Ticker?pair=SOLUSD");
  const key = j?.result ? Object.keys(j.result)[0] : null;
  const v = Number(key ? j.result[key]?.c?.[0] : NaN);
  return Number.isFinite(v) ? v : null;
}

/**
 * Calculates the median of an array of numbers
 * @param {number[]} values - Array of numeric values
 * @returns {number|null} Median value or null if array is empty
 */
function median(values) {
  const a = values.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

/**
 * Parses a raw Solana transaction to detect SOL<->token swaps.
 * Uses pre/post balance changes — works with any DEX (Jupiter, Raydium, etc.)
 * @param {object} tx - Raw getTransaction response
 * @param {string} walletAddress - The wallet to track
 * @param {string} signature - Transaction signature
 * @returns {object|null} Swap data or null if not a swap
 */
function parseSwapFromTx(tx, walletAddress, signature) {
  const meta = tx.meta;
  if (!meta || meta.err) return null;

  const accountKeys = tx.transaction?.message?.accountKeys || [];

  // Find wallet's index in the account list
  let walletIndex = -1;
  for (let i = 0; i < accountKeys.length; i++) {
    const key = typeof accountKeys[i] === "string" ? accountKeys[i] : accountKeys[i]?.pubkey;
    if (key === walletAddress) {
      walletIndex = i;
      break;
    }
  }
  if (walletIndex === -1) return null;

  // SOL balance change (lamports → SOL)
  const preLamports = meta.preBalances?.[walletIndex] || 0;
  const postLamports = meta.postBalances?.[walletIndex] || 0;
  const fee = (meta.fee || 0) / 1e9;
  const solDelta = (postLamports - preLamports) / 1e9; // negative = spent, positive = received

  // Token balance changes for this wallet (exclude wrapped SOL)
  const WRAPPED_SOL = "So11111111111111111111111111111111111111112";
  const preTokens = {};
  const postTokens = {};

  for (const tb of meta.preTokenBalances || []) {
    if (tb.owner === walletAddress && tb.mint !== WRAPPED_SOL) {
      preTokens[tb.mint] = parseFloat(tb.uiTokenAmount?.uiAmountString || "0");
    }
  }
  for (const tb of meta.postTokenBalances || []) {
    if (tb.owner === walletAddress && tb.mint !== WRAPPED_SOL) {
      postTokens[tb.mint] = parseFloat(tb.uiTokenAmount?.uiAmountString || "0");
    }
  }

  // Find the token with the largest balance change
  const allMints = new Set([...Object.keys(preTokens), ...Object.keys(postTokens)]);
  let bestMint = null;
  let bestDelta = 0;

  for (const mint of allMints) {
    const delta = (postTokens[mint] || 0) - (preTokens[mint] || 0);
    if (Math.abs(delta) > Math.abs(bestDelta)) {
      bestMint = mint;
      bestDelta = delta;
    }
  }

  if (!bestMint || Math.abs(bestDelta) < 0.000001) return null;

  // BUY: SOL decreased (spent) + token increased (received)
  if (solDelta < -0.001 && bestDelta > 0) {
    const swapSolAmount = Math.abs(solDelta) - fee; // Remove fee
    if (swapSolAmount <= 0) return null;
    return {
      type: "SHADOW_TRADE_DETECTED",
      __paper: true,
      side: "BUY",
      mint: bestMint,
      solAmount: swapSolAmount,
      tokenAmount: bestDelta,
      priceUsd: 0,
      signature,
      source: "helius",
      ts: Date.now(),
    };
  }

  // SELL: SOL increased (received) + token decreased (spent)
  if (solDelta > 0.001 && bestDelta < 0) {
    const swapSolAmount = solDelta + fee; // Add fee back (fee was deducted from proceeds)
    if (swapSolAmount <= 0) return null;
    return {
      type: "SHADOW_TRADE_DETECTED",
      __paper: true,
      side: "SELL",
      mint: bestMint,
      solAmount: swapSolAmount,
      tokenAmount: Math.abs(bestDelta),
      priceUsd: 0,
      signature,
      source: "helius",
      ts: Date.now(),
    };
  }

  return null; // Not a SOL<->token swap
}

/**
 * Refreshes SOL/USD price by fetching from multiple sources and calculating median
 * @returns {Promise<object|null>} Cache object with price, feedCount, and timestamp
 */
async function refreshSolUsd() {
  const [cb, kr] = await Promise.all([getCoinbaseSolUsd(), getKrakenSolUsd()]);
  const feeds = [cb, kr].filter((x) => Number.isFinite(x));
  const m = median(feeds);
  if (!m) return null;

  cache = { price: m, feedCount: feeds.length, ts: Date.now() };
  return cache;
}

/**
 * Fetch remote config from Context API Worker.
 * Config is available to ALL users (free, trial, elite) for kill-switches and feature flags.
 * @returns {Promise<object|null>}
 */
async function fetchRemoteConfig() {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    
    const r = await fetch("https://zero-context-api.zerodata1.workers.dev/config", {
      method: "GET",
      headers: { "Content-Type": "application/json" },
      signal: ctrl.signal,
    });
    
    clearTimeout(t);
    
    if (!r.ok) {
      console.warn("[RemoteConfig] Fetch failed:", r.status);
      return null;
    }
    
    const data = await r.json();
    if (!data.ok || !data.config) {
      console.warn("[RemoteConfig] Invalid response:", data);
      return null;
    }
    
    const config = data.config;
    
    // Schema validation for security
    if (typeof config !== "object" || config === null) {
      console.warn("[RemoteConfig] Config is not an object");
      return null;
    }
    
    // Validate required fields
    if (typeof config._version !== "number" || config._version < 1) {
      console.warn("[RemoteConfig] Invalid or missing _version");
      return null;
    }
    
    if (typeof config._updatedAt !== "number" || config._updatedAt < 0) {
      console.warn("[RemoteConfig] Invalid or missing _updatedAt");
      return null;
    }
    
    // Validate featureOverrides structure
    if (config.featureOverrides && typeof config.featureOverrides !== "object") {
      console.warn("[RemoteConfig] Invalid featureOverrides structure");
      return null;
    }
    
    // Validate behavioral thresholds if present
    if (config.behavioralThresholds && typeof config.behavioralThresholds !== "object") {
      console.warn("[RemoteConfig] Invalid behavioralThresholds structure");
      return null;
    }
    
    console.log(`[RemoteConfig] Fetched v${config._version} updated at ${config._updatedAt}`);
    
    // Store in chrome.storage.local for content scripts
    await chrome.storage.local.set({ remote_config: config });
    
    return config;
  } catch (e) {
    console.error("[RemoteConfig] Fetch error:", e?.message || e);
    return null;
  }
}

chrome.alarms.create("sol_usd_refresh", { periodInMinutes: 5 });
chrome.alarms.create(UPLOAD_ALARM, { periodInMinutes: UPLOAD_INTERVAL_MIN });
chrome.alarms.create(LICENSE_ALARM, { periodInMinutes: LICENSE_CHECK_INTERVAL_MIN });
chrome.alarms.create("remote_config_refresh", { periodInMinutes: 30 }); // Refresh config every 30 min
chrome.alarms.create("zero_analytics_flush", { periodInMinutes: 1 }); // Drain persisted analytics queue every minute
chrome.alarms.create(LIVE_SYNC_ALARM, { periodInMinutes: LIVE_SYNC_INTERVAL_MIN }); // Push live session state every 30s
chrome.alarms.create(SESSION_CLOSE_ALARM, { periodInMinutes: 2 }); // Drain session-close queue every 2 min

chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === "sol_usd_refresh") refreshSolUsd();
  if (a.name === UPLOAD_ALARM) handleUploadAlarm();
  if (a.name === LICENSE_ALARM) handleLicenseRevalidation();
  if (a.name === "remote_config_refresh") fetchRemoteConfig();
  if (a.name === "zero_analytics_flush") handleAnalyticsFlushAlarm();
  if (a.name === LIVE_SYNC_ALARM) handleLiveSyncAlarm();
  if (a.name === SESSION_CLOSE_ALARM) drainSessionCloseQueue();
});

// Fetch remote config on extension start
// Version that introduced the dashboard rollout — used to gate re-preview on update
const DASHBOARD_ROLLOUT_VERSION = '3.2.0';

// Proper semver comparison (string < is broken for "3.10.0" < "3.2.0")
function isVersionOlderThan(v1, v2) {
  const p1 = (v1 || '0.0.0').split('.').map(Number);
  const p2 = (v2 || '0.0.0').split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((p1[i] || 0) < (p2[i] || 0)) return true;
    if ((p1[i] || 0) > (p2[i] || 0)) return false;
  }
  return false;
}

chrome.runtime.onInstalled.addListener(async (details) => {
  console.log("[Background] Extension installed/updated - fetching remote config");
  fetchRemoteConfig();

  if (details.reason === "install" || details.reason === "update") {
    try {
      const data = await chrome.storage.local.get([EXT_KEY]);
      const state = data[EXT_KEY] || {};
      state.settings = state.settings || {};
      // CRITICAL: stamp current schema version so Store.init() doesn't run
      // migrateV1toV2 on the install handler's writes. migrateV1toV2 expects
      // flat top-level keys (oldState.enabled, oldState.cashSol etc.) and
      // silently drops everything else — including the install handler's
      // elitePreview.active=true. This was the v3.3.1 funnel regression.
      // Keep this aligned with DEFAULTS.schemaVersion in store.js (currently 14).
      if (!state.schemaVersion) state.schemaVersion = CURRENT_SCHEMA_VERSION;

      // CRITICAL (Phase 42 fix): ensure settings.instanceId is generated on
      // first install. Every server-bound code path (Trial.redeem, license
      // verification, analytics distinct_id, referral attribution, bounty
      // stats, quest progress) reads from Store.state.settings.instanceId.
      // Before Phase 42 there was NO production code site that wrote to it
      // — only test files. Fresh installs would silently fail every
      // server call that needed an instanceId. Phase 42's auto-redeem
      // surfaced this loudly (`[Trial] No instanceId available`).
      // Format: `inst_${timestamp}_${uuid8}` per the project conventions "Trial System".
      if (!state.settings.instanceId) {
        const uuid8 = genUUID().slice(0, 8);
        state.settings.instanceId = `inst_${Date.now()}_${uuid8}`;
        console.log(`[Background] Generated instanceId: ${state.settings.instanceId}`);
      }

      // Phase 49 (Stage 4 #1): stamp settings.installedAt for cohort math + the
      // boot-time onboarding auto-start gate (fresh-install detection).
      // Stamp on install OR backfill on update if missing (one-time).
      if (!state.settings.installedAt) {
        state.settings.installedAt = Date.now();
        console.log(`[Background] Stamped installedAt: ${state.settings.installedAt} (reason=${details.reason})`);
      }

      const hasLicense = !!state.settings.license?.key;
      const hadTrial = !!state.settings.trial?.activated;
      const hadPreview = !!state.settings.elitePreview?.completedAt || !!state.settings.elitePreview?.active;
      const neverElite = !hasLicense && !hadTrial && !hadPreview;

      if (details.reason === "install" && neverElite) {
        // Fresh install: activate preview + open welcome.
        // D3 (Phase 50): tier derives from elitePreview.active=true → 'elite'.
        state.settings.tradingMode = 'paper-elite';
        state.settings.elitePreview = {
          active: true,
          tradesUsed: 0,
          tradesLimit: 10,
          activatedAt: Date.now(),
          completedAt: null,
          calloutShown: false,
          milestonesEarned: [],
          phase: 'paper',
          phaseStartedAt: Date.now(),
        };
        await chrome.storage.local.set({ [EXT_KEY]: state });
        console.log(`[Background] Elite preview activated on install (10 trades, phase=paper)`);
        chrome.tabs.create({ url: chrome.runtime.getURL('src/welcome/welcome.html') });

      } else if (details.reason === "update" && !hasLicense && !hadTrial) {
        // Update: re-grant preview for free users who haven't seen the dashboard rollout
        const prevVersion = details.previousVersion || '0.0.0';
        const alreadySeenRollout = state.settings._dashboardRolloutSeen;

        if (!alreadySeenRollout && isVersionOlderThan(prevVersion, DASHBOARD_ROLLOUT_VERSION)) {
          // Re-grant Elite preview for dashboard introduction (10 trades).
          // D3 (Phase 50): tier derives from elitePreview.active=true → 'elite'.
          state.settings.tradingMode = 'paper-elite';
          state.settings.elitePreview = {
            active: true,
            tradesUsed: 0,
            tradesLimit: 10,
            activatedAt: Date.now(),
            completedAt: null,
            calloutShown: false,
            milestonesEarned: [],
            phase: 'paper',
            phaseStartedAt: Date.now(),
          };
          state.settings._dashboardRolloutSeen = true;
          state.settings.dashboardVisited = false; // Reset so NEW badge shows
          state.settings.dashboardPromptShown = false;
          await chrome.storage.local.set({ [EXT_KEY]: state });
          console.log(`[Background] Dashboard rollout: Elite preview re-granted for ${prevVersion} → ${DASHBOARD_ROLLOUT_VERSION}`);

          // Open dashboard directly (they already know how to trade)
          // Dashboard detects preview context via #ext_ctx hash fragment
          let url = await buildDashboardUrl("/dashboard");
          try {
            const ctx = {
              instanceId: state.settings.instanceId,
              tier: 'elite',
              mode: 'paper-elite',
              previewActive: true,
              rollout: 'dashboard',
            };
            url += `#ext_ctx=${btoa(unescape(encodeURIComponent(JSON.stringify(ctx))))}`;
          } catch (_) {}
          chrome.tabs.create({ url, active: true });
        }
      }
    } catch (e) {
      console.warn("[Background] Failed to activate elite preview:", e);
    }
  }
});

chrome.runtime.onStartup.addListener(() => {
  console.log("[Background] Browser startup - fetching remote config");
  fetchRemoteConfig();
  drainSessionCloseQueue();
});

// Alarm-driven analytics flush — drains the persisted queue independently of any content script.
// Fires every minute so events enqueued before SW termination are delivered after SW wakes.
async function handleAnalyticsFlushAlarm() {
  try {
    const stored = await chrome.storage.local.get("zero_analytics");
    const queue = stored?.zero_analytics?.queue;
    const distinctId = stored?.zero_analytics?.distinctId || "";
    if (!queue || !Array.isArray(queue) || queue.length === 0) return;

    // Check retention milestones on each alarm cycle (cheap — only writes when a milestone is newly crossed)
    if (queue.some(e => e.event === 'session_started')) {
      checkRetentionMilestones().catch(() => {});
    }

    const batch = queue.slice(0, 100);
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 5000);
    let res;
    try {
      res = await fetch("https://zero-context-api.zerodata1.workers.dev/analytics/ingest", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Zero-Client-Id": distinctId,
          "X-Zero-Version": chrome.runtime.getManifest()?.version || "",
        },
        body: JSON.stringify({ events: batch }),
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(t);
    }

    if (res && res.ok) {
      await chrome.storage.local.set({
        zero_analytics: {
          ...stored.zero_analytics,
          queue: queue.slice(batch.length),
          savedAt: Date.now(),
        },
      });
      console.log('[ZERO Analytics] Alarm drained', batch.length, 'events');
    } else {
      const status = res ? `HTTP ${res.status}` : "fetch failed";
      console.log('[ZERO Analytics] Alarm flush failed, queue preserved:', status);
    }
  } catch (e) {
    console.log('[ZERO Analytics] Alarm flush failed, queue preserved:', e.toString());
  }
}

// Retention event tracking — fires day_1_return, day_7_return, day_30_return exactly once
// per user, on the first session_started after each milestone has elapsed since install.
// Called by the SESSION_STARTED message handler in the content script message path.
async function checkRetentionMilestones() {
  try {
    const data = await chrome.storage.local.get(EXT_KEY);
    const state = data[EXT_KEY] || {};
    const s = state.settings || {};

    const firstBootAt = s._firstBootAt;
    if (!firstBootAt) return; // No boot time recorded yet

    const now = Date.now();
    const daysSinceBoot = (now - firstBootAt) / (1000 * 60 * 60 * 24);
    const sessionHistory = state.sessionHistory || [];
    const shadowHistory = state.shadowSessionHistory || [];
    const totalSessions = sessionHistory.length + shadowHistory.length;
    const totalTrades = (state.trades || []).length + (state.shadowTrades || []).length;

    const milestones = [
      { days: 1, flag: '_retentionD1Sent', event: 'day_1_return', props: { sessions_count: totalSessions } },
      { days: 7, flag: '_retentionD7Sent', event: 'day_7_return', props: { sessions_count: totalSessions, total_trades: totalTrades } },
      { days: 30, flag: '_retentionD30Sent', event: 'day_30_return', props: { sessions_count: totalSessions, total_trades: totalTrades, plan: s.tier || 'free' } },
    ];

    let dirty = false;
    const retentionEvents = [];

    for (const m of milestones) {
      if (!s[m.flag] && daysSinceBoot >= m.days) {
        retentionEvents.push({
          type: 'track',
          event: m.event,
          distinct_id: s.instanceId || s.clientId || 'unknown',
          timestamp: new Date().toISOString(),
          properties: { ...m.props, $lib: 'zero-extension', $lib_version: chrome.runtime.getManifest()?.version || 'unknown' },
        });
        s[m.flag] = true;
        dirty = true;
        console.log(`[ZERO Analytics] Retention milestone: ${m.event} (day ${m.days})`);
      }
    }

    if (dirty) {
      state.settings = s;
      await chrome.storage.local.set({ [EXT_KEY]: state });

      // Enqueue retention events into the analytics queue for the next flush
      const stored = await chrome.storage.local.get("zero_analytics");
      const existing = stored?.zero_analytics?.queue || [];
      await chrome.storage.local.set({
        zero_analytics: {
          ...stored.zero_analytics,
          queue: [...existing, ...retentionEvents],
          savedAt: Date.now(),
        },
      });
    }
  } catch (e) {
    console.warn('[ZERO Analytics] checkRetentionMilestones failed:', e?.message);
  }
}

// Drain session-close queue — POSTs each queued payload to /extension/session-close.
// Called on boot, on 2-min alarm, and on SESSION_CLOSE_DRAIN message from content script.
// Payloads that receive a non-200 response remain in the queue for silent retry.
async function drainSessionCloseQueue() {
  try {
    const storage = await chrome.storage.local.get(EXT_KEY);
    const state = storage[EXT_KEY] || {};
    const queue = Array.isArray(state.sessionCloseQueue) ? state.sessionCloseQueue : [];
    if (queue.length === 0) return;

    console.log(`[session-close-drain] ${queue.length} queued payload(s)`);
    const remaining = [];
    for (const payload of queue) {
      try {
        const res = await fetch(SESSION_CLOSE_ENDPOINT, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (res.ok) {
          console.log(`[session-close-drain] uploaded ${payload.sessionId}`);
        } else {
          console.warn(`[session-close-drain] retry ${payload.sessionId}: HTTP ${res.status}`);
          remaining.push(payload);
        }
      } catch (err) {
        console.warn(`[session-close-drain] retry ${payload.sessionId}: ${err.message}`);
        remaining.push(payload);
      }
    }

    // Persist the reduced queue (only failed payloads remain)
    if (remaining.length !== queue.length) {
      state.sessionCloseQueue = remaining;
      await chrome.storage.local.set({ [EXT_KEY]: state });
    }
  } catch (err) {
    console.error('[session-close-drain] fatal error:', err);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    if (msg?.type === "GET_SOL_USD") {
      const force = !!msg.force;
      const stale = !cache.price || Date.now() - cache.ts > CACHE_MS;
      if (force || stale) await refreshSolUsd();

      sendResponse({
        ok: !!cache.price,
        data: cache.price ? { price: cache.price, feedCount: cache.feedCount, ts: cache.ts } : null,
      });
      return;
    }

    // Remote config fetch (available to ALL users)
    if (msg?.type === "GET_REMOTE_CONFIG") {
      const force = !!msg.force;
      
      // Try to read from storage first (unless force refresh)
      if (!force) {
        const stored = await chrome.storage.local.get("remote_config");
        if (stored?.remote_config) {
          sendResponse({ ok: true, config: stored.remote_config });
          return;
        }
      }
      
      // Fetch fresh config
      const config = await fetchRemoteConfig();
      sendResponse({ ok: !!config, config });
      return;
    }

    // Session-close drain triggered immediately by content script (best-effort)
    if (msg?.type === "SESSION_CLOSE_DRAIN") {
      drainSessionCloseQueue();
      sendResponse({ ok: true });
      return;
    }

    // Content script can trigger an upload attempt
    if (msg?.type === "ZERO_TRIGGER_UPLOAD") {
      const result = await handleUploadAlarm();
      sendResponse({ ok: true, result });
      return;
    }

    // License activation — stores key and verifies in one step (used by popup + website)
    if (msg?.type === "ACTIVATE_LICENSE") {
      const result = await activateLicenseKey(msg.key);
      sendResponse(result);
      return;
    }

    // License verification via Context API Worker
    if (msg?.type === "VERIFY_LICENSE") {
      const { licenseKey, instanceId } = msg;
      if (!licenseKey) {
        sendResponse({ ok: false, error: "no_key" });
        return;
      }
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 10000);
        const r = await fetch(VERIFY_ENDPOINT, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ licenseKey, instanceId }),
          signal: ctrl.signal,
        });
        clearTimeout(t);
        const data = await r.json();
        sendResponse(data);
      } catch (e) {
        sendResponse({ ok: false, error: e.toString() });
      }
      return;
    }

    // Promo code redemption for Elite trial
    if (msg?.type === "REDEEM_PROMO") {
      const { code, instanceId } = msg;
      if (!code || !instanceId) {
        sendResponse({ ok: false, error: "missing_params" });
        return;
      }
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 10000);
        const r = await fetch("https://zero-context-api.zerodata1.workers.dev/promo/redeem", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code, instanceId }),
          signal: ctrl.signal,
        });
        clearTimeout(t);
        const data = await r.json();
        sendResponse(data);
      } catch (e) {
        sendResponse({ ok: false, error: e.toString() });
      }
      return;
    }

    // Trial session recording
    if (msg?.type === "TRIAL_SESSION") {
      const { instanceId } = msg;
      if (!instanceId) {
        sendResponse({ ok: false, error: "missing_instance_id" });
        return;
      }
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 10000);
        const r = await fetch("https://zero-context-api.zerodata1.workers.dev/trial/session", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ instanceId }),
          signal: ctrl.signal,
        });
        clearTimeout(t);
        const data = await r.json();
        sendResponse(data);
      } catch (e) {
        sendResponse({ ok: false, error: e.toString() });
      }
      return;
    }

    // Generic Proxy Fetch (Avoids CORS on Content Scripts)
    if (msg?.type === "PROXY_FETCH") {
      const { url, options, method, headers, body } = msg;

      // Security: Safelist allowed domains to prevent abuse
      const ALLOWED_DOMAINS = [
        "api.coingecko.com",
        "api.dexscreener.com",
        "api.coinbase.com",
        "api.kraken.com",
        "api.jup.ag",
        "lite-api.jup.ag",
        "mainnet.helius-rpc.com",
        "api.helius.xyz",
        "api.get-zero.xyz",
        "pilot.get-zero.xyz",
        "api.rugcheck.xyz",
      ];

      try {
        const hostname = new URL(url).hostname;
        if (!ALLOWED_DOMAINS.includes(hostname)) {
          console.warn(`[Proxy] Blocked domain: ${hostname}`);
          sendResponse({ ok: false, error: "Domain not allowed" });
          return;
        }

        // Backward-compatible with existing { options } callers while supporting
        // direct method/headers/body payloads for new sync flows.
        const requestInit = options || {
          method: method || "GET",
          headers: headers || {},
          body,
        };

        const r = await fetch(url, requestInit);
        if (!r.ok) {
          sendResponse({ ok: false, status: r.status, statusText: r.statusText });
          return;
        }

        const contentType = r.headers.get("content-type");
        const data =
          contentType && contentType.includes("application/json") ? await r.json() : await r.text();

        sendResponse({ ok: true, data });
      } catch (e) {
        sendResponse({ ok: false, error: e.toString() });
      }
      return;
    }

    // Poll wallet for new swap transactions via Context API Worker → Helius RPC
    if (msg?.type === "POLL_WALLET_SWAPS") {
      const { walletAddress, lastSignature } = msg;
      if (!walletAddress) {
        sendResponse({ ok: false, error: "No wallet address" });
        return;
      }

      try {
        const params = new URLSearchParams({ address: walletAddress });
        if (lastSignature) params.set("after", lastSignature);

        const workerUrl = `https://zero-context-api.zerodata1.workers.dev/wallet/poll?${params}`;
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 15000);

        const resp = await fetch(workerUrl, {
          signal: ctrl.signal,
          headers: { "Content-Type": "application/json" },
        });
        clearTimeout(t);

        const data = await resp.json();

        if (!data.ok) {
          console.warn("[BG] POLL_WALLET_SWAPS worker error:", data.error);
          sendResponse({ ok: false, error: data.error });
          return;
        }

        // Enrich swap data with message metadata for content script
        const swaps = (data.swaps || []).map((s) => ({
          type: "SHADOW_TRADE_DETECTED",
          __paper: true,
          ...s,
          priceUsd: s.priceUsd || 0,
          source: "helius",
          ts: Date.now(),
        }));

        sendResponse({ ok: true, swaps, lastSignature: data.lastSignature });
      } catch (e) {
        console.error("[BG] POLL_WALLET_SWAPS failed:", e);
        sendResponse({ ok: false, error: e.toString() });
      }
      return;
    }

    // Fetch SPL token balance for (wallet, mint). Used by Shadow Mode position
    // reconciliation to detect missed SELLs (small sells that fell under the
    // worker's parse-swap SOL threshold, or versioned-tx with lookup tables).
    if (msg?.type === "FETCH_TOKEN_BALANCE") {
      const { walletAddress, mint } = msg;
      if (!walletAddress || !mint) {
        sendResponse({ ok: false, error: "missing walletAddress or mint" });
        return;
      }

      try {
        const params = new URLSearchParams({ wallet: walletAddress, mint });
        const workerUrl = `https://zero-context-api.zerodata1.workers.dev/wallet/token-balance?${params}`;
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 10000);

        const resp = await fetch(workerUrl, { signal: ctrl.signal });
        clearTimeout(t);
        const data = await resp.json();

        if (!data.ok) {
          sendResponse({ ok: false, error: data.error });
        } else {
          sendResponse({ ok: true, balance: data.balance || 0 });
        }
      } catch (e) {
        console.error("[BG] FETCH_TOKEN_BALANCE failed:", e);
        sendResponse({ ok: false, error: e.toString() });
      }
      return;
    }

    // Parse a single transaction for swap details (RPC intercept path)
    if (msg?.type === "PARSE_TRANSACTION") {
      const { signature } = msg;
      if (!signature) {
        sendResponse({ ok: false, error: "No signature" });
        return;
      }

      try {
        const workerUrl = `https://zero-context-api.zerodata1.workers.dev/wallet/parse-tx?sig=${encodeURIComponent(signature)}`;
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 15000);

        const resp = await fetch(workerUrl, {
          signal: ctrl.signal,
          headers: { "Content-Type": "application/json" },
        });
        clearTimeout(t);

        const data = await resp.json();
        sendResponse(data);
      } catch (e) {
        console.error("[BG] PARSE_TRANSACTION failed:", e);
        sendResponse({ ok: false, error: e.toString() });
      }
      return;
    }

    // Wallet Balance (Shadow Mode auto-detect)
    if (msg?.type === "GET_WALLET_BALANCE") {
      try {
        // Prefer address from message, then fallback to stored state
        let walletAddress = msg.walletAddress;
        if (!walletAddress) {
          const storeData = await chrome.storage.local.get("sol_paper_trader_v1");
          const state = storeData?.sol_paper_trader_v1;
          walletAddress = state?.shadow?.walletAddress;
        }

        if (!walletAddress) {
          sendResponse({ ok: false, error: "No wallet address" });
          return;
        }

        // Helius RPC getBalance
        const rpcUrl = "https://mainnet.helius-rpc.com/?api-key=public";
        const r = await fetch(rpcUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "getBalance",
            params: [walletAddress],
          }),
        });

        const data = await r.json();
        const lamports = data?.result?.value || 0;
        const balance = lamports / 1e9; // lamports to SOL

        sendResponse({ ok: true, balance });
      } catch (e) {
        console.error("[BG] GET_WALLET_BALANCE failed:", e);
        sendResponse({ ok: false, error: e.toString() });
      }
      return;
    }

    // Wallet History Check (real-trader detection for onboarding routing)
    if (msg?.type === "CHECK_WALLET_HISTORY") {
      const { walletAddress } = msg;
      console.log(`[BG] CHECK_WALLET_HISTORY: addr=${walletAddress?.slice(0, 8) || 'none'}`);

      if (!walletAddress || typeof walletAddress !== "string") {
        sendResponse({ ok: false, error: "No wallet address" });
        return true;
      }

      (async () => {
        let sigs = null;
        let source = "helius";

        // Tier 1: Helius primary
        try {
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 8000);
          const r = await fetch("https://mainnet.helius-rpc.com/?api-key=public", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "getSignaturesForAddress",
              params: [walletAddress, { limit: 100 }]
            }),
            signal: ctrl.signal
          });
          clearTimeout(t);

          if (r.ok) {
            const data = await r.json();
            if (Array.isArray(data?.result)) {
              sigs = data.result;
            }
          }
        } catch (e) {
          // Fall through to Tier 2
          console.log(`[BG] CHECK_WALLET_HISTORY Helius failed (${e?.message}), trying RPC router fallback`);
        }

        // Tier 2: RPC router fallback (only if Tier 1 failed or returned no usable result)
        if (!sigs) {
          try {
            const ctrl2 = new AbortController();
            const t2 = setTimeout(() => ctrl2.abort(), 10000);
            const r2 = await fetch(`https://zero-context-api.zerodata1.workers.dev/wallet/poll?address=${encodeURIComponent(walletAddress)}`, {
              signal: ctrl2.signal
            });
            clearTimeout(t2);

            if (r2.ok) {
              const data2 = await r2.json();
              if (data2?.ok && Array.isArray(data2?.swaps)) {
                sigs = data2.swaps;
                source = "rpc-fallback";
              }
            }
          } catch (e2) {
            console.log(`[BG] CHECK_WALLET_HISTORY RPC router also failed: ${e2?.message}`);
            sendResponse({ ok: false, error: `Both Helius and RPC router failed: ${e2?.message}` });
            return;
          }

          if (!sigs) {
            sendResponse({ ok: false, error: "Both Helius and RPC router returned no usable data" });
            return;
          }
        }

        // Process results
        // Filter out failed transactions (Helius has .err field; rpc-fallback swaps are pre-filtered)
        const filtered = sigs.filter(item => item.err === null || item.err === undefined);
        const lifetimeSwaps = filtered.length;
        const nowSec = Date.now() / 1000;
        const recentSwaps = filtered.filter(t =>
          t.blockTime && (nowSec - t.blockTime) < (90 * 86400)
        ).length;

        // Real trader: 5+ lifetime swaps OR 1+ swap in last 90 days
        const isRealTrader = lifetimeSwaps >= 5 || recentSwaps >= 1;

        console.log(`[BG] CHECK_WALLET_HISTORY result: isRealTrader=${isRealTrader}, lifetimeSwaps=${lifetimeSwaps}, recentSwaps=${recentSwaps}, source=${source}`);
        sendResponse({ ok: true, isRealTrader, lifetimeSwaps, recentSwaps, source });
      })();

      return true; // Async handler
    }

    // Analytics event flush (proxied to Worker)
    if (msg?.type === "ANALYTICS_FLUSH") {
      const { events } = msg;
      if (!events || !Array.isArray(events) || events.length === 0) {
        sendResponse({ ok: false, error: "no_events" });
        return;
      }

      // Check retention milestones whenever a session_started event is flushed
      if (events.some(e => e.event === 'session_started')) {
        checkRetentionMilestones().catch(() => {});
      }

      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 5000);
        const r = await fetch("https://zero-context-api.zerodata1.workers.dev/analytics/ingest", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Zero-Client-Id": events[0]?.distinct_id || "",
            "X-Zero-Version": chrome.runtime.getManifest?.()?.version || "",
          },
          body: JSON.stringify({ events }),
          signal: ctrl.signal,
        });
        clearTimeout(t);
        if (r.ok) {
          sendResponse({ ok: true });
        } else {
          const error = `HTTP ${r.status}`;
          console.log('[ZERO Analytics] ANALYTICS_FLUSH failed, client will re-queue:', error);
          sendResponse({ ok: false, error });
        }
      } catch (e) {
        console.log('[ZERO Analytics] ANALYTICS_FLUSH failed, client will re-queue:', e.toString());
        sendResponse({ ok: false, error: e.toString() });
      }
      return;
    }

    // Behavioral analytics flush (SESSION_SUMMARY, COACHING_INTERACTION, etc. → D1)
    if (msg?.type === "BEHAVIORAL_FLUSH") {
      const { events } = msg;
      if (!events || !Array.isArray(events) || events.length === 0) {
        sendResponse({ ok: false, error: "no_events" });
        return;
      }
      try {
        const clientId = events[0]?.clientId || "";
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 10000);
        const r = await fetch("https://zero-context-api.zerodata1.workers.dev/analytics/behavioral", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Zero-Client-Id": clientId,
          },
          body: JSON.stringify({ events }),
          signal: ctrl.signal,
        });
        clearTimeout(t);
        sendResponse(r.ok ? { ok: true } : { ok: false, error: `HTTP ${r.status}` });
      } catch (e) {
        sendResponse({ ok: false, error: e.toString() });
      }
      return;
    }

    // Email capture (growth engine)
    if (msg?.type === "SUBMIT_EMAIL") {
      const result = await submitEmailToWorker(msg.email, msg.source);
      sendResponse(result);
      return;
    }

    // Quest progress
    if (msg?.type === "GET_QUEST_PROGRESS") {
      try {
        const { instanceId } = msg;
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 10000);
        const r = await fetch(`https://zero-context-api.zerodata1.workers.dev/quests/progress?instanceId=${encodeURIComponent(instanceId)}`, {
          signal: ctrl.signal,
        });
        clearTimeout(t);
        const responseData = await r.json();
        sendResponse(responseData);
      } catch (e) {
        sendResponse({ ok: false, error: e.toString() });
      }
      return;
    }

    // Quest completion
    if (msg?.type === "COMPLETE_QUEST") {
      try {
        const { instanceId, questId } = msg;
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 10000);
        const r = await fetch("https://zero-context-api.zerodata1.workers.dev/quests/complete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ instanceId, questId }),
          signal: ctrl.signal,
        });
        clearTimeout(t);
        const responseData = await r.json();
        sendResponse(responseData);
      } catch (e) {
        sendResponse({ ok: false, error: e.toString() });
      }
      return;
    }

    // Trade card creation
    if (msg?.type === "CREATE_CARD") {
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 10000);
        const r = await fetch("https://zero-context-api.zerodata1.workers.dev/card/create", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(msg.payload),
          signal: ctrl.signal,
        });
        clearTimeout(t);
        const responseData = await r.json();
        sendResponse(responseData);
      } catch (e) {
        sendResponse({ ok: false, error: e.toString() });
      }
      return;
    }

    sendResponse({ ok: false });
  })();
  return true;
});

// Open the web analytics dashboard
// Dashboard with seamless hash-fragment auth + smart tab reuse
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  // Safe: chrome.runtime.sendMessage is restricted to extension contexts (content scripts, popup).
  // Web pages cannot call this — they use onMessageExternal which has origin validation.
  if (msg?.type === "OPEN_WEB_DASHBOARD") {
    (async () => {
      let url = await buildDashboardUrl("/dashboard");
      try {
        const data = await chrome.storage.local.get([EXT_KEY]);
        const state = data?.[EXT_KEY];
        const rawKey = state?.settings?.license?.key;
        const key = rawKey ? await decryptLicenseKey(rawKey) : null;

        const instanceId = state?.settings?.instanceId || "";
        if (key && typeof key === "string" && key.length > 4) {
          // Elite user: exchange license key for a short-lived dashboard JWT via worker.
          // The JWT is the auth source of truth — worker verifies Elite status server-side.
          try {
            const tokenRes = await fetch("https://zero-context-api.zerodata1.workers.dev/dashboard/token", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ licenseKey: key, instanceId }),
            });
            const tokenData = tokenRes.ok ? await tokenRes.json() : null;
            if (tokenData?.ok && tokenData?.token) {
              url += `#ext_auth=${encodeURIComponent(tokenData.token)}|${encodeURIComponent(instanceId)}`;
            } else {
              // Worker rejected — license may have expired; fall back to ctx blob (free view)
              console.warn("[Background] Dashboard token rejected:", tokenData?.error);
              const ctx = { instanceId, tier: tokenData?.tier || "free", mode: state?.settings?.tradingMode || "paper", previewActive: false };
              url += `#ext_ctx=${btoa(unescape(encodeURIComponent(JSON.stringify(ctx))))}`;
            }
          } catch (e) {
            // Network error — pass raw key as fallback so dashboard can still open
            console.warn("[Background] Dashboard token fetch failed:", e);
            url += `#ext_auth=${encodeURIComponent(key)}|${encodeURIComponent(instanceId)}`;
          }
        } else {
          // Free/Preview user: pass context blob
          const ctx = {
            instanceId,
            tier: deriveTierLabel(state?.settings),
            mode: state?.settings?.tradingMode || "paper",
            previewActive: !!state?.settings?.elitePreview?.active,
          };
          url += `#ext_ctx=${btoa(unescape(encodeURIComponent(JSON.stringify(ctx))))}`;
        }
      } catch (e) {
        console.warn("[Background] Dashboard auth URL build failed:", e);
      }

      // Smart tab reuse — focus existing dashboard tab if open
      try {
        const tabs = await chrome.tabs.query({ url: "https://get-zero.xyz/dashboard*" });
        if (tabs.length > 0) {
          await chrome.tabs.update(tabs[0].id, { active: true, url });
          await chrome.windows.update(tabs[0].windowId, { focused: true });
        } else {
          await chrome.tabs.create({ url, active: true });
        }
      } catch (e) {
        // Fallback: just open a new tab
        chrome.tabs.create({ url, active: true });
      }
      sendResponse({ ok: true });
    })();
    return true; // Keep channel open for async
  }

  // Phase 37-04: open get-zero.xyz/pricing in a new tab when CheckoutModal
  // is invoked from a context without direct chrome.tabs access.
  if (msg?.type === "OPEN_PRICING" && typeof msg.url === "string") {
    chrome.tabs.create({ url: msg.url, active: true });
    sendResponse({ ok: true });
    return true;
  }

  // Clear toolbar badge when the popup or welcome tab opens — user has seen
  // the urgency signal. Re-runs checkAndSetBadge on the next LIVE_SYNC_ALARM
  // tick (~30s) if conditions still hold (e.g. they closed the popup without
  // acting). Idempotent: setBadgeText('') is safe regardless of current state.
  if (msg?.type === "EXTENSION_OPENED") {
    try {
      chrome.action.setBadgeText({ text: "" });
    } catch (e) {
      console.warn("[Background] EXTENSION_OPENED badge clear failed:", e?.message || e);
    }
    sendResponse({ ok: true });
    return true;
  }
});

chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
  const allowedOrigins = [
    "https://get-zero.xyz",
    "https://www.get-zero.xyz",
  ];

  if (!allowedOrigins.includes(sender?.origin)) {
    sendResponse({ error: "unauthorized_origin" });
    return false;
  }

  // PING handler removed 2026-05-05 — it was added in 38-03 to support the
  // X-Extension-Installed bypass on the public scanner, but that bypass
  // contradicted REQUIREMENTS.md (FREE-01..05 only specifies Free 10/day +
  // Elite unlimited; no separate extension-installed tier). Both the worker
  // and the website were reverted; this handler is dead code so remove it.
  // The externally_connectable manifest entry is kept because the activate
  // and payment-success pages already use it for GET_DASHBOARD_AUTH.

  if (message?.type === "GET_DASHBOARD_AUTH") {
    (async () => {
      try {
        const result = await chrome.storage.local.get([EXT_KEY]);
        const state = result?.[EXT_KEY];
        const rawKey = state?.settings?.license?.key || null;
        const licenseKey = rawKey ? await decryptLicenseKey(rawKey) : null;
        const instanceId = state?.settings?.instanceId || null;

        if (typeof licenseKey === "string" && licenseKey.length > 4) {
          sendResponse({ licenseKey, instanceId });
        } else {
          sendResponse({ error: "no_license_key" });
        }
      } catch {
        sendResponse({ error: "no_license_key" });
      }
    })();
    return true;
  }

  if (message?.type === "GET_PAPER_TRADES") {
    chrome.storage.local.get([EXT_KEY], (result) => {
      const state = result?.[EXT_KEY];
      const tradesMap = state?.trades || {};
      // Convert object map to array, filter paper-only, map to dashboard format
      const trades = Object.values(tradesMap)
        .filter((t) => t.mode === "paper" || t.mode === undefined)
        .map((t) => ({
          id: t.id || t.txSig || crypto.randomUUID(),
          mint: t.mint || "",
          symbol: t.symbol || null,
          side: (t.side || "BUY").toUpperCase(),
          amount_sol: t.solAmount ?? t.amount ?? null,
          realized_pnl_sol: t.realizedPnlSol ?? t.pnl ?? null,
          hold_time_ms: t.holdTimeMs ?? t.holdTime ?? null,
          trust_score: t.trustScore ?? null,
          ts: t.timestamp || t.ts || Date.now(),
        }))
        .sort((a, b) => b.ts - a.ts)
        .slice(0, 100);
      sendResponse({ trades });
    });

    return true;
  }

  // Email subscription from website (calls Worker, applies bonus — server-authoritative)
  if (message?.type === "SUBMIT_EMAIL") {
    submitEmailToWorker(message.email, message.source).then(sendResponse);
    return true;
  }

  // License activation from website (post-purchase auto-activate)
  if (message?.type === "ACTIVATE_LICENSE") {
    activateLicenseKey(message.key).then(sendResponse);
    return true; // Keep channel open for async
  }

  // Email sync from website (welcome page email capture)
  if (message?.type === "SET_EMAIL") {
    const { email } = message;
    const trimmedEmail = typeof email === "string" ? email.trim() : "";
    if (trimmedEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      (async () => {
        try {
          const data = await chrome.storage.local.get([EXT_KEY]);
          const state = data[EXT_KEY] || {};
          state.settings = state.settings || {};
          state.settings.email = trimmedEmail;
          await chrome.storage.local.set({ [EXT_KEY]: state });
          sendResponse({ ok: true });
        } catch (e) {
          sendResponse({ ok: false, error: e.toString() });
        }
      })();
      return true;
    }
    sendResponse({ ok: false, error: "invalid_email" });
    return false;
  }

  // Install attribution handoff (Phase 44). get-zero.xyz post-install / referral
  // landing pages send the UTM + referral code they captured so the extension
  // can stamp them on `extension_installed` and on the person — closing the
  // "every install reads (direct)" gap. Stored once; first non-empty write wins.
  if (message?.type === "INSTALL_ATTRIBUTION") {
    (async () => {
      try {
        const data = await chrome.storage.local.get([EXT_KEY]);
        const state = data[EXT_KEY] || {};
        state.settings = state.settings || {};
        if (state.settings._installAttribution) {
          sendResponse({ ok: true, alreadySet: true });
          return;
        }
        const utm = message.utm || {};
        state.settings._installAttribution = {
          utm_source: typeof utm.source === "string" ? utm.source.slice(0, 64) : null,
          utm_medium: typeof utm.medium === "string" ? utm.medium.slice(0, 64) : null,
          utm_campaign: typeof utm.campaign === "string" ? utm.campaign.slice(0, 64) : null,
          referral_code: typeof message.ref === "string" ? message.ref.slice(0, 32) : null,
          capturedAt: Date.now(),
        };
        await chrome.storage.local.set({ [EXT_KEY]: state });
        console.log("[background] INSTALL_ATTRIBUTION stored:", state.settings._installAttribution);
        sendResponse({ ok: true });
      } catch (e) {
        console.warn("[background] INSTALL_ATTRIBUTION failed:", e?.message);
        sendResponse({ ok: false, error: "store_failed" });
      }
    })();
    return true;
  }

  sendResponse({ error: "unknown_message_type" });
  return false;
});

// ---------------------------------------------------------------------------
// Diagnostics Upload System
// ---------------------------------------------------------------------------

/**
 * Read zero_state from chrome.storage.local.
 * @returns {Promise<object|null>}
 */
async function readZeroState() {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get([ZERO_STATE_KEY], (res) => {
        if (chrome.runtime.lastError) {
          console.warn("[Background] readZeroState error:", chrome.runtime.lastError.message);
          resolve(null);
          return;
        }
        resolve(res[ZERO_STATE_KEY] || null);
      });
    } catch (e) {
      console.error("[Background] readZeroState exception:", e);
      resolve(null);
    }
  });
}

/**
 * Write zero_state back to chrome.storage.local.
 * @param {object} state
 */
async function writeZeroState(state) {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.set({ [ZERO_STATE_KEY]: state }, () => resolve());
    } catch (e) {
      console.error("[Background] writeZeroState exception:", e);
      resolve();
    }
  });
}

/**
 * Generate a UUID v4.
 */
function genUUID() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

/**
 * Background license revalidation — called by chrome.alarm every 6 hours.
 * Reads license key from extension storage and re-verifies if stale (>24h).
 */
async function handleLicenseRevalidation() {
  try {
    const data = await new Promise((resolve) => {
      chrome.storage.local.get([EXT_KEY], (res) => {
        if (chrome.runtime.lastError) {
          resolve(null);
          return;
        }
        resolve(res[EXT_KEY] || null);
      });
    });
    if (!data?.settings?.license?.key) return;

    const license = data.settings.license;
    const elapsed = license.lastVerified ? Date.now() - license.lastVerified : Infinity;
    if (elapsed < LICENSE_REVALIDATION_MS) return; // Still fresh

    console.log("[Background] License revalidation triggered");

    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 10000);
    const r = await fetch(VERIFY_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ licenseKey: license.key }),
      signal: ctrl.signal,
    });
    clearTimeout(t);

    if (!r.ok) {
      console.warn("[Background] License revalidation HTTP error:", r.status);
      return; // Keep cached validity (grace period handles expiry)
    }

    const result = await r.json();
    if (result.ok && result.membership) {
      const m = result.membership;
      data.settings.license.valid = m.valid;
      data.settings.license.status = m.status || (m.valid ? "active" : "expired");
      data.settings.license.plan = m.plan || license.plan;
      data.settings.license.expiresAt = m.expiresAt || license.expiresAt;
      data.settings.license.lastVerified = Date.now();
      // D3 (Phase 50): tier derives from license.valid + lastVerified (72h grace).
    } else {
      // Verification returned invalid — but respect grace period
      const GRACE_MS = 72 * 60 * 60 * 1000;
      if (license.lastVerified && Date.now() - license.lastVerified > GRACE_MS) {
        data.settings.license.valid = false;
        data.settings.license.status = "expired";
        // D3 (Phase 50): tier derives from license.valid=false → 'free'.
      }
    }

    await new Promise((resolve) => {
      chrome.storage.local.set({ [EXT_KEY]: data }, () => resolve());
    });
  } catch (e) {
    console.warn("[Background] License revalidation error:", e?.message || e);
  }
}

/**
 * Live sync handler — fires every 30s, pushes session state to worker KV.
 * Worker stores under live_state:<instanceId> with 300s TTL (browser-close expiry is free).
 */
// Tier label derived from facts for background-context callers — the service
// worker can't import store.js, so this mirrors store.js _derivedTier(): a valid
// license (24h grace) OR an active trial OR an active preview ⇒ 'elite'. Phase 50
// removed the cached settings.tier field; reading it returns undefined → 'free'
// for everyone, so any background read MUST derive instead.
function deriveTierLabel(settings) {
  try {
    const s = settings || {};
    const lic = s.license || {};
    const GRACE_MS = 24 * 3600 * 1000;
    if (lic.valid && lic.lastVerified && (Date.now() - lic.lastVerified) < GRACE_MS) return "elite";
    const tr = s.trial || {};
    if (tr.activated && tr.expiresAt && Date.now() < tr.expiresAt) return "elite";
    const ep = s.elitePreview || {};
    if (ep.active && (ep.tradesUsed ?? 0) < (ep.tradesLimit ?? 10)) return "elite";
  } catch (_) { /* fall through to free */ }
  return "free";
}

// Toolbar badge: shows red "!" when trial expires within 24h OR Elite preview
// has used ≥8 trades. Cleared when neither condition holds, or when the user
// opens the popup/welcome (EXTENSION_OPENED message). No new permissions
// required — chrome.action is implicit when manifest declares "action".
// Reads state directly from chrome.storage.local (service worker can't import
// from src/modules/) and respects Plan 50 D3 derivation (no cached tier).
async function checkAndSetBadge() {
  try {
    const stored = await chrome.storage.local.get(EXT_KEY);
    const state = stored?.[EXT_KEY];
    const settings = state?.settings || {};

    // Paid-Elite users have no trial/preview urgency — never badge them. Mirrors
    // Store.isPaidElite() (license-only, 24h grace; can't import store.js here).
    // Without this, an activated user keeps the red "!" forever: activation sets
    // elitePreview.active=false but leaves tradesUsed at its old value (≥8), so
    // previewNearLimit below stays true and re-stamps the badge every sync tick.
    const license = settings.license || {};
    const GRACE_MS = 24 * 3600 * 1000;
    const paidElite = !!(license.valid && license.lastVerified && (Date.now() - license.lastVerified) < GRACE_MS);
    if (paidElite) {
      await chrome.action.setBadgeText({ text: "" });
      return;
    }

    const trial = settings.trial || {};
    const trialActive = !!(trial.activated && trial.expiresAt && Date.now() < trial.expiresAt);
    const trialExpiringSoon = trialActive && (trial.expiresAt - Date.now() < 24 * 3600 * 1000);

    const preview = settings.elitePreview || {};
    // Only nudge while the preview is actually live — a preview that ended
    // (active=false, e.g. after paid activation or expiry) must not re-badge.
    // Threshold is RELATIVE to the actual (remote-config-aware) limit, not a
    // hardcoded 8 that silently never fires when the limit is ≤8 (the default
    // is 5). Badge when ≤2 preview trades remain and budget isn't exhausted.
    const previewLimit = settings.remoteConfig?.elitePreview?.tradesLimit ?? preview.tradesLimit ?? 5;
    const previewUsed = typeof preview.tradesUsed === "number" ? preview.tradesUsed : 0;
    const previewNearLimit = preview.active === true && previewUsed < previewLimit && (previewLimit - previewUsed) <= 2;

    if (trialExpiringSoon || previewNearLimit) {
      await chrome.action.setBadgeText({ text: "!" });
      await chrome.action.setBadgeBackgroundColor({ color: "#ef4444" });
    } else {
      await chrome.action.setBadgeText({ text: "" });
    }
  } catch (e) {
    console.warn("[Background] checkAndSetBadge error:", e?.message || e);
  }
}

// Boot-time badge check. Runs once when the service worker spins up.
checkAndSetBadge();

async function handleLiveSyncAlarm() {
  try {
    // Refresh toolbar badge on every live-sync tick (~30s). Wrapped in
    // checkAndSetBadge's own try/catch so a failure here never breaks sync.
    checkAndSetBadge();

    if (self._isLiveSyncing) return;
    self._isLiveSyncing = true;

    const stored = await chrome.storage.local.get(EXT_KEY);
    const state = stored?.[EXT_KEY];
    if (!state) return;

    const settings = state.settings || {};
    const instanceId = settings.instanceId;
    if (!instanceId) return;

    const mode = settings.tradingMode || "paper";
    const isShadow = mode === "shadow";

    const session = isShadow ? state.shadowSession : state.session;
    if (!session || !session.id) return;

    const positionsMap = isShadow
      ? state.shadowPositions || {}
      : state.positions || {};
    const tradesMap = isShadow
      ? state.shadowTrades || {}
      : state.trades || {};

    const openPositions = Object.values(positionsMap)
      .filter((p) => p && p.qtyTokens > 0.000001)
      .map((p) => ({
        mint: p.mint,
        symbol: p.symbol || "",
        avgCostUsdPerToken: p.avgCostUsdPerToken || 0,
        qtyTokens: p.qtyTokens || 0,
        costBasisUsd: p.costBasisUsd || 0,
        lastMarkPriceUsd: p.lastMarkPriceUsd || 0,
      }));

    let winCount = 0;
    let inspected = 0;
    for (const t of Object.values(tradesMap)) {
      if (inspected++ > 1000) break;
      if (
        t &&
        t.sessionId === session.id &&
        t.side === "SELL" &&
        (t.realizedPnlSol || 0) > 0
      ) {
        winCount++;
      }
    }

    const payload = {
      instanceId,
      ts: Date.now(),
      mode,
      session: {
        id: session.id,
        startTime: session.startTime || 0,
        balance: session.balance || 0,
        realized: session.realized || 0,
        tradeCount: session.tradeCount || 0,
        winCount,
      },
      positions: openPositions,
      extensionVersion: chrome.runtime.getManifest().version,
    };

    await fetch(LIVE_SYNC_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }).catch((e) => {
      console.log("[ZERØ] live-sync POST failed:", e?.message || e);
    });
  } catch (e) {
    console.log("[ZERØ] handleLiveSyncAlarm error:", e?.message || e);
  } finally {
    self._isLiveSyncing = false;
  }
}

/**
 * Main upload handler — called on alarm and on-demand.
 */
async function handleUploadAlarm() {
  // Exclusive lock check (Internal session flag)
  if (self._isUploading) return "locked";
  self._isUploading = true;

  try {
    const state = await readZeroState();
    if (!state) return "no_state";

    // Check opt-in
    if (!state.settings?.privacy?.autoSendDiagnostics) return "disabled";

    // Check backoff
    if (Date.now() < (state.upload?.backoffUntilTs || 0)) return "backoff";

    const endpointUrl = state.settings?.diagnostics?.endpointUrl;
    if (!endpointUrl) return "no_endpoint";

    // Check queue — if empty, build a packet from delta events
    if (!state.upload) state.upload = { queue: [], backoffUntilTs: 0, lastError: null };

    if (state.upload.queue.length === 0) {
      const lastTs = state.settings?.diagnostics?.lastUploadedEventTs || 0;
      const events = (state.events || []).filter((e) => e.ts > lastTs);
      if (events.length === 0) return "no_data";

      // Build packet
      const packet = {
        uploadId: genUUID(),
        clientId: state.clientId || "unknown",
        createdAt: Date.now(),
        schemaVersion: state.schemaVersion || 3,
        extensionVersion: chrome.runtime.getManifest?.()?.version || "0.0.0",
        eventsDelta: events.slice(-2000), // cap at 2000 events per packet
      };

      state.upload.queue.push({
        uploadId: packet.uploadId,
        createdAt: packet.createdAt,
        eventCount: packet.eventsDelta.length,
        payload: packet,
      });

      // Log enqueue event
      state.events.push({
        eventId: genUUID(),
        ts: Date.now(),
        type: "UPLOAD_PACKET_ENQUEUED",
        platform: "UNKNOWN",
        payload: { uploadId: packet.uploadId },
      });

      // Trim events ring buffer
      if (state.events.length > 20000) {
        state.events = state.events.slice(-20000);
      }

      await writeZeroState(state);
    }

    // Attempt to send first packet
    const item = state.upload.queue[0];
    if (!item || !item.payload) return "empty_queue";

    try {
      const headers = {
        "Content-Type": "application/json",
        "X-Zero-Client-Id": state.clientId || "",
        "X-Zero-Version": chrome.runtime.getManifest?.()?.version || "",
      };

      // Add API key if configured (stored in payload or state)
      // For beta, no key is needed unless explicitly set
      // The endpoint URL is the full ingest URL

      const ctrl = new AbortController();
      const timeout = setTimeout(() => ctrl.abort(), 15000);

      const response = await fetch(endpointUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(item.payload),
        signal: ctrl.signal,
      });

      clearTimeout(timeout);

      if (response.ok) {
        // Success — dequeue
        state.upload.queue.shift();

        // Update last uploaded event timestamp
        const maxTs = Math.max(...(item.payload.eventsDelta || []).map((e) => e.ts || 0));
        if (maxTs > 0) {
          if (!state.settings.diagnostics) state.settings.diagnostics = {};
          state.settings.diagnostics.lastUploadedEventTs = maxTs;
        }

        // Clear backoff
        state.upload.backoffUntilTs = 0;
        state.upload.lastError = null;

        // Log success
        state.events.push({
          eventId: genUUID(),
          ts: Date.now(),
          type: "UPLOAD_SENT",
          platform: "UNKNOWN",
          payload: { uploadId: item.uploadId },
        });

        await writeZeroState(state);
        return "sent";
      } else {
        throw new Error(`HTTP ${response.status}`);
      }
    } catch (err) {
      const errMsg = err?.message || "Unknown error";

      // Calculate backoff step
      const failCount = (state.upload._failCount || 0) + 1;
      state.upload._failCount = failCount;
      const stepIdx = Math.min(failCount - 1, BACKOFF_STEPS.length - 1);
      const backoffMs = BACKOFF_STEPS[stepIdx];
      state.upload.backoffUntilTs = Date.now() + backoffMs;
      state.upload.lastError = errMsg;

      // Log failure
      state.events.push({
        eventId: genUUID(),
        ts: Date.now(),
        type: "UPLOAD_FAILED",
        platform: "UNKNOWN",
        payload: { uploadId: item.uploadId, error: errMsg },
      });

      // Trim events ring buffer
      if (state.events.length > 20000) {
        state.events = state.events.slice(-20000);
      }

      await writeZeroState(state);
      return "failed";
    }
  } catch (err) {
    console.error("[Background] handleUploadAlarm outer error:", err);
    return "error";
  } finally {
    self._isUploading = false;
  }
}
