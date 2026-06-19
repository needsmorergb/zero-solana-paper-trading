/**
 * ZERØ Context API Worker
 * Cloudflare Worker serving token context data for the ZERØ extension.
 *
 * Endpoints:
 *   GET /health                          – liveness check
 *   GET /context?chain=solana&ca=<mint>  – fetch ContextResponseV1
 *
 * Data flow:
 *   1. Check Cache API (6h TTL)
 *   2. Fetch DexScreener token pairs → extract links (X, website)
 *   3. If website URL found, fetch metadata (title, status, TLS) + parse for X Community links
 *   4. Fetch twitter-v24 enrichment → account age, CA mentions
 *   5. (Feature-flagged) Track handle renames via KV
 *   6. Build ContextResponseV1 with x.profile + x.communities
 *   7. Cache and return
 */

const SCHEMA_VERSION = '1.0';
// Bumped to '13' on 2026-05-08 — KV-cached pump.fun deployer attribution
// in MARKET_PULSE_KV (key prefix `pumpfun_creator:`, no TTL — results are
// immutable per mint). Cache hit skips all 5-10 RPC calls of on-chain
// resolution. Write-through on first successful PDA-pagination resolve.
const CACHE_BUSTER_VERSION = '16';
// Per-mint /context cache TTL. 6h covers token info + on-chain metadata + X
// profile (twitter-v24 is the expensive call). Per-mint sharing across users:
// 1000 users scanning the same mint within 6h hit the cache 999 times.
const CACHE_TTL_SECONDS = 6 * 60 * 60;
const FETCH_TIMEOUT_MS = 8000;
const TWITTER_V24_HOST = 'twitter-v24.p.rapidapi.com';

// FieldStatus constants (mirrors extension types)
const STATUS = {
    OK: 'ok',
    MISSING_IDENTIFIER: 'missing_identifier',
    NOT_SUPPORTED: 'not_supported',
    PROVIDER_ERROR: 'provider_error',
    RATE_LIMITED: 'rate_limited',
    STALE_CACHED: 'stale_cached',
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function json(body, status = 200, headers = {}) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json', ...headers },
    });
}

const ALLOWED_ORIGINS = [
    'https://get-zero.xyz',
    'https://www.get-zero.xyz',
    'https://app.get-zero.xyz',
    'https://axiom.trade',
    'https://trade.padre.gg',
    'https://trojan.com',
    'https://trojanonsolana.com',
    'https://dexscreener.com',
    'https://photon-sol.tinyastro.io',
    'https://bullx.io',
    'https://neo.bullx.io',
    'https://gmgn.ai',
    'https://birdeye.so',
];

function corsHeaders(request) {
    const origin = request.headers.get('Origin') || '';
    let allowOrigin;
    if (ALLOWED_ORIGINS.includes(origin)) {
        allowOrigin = origin;
    } else if (origin.startsWith('chrome-extension://')) {
        allowOrigin = origin;
    } else {
        allowOrigin = ALLOWED_ORIGINS[0];
    }
    return {
        'Access-Control-Allow-Origin': allowOrigin,
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Zero-Client-Id, X-Zero-Version',
        'Access-Control-Max-Age': '86400',
    };
}

function withCors(response, request) {
    const cors = corsHeaders(request);
    const res = new Response(response.body, response);
    for (const [k, v] of Object.entries(cors)) {
        res.headers.set(k, v);
    }
    return res;
}

/**
 * Fetch with timeout.
 * @param {string} url
 * @param {RequestInit} [opts]
 * @param {number} [timeoutMs]
 * @returns {Promise<Response>}
 */
async function fetchWithTimeout(url, opts = {}, timeoutMs = FETCH_TIMEOUT_MS) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        return await fetch(url, { ...opts, signal: ctrl.signal });
    } finally {
        clearTimeout(timer);
    }
}

async function fetchWithRetry(url, opts = {}, timeoutMs = FETCH_TIMEOUT_MS, maxRetries = 2) {
    let lastRes;
    let lastError;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            const res = await fetchWithTimeout(url, opts, timeoutMs);
            // 429: exponential backoff with Retry-After support
            if (res.status === 429) {
                lastRes = res;
                if (attempt < maxRetries) {
                    const retryAfter = res.headers.get('Retry-After');
                    const delayMs = retryAfter
                        ? Math.min(parseInt(retryAfter, 10) * 1000 || 1000, 10000)
                        : 1000 * Math.pow(2, attempt);
                    console.warn(`[fetchWithRetry] 429 from ${url.slice(0, 80)}, retrying in ${delayMs}ms (${attempt + 1}/${maxRetries})`);
                    await new Promise(r => setTimeout(r, delayMs));
                    continue;
                }
                return res; // exhausted retries, return 429 response
            }
            if (res.ok || (res.status >= 400 && res.status < 500)) return res;
            lastError = new Error(`HTTP ${res.status}`);
            console.warn(`[fetchWithRetry] ${url.slice(0, 80)} attempt ${attempt + 1} returned ${res.status}`);
        } catch (e) {
            lastError = e;
            console.warn(`[fetchWithRetry] ${url.slice(0, 80)} attempt ${attempt + 1} failed: ${e?.message}`);
        }
        if (attempt < maxRetries) await new Promise(r => setTimeout(r, 1000 * Math.pow(2, attempt)));
    }
    if (lastRes) return lastRes;
    throw lastError;
}

// Base58 character set for Solana address validation
const BASE58_CHARS = /^[123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz]+$/;

function isValidSolanaAddress(addr) {
    return typeof addr === 'string' && addr.length >= 32 && addr.length <= 44 && BASE58_CHARS.test(addr);
}

// ---------------------------------------------------------------------------
// Phase 39 — Referral / Attribution helpers
// SHA-256 with salt, truncated to 16 hex chars (64 bits) to limit reversibility
// while preserving enough entropy for fingerprint match collision resistance.
// Salt is read from env.ATTRIBUTION_SALT (set via `wrangler secret put`).
// (sha256Hex itself is defined further down with the wallet-auth helpers.)
// ---------------------------------------------------------------------------

async function hashIp(ip, salt) {
    return (await sha256Hex(`${salt}:${ip || ''}`)).slice(0, 16);
}

async function hashUa(ua, salt) {
    return (await sha256Hex(`${salt}:${ua || ''}`)).slice(0, 16);
}

// Reserved words that cannot be claimed as vanity referral codes.
// Comparison is lowercase; expand reactively if abuse appears (D-05).
const REFERRAL_BLOCKLIST = ['admin', 'zero', 'support', 'system', 'official'];

function validateReferralCode(raw) {
    const code = (raw || '').trim().toLowerCase();
    if (code.length < 3 || code.length > 20) return { ok: false, error: 'length must be 3-20' };
    if (!/^[a-z0-9_-]+$/.test(code)) return { ok: false, error: 'invalid characters' };
    if (REFERRAL_BLOCKLIST.includes(code)) return { ok: false, error: 'reserved word' };
    return { ok: true, code };
}

function getAttributionSalt(env) {
    if (env && env.ATTRIBUTION_SALT) return env.ATTRIBUTION_SALT;
    console.warn('[Phase39] ATTRIBUTION_SALT not set — using fallback. Run `wrangler secret put ATTRIBUTION_SALT` before production.');
    return 'zero-v1';
}

// Extract client IP with the project conventions-style header fallbacks (CF → XFF first IP → x-real-ip).
function extractClientIp(request) {
    const cf = request.headers.get('cf-connecting-ip');
    if (cf) return cf;
    const xff = request.headers.get('x-forwarded-for');
    if (xff) return xff.split(',')[0].trim();
    return request.headers.get('x-real-ip') || '';
}

// ---------------------------------------------------------------------------
// Phase 39 — Bounty constants + helpers (Plan 39-04a)
// D-01: 0.05 SOL flat per attributed Elite conversion
// D-03: 14-day delay before payout (refund window)
// D-04: 10 bounties per wallet per rolling 30-day window (soft cap → queued-review)
// ---------------------------------------------------------------------------

const BOUNTY_AMOUNT_SOL = 0.05;                          // Legacy fallback when payment context missing
const BOUNTY_DELAY_MS = 14 * 86400 * 1000;               // D-03 14-day delay
const BOUNTY_CAP_WINDOW_MS = 30 * 86400 * 1000;          // D-04 30-day rolling window
const BOUNTY_CAP_PER_WALLET = 10;                        // D-04 max 10 per wallet / 30d

// Phase 39-XX — percentage-of-first-payment bounty model
const DEFAULT_BOUNTY_PERCENTAGE = 0.25;                  // 25% of first payment, paid in SOL
const SOL_PRICE_HARDCODED_FALLBACK = 100;                // $/SOL used if cache + live both fail
const SOL_PRICE_CACHE_KEY = 'sol_price_usd_cache';       // MARKET_PULSE_KV key
const SOL_PRICE_CACHE_TTL_S = 3600;                      // 1h TTL on cached SOL/USD

/**
 * Read the operator-tunable bounty percentage from MARKET_PULSE_KV.remote_config.
 * Defaults to 25% when key absent or value invalid. Bump via:
 *   wrangler kv key put --binding MARKET_PULSE_KV remote_config '{"bountyPercentage":0.30}'
 */
async function getBountyPercentage(env) {
    try {
        if (!env || !env.MARKET_PULSE_KV) return DEFAULT_BOUNTY_PERCENTAGE;
        const cfg = await env.MARKET_PULSE_KV.get('remote_config', { type: 'json' });
        const pct = Number(cfg?.bountyPercentage);
        if (Number.isFinite(pct) && pct > 0 && pct <= 1) return pct;
        return DEFAULT_BOUNTY_PERCENTAGE;
    } catch (e) {
        console.warn('[Bounty] getBountyPercentage failed (soft-fail):', e?.message);
        return DEFAULT_BOUNTY_PERCENTAGE;
    }
}

/**
 * Cached SOL/USD price for bounty conversion. Tries MARKET_PULSE_KV cache first,
 * then live DexScreener via fetchSolPrice(), then hardcoded fallback.
 * Returns { price, source: 'cache'|'live'|'fallback' }.
 */
async function getCachedSolPriceUsd(env) {
    if (env && env.MARKET_PULSE_KV) {
        try {
            const cached = await env.MARKET_PULSE_KV.get(SOL_PRICE_CACHE_KEY, { type: 'json' });
            if (cached && Number.isFinite(cached.price) && cached.price > 0) {
                return { price: cached.price, source: 'cache' };
            }
        } catch (e) {
            console.warn('[Bounty] sol price cache read failed:', e?.message);
        }
    }
    try {
        // Pass 0 as fallback so error returns price=0 and trips the guard below.
        // Don't pass SOL_PRICE_HARDCODED_FALLBACK here — it would mask a real
        // live price of exactly $100 (SOL has historically traded near $100).
        const live = await fetchSolPrice(0);
        if (live && Number.isFinite(live.price) && live.price > 0) {
            if (env && env.MARKET_PULSE_KV) {
                try {
                    await env.MARKET_PULSE_KV.put(
                        SOL_PRICE_CACHE_KEY,
                        JSON.stringify({ price: live.price, ts: Date.now() }),
                        { expirationTtl: SOL_PRICE_CACHE_TTL_S }
                    );
                } catch (e) {
                    console.warn('[Bounty] sol price cache write failed:', e?.message);
                }
            }
            return { price: live.price, source: 'live' };
        }
    } catch (e) {
        console.warn('[Bounty] fetchSolPrice failed:', e?.message);
    }
    return { price: SOL_PRICE_HARDCODED_FALLBACK, source: 'fallback' };
}

function bountyId(payerInstanceId, ts) {
    const suffix = (payerInstanceId || 'unknown').slice(-8);
    return `${ts}_${suffix}`;
}

/**
 * Count bounties for a wallet within the rolling 30d window.
 * Counts pending+eligible+paid; queued-review NOT counted (already capped).
 * Wallet index keys are written as `bounty:wallet:<wallet>:<ts>:<bountyId>`.
 */
async function countWalletBountiesIn30d(env, wallet) {
    if (!wallet || !env || !env.BOUNTY_LEDGER) return 0;
    const cutoff = Date.now() - BOUNTY_CAP_WINDOW_MS;
    let count = 0;
    const list = await env.BOUNTY_LEDGER.list({ prefix: `bounty:wallet:${wallet}:`, limit: 1000 });
    for (const key of list.keys) {
        const parts = key.name.split(':');
        // bounty:wallet:<wallet>:<ts>:<bountyId>
        const ts = parseInt(parts[3], 10);
        if (!Number.isFinite(ts) || ts < cutoff) continue;
        // Skip cancelled — refund-cancelled bounties don't count toward cap
        try {
            const raw = await env.BOUNTY_LEDGER.get(key.name);
            if (raw) {
                const rec = JSON.parse(raw);
                if (rec && rec.state === 'cancelled') continue;
                if (rec && rec.state === 'queued-review') continue;
            }
        } catch (_) { /* fall through and count */ }
        count++;
    }
    return count;
}

/**
 * Create a bounty record for an attributed Elite conversion.
 * Returns { state, bountyId, record } where state ∈
 *   { 'pending' | 'queued-review' | 'rejected-self-referral' }.
 *
 * Self-referral guard (D-09): payerInstanceId === referrerInstanceId is rejected
 * BEFORE any KV writes — no ledger entries created.
 *
 * Soft cap (D-04): if referrer wallet already has >= BOUNTY_CAP_PER_WALLET
 * bounties in the rolling 30d window, the new bounty is created with state
 * 'queued-review' rather than 'pending' — flagged for operator review, not
 * silently dropped.
 */
async function createBounty(env, { payerInstanceId, referrerInstanceId, referrerCode, referrerWallet, payment }) {
    const now = Date.now();
    const id = bountyId(payerInstanceId, now);

    // Self-referral guard — no KV writes, return rejection state
    if (payerInstanceId && referrerInstanceId && payerInstanceId === referrerInstanceId) {
        console.log(`[Bounty] rejected self-referral payer=${payerInstanceId}`);
        return { state: 'rejected-self-referral', bountyId: null, record: null };
    }

    const walletCount = referrerWallet ? await countWalletBountiesIn30d(env, referrerWallet) : 0;
    const initialState = walletCount >= BOUNTY_CAP_PER_WALLET ? 'queued-review' : 'pending';
    const eligibleAt = now + BOUNTY_DELAY_MS;

    // Percentage-of-first-payment calculation (USD and USDC treated 1:1).
    // Falls back to legacy fixed BOUNTY_AMOUNT_SOL only when payment context is absent.
    let amountSol = BOUNTY_AMOUNT_SOL;
    let bountyPercentage = null;
    let solPriceAtConversion = null;
    let priceSource = 'legacy-fixed';
    if (payment && Number.isFinite(payment.amountNative) && payment.amountNative > 0) {
        bountyPercentage = await getBountyPercentage(env);
        const bountyUsd = payment.amountNative * bountyPercentage;
        const { price, source } = await getCachedSolPriceUsd(env);
        solPriceAtConversion = price;
        priceSource = source;
        amountSol = Math.round((bountyUsd / price) * 10000) / 10000;
    }

    const record = {
        bountyId: id,
        payerInstanceId: payerInstanceId || null,
        referrerInstanceId: referrerInstanceId || null,
        referrerCode: referrerCode || null,
        referrerWallet: referrerWallet || null,
        amountSol,
        createdAt: now,
        eligibleAt,
        state: initialState,
        walletCount30d: walletCount + 1,
        schemaVersion: 2,
        paymentSource: payment?.source ?? null,
        paymentCurrency: payment?.currency ?? null,
        paymentAmountNative: payment?.amountNative ?? null,
        bountyPercentage,
        solPriceAtConversion,
        priceSource,
    };

    // Primary record keyed by state for cron sweep prefix scans
    await env.BOUNTY_LEDGER.put(`bounty:${initialState}:${id}`, JSON.stringify(record));

    // Wallet index for soft-cap accounting (39-04b cron + this helper read it)
    if (referrerWallet) {
        await env.BOUNTY_LEDGER.put(
            `bounty:wallet:${referrerWallet}:${now}:${id}`,
            JSON.stringify({ state: initialState, ref: `bounty:${initialState}:${id}` })
        );
    }

    // Payer index — refund handler in 39-04b uses this to find + cancel a bounty
    // when a refund/dispute fires within the 14d window.
    if (payerInstanceId) {
        await env.BOUNTY_LEDGER.put(
            `bounty:payer:${payerInstanceId}`,
            JSON.stringify({ bountyId: id, state: initialState, ref: `bounty:${initialState}:${id}` })
        );
    }

    return { state: initialState, bountyId: id, record };
}

// ---------------------------------------------------------------------------
// Crypto Payment Constants
// ---------------------------------------------------------------------------
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const CRYPTO_PAYMENT_AMOUNT_USDC = 19; // Monthly price in USDC
const CRYPTO_LIFETIME_AMOUNT_USDC = 299; // Lifetime price in USDC
const CRYPTO_PAYMENT_TOLERANCE = 0.01; // USDC tolerance for rounding
const CRYPTO_PAYMENT_WINDOW_MS = 30 * 60 * 1000; // 30 min payment window
const CRYPTO_ENTITLEMENT_MONTHLY_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// ---------------------------------------------------------------------------
// Multi-Provider RPC Router
// Distributes load across Helius, QuickNode, Alchemy with automatic failover
// ---------------------------------------------------------------------------

const RPC_PROVIDERS = {
    // RPC providers
    quicknode: {
        name: 'quicknode',
        type: 'rpc',
        getUrl: (env) => env.QUICKNODE_RPC_URL,
        weight: 30,
        // DAS API confirmed enabled on this endpoint (2026-05-07). Adds a 3rd
        // DAS-capable provider alongside helius+shyft for redundancy.
        capabilities: ['standard', 'das'],
    },
    alchemy: {
        name: 'alchemy',
        type: 'rpc',
        getUrl: (env) => env.ALCHEMY_RPC_URL,
        weight: 30,
        capabilities: ['standard'],
    },
    shyft: {
        name: 'shyft',
        type: 'rpc',
        getUrl: (env) => env.SHYFT_API_KEY ? `https://rpc.shyft.to?api_key=${env.SHYFT_API_KEY}` : null,
        weight: 30,
        capabilities: ['standard', 'das', 'enrichment'],
    },
    helius: {
        name: 'helius',
        type: 'rpc',
        getUrl: (env) => env.HELIUS_API_KEY ? `https://mainnet.helius-rpc.com/?api-key=${env.HELIUS_API_KEY}` : null,
        weight: 10,
        capabilities: ['standard', 'das', 'enrichment'],
    },
    // REST providers
    dexpaprika: {
        name: 'dexpaprika',
        type: 'rest',
        getUrl: () => 'https://api.dexpaprika.com',
        weight: 35,
        capabilities: ['discovery'],
    },
    dexscreener: {
        name: 'dexscreener',
        type: 'rest',
        getUrl: () => 'https://api.dexscreener.com',
        weight: 25,
        capabilities: ['discovery', 'enrichment', 'price'],
    },
    birdeye: {
        name: 'birdeye',
        type: 'rest',
        getUrl: (env) => env.BIRDEYE_API_KEY ? 'https://public-api.birdeye.so' : null,
        weight: 30,
        capabilities: ['discovery', 'enrichment', 'price'],
    },
};

const FALLBACK_RPC = 'https://api.mainnet-beta.solana.com';

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Phase 31 (Payment Webhooks) + Phase 30.5 (Helio Per-Checkout Pay-Link)
// ---------------------------------------------------------------------------

const POSTHOG_HOST = "https://us.i.posthog.com";
const POSTHOG_CAPTURE_TIMEOUT_MS = 5000;

const HELIO_API_BASE = "https://api.hel.io/v1";
const HELIO_PAYLINK_URL_PREFIX = "https://hel.io/pay/";
const HELIO_CREATE_TIMEOUT_MS = 8000;

// Tier × billing → Helio create-paylink template.
//
// Status (2026-05-01):
//   - pricingCurrencyId: RESOLVED. "6340313846e4f91b8abc519b" is Helio's
//     internal ObjectId for USDC on Solana (mint EPjFWdd5...zybapC8G4wEGGkZwyTDt1v).
//     Sourced from GET /v1/currency.
//   - walletId: RESOLVED. "69c98fc587d4d0fbaaa83615" is Helio's internal
//     ObjectId for our Turnkey-managed Solana wallet (publicKey
//     Hn7cB5emfpsyXPd1iTAXcPaHexskZLrntxvUaq9KQJrT). Sourced from the
//     recipients[0].wallet.id field on an existing ZERO pay link response.
//
// Helio auth pattern for create-paylink (also resolved 2026-05-01):
//   Authorization: Bearer <HELIO_API_KEY>      (private/secret key)
//   ?apiKey=<HELIO_PUBLIC_API_KEY>             (public key as query param)
//
// HELIO_PUBLIC_API_KEY must be set as a worker secret for create-link to work.

const HELIO_USDC_CURRENCY_ID = "6340313846e4f91b8abc519b";
const HELIO_SOL_WALLET_ID = "69c98fc587d4d0fbaaa83615";

const HELIO_TEMPLATES = {
    "monthly:monthly": {
        name: "ZERØ Elite — Monthly",
        price: "14990000", // $14.99 in 6-decimal USDC base units
        pricingCurrencyId: HELIO_USDC_CURRENCY_ID,
        recipients: [{
            currencyId: HELIO_USDC_CURRENCY_ID,
            walletId: HELIO_SOL_WALLET_ID,
        }],
    },
    "annual:annual": {
        name: "ZERØ Elite — Annual",
        price: "119000000", // $119
        pricingCurrencyId: HELIO_USDC_CURRENCY_ID,
        recipients: [{
            currencyId: HELIO_USDC_CURRENCY_ID,
            walletId: HELIO_SOL_WALLET_ID,
        }],
    },
};

const HELIO_LIFETIME_TEMPLATE = {
    name: "ZERØ Founders Pass — Lifetime",
    price: "349000000", // $349 in 6-decimal USDC base units
    pricingCurrencyId: HELIO_USDC_CURRENCY_ID,
    recipients: [{
        currencyId: HELIO_USDC_CURRENCY_ID,
        walletId: HELIO_SOL_WALLET_ID,
    }],
};

const HELIO_TIERS = new Set(["monthly", "annual"]);
const HELIO_BILLINGS = new Set(["monthly", "annual"]);

/**
 * Constant-time string comparison. Returns false immediately on length mismatch
 * (length is not secret), but otherwise compares all chars even on mismatch.
 */
function timingSafeEqualString(a, b) {
    if (a.length !== b.length) return false;
    let result = 0;
    for (let i = 0; i < a.length; i++) {
        result |= a.charCodeAt(i) ^ b.charCodeAt(i);
    }
    return result === 0;
}

/**
 * Verify a Whop webhook signature per the Standard Webhooks spec.
 * Headers: webhook-id, webhook-timestamp, webhook-signature.
 * Signed content: `{id}.{timestamp}.{rawBody}`.
 * Secret: WHOP_WEBHOOK_SECRET (whsec_<base64>); strip prefix before decoding.
 * Replay window: 5 minutes.
 */
async function verifyWhopSignature(rawBody, headers, secret) {
    const id = headers.get("webhook-id");
    const timestamp = headers.get("webhook-timestamp");
    const signature = headers.get("webhook-signature");
    if (!id || !timestamp || !signature || !secret) return false;

    const ts = parseInt(timestamp, 10);
    if (!Number.isFinite(ts)) return false;
    const now = Math.floor(Date.now() / 1000);
    if (Math.abs(now - ts) > 300) return false;

    // Strip known Whop prefixes. Whop has shipped both "whsec_" (Standard
    // Webhooks spec, base64-encoded) and "ws_" (raw hex-encoded).
    let cleanSecret = secret;
    if (cleanSecret.startsWith("whsec_")) cleanSecret = cleanSecret.slice(6);
    else if (cleanSecret.startsWith("ws_")) cleanSecret = cleanSecret.slice(3);

    // Build candidate key bytes — try hex first if it looks hex (ws_ prefix
    // or hex-shaped string), then fall back to base64 (Standard Webhooks).
    const candidates = [];
    const looksHex = /^[0-9a-fA-F]+$/.test(cleanSecret) && cleanSecret.length % 2 === 0;
    if (looksHex) {
        try {
            const bytes = new Uint8Array(cleanSecret.length / 2);
            for (let i = 0; i < bytes.length; i++) {
                bytes[i] = parseInt(cleanSecret.substr(i * 2, 2), 16);
            }
            candidates.push({ name: "hex", bytes });
        } catch (_) {}
    }
    try {
        const bytes = Uint8Array.from(atob(cleanSecret), c => c.charCodeAt(0));
        candidates.push({ name: "base64", bytes });
    } catch (_) {}
    // Last resort: treat secret as raw UTF-8 (some webhook providers do this)
    candidates.push({ name: "utf8", bytes: new TextEncoder().encode(cleanSecret) });
    // Whop v1 webhooks (Standard Webhooks profile) sign with the FULL secret string
    // including the `ws_` prefix as raw UTF-8 bytes — confirmed empirically 2026-05-08
    // via brute-force replay against a captured webhook. The Standard Webhooks spec
    // says "base64-decoded secret"; Whop ships `ws_<hex>` but actually signs the
    // unstripped string. We try this candidate AFTER the spec-correct ones so
    // providers that follow the spec literally still work.
    if (secret !== cleanSecret) {
        candidates.push({ name: "utf8-with-prefix", bytes: new TextEncoder().encode(secret) });
    }

    if (candidates.length === 0) return false;

    const signedContent = `${id}.${timestamp}.${rawBody}`;
    const sigParts = signature.split(" ");

    for (const candidate of candidates) {
        const key = await crypto.subtle.importKey(
            "raw",
            candidate.bytes,
            { name: "HMAC", hash: "SHA-256" },
            false,
            ["sign"]
        );
        const sigBuffer = await crypto.subtle.sign(
            "HMAC",
            key,
            new TextEncoder().encode(signedContent)
        );
        const sigBytes = new Uint8Array(sigBuffer);
        const expectedB64 = btoa(String.fromCharCode(...sigBytes));
        const expectedHex = Array.from(sigBytes).map(b => b.toString(16).padStart(2, "0")).join("");

        for (const part of sigParts) {
            const [version, sig] = part.split(",");
            if (version !== "v1") continue;
            if (timingSafeEqualString(sig, expectedB64)) return true;
            if (timingSafeEqualString(sig, expectedHex)) return true;
        }
    }
    return false;
}

/**
 * Verify a Helio webhook signature.
 * X-Signature header contains HMAC-SHA256 hex digest of the raw body,
 * keyed with HELIO_WEBHOOK_SECRET (the sharedToken from Helio dashboard).
 */
async function verifyHelioSignature(rawBody, headers, sharedToken) {
    const signature = headers.get("X-Signature");
    if (!signature || !sharedToken) return false;

    const key = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(sharedToken),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
    );
    const sigBuffer = await crypto.subtle.sign(
        "HMAC",
        key,
        new TextEncoder().encode(rawBody)
    );
    const expected = Array.from(new Uint8Array(sigBuffer))
        .map(b => b.toString(16).padStart(2, "0"))
        .join("");

    return timingSafeEqualString(expected, signature);
}

/**
 * Forward a single event to PostHog's /capture/ endpoint.
 * 5s AbortController timeout. Returns {ok, status, error?}.
 */
async function forwardToPostHog(apiKey, event, distinctId, properties) {
    if (!apiKey) {
        return { ok: false, status: 500, error: "POSTHOG_API_KEY not set" };
    }

    const payload = {
        api_key: apiKey,
        event,
        distinct_id: distinctId,
        properties: properties || {},
        timestamp: new Date().toISOString(),
    };

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), POSTHOG_CAPTURE_TIMEOUT_MS);

    try {
        const res = await fetch(`${POSTHOG_HOST}/capture/`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
            signal: controller.signal,
        });
        clearTimeout(timeoutId);
        if (!res.ok) {
            const text = await res.text().catch(() => "");
            return { ok: false, status: res.status, error: `posthog ${res.status}: ${text.slice(0, 200)}` };
        }
        return { ok: true, status: res.status };
    } catch (e) {
        clearTimeout(timeoutId);
        const isAbort = e?.name === "AbortError";
        return {
            ok: false,
            status: isAbort ? 504 : 500,
            error: isAbort ? "posthog timeout" : (e?.message || "fetch failed"),
        };
    }
}

/**
 * Map a Whop event type to a normalized PostHog event name.
 * Returns null when the event should be ignored.
 *
 * Note: Whop event names per dev docs (research 2026-05-01) — the original
 * `membership.went_valid` / `went_invalid` from earlier scoping appear to be
 * outdated. Use the current names: `membership.activated`, `membership.deactivated`.
 */
function mapWhopEventType(whopEventType) {
    switch (whopEventType) {
        case "payment.succeeded":
        case "membership.activated":
        case "membership.went_valid": // tolerate legacy name in case docs are wrong
            return "subscription_activated";
        case "membership.deactivated":
        case "membership.went_invalid": // tolerate legacy
            return "subscription_cancelled";
        case "refund.created":
        case "payment.refunded":
        case "payment.failed":
            return "subscription_refunded";
        case "dispute.created":
            return "subscription_disputed";
        default:
            return null;
    }
}

/**
 * Map a Helio event type to a normalized PostHog event name.
 * Returns null when the event should be ignored.
 *
 * RENEWED is reserved schema (subscription_renewed) but out of v1.6 scope per
 * CONTEXT.md D-12 — return null to ack 200 without forwarding.
 */
function mapHelioEventType(helioEventType) {
    switch (helioEventType) {
        case "CREATED":
        case "STARTED":
            return "subscription_activated";
        case "ENDED":
            return "subscription_cancelled";
        case "RENEWED":
            return null; // out of v1.6 scope
        default:
            return null;
    }
}

/**
 * Extract instanceId from Helio's product.description JSON-smuggle.
 * Phase 30.5-01 sets product.description = JSON.stringify({instanceId, tier, v:1}).
 * Returns null on any failure (description missing, not a string, not JSON,
 * unknown schema version, no instanceId field).
 */
function extractInstanceIdFromHelioDescription(productDetails) {
    if (!productDetails) return null;
    const desc = productDetails.description || productDetails.productDescription;
    if (typeof desc !== "string" || desc.length === 0) return null;

    let parsed;
    try {
        parsed = JSON.parse(desc);
    } catch (_) {
        return null;
    }

    if (!parsed || typeof parsed !== "object") return null;

    if (parsed.v !== 1) {
        console.warn(`[helio-webhook] unknown smuggle schema version v=${parsed.v}, ignoring`);
        return null;
    }

    return typeof parsed.instanceId === "string" && parsed.instanceId.length > 0
        ? parsed.instanceId
        : null;
}

/**
 * Handle POST /webhooks/whop.
 * Returns 200 on success or unknown-event-ignored, 401 on bad signature,
 * 500 on misconfig, 503 on PostHog failure (so Whop retries).
 */
async function handleWhopWebhook(request, env) {
    const rawBody = await request.text();

    if (!await verifyWhopSignature(rawBody, request.headers, env.WHOP_WEBHOOK_SECRET)) {
        return json({ ok: false, error: "invalid signature" }, 401);
    }

    let body;
    try {
        body = JSON.parse(rawBody);
    } catch (e) {
        return json({ ok: false, error: "invalid JSON body" }, 500);
    }

    const whopEventType = body.action || body.event || body.type;
    const data = body.data || body;

    const normalizedEvent = mapWhopEventType(whopEventType);
    if (!normalizedEvent) {
        console.log(`[whop-webhook] ignored event type: ${whopEventType}`);
        return json({ ok: true, ignored: true, eventType: whopEventType }, 200);
    }

    // Metadata path is best-guess (Whop docs not fully accessible). Be generous.
    const instanceId = data?.metadata?.instanceId
        || body.metadata?.instanceId
        || data?.checkout?.metadata?.instanceId
        || null;

    if (!instanceId) {
        console.warn(`[whop-webhook] no instanceId in metadata, eventType=${whopEventType}`);
    }

    const webhookId = request.headers.get("webhook-id");
    const distinctId = instanceId || `anon_whop_${webhookId}`;

    const finalAmountCents = typeof data?.final_amount === "number" ? data.final_amount
                            : typeof data?.amount === "number" ? data.amount
                            : null;
    // Default to 0 (never undefined) so PostHog dollar tiles reading
    // properties.amount_usd always get a number; amount_known flags unparseable.
    const amountKnown = finalAmountCents != null;
    const amountUsd = amountKnown ? finalAmountCents / 100 : 0;

    const properties = {
        $insert_id: webhookId,
        source: "whop",
        raw_event_type: whopEventType,
        amount_usd: amountUsd,
        amount_known: amountKnown,
        instance_id_missing: !instanceId,
        plan_id: data?.plan_id || data?.product_id || undefined,
    };

    // Phase 39-XX — payment context for percentage-based bounty calculation.
    // Guard `> 0` filters out edge cases where Whop forwards a zero-dollar event.
    const payment = typeof amountUsd === "number" && amountUsd > 0
        ? { source: 'whop', currency: 'USD', amountNative: amountUsd }
        : null;

    // Phase 39-04a — attribution stamping + bounty creation on subscription_activated.
    // Additive: wrapped in try/catch so PostHog forwarding is never blocked.
    const referrerProps = await stampAttributionAndCreateBounty(env, instanceId, normalizedEvent, payment);
    Object.assign(properties, referrerProps);

    // Phase 39-04b — refund handling: cancel pending/queued-review bounty if a refund
    // (or cancellation within the 14d window) fires. eligible/paid bounties are NOT
    // auto-clawed-back — they're console-logged for manual operator review.
    const refundProps = await cancelBountyOnRefund(env, instanceId, normalizedEvent);
    Object.assign(properties, refundProps);

    const result = await forwardToPostHog(
        env.POSTHOG_API_KEY,
        normalizedEvent,
        distinctId,
        properties
    );

    if (result.ok) {
        return json({ ok: true, forwarded: true, event: normalizedEvent }, 200);
    }

    console.error(`[whop-webhook] forward failed: ${result.error}`);
    return json({ ok: false, error: result.error }, 503);
}

/**
 * Handle POST /webhooks/helio.
 * Returns 200/401/500/503 same shape as Whop handler.
 */
async function handleHelioWebhook(request, env) {
    const rawBody = await request.text();

    if (!await verifyHelioSignature(rawBody, request.headers, env.HELIO_WEBHOOK_SECRET)) {
        return json({ ok: false, error: "invalid signature" }, 401);
    }

    let body;
    try {
        body = JSON.parse(rawBody);
    } catch (e) {
        return json({ ok: false, error: "invalid JSON body" }, 500);
    }

    const helioEventType = body.event;
    const normalizedEvent = mapHelioEventType(helioEventType);
    if (!normalizedEvent) {
        console.log(`[helio-webhook] ignored event type: ${helioEventType}`);
        return json({ ok: true, ignored: true, eventType: helioEventType }, 200);
    }

    const tx = body.transactionObject || {};
    const meta = tx.meta || {};
    const productDetails = meta.productDetails || {};

    // Phase 30.5-03: parse the JSON-smuggle from product.description
    const instanceId = extractInstanceIdFromHelioDescription(productDetails);

    if (!instanceId) {
        console.warn(`[helio-webhook] no instanceId smuggled in description, eventType=${helioEventType}`);
    }

    const transactionId = tx.id || null;
    if (!transactionId) {
        console.error(`[helio-webhook] missing transactionObject.id — payload shape unexpected`);
        return json({ ok: false, error: "missing transaction id" }, 500);
    }

    const distinctId = instanceId || `anon_helio_${transactionId}`;

    // Preserve pre-percentage-model PostHog contract: forward meta.amount as
    // amount_usd whenever it is a number (including 0), undefined otherwise.
    // Default amount to 0 (never undefined) so PostHog dollar tiles always get a
    // number; amount_known flags unparseable amounts.
    const helioAmountKnown = typeof meta.amount === "number";
    const properties = {
        $insert_id: transactionId,
        source: "helio",
        raw_event_type: helioEventType,
        amount_usd: helioAmountKnown ? meta.amount : 0,
        amount_known: helioAmountKnown,
        instance_id_missing: !instanceId,
        plan_id: tx.paylinkId || undefined,
        // PII NOT forwarded: customerDetails, senderPK, recipientPK, transactionSignature
    };

    // Phase 39-XX — payment context for percentage-based bounty calculation.
    // All current Helio paylinks are USDC; treated 1:1 with USD for bounty math.
    // Note: Helio's meta.amount may be net-of-platform-fee depending on paylink
    // configuration. If referrers ever report "less than 25% of sticker price",
    // verify against the paylink-level pricing field instead.
    const amountUsdc = typeof meta.amount === "number" && meta.amount > 0 ? meta.amount : null;
    const payment = amountUsdc != null
        ? { source: 'helio', currency: 'USDC', amountNative: amountUsdc }
        : null;

    // Phase 39-04a — attribution stamping + bounty creation on subscription_activated.
    // Additive: wrapped in try/catch so PostHog forwarding is never blocked.
    const referrerProps = await stampAttributionAndCreateBounty(env, instanceId, normalizedEvent, payment);
    Object.assign(properties, referrerProps);

    // Phase 39-04b — refund handling: cancel pending/queued-review bounty if a refund
    // (or cancellation within the 14d window) fires. eligible/paid bounties are NOT
    // auto-clawed-back — they're console-logged for manual operator review.
    const refundProps = await cancelBountyOnRefund(env, instanceId, normalizedEvent);
    Object.assign(properties, refundProps);

    const result = await forwardToPostHog(
        env.POSTHOG_API_KEY,
        normalizedEvent,
        distinctId,
        properties
    );

    if (result.ok) {
        return json({ ok: true, forwarded: true, event: normalizedEvent }, 200);
    }

    console.error(`[helio-webhook] forward failed: ${result.error}`);
    return json({ ok: false, error: result.error }, 503);
}

/**
 * Phase 39-04a — Look up install attribution and create a bounty record.
 *
 * Returns properties to merge into the PostHog `subscription_activated` event:
 *   - referrer_instance_id, referrer_code, bounty_state, bounty_id (when matched)
 *   - {} (empty) when no attribution found, no instanceId, or non-activation event
 *
 * NEVER throws — all errors are caught and logged. PostHog forwarding must
 * not be blocked by attribution lookup failures.
 *
 * Used by both handleWhopWebhook and handleHelioWebhook.
 */
async function stampAttributionAndCreateBounty(env, instanceId, normalizedEvent, payment) {
    if (!instanceId || normalizedEvent !== 'subscription_activated') return {};
    if (!env || !env.INSTALL_ATTRIBUTION) return {};

    try {
        const attrRaw = await env.INSTALL_ATTRIBUTION.get(`install:${instanceId}`);
        if (!attrRaw) return {};

        let attr;
        try { attr = JSON.parse(attrRaw); } catch (_) { return {}; }
        if (!attr || !attr.matched || !attr.referrer_instance_id) return {};

        const props = {
            referrer_instance_id: attr.referrer_instance_id,
            referrer_code: attr.referrer_code || null,
        };

        // Resolve referrer wallet from REFERRAL_CODES forward map
        let referrerWallet = null;
        if (attr.referrer_code && env.REFERRAL_CODES) {
            try {
                const codeRaw = await env.REFERRAL_CODES.get(`code:${attr.referrer_code}`);
                if (codeRaw) {
                    const codeRec = JSON.parse(codeRaw);
                    referrerWallet = codeRec?.wallet || null;
                }
            } catch (e) {
                console.warn('[Bounty] referrer wallet lookup failed:', e?.message);
            }
        }

        if (env.BOUNTY_LEDGER) {
            const bounty = await createBounty(env, {
                payerInstanceId: instanceId,
                referrerInstanceId: attr.referrer_instance_id,
                referrerCode: attr.referrer_code || null,
                referrerWallet,
                payment,
            });
            props.bounty_state = bounty.state;
            props.bounty_id = bounty.bountyId;
            console.log(`[Bounty] state=${bounty.state} id=${bounty.bountyId} payer=${instanceId} referrer=${attr.referrer_code || attr.referrer_instance_id} wallet=${referrerWallet || 'none'}`);
        }

        return props;
    } catch (e) {
        console.warn('[Bounty] attribution stamp failed (soft-fail):', e?.message);
        return {};
    }
}

/**
 * Phase 39-04b — Cancel a pending/queued-review bounty when a refund or
 * within-window cancellation webhook fires.
 *
 * Triggers on normalizedEvent ∈ {'subscription_refunded', 'subscription_cancelled'}.
 * subscription_cancelled is included because Helio emits ENDED for cancellations
 * within the 14d window and we should not pay the bounty in that case.
 *
 * State transitions:
 *   pending → cancelled        (refund within 14d window — clean clawback)
 *   queued-review → cancelled  (refund before operator-approved manual move)
 *   eligible → console.warn    (refund after 14d window — manual operator action needed; do NOT auto-claw-back)
 *   paid → console.warn        (refund after payout — operator must reverse manually)
 *
 * Returns {bounty_state} prop to merge into PostHog event when cancellation fires,
 * or {} otherwise. NEVER throws — all errors are caught.
 */
async function cancelBountyOnRefund(env, instanceId, normalizedEvent) {
    if (!instanceId || !env || !env.BOUNTY_LEDGER) return {};
    if (normalizedEvent !== 'subscription_refunded' && normalizedEvent !== 'subscription_cancelled') return {};

    try {
        const payerKey = `bounty:payer:${instanceId}`;
        const payerRaw = await env.BOUNTY_LEDGER.get(payerKey);
        if (!payerRaw) return {};

        let payer;
        try { payer = JSON.parse(payerRaw); } catch (_) { return {}; }
        if (!payer || !payer.bountyId || !payer.ref) return {};

        if (payer.state === 'pending' || payer.state === 'queued-review') {
            const recordRaw = await env.BOUNTY_LEDGER.get(payer.ref);
            if (!recordRaw) {
                console.warn(`[Bounty] refund: payer index points at ${payer.ref} but record missing for payer=${instanceId}`);
                return {};
            }
            let record;
            try { record = JSON.parse(recordRaw); } catch (_) { return {}; }
            if (!record) return {};

            record.state = 'cancelled';
            record.cancelledAt = Date.now();
            record.cancellationReason = `refund-webhook:${normalizedEvent}`;

            await env.BOUNTY_LEDGER.put(`bounty:cancelled:${record.bountyId}`, JSON.stringify(record));
            await env.BOUNTY_LEDGER.delete(payer.ref);
            await env.BOUNTY_LEDGER.put(payerKey, JSON.stringify({
                bountyId: record.bountyId,
                state: 'cancelled',
                ref: `bounty:cancelled:${record.bountyId}`,
            }));

            console.log(`[Bounty] cancelled ${record.bountyId} due to ${normalizedEvent} (was state=${payer.state})`);
            return { bounty_state: 'cancelled', bounty_id: record.bountyId };
        }

        if (payer.state === 'eligible' || payer.state === 'paid') {
            console.warn(`[Bounty] LATE-REFUND payer=${instanceId} bounty=${payer.bountyId} state=${payer.state} — manual operator clawback required`);
            return { bounty_state: `late-refund-${payer.state}`, bounty_id: payer.bountyId };
        }

        // already cancelled / unknown state — no-op
        return {};
    } catch (e) {
        console.warn('[Bounty] refund handling failed (soft-fail):', e?.message);
        return {};
    }
}

/**
 * Phase 39-04b — Cron sweep that promotes bounty:pending:* → bounty:eligible:*
 * once now >= record.eligibleAt (14 days after creation, no refund fired).
 *
 * Bounded work per invocation:
 *   - KV list capped at SWEEP_LIST_LIMIT entries
 *   - At most SWEEP_PROMOTE_LIMIT promotions per run (CPU budget guard)
 * The 6h cron cadence + 14d delay provides ample slack to sweep at scale.
 */
const SWEEP_LIST_LIMIT = 1000;
const SWEEP_PROMOTE_LIMIT = 200;
async function sweepBounties(env) {
    if (!env || !env.BOUNTY_LEDGER) {
        console.warn('[Bounty Sweep] BOUNTY_LEDGER not bound; skipping');
        return { promoted: 0, scanned: 0 };
    }
    const now = Date.now();
    const list = await env.BOUNTY_LEDGER.list({ prefix: 'bounty:pending:', limit: SWEEP_LIST_LIMIT });
    let promoted = 0;
    let scanned = 0;
    for (const key of list.keys) {
        if (promoted >= SWEEP_PROMOTE_LIMIT) {
            console.log(`[Bounty Sweep] promote-limit reached (${SWEEP_PROMOTE_LIMIT}); deferring remainder to next run`);
            break;
        }
        scanned++;
        const raw = await env.BOUNTY_LEDGER.get(key.name);
        if (!raw) continue;
        let record;
        try { record = JSON.parse(raw); } catch (_) { continue; }
        if (!record || !record.bountyId || !record.eligibleAt) continue;
        if (now < record.eligibleAt) continue;

        record.state = 'eligible';
        record.eligibleAtConfirmed = now;

        try {
            await env.BOUNTY_LEDGER.put(`bounty:eligible:${record.bountyId}`, JSON.stringify(record));
            await env.BOUNTY_LEDGER.delete(key.name);
            if (record.payerInstanceId) {
                await env.BOUNTY_LEDGER.put(
                    `bounty:payer:${record.payerInstanceId}`,
                    JSON.stringify({ bountyId: record.bountyId, state: 'eligible', ref: `bounty:eligible:${record.bountyId}` })
                );
            }
            promoted++;
        } catch (e) {
            console.warn(`[Bounty Sweep] promotion failed for ${record.bountyId}:`, e?.message);
        }
    }
    console.log(`[Bounty Sweep] scanned=${scanned} promoted=${promoted} (pending→eligible) listSize=${list.keys.length}`);
    return { promoted, scanned };
}

/**
 * Phase 39-04b — Operator endpoint auth.
 * Requires `x-zero-admin-token` header to match env.ADMIN_TOKEN exactly
 * (constant-time comparison). ADMIN_TOKEN is a worker secret set via
 * `npx wrangler secret put ADMIN_TOKEN`.
 */
function isAdminAuthorized(request, env) {
    const token = request.headers.get('x-zero-admin-token');
    if (!token || !env || !env.ADMIN_TOKEN) return false;
    return timingSafeEqualString(token, env.ADMIN_TOKEN);
}

/**
 * Phase 39-04b — GET /bounty/eligible
 * Returns CSV of all eligible-state bounties for operator weekly batch payout.
 * Gated by ADMIN_TOKEN. Caller imports the CSV into their payout tool, runs
 * SOL transfers, then calls POST /bounty/mark-paid with the resulting txSignatures.
 */
async function handleBountyEligibleCsv(request, env) {
    if (!isAdminAuthorized(request, env)) return json({ ok: false, error: 'unauthorized' }, 401);
    if (!env.BOUNTY_LEDGER) return json({ ok: false, error: 'BOUNTY_LEDGER not bound' }, 500);

    const list = await env.BOUNTY_LEDGER.list({ prefix: 'bounty:eligible:', limit: 1000 });
    const rows = ['bountyId,referrerWallet,amountSol,referrerCode,payerInstanceId,createdAt,eligibleAt,paymentSource,paymentCurrency,paymentAmountNative,bountyPercentage,solPriceAtConversion,priceSource,schemaVersion'];
    for (const key of list.keys) {
        const raw = await env.BOUNTY_LEDGER.get(key.name);
        if (!raw) continue;
        let r;
        try { r = JSON.parse(raw); } catch (_) { continue; }
        if (!r) continue;
        const csvSafe = (v) => {
            if (v === null || v === undefined) return '';
            const s = String(v);
            return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        };
        rows.push([
            csvSafe(r.bountyId),
            csvSafe(r.referrerWallet),
            csvSafe(r.amountSol),
            csvSafe(r.referrerCode),
            csvSafe(r.payerInstanceId),
            csvSafe(r.createdAt),
            csvSafe(r.eligibleAt),
            csvSafe(r.paymentSource),
            csvSafe(r.paymentCurrency),
            csvSafe(r.paymentAmountNative),
            csvSafe(r.bountyPercentage),
            csvSafe(r.solPriceAtConversion),
            csvSafe(r.priceSource ?? 'legacy-fixed'),
            csvSafe(r.schemaVersion ?? 1),
        ].join(','));
    }
    return new Response(rows.join('\n'), {
        status: 200,
        headers: {
            'content-type': 'text/csv; charset=utf-8',
            'content-disposition': 'attachment; filename="zero-bounties-eligible.csv"',
        },
    });
}

/**
 * Phase 39-04b — POST /bounty/mark-paid
 * Body: { bountyIds: string[], txSignatures: string[] } (parallel arrays).
 * Transitions each listed bounty from eligible → paid, stamping paidAt + txSignature.
 * Gated by ADMIN_TOKEN. Idempotent per-id: re-marking an already-paid bounty
 * returns ok:false for that id but does not corrupt state.
 */
async function handleBountyMarkPaid(request, env) {
    if (!isAdminAuthorized(request, env)) return json({ ok: false, error: 'unauthorized' }, 401);
    if (!env.BOUNTY_LEDGER) return json({ ok: false, error: 'BOUNTY_LEDGER not bound' }, 500);

    let body;
    try { body = await request.json(); } catch (_) { return json({ ok: false, error: 'invalid JSON body' }, 400); }
    const { bountyIds, txSignatures } = body || {};
    if (!Array.isArray(bountyIds) || !Array.isArray(txSignatures) || bountyIds.length !== txSignatures.length) {
        return json({ ok: false, error: 'bountyIds and txSignatures must be arrays of equal length' }, 400);
    }
    if (bountyIds.length === 0) {
        return json({ ok: false, error: 'empty bountyIds' }, 400);
    }
    if (bountyIds.length > 500) {
        return json({ ok: false, error: 'batch too large (max 500)' }, 400);
    }

    const results = [];
    for (let i = 0; i < bountyIds.length; i++) {
        const id = bountyIds[i];
        const sig = txSignatures[i];
        if (!id || !sig || typeof id !== 'string' || typeof sig !== 'string') {
            results.push({ id: id || null, ok: false, error: 'invalid id or signature' });
            continue;
        }
        const fromKey = `bounty:eligible:${id}`;
        const raw = await env.BOUNTY_LEDGER.get(fromKey);
        if (!raw) {
            results.push({ id, ok: false, error: 'not found in eligible state' });
            continue;
        }
        let r;
        try { r = JSON.parse(raw); } catch (_) { results.push({ id, ok: false, error: 'corrupt record' }); continue; }
        if (!r) { results.push({ id, ok: false, error: 'corrupt record' }); continue; }

        r.state = 'paid';
        r.paidAt = Date.now();
        r.txSignature = sig;
        r.payoutTxSig = sig; // alias for plan-spec naming consistency

        try {
            await env.BOUNTY_LEDGER.put(`bounty:paid:${id}`, JSON.stringify(r));
            await env.BOUNTY_LEDGER.delete(fromKey);
            if (r.payerInstanceId) {
                await env.BOUNTY_LEDGER.put(
                    `bounty:payer:${r.payerInstanceId}`,
                    JSON.stringify({ bountyId: id, state: 'paid', ref: `bounty:paid:${id}` })
                );
            }
            console.log(`[Bounty] paid ${id} txSig=${sig.slice(0, 12)}... wallet=${r.referrerWallet || 'none'}`);
            results.push({ id, ok: true, txSignature: sig });
        } catch (e) {
            console.warn(`[Bounty] mark-paid KV write failed for ${id}:`, e?.message);
            results.push({ id, ok: false, error: e?.message || 'KV write failed' });
        }
    }
    return json({ ok: true, results });
}

/**
 * Phase 39-04b — GET /bounty/stats?instanceId=<id>
 * Public endpoint (NO ADMIN_TOKEN required) that returns the user's referral
 * stats for the Settings panel (consumed by Plan 39-05).
 *
 * Filters strictly by referrerInstanceId === <requested instanceId> so users
 * only see their own bounty counts. instanceId acts as soft-auth (T-39-04b-05).
 */
async function handleBountyStats(request, env) {
    const url = new URL(request.url);
    const instanceId = url.searchParams.get('instanceId');
    if (!instanceId) return json({ ok: false, error: 'missing instanceId' }, 400);
    if (!env.BOUNTY_LEDGER) return json({ ok: true, stats: { pending: 0, eligible: 0, paid: 0, queuedReview: 0, cancelled: 0, totalSolPaid: 0 }, code: null });

    let ownCode = null;
    if (env.REFERRAL_CODES) {
        try {
            const codeRaw = await env.REFERRAL_CODES.get(`instance:${instanceId}`);
            ownCode = codeRaw || null;
        } catch (_) { /* soft-fail */ }
    }

    const stats = { pending: 0, eligible: 0, paid: 0, queuedReview: 0, cancelled: 0, totalSolPaid: 0 };
    const stateMap = {
        'pending': 'pending',
        'eligible': 'eligible',
        'paid': 'paid',
        'queued-review': 'queuedReview',
        'cancelled': 'cancelled',
    };
    for (const stateKey of Object.keys(stateMap)) {
        const list = await env.BOUNTY_LEDGER.list({ prefix: `bounty:${stateKey}:`, limit: 1000 });
        for (const key of list.keys) {
            const raw = await env.BOUNTY_LEDGER.get(key.name);
            if (!raw) continue;
            let r;
            try { r = JSON.parse(raw); } catch (_) { continue; }
            if (!r || r.referrerInstanceId !== instanceId) continue;
            stats[stateMap[stateKey]]++;
            if (stateKey === 'paid') stats.totalSolPaid += (r.amountSol || 0);
        }
    }
    return json({ ok: true, stats, code: ownCode });
}

// ─────────────────────────────────────────────────────────────────────────────
// Funnel Analytics — PostHog HogQL Aggregator
// ─────────────────────────────────────────────────────────────────────────────
// Admin-gated endpoints that query PostHog Query API in parallel and return
// analysis-ready JSON / CSV. Designed for the operator to answer "where's the
// funnel leaking today?" in 60s without manually building PostHog funnels.
//
// Required worker secrets:
//   - POSTHOG_PERSONAL_API_KEY  (personal read-only key, NOT the project ingest key)
//   - POSTHOG_PROJECT_ID         (numeric PostHog project id)
//   - ADMIN_TOKEN                (already used by /bounty/eligible)
// ─────────────────────────────────────────────────────────────────────────────

const POSTHOG_QUERY_HOST = 'https://us.posthog.com';
const POSTHOG_QUERY_TIMEOUT_MS = 15000;

/**
 * Build the canonical HogQL query set for the funnel snapshot.
 *
 * Each entry: { slot, label, query }. `slot` is the JSON key the caller
 * deposits the scalar result under. `query` returns a single column named
 * `value` so the result extractor is uniform.
 *
 * IMPORTANT: All cohort queries use `count(distinct distinct_id)` because the
 * operator needs PER-USER metrics, not raw event counts (a single user firing
 * `paywall_impression` 5x must count as 1).
 *
 * Event-name notes:
 *   - `welcome_viewed` — emitted by welcome.bundle.js when the welcome page renders
 *   - `aha_first_trade` — canonical event per analytics-events.js EVENTS.AHA_FIRST_TRADE
 *   - `trust_scan_performed` — alias for $trust_score_scan / scanner_lookup_performed
 *     (the snapshot uses an OR-match across both names for robustness)
 */
function buildFunnelSnapshotQueries(windowDays) {
    const W = Number.isFinite(windowDays) && windowDays > 0 ? Math.min(windowDays, 365) : 30;
    const SINCE = `timestamp >= now() - INTERVAL ${W} DAY`;

    return [
        {
            slot: 'installs',
            label: 'cohort_totals.installs',
            // Treat install as: a distinct_id whose FIRST-EVER event is in window
            // (proxy for "new install"). Also union with explicit install events.
            query: `
                SELECT count(distinct distinct_id) AS value
                FROM events
                WHERE ${SINCE}
                  AND event IN ('extension_installed', '$browser_extension_install', 'welcome_viewed', 'user_created')
            `,
        },
        {
            slot: 'welcome_viewed',
            label: 'cohort_totals.welcome_viewed',
            query: `
                SELECT count(distinct distinct_id) AS value
                FROM events
                WHERE ${SINCE} AND event = 'welcome_viewed'
            `,
        },
        {
            slot: 'aha_first_trade_reached',
            label: 'cohort_totals.aha_first_trade_reached',
            query: `
                SELECT count(distinct distinct_id) AS value
                FROM events
                WHERE ${SINCE} AND event = 'aha_first_trade'
            `,
        },
        {
            slot: 'trust_scan_performed',
            label: 'cohort_totals.trust_scan_performed',
            query: `
                SELECT count(distinct distinct_id) AS value
                FROM events
                WHERE ${SINCE}
                  AND event IN ('trust_scan_performed', 'scanner_lookup_performed', '$trust_score_scan', 'aha_trust_score')
            `,
        },
        {
            slot: 'trial_started',
            label: 'cohort_totals.trial_started',
            query: `
                SELECT count(distinct distinct_id) AS value
                FROM events
                WHERE ${SINCE}
                  AND event IN ('trial_started', 'trial_auto_started')
            `,
        },
        {
            slot: 'paywall_impressions',
            label: 'cohort_totals.paywall_impressions',
            query: `
                SELECT count(distinct distinct_id) AS value
                FROM events
                WHERE ${SINCE} AND event = 'paywall_impression'
            `,
        },
        {
            slot: 'upgrade_clicks',
            label: 'cohort_totals.upgrade_clicks',
            query: `
                SELECT count(distinct distinct_id) AS value
                FROM events
                WHERE ${SINCE} AND event = 'upgrade_click'
            `,
        },
        {
            slot: 'subscription_activated',
            label: 'cohort_totals.subscription_activated',
            query: `
                SELECT count(distinct distinct_id) AS value
                FROM events
                WHERE ${SINCE}
                  AND event IN ('subscription_activated', 'elite_activated', 'plan_upgraded')
            `,
        },
        // ── Retention ─────────────────────────────────────────────────────────
        // D2: users whose first event was 24-48h before their next event
        // (i.e. they came back the day after install).
        {
            slot: 'd2_returners',
            label: 'retention.d2_returners',
            query: `
                SELECT count(distinct first_seen.distinct_id) AS value
                FROM (
                    SELECT distinct_id, min(timestamp) AS first_ts
                    FROM events
                    WHERE ${SINCE}
                    GROUP BY distinct_id
                ) AS first_seen
                INNER JOIN events AS e
                  ON e.distinct_id = first_seen.distinct_id
                WHERE e.timestamp >= first_seen.first_ts + INTERVAL 24 HOUR
                  AND e.timestamp <  first_seen.first_ts + INTERVAL 48 HOUR
            `,
        },
        {
            slot: 'd7_returners',
            label: 'retention.d7_returners',
            query: `
                SELECT count(distinct first_seen.distinct_id) AS value
                FROM (
                    SELECT distinct_id, min(timestamp) AS first_ts
                    FROM events
                    WHERE ${SINCE}
                    GROUP BY distinct_id
                ) AS first_seen
                INNER JOIN events AS e
                  ON e.distinct_id = first_seen.distinct_id
                WHERE e.timestamp >= first_seen.first_ts + INTERVAL 7 DAY
                  AND e.timestamp <  first_seen.first_ts + INTERVAL 8 DAY
            `,
        },
        // ── Diagnostics ───────────────────────────────────────────────────────
        // % of revenue-funnel events that came in without an instance_id property
        // attached. Should be < 5%. Spikes indicate broken instrumentation.
        {
            slot: 'diag_missing_instance_total',
            label: 'diagnostics.missing_instance.total',
            query: `
                SELECT count() AS value
                FROM events
                WHERE ${SINCE}
                  AND event IN ('paywall_impression', 'upgrade_click', 'subscription_activated')
            `,
        },
        {
            slot: 'diag_missing_instance_null',
            label: 'diagnostics.missing_instance.null',
            query: `
                SELECT count() AS value
                FROM events
                WHERE ${SINCE}
                  AND event IN ('paywall_impression', 'upgrade_click', 'subscription_activated')
                  AND (properties.instance_id IS NULL OR properties.instance_id = '')
            `,
        },
        // Anonymous subscription_activated — should be near-zero. If non-zero,
        // there's an attribution leak (user upgraded without an instance_id).
        {
            slot: 'diag_anon_subscription_activated',
            label: 'diagnostics.anon_subscription_activated_count',
            query: `
                SELECT count(distinct distinct_id) AS value
                FROM events
                WHERE ${SINCE}
                  AND event = 'subscription_activated'
                  AND (distinct_id LIKE 'anon_%' OR distinct_id LIKE '$anon_%')
            `,
        },
    ];
}

/**
 * Execute a single HogQL query against PostHog Query API. Returns
 * { ok, value, error, status }. Never throws.
 *
 * On rate-limit (429) or other non-2xx, returns ok:false with status info so
 * the caller can surface it in the `errors` array without retry-looping.
 */
async function executeHogQL(env, queryString) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), POSTHOG_QUERY_TIMEOUT_MS);
    try {
        const url = `${POSTHOG_QUERY_HOST}/api/projects/${env.POSTHOG_PROJECT_ID}/query/`;
        const res = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${env.POSTHOG_PERSONAL_API_KEY}`,
            },
            body: JSON.stringify({
                query: {
                    kind: 'HogQLQuery',
                    query: queryString,
                },
            }),
            signal: controller.signal,
        });
        if (!res.ok) {
            const text = await res.text().catch(() => '');
            return { ok: false, status: res.status, error: `posthog_${res.status}: ${text.slice(0, 200)}` };
        }
        const data = await res.json();
        // Query API returns { results: [[value]], columns: ['value'], ... }
        const results = data?.results;
        if (Array.isArray(results) && results.length > 0 && Array.isArray(results[0])) {
            const v = results[0][0];
            const num = typeof v === 'number' ? v : Number(v);
            return { ok: true, value: Number.isFinite(num) ? num : 0 };
        }
        // Empty result set is legitimate (0 matching rows).
        return { ok: true, value: 0 };
    } catch (e) {
        const msg = e?.name === 'AbortError' ? 'timeout' : (e?.message || 'unknown');
        return { ok: false, status: 0, error: msg };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Compute "X / Y" as a fixed-2 percent string, or '0.00%' if Y is zero.
 * Used to project the conversion ratios from cohort scalars.
 */
function pctOf(num, denom) {
    if (!denom || denom <= 0) return '0.00%';
    const v = (num / denom) * 100;
    if (!Number.isFinite(v)) return '0.00%';
    return `${v.toFixed(2)}%`;
}

/**
 * GET /analytics/funnel-snapshot?window=30
 *
 * Admin-gated. Runs N=13 HogQL queries in parallel against PostHog and
 * assembles a funnel snapshot. Individual query failures are tolerated —
 * the slot is set to null and an entry is added to `errors[]`. The endpoint
 * itself only fails on auth or completely missing PostHog config.
 */
async function handleFunnelSnapshot(request, env) {
    if (!isAdminAuthorized(request, env)) {
        return json({ ok: false, error: 'unauthorized' }, 401);
    }
    if (!env.POSTHOG_PERSONAL_API_KEY) {
        return json({
            ok: false,
            error: 'POSTHOG_PERSONAL_API_KEY not configured',
            hint: 'Run: npx wrangler secret put POSTHOG_PERSONAL_API_KEY (paste a read-only personal API key from posthog.com → Personal API Keys).',
        }, 503);
    }
    if (!env.POSTHOG_PROJECT_ID) {
        return json({
            ok: false,
            error: 'POSTHOG_PROJECT_ID not configured',
            hint: 'Run: npx wrangler secret put POSTHOG_PROJECT_ID (your numeric PostHog project id; find it in posthog.com → Project Settings).',
        }, 503);
    }

    const url = new URL(request.url);
    const windowParam = parseInt(url.searchParams.get('window') || '30', 10);
    const windowDays = Number.isFinite(windowParam) && windowParam > 0 ? windowParam : 30;

    const queries = buildFunnelSnapshotQueries(windowDays);

    // Fire all queries in parallel; collect errors per-slot.
    const settled = await Promise.all(
        queries.map(q => executeHogQL(env, q.query).then(r => ({ ...r, slot: q.slot, label: q.label })))
    );

    const slots = {};
    const errors = [];
    for (const r of settled) {
        if (r.ok) {
            slots[r.slot] = r.value;
        } else {
            slots[r.slot] = null;
            errors.push({ slot: r.slot, label: r.label, status: r.status, error: r.error });
        }
    }

    const cohortTotals = {
        installs: slots.installs,
        welcome_viewed: slots.welcome_viewed,
        aha_first_trade_reached: slots.aha_first_trade_reached,
        trust_scan_performed: slots.trust_scan_performed,
        trial_started: slots.trial_started,
        paywall_impressions: slots.paywall_impressions,
        upgrade_clicks: slots.upgrade_clicks,
        subscription_activated: slots.subscription_activated,
    };

    const funnelConversion = {
        install_to_welcome: pctOf(slots.welcome_viewed, slots.installs),
        welcome_to_aha: pctOf(slots.aha_first_trade_reached, slots.welcome_viewed),
        aha_to_trial: pctOf(slots.trial_started, slots.aha_first_trade_reached),
        trial_to_paywall: pctOf(slots.paywall_impressions, slots.trial_started),
        paywall_to_click: pctOf(slots.upgrade_clicks, slots.paywall_impressions),
        click_to_paid: pctOf(slots.subscription_activated, slots.upgrade_clicks),
        install_to_paid: pctOf(slots.subscription_activated, slots.installs),
    };

    const retention = {
        d2_returners_pct: pctOf(slots.d2_returners, slots.installs),
        d7_returners_pct: pctOf(slots.d7_returners, slots.installs),
    };

    const diagnostics = {
        events_with_missing_instance_id_pct: pctOf(slots.diag_missing_instance_null, slots.diag_missing_instance_total),
        anon_subscription_activated_count: slots.diag_anon_subscription_activated,
    };

    return json({
        ok: true,
        generated_at: new Date().toISOString(),
        window_days: windowDays,
        cohort_totals: cohortTotals,
        funnel_conversion: funnelConversion,
        retention,
        diagnostics,
        errors: errors.length ? errors : undefined,
    });
}

/**
 * Cohort definitions — each returns a HogQL query that yields distinct_id rows
 * for the named cohort. The CSV builder then joins each distinct_id back to
 * EMAIL_LIST by scanning records whose `instanceId` matches.
 *
 * Cohorts (per spec):
 *   - one_and_done: installed but did NOT reach aha_first_trade
 *   - aha_no_trial: reached aha but did NOT start a trial
 *   - trial_no_pay: started trial but never subscription_activated
 *   - paid_active:  subscription_activated, no plan_cancelled after
 *   - paid_churned: subscription_activated AND later plan_cancelled
 */
function buildCohortQuery(cohort, windowDays) {
    const W = Number.isFinite(windowDays) && windowDays > 0 ? Math.min(windowDays, 365) : 90;
    const SINCE = `timestamp >= now() - INTERVAL ${W} DAY`;

    switch (cohort) {
        case 'one_and_done':
            return `
                SELECT
                    distinct_id,
                    min(timestamp) AS first_seen,
                    max(timestamp) AS last_seen
                FROM events
                WHERE ${SINCE}
                  AND event IN ('extension_installed', '$browser_extension_install', 'welcome_viewed', 'user_created')
                GROUP BY distinct_id
                HAVING distinct_id NOT IN (
                    SELECT distinct_id FROM events WHERE ${SINCE} AND event = 'aha_first_trade'
                )
            `;
        case 'aha_no_trial':
            return `
                SELECT
                    distinct_id,
                    min(timestamp) AS first_seen,
                    max(timestamp) AS last_seen
                FROM events
                WHERE ${SINCE} AND event = 'aha_first_trade'
                GROUP BY distinct_id
                HAVING distinct_id NOT IN (
                    SELECT distinct_id FROM events
                    WHERE ${SINCE} AND event IN ('trial_started', 'trial_auto_started')
                )
            `;
        case 'trial_no_pay':
            return `
                SELECT
                    distinct_id,
                    min(timestamp) AS first_seen,
                    max(timestamp) AS last_seen
                FROM events
                WHERE ${SINCE} AND event IN ('trial_started', 'trial_auto_started')
                GROUP BY distinct_id
                HAVING distinct_id NOT IN (
                    SELECT distinct_id FROM events
                    WHERE ${SINCE} AND event IN ('subscription_activated', 'elite_activated', 'plan_upgraded')
                )
            `;
        case 'paid_active':
            return `
                SELECT
                    distinct_id,
                    min(timestamp) AS first_seen,
                    max(timestamp) AS last_seen
                FROM events
                WHERE ${SINCE} AND event IN ('subscription_activated', 'elite_activated', 'plan_upgraded')
                GROUP BY distinct_id
                HAVING distinct_id NOT IN (
                    SELECT distinct_id FROM events WHERE ${SINCE} AND event = 'plan_cancelled'
                )
            `;
        case 'paid_churned':
            return `
                SELECT
                    distinct_id,
                    min(timestamp) AS first_seen,
                    max(timestamp) AS last_seen
                FROM events
                WHERE ${SINCE} AND event = 'plan_cancelled'
                GROUP BY distinct_id
            `;
        default:
            return null;
    }
}

/**
 * Execute a cohort HogQL query and return rows as
 * [{ distinct_id, first_seen, last_seen }, ...].
 */
async function executeCohortQuery(env, queryString) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), POSTHOG_QUERY_TIMEOUT_MS);
    try {
        const url = `${POSTHOG_QUERY_HOST}/api/projects/${env.POSTHOG_PROJECT_ID}/query/`;
        const res = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${env.POSTHOG_PERSONAL_API_KEY}`,
            },
            body: JSON.stringify({ query: { kind: 'HogQLQuery', query: queryString } }),
            signal: controller.signal,
        });
        if (!res.ok) {
            const text = await res.text().catch(() => '');
            return { ok: false, status: res.status, error: `posthog_${res.status}: ${text.slice(0, 200)}` };
        }
        const data = await res.json();
        const rows = Array.isArray(data?.results) ? data.results : [];
        return {
            ok: true,
            rows: rows.map(r => ({
                distinct_id: String(r[0] ?? ''),
                first_seen: r[1] ?? '',
                last_seen: r[2] ?? '',
            })),
        };
    } catch (e) {
        const msg = e?.name === 'AbortError' ? 'timeout' : (e?.message || 'unknown');
        return { ok: false, status: 0, error: msg };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Build an index of instanceId → email by scanning EMAIL_LIST. Bounded scan
 * (max 1000 keys) is fine — for now the email list is small; if it grows past
 * 1000 we'll need a reverse index keyed by instance_id.
 */
async function loadEmailListIndex(env) {
    if (!env.EMAIL_LIST) return new Map();
    const index = new Map(); // instanceId → { email, subscribedAt, unsubscribed }
    let cursor = undefined;
    let pages = 0;
    while (pages < 10) { // 10 pages * 1000 = 10k email cap
        const list = await env.EMAIL_LIST.list({ prefix: 'email:', limit: 1000, cursor });
        for (const key of list.keys) {
            const raw = await env.EMAIL_LIST.get(key.name);
            if (!raw) continue;
            let rec;
            try { rec = JSON.parse(raw); } catch (_) { continue; }
            if (!rec || !rec.email) continue;
            if (rec.unsubscribed) continue; // exclude unsubscribed from outreach
            if (rec.instanceId) {
                index.set(rec.instanceId, {
                    email: rec.email,
                    subscribedAt: rec.subscribedAt || null,
                });
            }
        }
        if (list.list_complete || !list.cursor) break;
        cursor = list.cursor;
        pages++;
    }
    return index;
}

/**
 * GET /analytics/cohort-emails?cohort=NAME&window=90
 *
 * Admin-gated. Runs the cohort HogQL query, then joins each row's distinct_id
 * to an email address via EMAIL_LIST (matched by instanceId). Returns CSV
 * suitable for paste-into-Resend manual outreach.
 *
 * NOTE: distinct_id in PostHog == instanceId for our extension's events. If
 * a user emailed in via the welcome form but never installed (no instanceId
 * stamped on the email record), they won't appear in cohort exports — they
 * never produced any PostHog events to be cohort-matched against.
 */
async function handleCohortEmails(request, env) {
    if (!isAdminAuthorized(request, env)) {
        return json({ ok: false, error: 'unauthorized' }, 401);
    }
    if (!env.POSTHOG_PERSONAL_API_KEY || !env.POSTHOG_PROJECT_ID) {
        return json({
            ok: false,
            error: 'POSTHOG_PERSONAL_API_KEY or POSTHOG_PROJECT_ID not configured',
            hint: 'Run: npx wrangler secret put POSTHOG_PERSONAL_API_KEY  AND  npx wrangler secret put POSTHOG_PROJECT_ID',
        }, 503);
    }
    if (!env.EMAIL_LIST) {
        return json({ ok: false, error: 'EMAIL_LIST KV not bound' }, 500);
    }

    const url = new URL(request.url);
    const cohort = (url.searchParams.get('cohort') || '').trim();
    const windowParam = parseInt(url.searchParams.get('window') || '90', 10);
    const windowDays = Number.isFinite(windowParam) && windowParam > 0 ? windowParam : 90;

    const queryString = buildCohortQuery(cohort, windowDays);
    if (!queryString) {
        return json({
            ok: false,
            error: 'invalid cohort',
            valid: ['one_and_done', 'aha_no_trial', 'trial_no_pay', 'paid_active', 'paid_churned'],
        }, 400);
    }

    const [cohortResult, emailIndex] = await Promise.all([
        executeCohortQuery(env, queryString),
        loadEmailListIndex(env),
    ]);

    if (!cohortResult.ok) {
        return json({ ok: false, error: cohortResult.error, status: cohortResult.status }, 502);
    }

    // CSV escape — same pattern as /bounty/eligible
    const csvSafe = (v) => {
        if (v === null || v === undefined) return '';
        const s = String(v);
        return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };

    const rows = ['email,distinct_id,first_seen,last_seen,cohort_reason'];
    let matched = 0;
    for (const r of cohortResult.rows) {
        const emailEntry = emailIndex.get(r.distinct_id);
        if (!emailEntry) continue; // no email on file for this user — skip
        matched++;
        rows.push([
            csvSafe(emailEntry.email),
            csvSafe(r.distinct_id),
            csvSafe(r.first_seen),
            csvSafe(r.last_seen),
            csvSafe(cohort),
        ].join(','));
    }

    return new Response(rows.join('\n'), {
        status: 200,
        headers: {
            'content-type': 'text/csv; charset=utf-8',
            'content-disposition': `attachment; filename="zero-cohort-${cohort}.csv"`,
            'x-zero-cohort-rows': String(cohortResult.rows.length),
            'x-zero-emails-matched': String(matched),
        },
    });
}

/**
 * Build the public Helio pay-link URL from an API id.
 */
function buildHelioPaylinkUrl(id) {
    return `${HELIO_PAYLINK_URL_PREFIX}${id}`;
}

/**
 * Per-IP rate limit using KV. 30 requests per 60-second window.
 */
async function checkHelioCreateLinkRate(env, ip) {
    if (!env.MARKET_PULSE_KV) return true;
    const key = `rate:helio-create:${ip}`;
    const current = await env.MARKET_PULSE_KV.get(key);
    const count = current ? parseInt(current, 10) : 0;
    if (count >= 30) return false;
    await env.MARKET_PULSE_KV.put(key, String(count + 1), { expirationTtl: 60 });
    return true;
}

/**
 * Handle POST /payments/helio/create-link
 * Body: {tier: "monthly"|"annual", billing: "monthly"|"annual", instanceId?: string}
 * Returns: {ok: true, url: string} OR {ok: false, error: string}
 */
async function handleHelioCreateLink(request, env) {
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (!await checkHelioCreateLinkRate(env, ip)) {
        return json({ ok: false, error: "rate limit" }, 429);
    }

    let body;
    try {
        body = await request.json();
    } catch (_) {
        return json({ ok: false, error: "invalid JSON body" }, 400);
    }

    const { tier, billing, instanceId } = body || {};
    if (!HELIO_TIERS.has(tier) || !HELIO_BILLINGS.has(billing)) {
        return json({ ok: false, error: "invalid tier or billing" }, 400);
    }

    if (!env.HELIO_API_KEY) {
        console.error("[helio-create-link] HELIO_API_KEY not set");
        return json({ ok: false, error: "server misconfigured" }, 500);
    }

    const template = HELIO_TEMPLATES[`${tier}:${billing}`];
    if (!template) {
        return json({ ok: false, error: "no template for tier+billing" }, 500);
    }

    // Smuggle instanceId in product.description as JSON (Phase 30.5-01).
    // Phase 37: tier collapsed to single canonical value (monthly|annual|lifetime).
    const descPayload = JSON.stringify({
        instanceId: typeof instanceId === "string" ? instanceId : null,
        tier,
        v: 1,
    });

    const helioBody = {
        name: template.name,
        price: template.price,
        pricingCurrency: template.pricingCurrencyId,
        recipients: template.recipients,
        redirectUrl: "https://get-zero.xyz/payment-success",
        features: {
            shouldRedirectOnSuccess: true,
            canPayWithCard: false,
        },
        product: {
            type: "TEXT",
            name: template.name,
            description: descPayload,
        },
    };

    if (!env.HELIO_PUBLIC_API_KEY) {
        console.error("[helio-create-link] HELIO_PUBLIC_API_KEY not set");
        return json({ ok: false, error: "HELIO_PUBLIC_API_KEY missing" }, 500);
    }

    const url = `${HELIO_API_BASE}/paylink/create/api-key?apiKey=${encodeURIComponent(env.HELIO_PUBLIC_API_KEY)}`;

    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), HELIO_CREATE_TIMEOUT_MS);

    let helioResponse;
    try {
        helioResponse = await fetch(url, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${env.HELIO_API_KEY}`,
            },
            body: JSON.stringify(helioBody),
            signal: controller.signal,
        });
        clearTimeout(tid);
    } catch (e) {
        clearTimeout(tid);
        const isAbort = e?.name === "AbortError";
        console.error(`[helio-create-link] fetch failed: ${isAbort ? "timeout" : e?.message}`);
        return json({ ok: false, error: isAbort ? "helio timeout" : "helio fetch failed" }, 503);
    }

    if (!helioResponse.ok) {
        const text = await helioResponse.text().catch(() => "");
        console.error(`[helio-create-link] helio ${helioResponse.status}: ${text.slice(0, 500)}`);
        return json({ ok: false, error: `helio ${helioResponse.status}` }, 503);
    }

    let helioData;
    try {
        helioData = await helioResponse.json();
    } catch (_) {
        return json({ ok: false, error: "helio invalid response" }, 503);
    }

    if (!helioData?.id) {
        console.error(`[helio-create-link] helio response missing id`);
        return json({ ok: false, error: "helio response missing id" }, 503);
    }

    const paylinkUrl = buildHelioPaylinkUrl(helioData.id);
    console.log(`[helio-create-link] created paylink for ${tier}`);
    return json({ ok: true, url: paylinkUrl }, 200);
}

/**
 * Handle POST /payments/helio/create-lifetime-link
 * Creates a $349 one-time Founders Pass paylink. No tier/billing params; only instanceId.
 */
async function handleHelioCreateLifetimeLink(request, env) {
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (!await checkHelioCreateLinkRate(env, ip)) {
        return json({ ok: false, error: "rate limit" }, 429);
    }

    let body;
    try { body = await request.json(); }
    catch (_) { return json({ ok: false, error: "invalid JSON body" }, 400); }

    const { instanceId } = body || {};

    if (!env.HELIO_API_KEY || !env.HELIO_PUBLIC_API_KEY) {
        console.error("[helio-create-lifetime] missing HELIO_API_KEY or HELIO_PUBLIC_API_KEY");
        return json({ ok: false, error: "server misconfigured" }, 500);
    }

    const descPayload = JSON.stringify({
        instanceId: typeof instanceId === "string" ? instanceId : null,
        tier: "lifetime",
        v: 1,
    });

    const helioBody = {
        name: HELIO_LIFETIME_TEMPLATE.name,
        price: HELIO_LIFETIME_TEMPLATE.price,
        pricingCurrency: HELIO_LIFETIME_TEMPLATE.pricingCurrencyId,
        recipients: HELIO_LIFETIME_TEMPLATE.recipients,
        redirectUrl: "https://get-zero.xyz/payment-success?tier=lifetime",
        features: { shouldRedirectOnSuccess: true, canPayWithCard: false },
        product: { type: "TEXT", name: HELIO_LIFETIME_TEMPLATE.name, description: descPayload },
    };

    const url = `${HELIO_API_BASE}/paylink/create/api-key?apiKey=${encodeURIComponent(env.HELIO_PUBLIC_API_KEY)}`;
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), HELIO_CREATE_TIMEOUT_MS);

    let helioResponse;
    try {
        helioResponse = await fetch(url, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${env.HELIO_API_KEY}`,
            },
            body: JSON.stringify(helioBody),
            signal: controller.signal,
        });
        clearTimeout(tid);
    } catch (e) {
        clearTimeout(tid);
        const isAbort = e?.name === "AbortError";
        console.error(`[helio-create-lifetime] fetch failed: ${isAbort ? "timeout" : e?.message}`);
        return json({ ok: false, error: isAbort ? "helio timeout" : "helio fetch failed" }, 503);
    }

    if (!helioResponse.ok) {
        const text = await helioResponse.text().catch(() => "");
        console.error(`[helio-create-lifetime] helio ${helioResponse.status}: ${text.slice(0, 500)}`);
        return json({ ok: false, error: `helio ${helioResponse.status}` }, 503);
    }

    let helioData;
    try { helioData = await helioResponse.json(); }
    catch (_) { return json({ ok: false, error: "helio invalid response" }, 503); }

    if (!helioData?.id) {
        console.error(`[helio-create-lifetime] helio response missing id`);
        return json({ ok: false, error: "helio response missing id" }, 503);
    }

    console.log(`[helio-create-lifetime] created paylink`);
    return json({ ok: true, url: buildHelioPaylinkUrl(helioData.id) }, 200);
}

// ---------------------------------------------------------------------------
// RPC Usage Tracking + Discord Alerts
// ---------------------------------------------------------------------------

async function sendDiscordAlert(webhookUrl, message) {
    if (!webhookUrl) return;
    try {
        await fetch(webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                content: null,
                embeds: [{
                    title: '⚠️ ZERØ API Usage Alert',
                    description: message,
                    color: 0xff4d4d,
                    timestamp: new Date().toISOString(),
                }],
            }),
        });
    } catch (e) {
        console.error('[Discord] Alert failed:', e?.message);
    }
}

async function checkUsageAndAlert(env, routerUsage) {
    if (!env.MARKET_PULSE_KV || !env.DISCORD_WEBHOOK_URL) return;

    const totalHeliusCredits = routerUsage?.heliusCreditEstimate || 0;

    // Store rolling usage in KV
    const now = Date.now();
    const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
    const usageKey = `rpc_usage:${today}`;

    let dailyUsage = await env.MARKET_PULSE_KV.get(usageKey, 'json').catch(() => null) || {
        heliusCredits: 0,
        routerCalls: {},
        cronRuns: 0,
        firstSeen: now,
    };

    dailyUsage.heliusCredits += totalHeliusCredits;
    dailyUsage.cronRuns += 1;
    dailyUsage.lastUpdated = now;

    // Merge router call counts
    for (const [provider, methods] of Object.entries(routerUsage?.callCounts || {})) {
        if (!dailyUsage.routerCalls[provider]) dailyUsage.routerCalls[provider] = {};
        for (const [method, count] of Object.entries(methods)) {
            dailyUsage.routerCalls[provider][method] = (dailyUsage.routerCalls[provider][method] || 0) + count;
        }
    }
    await env.MARKET_PULSE_KV.put(usageKey, JSON.stringify(dailyUsage), { expirationTtl: 7 * 86400 }).catch(() => {});

    // Alert thresholds
    const DAILY_ALERT_THRESHOLD = 50_000; // 50k credits/day = something is wrong
    const CRON_ALERT_THRESHOLD = 800;     // 800 credits/cron run — full cycle target ~400 with caching (COST-04..08)

    if (dailyUsage.heliusCredits > DAILY_ALERT_THRESHOLD) {
        const msg = `**Daily Helius usage exceeded ${DAILY_ALERT_THRESHOLD.toLocaleString()} credits**\n` +
            `• Total today: **${dailyUsage.heliusCredits.toLocaleString()}** credits\n` +
            `• Cron runs: ${dailyUsage.cronRuns}\n` +
            `• This cron run: ${totalHeliusCredits} credits\n` +
            `• Router: ${JSON.stringify(routerUsage?.callCounts || {})}`;
        await sendDiscordAlert(env.DISCORD_WEBHOOK_URL, msg);
    } else if (totalHeliusCredits > CRON_ALERT_THRESHOLD) {
        const msg = `**Single cron run used ${totalHeliusCredits} Helius credits** (threshold: ${CRON_ALERT_THRESHOLD})\n` +
            `• Router: ${JSON.stringify(routerUsage?.callCounts || {})}`;
        await sendDiscordAlert(env.DISCORD_WEBHOOK_URL, msg);
    }

    // Phase 38 — public scanner capacity alerts.
    // Aggregates today's scanner:* + scanner_ip:* keys + per-mint cap hits, plus
    // a Helius half-day burn check (>50% of cap before 12:00 UTC indicates the
    // scanner is going to blow the daily budget).
    try {
        await checkScannerCapacity(env, dailyUsage);
    } catch (e) {
        console.warn('[Scanner] capacity check failed:', e?.message);
    }
}

async function checkScannerCapacity(env, dailyUsage) {
    if (!env.MARKET_PULSE_KV || !env.DISCORD_WEBHOOK_URL) return;
    const today = new Date().toISOString().slice(0, 10);
    const stateKey = `scanner_alert_state:${today}`;
    const state = (await env.MARKET_PULSE_KV.get(stateKey, 'json').catch(() => null)) || {};

    // 1. Total scanner traffic — sum scanner:* and scanner_ip:* values for today.
    let scansToday = 0;
    let listCursor = undefined;
    let pages = 0;
    const PREFIXES = [`scanner:`, `scanner_ip:`];
    for (const prefix of PREFIXES) {
        listCursor = undefined;
        pages = 0;
        do {
            const list = await env.MARKET_PULSE_KV.list({ prefix, cursor: listCursor, limit: 1000 }).catch(() => null);
            if (!list) break;
            for (const k of list.keys) {
                if (!k.name.endsWith(`:${today}`)) continue;
                const v = await env.MARKET_PULSE_KV.get(k.name).catch(() => null);
                scansToday += v ? parseInt(v, 10) || 0 : 0;
            }
            listCursor = list.cursor;
            pages += 1;
            // Hard cap on KV list iterations — prevents runaway cron CPU usage.
            // 5 pages * 1000 keys = 5K instances/day per prefix is the alert ceiling.
        } while (listCursor && pages < 5);
    }

    const SCAN_THRESHOLD = 10_000;
    if (scansToday > SCAN_THRESHOLD && !state.scansAlerted) {
        await sendDiscordAlert(env.DISCORD_WEBHOOK_URL,
            `**[Scanner] Daily traffic exceeded ${SCAN_THRESHOLD.toLocaleString()} scans**\n` +
            `• Total today: **${scansToday.toLocaleString()}** scans\n` +
            `• Source: scanner:* + scanner_ip:* aggregated`
        );
        state.scansAlerted = true;
    }

    // 2. Helius half-day burn — >50% of daily cap consumed before noon UTC.
    const heliusCap = parseInt(env?.HELIUS_DAILY_CAP_CREDITS ?? '60000', 10);
    const heliusUsed = dailyUsage?.heliusCredits || 0;
    const utcHour = new Date().getUTCHours();
    if (utcHour < 12 && heliusUsed > heliusCap * 0.5 && !state.heliusHalfDayAlerted) {
        await sendDiscordAlert(env.DISCORD_WEBHOOK_URL,
            `**[Scanner] Helius >50% of daily cap before 12:00 UTC**\n` +
            `• Used: **${heliusUsed.toLocaleString()}** / ${heliusCap.toLocaleString()} credits\n` +
            `• UTC hour: ${utcHour}\n` +
            `• Projection: will exceed cap before EOD`
        );
        state.heliusHalfDayAlerted = true;
    }

    // 3. twitter-v24 quota — best-effort, requires env.TWITTER_V24_DAILY_CAP to be set.
    // Counter is bumped elsewhere if instrumentation lands; for now we read whatever's
    // present and alert on >80% utilization.
    const twCap = parseInt(env?.TWITTER_V24_DAILY_CAP ?? '0', 10);
    if (twCap > 0) {
        const twKey = `twitter_v24_daily:${today}`;
        const twUsed = parseInt((await env.MARKET_PULSE_KV.get(twKey).catch(() => null)) || '0', 10);
        if (twUsed > twCap * 0.8 && !state.twitterAlerted) {
            await sendDiscordAlert(env.DISCORD_WEBHOOK_URL,
                `**[Scanner] twitter-v24 >80% of daily cap**\n` +
                `• Used: **${twUsed.toLocaleString()}** / ${twCap.toLocaleString()} calls`
            );
            state.twitterAlerted = true;
        }
    }

    // 4. Per-mint cap hits — sustained popularity spikes.
    const cappedKey = `scanner_mint_capped:${today}`;
    const cappedCount = parseInt((await env.MARKET_PULSE_KV.get(cappedKey).catch(() => null)) || '0', 10);
    const PER_MINT_ALERT_THRESHOLD = 5;
    if (cappedCount > PER_MINT_ALERT_THRESHOLD && !state.perMintAlerted) {
        await sendDiscordAlert(env.DISCORD_WEBHOOK_URL,
            `**[Scanner] Per-mint thundering-herd cap hit ${cappedCount} times today**\n` +
            `• Threshold: ${PER_MINT_ALERT_THRESHOLD}\n` +
            `• Indicates a viral mint or burst traffic — cache layers absorbing the load`
        );
        state.perMintAlerted = true;
    }

    // Persist alert-fired state so we don't spam Discord every cron tick.
    if (Object.keys(state).length > 0) {
        await env.MARKET_PULSE_KV.put(stateKey, JSON.stringify(state), { expirationTtl: 86400 }).catch(() => {});
    }
}

// Concurrency-limited Promise.allSettled — runs at most `limit` tasks in parallel
async function throttledMap(items, fn, limit = 5) {
    const results = [];
    let i = 0;
    async function next() {
        const idx = i++;
        if (idx >= items.length) return;
        try {
            const value = await fn(items[idx], idx);
            results[idx] = { status: 'fulfilled', value };
        } catch (reason) {
            results[idx] = { status: 'rejected', reason };
        }
        await next();
    }
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => next()));
    return results;
}

// Helius credit cost per RPC method (from https://www.helius.dev/docs/billing/credits)
const HELIUS_CREDIT_COSTS = {
    getAccountInfo: 1, getTokenLargestAccounts: 1, getBalance: 1, getBlockHeight: 1,
    getSignaturesForAddress: 10, getTransaction: 10, getBlock: 10,
    getAsset: 10, getAssetsByCreator: 10, getTokenAccounts: 10, getAssetsByOwner: 10,
};

// ── Circuit Breaker Manager ──────────────────────────────────────────────────
// KV schema: cb:{provider} → { state, failureCount, lastFailure, lastFailureReason, openedAt, updatedAt }
// TTL is set to OPEN_DURATIONS[reason] seconds — key auto-expires when circuit should close.
// Missing key = CLOSED (normal operation). No explicit CLOSED state written on recovery.

const OPEN_DURATIONS_MS = {
    rate_limit:       5 * 60 * 1000,   // 5 min
    credit_exhausted: 60 * 60 * 1000,  // 60 min
    ssl_error:        1 * 60 * 1000,   // 1 min
    server_error:     2 * 60 * 1000,   // 2 min
    timeout:          3 * 60 * 1000,   // 3 min
    auth_error:       60 * 60 * 1000,  // 60 min (Birdeye 400 cooldown only — never opens CB)
};

const CB_KNOWN_PROVIDERS = ['helius', 'shyft', 'quicknode', 'alchemy', 'dexpaprika', 'dexscreener', 'birdeye'];
const CB_HALF_OPEN_DELAY_MS = 30 * 1000; // 30s probe window after OPEN TTL expires

class CircuitBreakerManager {
    constructor(env) {
        this._kv = env?.MARKET_PULSE_KV || null;
        this._env = env || null; // Full env for configurable caps (HELIUS_DAILY_CAP_CREDITS)
        this._state = new Map(); // key → { state, failureCount, lastFailure, lastFailureReason, openedAt, updatedAt }
        this._loaded = false;
        this._loadedAt = 0; // timestamp of last loadAll() KV read — used for 30s cache guard (CB-02)
    }

    // Load all known provider CB states from KV in parallel.
    // Must be called once per request/cron invocation before any isOpen()/open()/close() calls.
    // 30s in-memory cache: if loadAll() was called within the last 30s in this isolate, skip KV re-read.
    // Failures are silently swallowed — missing KV = all providers treated as CLOSED (safe default).
    async loadAll() {
        if (!this._kv) return;
        // CB-02: 30s in-memory cache — skip KV re-read if loaded recently in this isolate
        if (this._loaded && Date.now() - this._loadedAt < 30000) return;
        try {
            const results = await Promise.all(
                CB_KNOWN_PROVIDERS.map(key =>
                    this._kv.get(`cb:${key}`, 'json').catch(() => null)
                )
            );
            for (let i = 0; i < CB_KNOWN_PROVIDERS.length; i++) {
                if (results[i] !== null) {
                    const entry = results[i];
                    // HO-01: Normalize OPEN -> HALF_OPEN when probe window starts
                    if (entry.state === 'OPEN' && entry.halfOpenAt && Date.now() >= entry.halfOpenAt) {
                        entry.state = 'HALF_OPEN'; // In-memory only — KV still says OPEN
                    }
                    this._state.set(CB_KNOWN_PROVIDERS[i], entry);
                }
            }
            this._loaded = true;
            this._loadedAt = Date.now();
            const openCount = [...this._state.values()].filter(v => v?.state === 'OPEN' || v?.state === 'HALF_OPEN' || v?.state === 'PROBING').length;
            if (openCount > 0) {
                console.warn(`[CB] Loaded state: ${openCount} provider(s) open — ${[...this._state.entries()].filter(([,v]) => v?.state === 'OPEN' || v?.state === 'HALF_OPEN' || v?.state === 'PROBING').map(([k,v]) => `${k}(${v.state})`).join(', ')}`);
            }
        } catch (e) {
            console.warn('[CB] loadAll failed (treating all as CLOSED):', e?.message);
        }
    }

    // Synchronous predicate — safe to call from selectProvider() without async.
    // Returns true for OPEN, HALF_OPEN, and PROBING — all three block normal traffic.
    // Missing key (TTL-expired or never set) returns false = CLOSED.
    isOpen(key) {
        const s = this._state.get(key)?.state;
        return s === 'OPEN' || s === 'HALF_OPEN' || s === 'PROBING';
    }

    // HO-03: Returns true only for HALF_OPEN state (not OPEN or PROBING).
    isHalfOpen(key) {
        return this._state.get(key)?.state === 'HALF_OPEN';
    }

    // HO-03: Claim the probe slot for a HALF_OPEN provider.
    // Synchronous return (for selectProvider()), with async KV write via waitUntil().
    claimProbe(key, ctx) {
        const entry = this._state.get(key);
        if (!entry || entry.state !== 'HALF_OPEN') return false;
        // Transition in-memory to PROBING (blocks other calls in this isolate)
        entry.state = 'PROBING';
        this._state.set(key, entry);
        // Fire-and-forget KV write so other isolates see PROBING
        const record = { ...entry, state: 'PROBING', updatedAt: Date.now() };
        const ttlSeconds = Math.ceil(CB_HALF_OPEN_DELAY_MS / 1000);
        const write = this._kv.put(`cb:${key}`, JSON.stringify(record), { expirationTtl: ttlSeconds })
            .catch(e => console.warn(`[CB] Failed to write probe claim cb:${key}:`, e?.message));
        if (ctx) {
            ctx.waitUntil(write);
        } else {
            write.catch(() => {});
        }
        console.log(`[CB] HALF_OPEN probe claimed: ${key}`);
        return true;
    }

    // Open the circuit for a provider. Writes KV via ctx.waitUntil() (non-blocking).
    // reason: 'rate_limit' | 'credit_exhausted' | 'ssl_error' | 'server_error' | 'timeout'
    // NOTE: Do NOT call open() for Birdeye HTTP 400 (auth error) — use separate cooldown mechanism.
    open(key, reason, ctx) {
        if (!this._kv) return;
        const durationMs = OPEN_DURATIONS_MS[reason] ?? OPEN_DURATIONS_MS.rate_limit;
        const now = Date.now();
        const existing = this._state.get(key) || {};
        const entry = {
            state: 'OPEN',
            failureCount: (existing.failureCount || 0) + 1,
            lastFailure: now,
            lastFailureReason: reason,
            openedAt: existing.state === 'OPEN' ? (existing.openedAt || now) : now,
            halfOpenAt: now + durationMs, // HO-01: timestamp when OPEN transitions to HALF_OPEN
            updatedAt: now,
        };
        // Update in-memory state immediately so remaining calls in this request see it
        this._state.set(key, entry);

        const ttlSeconds = Math.ceil((durationMs + CB_HALF_OPEN_DELAY_MS) / 1000); // Extended for HALF_OPEN window
        const write = this._kv.put(`cb:${key}`, JSON.stringify(entry), { expirationTtl: ttlSeconds }).catch(e => {
            console.warn(`[CB] Failed to write cb:${key}:`, e?.message);
        });
        if (ctx) {
            ctx.waitUntil(write);
        } else {
            write.catch(() => {});
        }

        console.warn(`[CB] OPEN: ${key} (reason=${reason}, ttl=${ttlSeconds}s, failures=${entry.failureCount})`);
    }

    // Close the circuit for a provider (called on successful health probe in cron).
    // Only writes KV if the provider was actually open — avoids writing spurious CLOSED records.
    close(key, ctx) {
        if (!this._kv) return;
        if (!this._state.has(key)) return; // Already CLOSED — don't write unnecessary KV record
        this._state.delete(key);

        // Delete the KV key so missing = CLOSED (TTL-less delete)
        const del = this._kv.delete(`cb:${key}`).catch(e => {
            console.warn(`[CB] Failed to delete cb:${key}:`, e?.message);
        });
        if (ctx) {
            ctx.waitUntil(del);
        } else {
            del.catch(() => {});
        }

        console.log(`[CB] CLOSED: ${key} (probe succeeded)`);
    }

    // Increment daily Helius credit counter and check against cap.
    // Key: helius_daily_credits:{YYYY-MM-DD}, TTL: 86400s
    // Returns true if cap is now exceeded after this increment.
    // COST-02/COST-03: When cap is hit, opens the Helius CB (credit_exhausted) so selectProvider()
    // naturally excludes Helius for the remainder of the day without any additional routing logic.
    async recordHeliusCredits(credits, ctx) {
        if (!this._kv || !credits) return false;
        const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
        const key = `helius_daily_credits:${today}`;
        const cap = parseInt(this._env?.HELIUS_DAILY_CAP_CREDITS ?? '60000', 10);
        try {
            const existing = await this._kv.get(key, 'json').catch(() => null);
            const used = (existing?.used || 0) + credits;
            const record = { used, cap };
            const write = this._kv.put(key, JSON.stringify(record), { expirationTtl: 86400 });
            if (ctx) {
                ctx.waitUntil(write);
            } else {
                write.catch(() => {});
            }
            if (used >= cap) {
                console.warn(`[CB] Helius daily credit cap reached: ${used}/${cap} — opening CB`);
                this.open('helius', 'credit_exhausted', ctx);
                return true;
            }
            return false;
        } catch (e) {
            console.warn('[CB] recordHeliusCredits failed:', e?.message);
            return false;
        }
    }

    // COST-04: Track Birdeye daily call count. Opens CB when BIRDEYE_DAILY_CAP_CREDITS is reached.
    // Self-re-arming: when 60-min CB TTL expires but counter is still at/over cap, next call re-opens it.
    async recordBirdeyeCalls(callCount, ctx) {
        if (!this._kv || !callCount) return false;
        const today = new Date().toISOString().slice(0, 10);
        const key = `birdeye_daily_calls:${today}`;
        const cap = parseInt(this._env?.BIRDEYE_DAILY_CAP_CREDITS ?? '1000', 10);
        try {
            const existing = await this._kv.get(key, 'json').catch(() => null);
            const used = (existing?.used || 0) + callCount;
            const record = { used, cap };
            const write = this._kv.put(key, JSON.stringify(record), { expirationTtl: 86400 });
            if (ctx) { ctx.waitUntil(write); } else { write.catch(() => {}); }
            if (used >= cap) {
                console.warn(`[CB] Birdeye daily cap reached: ${used}/${cap} — opening CB`);
                this.open('birdeye', 'credit_exhausted', ctx);
                return true;
            }
            return false;
        } catch (e) {
            console.warn('[CB] recordBirdeyeCalls failed:', e?.message);
            return false;
        }
    }

    // COST-05: Track Shyft daily call count. Opens CB when SHYFT_DAILY_CAP_CREDITS is reached.
    // Self-re-arming: when 60-min CB TTL expires but counter is still at/over cap, next call re-opens it.
    async recordShyftCalls(callCount, ctx) {
        if (!this._kv || !callCount) return false;
        const today = new Date().toISOString().slice(0, 10);
        const key = `shyft_daily_calls:${today}`;
        const cap = parseInt(this._env?.SHYFT_DAILY_CAP_CREDITS ?? '10000', 10);
        try {
            const existing = await this._kv.get(key, 'json').catch(() => null);
            const used = (existing?.used || 0) + callCount;
            const record = { used, cap };
            const write = this._kv.put(key, JSON.stringify(record), { expirationTtl: 86400 });
            if (ctx) { ctx.waitUntil(write); } else { write.catch(() => {}); }
            if (used >= cap) {
                console.warn(`[CB] Shyft daily cap reached: ${used}/${cap} — opening CB`);
                this.open('shyft', 'credit_exhausted', ctx);
                return true;
            }
            return false;
        } catch (e) {
            console.warn('[CB] recordShyftCalls failed:', e?.message);
            return false;
        }
    }
}
// ── End CircuitBreakerManager ─────────────────────────────────────────────────

class RPCRouter {
    constructor(env) {
        this.env = env;
        this.providers = [];
        this.failureCounts = new Map();
        this.cooldowns = new Map(); // in-memory cooldown tracker for 429'd providers
        this._ctx = null;              // Set via setCtx() after construction
        this.cb = new CircuitBreakerManager(env);  // KV-backed circuit breaker
        // Usage tracking: { provider: { method: count } }
        this.callCounts = {};
        this.heliusCreditEstimate = 0;
        this.trackingStartedAt = Date.now();

        // Initialize active providers from unified registry
        for (const [key, config] of Object.entries(RPC_PROVIDERS)) {
            try {
                const url = config.getUrl(env);
                if (url) {
                    this.providers.push({ ...config, key, url });
                }
            } catch { /* skip unconfigured */ }
        }

        if (this.providers.length === 0) {
            console.warn('[Router] No providers configured, using public fallback');
        } else {
            console.log(`[Router] ${this.providers.length} providers active: ${this.providers.map(p => p.name).join(', ')}`);
        }
    }

    // Set the request/cron context for waitUntil() support in CB writes
    setCtx(ctx) {
        this._ctx = ctx;
        this.cb._ctx = ctx; // propagate to CB manager for convenience
    }

    // Track a call for usage metrics
    _trackCall(providerName, method, count = 1) {
        if (!this.callCounts[providerName]) this.callCounts[providerName] = {};
        this.callCounts[providerName][method] = (this.callCounts[providerName][method] || 0) + count;
        if (providerName === 'helius') {
            this.heliusCreditEstimate += (HELIUS_CREDIT_COSTS[method] || 10) * count;
        }
    }

    // Get usage summary
    getUsageSummary() {
        return {
            callCounts: this.callCounts,
            heliusCreditEstimate: this.heliusCreditEstimate,
            trackingStartedAt: this.trackingStartedAt,
            durationMs: Date.now() - this.trackingStartedAt,
        };
    }

    // Total calls dispatched to a provider this run
    _providerCallCount(name) {
        const methods = this.callCounts[name];
        if (!methods) return 0;
        return Object.values(methods).reduce((s, n) => s + n, 0);
    }

    // Select provider using weighted random (respects failure circuit breaker + 429 cooldowns).
    // Providers that exceed 2× their proportional share are excluded entirely to prevent
    // failover loops from piling calls onto a single provider (especially Helius).
    selectProvider(capability = 'standard') {
        const now = Date.now();

        // HO-03: Check for HALF_OPEN probe admission before normal selection
        // isOpen() returns true for HALF_OPEN, so the eligible filter below will exclude it.
        const halfOpenProvider = this.providers.find(p =>
            p.capabilities.includes(capability) &&
            this.cb.isHalfOpen(p.key) &&
            this.cb.claimProbe(p.key, this._ctx)
        );
        if (halfOpenProvider) {
            console.log(`[CB] HALF_OPEN probe request admitted: ${halfOpenProvider.key}`);
            return halfOpenProvider;
        }

        const eligible = this.providers.filter(p =>
            p.capabilities.includes(capability) &&
            (this.failureCounts.get(p.key) || 0) < 3 &&
            !(this.cooldowns.get(p.key) && this.cooldowns.get(p.key) > now) &&
            !this.cb.isOpen(p.key)     // CB-01: exclude KV-OPEN providers cross-isolate
        );

        if (eligible.length === 0) {
            if (capability === 'standard') {
                return { url: FALLBACK_RPC, name: 'public_fallback', key: 'fallback' };
            }
            return null; // No REST fallback — caller handles gracefully
        }

        // After enough calls, exclude providers that exceeded 2× their fair share
        const totalCalls = eligible.reduce((s, p) => s + this._providerCallCount(p.name), 0);
        if (totalCalls >= 20 && eligible.length >= 3) { // HARD-01: cap only meaningful with 3+ providers
            const nominalWeight = eligible.reduce((sum, p) => sum + p.weight, 0);
            const capped = eligible.filter(p => {
                const expectedShare = p.weight / nominalWeight;
                const actualShare = this._providerCallCount(p.name) / totalCalls;
                return actualShare <= expectedShare * 2;
            });
            // Only use capped list if at least one provider remains
            if (capped.length > 0) {
                const totalWeight = capped.reduce((sum, p) => sum + p.weight, 0);
                let random = Math.random() * totalWeight;
                for (const provider of capped) {
                    random -= provider.weight;
                    if (random <= 0) return provider;
                }
                return capped[0];
            }
        }

        const totalWeight = eligible.reduce((sum, p) => sum + p.weight, 0);
        let random = Math.random() * totalWeight;

        for (const provider of eligible) {
            random -= provider.weight;
            if (random <= 0) return provider;
        }
        return eligible[0];
    }

    // Execute RPC call with automatic failover
    async call(method, params, opts = {}) {
        const { capability = 'standard', timeout = 5000 } = opts;
        const tried = new Set();
        let lastError = null;

        for (let attempt = 0; attempt < 3; attempt++) {
            const provider = this.selectProvider(capability);
            if (!provider || tried.has(provider.key)) continue;
            tried.add(provider.key);

            try {
                const res = await fetchWithTimeout(provider.url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        jsonrpc: '2.0',
                        id: `zero-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                        method,
                        params,
                    }),
                }, timeout);

                if (!res.ok) {
                    if (res.status === 429) {
                        // Read body to distinguish credit exhaustion from rate limit.
                        // Safe: !res.ok branch never calls res.json() — body not yet consumed.
                        const bodyText = await res.text().catch(() => '');
                        const reason = bodyText.toLowerCase().includes('credit') ? 'credit_exhausted' : 'rate_limit';
                        this.cb.open(provider.key, reason, this._ctx);
                    } else if (res.status === 0 || res.status >= 500) {
                        this.cb.open(provider.key, 'server_error', this._ctx);
                    }
                    this.recordFailure(provider.key);
                    lastError = new Error(`HTTP ${res.status}`);
                    continue;
                }

                const data = await res.json();
                if (data.error) {
                    // Rate limited or credit exceeded - try another provider
                    if (data.error.code === 429 || data.error.code === -32005 || data.error.code === -32016) {
                        const msg = (data.error.message || '').toLowerCase();
                        const reason = msg.includes('credit') ? 'credit_exhausted' : 'rate_limit';
                        this.cb.open(provider.key, reason, this._ctx);
                        this.recordFailure(provider.key);
                        lastError = new Error(data.error.message || 'RPC error');
                        continue;
                    }
                    // Other errors - return as is (e.g. invalid params)
                    return { data, provider: provider.name };
                }

                this.recordSuccess(provider.key);
                this._trackCall(provider.name, method);
                // HO-02: Close CB if this was a successful probe (safe no-op for CLOSED providers)
                this.cb.close(provider.key, this._ctx);
                return { data, provider: provider.name };
            } catch (e) {
                // Classify network error for CB
                const msg = (e?.message || '').toLowerCase();
                const cbReason = msg.includes('timeout') ? 'timeout'
                    : (msg.includes('ssl') || msg.includes('cert') || msg.includes('tls')) ? 'ssl_error'
                    : 'server_error';
                this.cb.open(provider.key, cbReason, this._ctx);
                this.recordFailure(provider.key);
                lastError = e;
                console.warn(`[RPC/${provider.name}] ${method} failed:`, e?.message);
            }
        }

        throw lastError || new Error(`All RPC providers failed for ${method}`);
    }

    // Batch RPC call (sends array of requests)
    async batchCall(requests, opts = {}) {
        const { capability = 'standard', timeout = 6000 } = opts;
        const tried = new Set();
        let lastError = null;

        for (let attempt = 0; attempt < 3; attempt++) {
            const provider = this.selectProvider(capability);
            if (!provider || tried.has(provider.key)) continue;
            tried.add(provider.key);

            try {
                const res = await fetchWithTimeout(provider.url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(requests.map((r, i) => ({
                        jsonrpc: '2.0',
                        id: i + 1,
                        method: r.method,
                        params: r.params,
                    }))),
                }, timeout);

                if (!res.ok) {
                    if (res.status === 429) {
                        // Mirror call() — read body to distinguish credit exhaustion from rate limit.
                        const bodyText = await res.text().catch(() => '');
                        const reason = bodyText.toLowerCase().includes('credit') ? 'credit_exhausted' : 'rate_limit';
                        this.cb.open(provider.key, reason, this._ctx);
                    } else if (res.status >= 500) {
                        this.cb.open(provider.key, 'server_error', this._ctx);
                    }
                    this.recordFailure(provider.key);
                    lastError = new Error(`HTTP ${res.status}`);
                    continue;
                }

                const data = await res.json();
                this.recordSuccess(provider.key);
                for (const r of requests) this._trackCall(provider.name, r.method);
                // HO-02: Close CB if this was a successful probe (same as call() — safe no-op for CLOSED providers)
                this.cb.close(provider.key, this._ctx);
                return { data: Array.isArray(data) ? data : [data], provider: provider.name };
            } catch (e) {
                const msg = (e?.message || '').toLowerCase();
                const cbReason = msg.includes('timeout') ? 'timeout'
                    : (msg.includes('ssl') || msg.includes('cert') || msg.includes('tls')) ? 'ssl_error'
                    : 'server_error';
                this.cb.open(provider.key, cbReason, this._ctx);
                this.recordFailure(provider.key);
                lastError = e;
                console.warn(`[RPC/${provider.name}] batchCall failed:`, e?.message);
            }
        }

        throw lastError || new Error('All batch providers failed');
    }

    // Get Helius RPC URL directly (for DAS-only calls)
    getHeliusUrl() {
        return this.env.HELIUS_API_KEY
            ? `https://mainnet.helius-rpc.com/?api-key=${this.env.HELIUS_API_KEY}`
            : null;
    }

    // Get Shyft API key (for DAS fallback)
    getShyftKey() {
        return this.env.SHYFT_API_KEY || null;
    }

    // Set a cooldown on a provider after 429 exhaustion
    setCooldown(key, durationMs = 5 * 60 * 1000) {
        this.cooldowns.set(key, Date.now() + durationMs);
        console.warn(`[Router] ${key} in cooldown for ${durationMs / 1000}s`);
        if (this.env.MARKET_PULSE_KV) {
            this.env.MARKET_PULSE_KV.put(`rate_limit:${key}`, '1', { expirationTtl: Math.ceil(durationMs / 1000) }).catch(() => {});
        }
    }

    // ── REST Discovery: fetch trending/active tokens via weighted failover ──
    async discover(type = 'topMovers', opts = {}) {
        const { limit = 20 } = opts;
        const tried = new Set();

        for (let attempt = 0; attempt < 3; attempt++) {
            const provider = this.selectProvider('discovery');
            if (!provider || tried.has(provider.key)) continue;
            tried.add(provider.key);

            try {
                let result = [];
                if (provider.key === 'dexpaprika') {
                    result = await this._discoverDexPaprika(limit);
                } else if (provider.key === 'dexscreener') {
                    result = await this._discoverDexScreener(limit);
                } else if (provider.key === 'birdeye') {
                    result = await this._discoverBirdeye(limit);
                }

                if (result.length > 0) {
                    this.recordSuccess(provider.key);
                    this._trackCall(provider.name, 'discover');
                    console.log(`[Router] discover(${type}) served by ${provider.name} (${result.length} tokens)`);
                    return result;
                }
                console.warn(`[Router] ${provider.name} discover returned 0 results, trying next`);
            } catch (e) {
                this.recordFailure(provider.key);
                console.warn(`[Router/${provider.name}] discover failed:`, e?.message);
            }
        }

        console.warn('[Router] all discovery providers exhausted');
        return [];
    }

    // ── REST Enrichment: batch fetch token details via weighted failover ──
    async enrich(mints, opts = {}) {
        if (!mints || mints.length === 0) return {};
        const tried = new Set();
        let bestResult = {};

        for (let attempt = 0; attempt < 3; attempt++) {
            const provider = this.selectProvider('enrichment');
            if (!provider || tried.has(provider.key)) continue;
            tried.add(provider.key);

            try {
                let result = {};
                if (provider.key === 'dexscreener') {
                    result = await this._enrichDexScreener(mints);
                } else if (provider.key === 'birdeye') {
                    result = await this._enrichBirdeye(mints);
                } else if (provider.key === 'helius') {
                    result = await this._enrichHelius(mints);
                } else if (provider.key === 'shyft') {
                    result = await this._enrichShyft(mints);
                }

                const count = Object.keys(result).length;
                if (count > 0) {
                    this.recordSuccess(provider.key);
                    this._trackCall(provider.name, 'enrich', count);
                    console.log(`[Router] enrich served by ${provider.name} (${count}/${mints.length} mints)`);
                    for (const [k, v] of Object.entries(result)) {
                        if (!bestResult[k]) bestResult[k] = v;
                    }
                    if (Object.keys(bestResult).length >= mints.length * 0.7) return bestResult;
                }
            } catch (e) {
                this.recordFailure(provider.key);
                console.warn(`[Router/${provider.name}] enrich failed:`, e?.message);
            }
        }

        return bestResult;
    }

    // ── REST Price: get single token price via weighted failover ──
    async price(mint) {
        const tried = new Set();
        for (let attempt = 0; attempt < 3; attempt++) {
            const provider = this.selectProvider('price');
            if (!provider || tried.has(provider.key)) continue;
            tried.add(provider.key);

            try {
                let price = null;
                if (provider.key === 'birdeye') {
                    price = await this._priceBirdeye(mint);
                } else if (provider.key === 'dexscreener') {
                    price = await this._priceDexScreener(mint);
                }
                if (price !== null && price > 0) {
                    this.recordSuccess(provider.key);
                    this._trackCall(provider.name, 'price');
                    return price;
                }
            } catch (e) {
                this.recordFailure(provider.key);
                console.warn(`[Router/${provider.name}] price failed:`, e?.message);
            }
        }
        return null;
    }

    // ── OHLCV (historical candles) via DexPaprika ──
    //
    // DexPaprika is free, no API key required, and queries by POOL address.
    // We resolve the token's top-volume Solana pool first, then fetch candles.
    // Results cached in MARKET_PULSE_KV for 6h to avoid re-querying the same
    // (mint, day) bucket on repeat scans.
    //
    // Returns USD-denominated OHLCV (the caller is expected to convert to
    // SOL via current SOL/USD if needed — see /ath handler for the pattern).

    /**
     * Resolve a memecoin's top Solana pool AND its current USD price in one
     * call. We need both: pool ID for OHLCV lookup, current USD price as a
     * normalization anchor (DexPaprika OHLCV candles are in pool-native
     * quote-per-base units which differ in orientation for Pump.fun vs Raydium
     * pools — anchoring against the token's known current USD price lets us
     * convert any candle "high" to a USD value reliably).
     *
     * @returns {Promise<{poolId: string, currentUsdPrice: number, totalSupply: number} | null>}
     */
    async _topPool(mint) {
        // Cache key versioned. Shape evolved:
        //   v1 had {poolId, currentUsdPrice}
        //   v2 added totalSupply
        //   v3 adds symbol (for /paper-hands table rows — the enrich-based
        //       symbolByMint fallback returns empty strings for pump.fun
        //       memecoins because the enrich providers (DexScreener/Birdeye/
        //       Helius/Shyft) don't index those tokens reliably. DexPaprika
        //       does — and we're already hitting /tokens/<mint> here.)
        const cacheKey = `pool_top:v3:${mint}`;
        if (this.env.MARKET_PULSE_KV) {
            const cached = await this.env.MARKET_PULSE_KV.get(cacheKey, 'json').catch(() => null);
            if (cached?.poolId && cached?.currentUsdPrice > 0 && typeof cached?.totalSupply === 'number') return cached;
        }
        try {
            // /tokens/<mint> gives us the canonical USD price, total supply,
            // AND the canonical symbol/name. /tokens/<mint>/pools is needed
            // separately for the top pool ID.
            const [tokenRes, poolsRes] = await Promise.all([
                fetchWithRetry(`https://api.dexpaprika.com/networks/solana/tokens/${mint}`, { headers: { Accept: 'application/json' } }, 6000, 1).catch(() => null),
                fetchWithRetry(`https://api.dexpaprika.com/networks/solana/tokens/${mint}/pools?limit=1&order_by=volume_usd&sort=desc`, { headers: { Accept: 'application/json' } }, 6000, 1).catch(() => null),
            ]);

            if (!tokenRes?.ok || !poolsRes?.ok) return null;
            const tokenData = await tokenRes.json();
            const poolsData = await poolsRes.json();

            const poolId = Array.isArray(poolsData?.pools) && poolsData.pools.length > 0 ? poolsData.pools[0].id : null;
            const currentUsdPrice = Number(tokenData?.summary?.price_usd) || 0;
            // total_supply lives at the token-details root (not under summary).
            const totalSupply = Number(tokenData?.total_supply) || 0;
            // Symbol AND name — both at root. Prefer symbol ("Wasabi"); fall
            // back to name truncated to 16 chars for tokens with no symbol.
            const symbol = typeof tokenData?.symbol === 'string' && tokenData.symbol.length > 0
                ? tokenData.symbol
                : (typeof tokenData?.name === 'string' && tokenData.name.length > 0
                    ? tokenData.name.slice(0, 16)
                    : '');

            if (!poolId || currentUsdPrice <= 0) return null;

            const result = { poolId, currentUsdPrice, totalSupply, symbol };
            if (this.env.MARKET_PULSE_KV) {
                const write = this.env.MARKET_PULSE_KV
                    .put(cacheKey, JSON.stringify(result), { expirationTtl: 3600 })
                    .catch(() => {});
                if (this._ctx?.waitUntil) this._ctx.waitUntil(write);
            }
            return result;
        } catch (e) {
            console.warn('[Router/dexpaprika] topPool failed:', mint, e?.message);
            return null;
        }
    }

    /**
     * Return a token's circulating/total supply via the same cached
     * /tokens/<mint> probe used by _topPool. Used downstream for
     * market-cap-at-peak computations on the /ath share card.
     * Returns 0 if unavailable.
     */
    async tokenSupply(mint) {
        const info = await this._topPool(mint);
        return info?.totalSupply || 0;
    }

    /**
     * Return a token's canonical symbol from DexPaprika (cached by _topPool).
     * The router.enrich() path through DexScreener/Birdeye/Helius/Shyft
     * doesn't reliably index pump.fun memecoins, so /ath top_fumbles rows
     * for those tokens used to render as truncated mint addresses
     * (DSZe...pump). DexPaprika has them — and we're already calling it.
     * Returns empty string if unavailable; caller falls back to truncated mint.
     */
    async tokenSymbol(mint) {
        const info = await this._topPool(mint);
        return info?.symbol || '';
    }

    /**
     * Fetch historical OHLCV candles for a token's top pool.
     * @param {string} mint Solana token mint address
     * @param {number} fromTs Unix seconds — earliest candle time
     * @param {number} toTs Unix seconds — latest candle time (inclusive)
     * @param {string} [interval='1h'] DexPaprika interval: 5m, 15m, 1h, 6h, 1d
     * @returns {Promise<Array<{ts: number, open: number, high: number, low: number, close: number, volume: number}> | null>}
     *   USD-denominated candles, sorted ascending by ts (unix seconds), or null on failure.
     */
    async ohlcv(mint, fromTs, toTs, interval = '1h') {
        if (!fromTs || !toTs || toTs <= fromTs) return null;

        // Resolve pool + current USD price together. We need the price for
        // candle normalization (see below).
        const poolInfo = await this._topPool(mint);
        if (!poolInfo) return null;
        const { poolId, currentUsdPrice } = poolInfo;

        // Cache the FULL daily candle set (not filtered by fromTs/toTs) so two
        // wallets with sells at different times on the same day share the same
        // cached payload. Filtering happens at read-time below. Bug caught by
        // Codex on PR #3 — a filtered cache would undercount peaks for any
        // request whose window starts earlier than the cached one.
        const dayBucket = Math.floor(fromTs / 86400);
        // :v2 suffix busts any pre-normalization caches from the initial
        // /ath ship — those were pool-native units, not USD-per-token.
        const cacheKey = `ohlcv:${mint}:${dayBucket}:${interval}:v2`;
        let allCandles = null;

        if (this.env.MARKET_PULSE_KV) {
            const cached = await this.env.MARKET_PULSE_KV.get(cacheKey, 'json').catch(() => null);
            if (cached && Array.isArray(cached)) allCandles = cached;
        }

        if (!allCandles) {
            try {
                // DexPaprika's `start` parameter is a date string. 7 days of 1h
                // candles = 168 rows, well within the 1000-row default.
                const startIso = new Date(fromTs * 1000).toISOString().slice(0, 10);
                const url = `https://api.dexpaprika.com/networks/solana/pools/${poolId}/ohlcv?start=${startIso}&interval=${interval}&limit=200`;
                const res = await fetchWithRetry(url, { headers: { Accept: 'application/json' } }, 8000, 1);
                if (!res.ok) return null;
                const raw = await res.json();
                if (!Array.isArray(raw)) return null;

                // DexPaprika returns OHLCV in pool-native quote-per-base units,
                // and the base/quote orientation differs across DEXes (Pump.fun
                // memecoin pools list SOL first, so "price" is SOL-per-token in
                // a weird scale; Raydium pools may list the memecoin first, so
                // "price" is token-USD directly). Rather than special-case each
                // DEX, normalize by anchoring against the token's known current
                // USD price (from /tokens/<mint>/summary). We compute a scale
                // factor from the most-recent candle's close → currentUsdPrice
                // and apply it to all candle values. Result: every candle high
                // is now a USD-per-token value, consistent across pool layouts.
                const rawCandles = raw
                    .map((c) => ({
                        ts: Math.floor(new Date(c.time_open).getTime() / 1000),
                        open: Number(c.open) || 0,
                        high: Number(c.high) || 0,
                        low: Number(c.low) || 0,
                        close: Number(c.close) || 0,
                        volume: Number(c.volume) || 0,
                    }))
                    .filter((c) => c.high > 0)
                    .sort((a, b) => a.ts - b.ts);

                if (rawCandles.length === 0) return [];

                const mostRecentClose = rawCandles[rawCandles.length - 1].close;
                const scaleFactor = mostRecentClose > 0 ? currentUsdPrice / mostRecentClose : 1;

                allCandles = rawCandles.map((c) => ({
                    ts: c.ts,
                    open: c.open * scaleFactor,
                    high: c.high * scaleFactor,
                    low: c.low * scaleFactor,
                    close: c.close * scaleFactor,
                    volume: c.volume,
                }));

                if (this.env.MARKET_PULSE_KV && allCandles.length > 0) {
                    const write = this.env.MARKET_PULSE_KV
                        .put(cacheKey, JSON.stringify(allCandles), { expirationTtl: 21600 })
                        .catch(() => {});
                    if (this._ctx?.waitUntil) this._ctx.waitUntil(write);
                }
            } catch (e) {
                console.warn('[Router/dexpaprika] ohlcv fetch failed:', mint, e?.message);
                return null;
            }
        }

        // Filter to the caller's window at read time.
        return allCandles.filter((c) => c.ts >= fromTs && c.ts <= toTs);
    }

    // ── Discovery implementations ──

    async _discoverDexPaprika(limit) {
        const baseUrl = this.env.DEXPAPRIKA_DISCOVERY_URL || 'https://api.dexpaprika.com/networks/solana/pools';
        const allPools = [];
        for (const page of [1, 2]) {
            try {
                const url = `${baseUrl}?limit=100&page=${page}&sort_by=volume_24h&sort_dir=desc`;
                const res = await fetchWithRetry(url, {
                    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; zero-context-api/1.0)', Accept: 'application/json' },
                }, 8000);
                if (res.status === 429) { this.setCooldown('dexpaprika'); this.cb.open('dexpaprika', 'rate_limit', this._ctx); return []; }
                if (!res.ok) continue;
                const data = await res.json();
                if (Array.isArray(data?.pools)) allPools.push(...data.pools);
            } catch { /* skip page */ }
        }
        if (allPools.length === 0) return [];
        const SOL_MINT = 'So11111111111111111111111111111111111111112';
        const candidates = [];
        for (const pool of allPools) {
            const tokens = Array.isArray(pool.tokens) ? pool.tokens : [];
            if (tokens.length < 2) continue;
            const baseToken = tokens.find(t => {
                const sym = (t.symbol || '').toUpperCase();
                return t.id !== SOL_MINT && !STABLECOINS.has(sym) && sym.length > 0 && sym.length <= 12;
            });
            if (!baseToken) continue;
            const symbol = (baseToken.symbol || '').toUpperCase();
            const mint = baseToken.id || '';
            if (!mint) continue;
            const priceChange1h = pool.last_price_change_usd_1h;
            if (priceChange1h === null || priceChange1h === undefined) continue;
            const volume24h = parseFloat(pool.volume_usd || 0);
            if (volume24h < 50000) continue;
            candidates.push({ symbol, mint, priceChange1h: parseFloat(priceChange1h), volume1h: volume24h / 24, priceUsd: parseFloat(pool.price_usd || 0), dex: pool.dex_name || 'unknown' });
        }
        const seen = new Map();
        for (const c of candidates) {
            if (!seen.has(c.mint) || seen.get(c.mint).volume1h < c.volume1h) seen.set(c.mint, c);
        }
        return Array.from(seen.values()).sort((a, b) => b.priceChange1h - a.priceChange1h).slice(0, limit);
    }

    async _discoverDexScreener(limit) {
        const [profilesRes, boostsRes] = await Promise.allSettled([
            fetchWithRetry('https://api.dexscreener.com/token-profiles/latest/v1', { headers: { Accept: 'application/json' } }, 7000),
            fetchWithRetry('https://api.dexscreener.com/token-boosts/latest/v1', { headers: { Accept: 'application/json' } }, 7000),
        ]);
        const candidates = [];
        const seen = new Set();
        for (const res of [profilesRes, boostsRes]) {
            if (res.status !== 'fulfilled' || !res.value?.ok) {
                if (res.status === 'fulfilled' && res.value?.status === 429) { this.setCooldown('dexscreener'); this.cb.open('dexscreener', 'rate_limit', this._ctx); }
                continue;
            }
            try {
                const items = await res.value.json();
                for (const item of (Array.isArray(items) ? items : [])) {
                    if (item.chainId !== 'solana') continue;
                    const mint = item.tokenAddress || '';
                    if (mint && !seen.has(mint)) { seen.add(mint); candidates.push({ mint, symbol: '' }); }
                }
            } catch { /* parse error */ }
        }
        return candidates.slice(0, limit);
    }

    async _discoverBirdeye(limit) {
        if (!this.env.BIRDEYE_API_KEY) return [];
        if (await this.cb.isOpen('birdeye')) { console.warn('[Birdeye] CB open — skipping _discoverBirdeye'); return []; }
        const baseUrl = this.env.BIRDEYE_DISCOVERY_URL || 'https://public-api.birdeye.so/defi/tokenlist';
        const res = await fetchWithRetry(
            `${baseUrl}?sort_by=v24hUSD&sort_type=desc&offset=0&limit=50`,
            { headers: { 'X-API-KEY': this.env.BIRDEYE_API_KEY, 'x-chain': 'solana' } }, 8000
        );
        if (res.status === 429) { this.setCooldown('birdeye'); this.cb.open('birdeye', 'rate_limit', this._ctx); return []; }
        if (res.status === 400) { console.warn('[CB] Birdeye auth error (400) — setCooldown only, no CB open'); this.setCooldown('birdeye'); return []; }
        if (!res.ok) return [];
        await this.cb.recordBirdeyeCalls(1, this._ctx);
        const data = await res.json();
        const tokens = Array.isArray(data?.data?.tokens) ? data.data.tokens : [];
        return tokens
            .filter(t => !STABLECOINS.has((t.symbol || '').toUpperCase()) && parseFloat(t.v1hUSD || 0) >= 5000)
            .map(t => ({ symbol: (t.symbol || '').toUpperCase(), mint: t.address || '', priceChange1h: parseFloat(t.priceChange1hPercent || 0), volume1h: parseFloat(t.v1hUSD || 0), priceUsd: parseFloat(t.price || 0), dex: 'birdeye' }))
            .slice(0, limit);
    }

    // ── Enrichment implementations ──

    async _enrichDexScreener(mints) {
        const pairMap = {};
        const batch1 = mints.slice(0, 28).join(',');
        const batch2 = mints.slice(28, 56).join(',');
        const batches = [batch1, batch2].filter(Boolean);
        const results = await Promise.allSettled(batches.map(mintList =>
            fetchWithRetry(`https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(mintList)}`, { headers: { Accept: 'application/json' } }, 8000)
        ));
        for (const res of results) {
            if (res.status !== 'fulfilled' || !res.value?.ok) {
                if (res.status === 'fulfilled' && res.value?.status === 429) { this.setCooldown('dexscreener'); this.cb.open('dexscreener', 'rate_limit', this._ctx); }
                continue;
            }
            try {
                const detailData = await res.value.json();
                const pairs = Array.isArray(detailData?.pairs) ? detailData.pairs : [];
                for (const pair of pairs) {
                    const mint = pair.baseToken?.address || '';
                    if (!mint) continue;
                    const liq = parseFloat(pair.liquidity?.usd || 0);
                    if (!pairMap[mint] || liq > (pairMap[mint]._liq || 0)) pairMap[mint] = { ...pair, _liq: liq };
                }
            } catch { /* parse error */ }
        }
        return pairMap;
    }

    async _enrichBirdeye(mints) {
        if (!this.env.BIRDEYE_API_KEY) return {};
        if (await this.cb.isOpen('birdeye')) { console.warn('[Birdeye] CB open — skipping _enrichBirdeye'); return {}; }
        const pairMap = {};
        await throttledMap(mints.slice(0, 10), async (mint) => {
            const res = await fetchWithRetry(`https://public-api.birdeye.so/defi/token_overview?address=${mint}`, { headers: { 'X-API-KEY': this.env.BIRDEYE_API_KEY, 'x-chain': 'solana' } }, 5000);
            if (res.status === 429) { this.setCooldown('birdeye'); this.cb.open('birdeye', 'rate_limit', this._ctx); return; }
            if (!res.ok) return;
            await this.cb.recordBirdeyeCalls(1, this._ctx);
            const bd = await res.json();
            const d = bd?.data;
            if (!d) return;
            pairMap[mint] = { baseToken: { address: mint, symbol: d.symbol || '' }, priceUsd: String(d.price || 0), priceChange: { h1: d.priceChange1hPercent || 0 }, volume: { h1: d.v1hUSD || 0 }, liquidity: { usd: d.liquidity || 0 }, _liq: parseFloat(d.liquidity || 0), _birdeye: true };
        }, 5);
        return pairMap;
    }

    async _enrichHelius(mints) {
        const pairMap = {};
        await throttledMap(mints.slice(0, 15), async (mint) => {
            try {
                const { data } = await this.call('getAsset', { id: mint }, { capability: 'das', timeout: 5000 });
                const asset = data?.result;
                if (!asset) return;
                const tokenInfo = asset.token_info || {};
                pairMap[mint] = { baseToken: { address: mint, symbol: tokenInfo.symbol || asset.content?.metadata?.symbol || '' }, priceUsd: String(tokenInfo.price_info?.price_per_token || 0), priceChange: { h1: 0 }, volume: { h1: 0 }, liquidity: { usd: 0 }, _liq: 0, _helius: true };
            } catch { /* skip mint on error */ }
        }, 5);
        return pairMap;
    }

    async _enrichShyft(mints) {
        const shyftKey = this.getShyftKey();
        if (!shyftKey) return {};
        if (await this.cb.isOpen('shyft')) { console.warn('[Shyft] CB open — skipping _enrichShyft'); return {}; }
        const pairMap = {};
        await throttledMap(mints.slice(0, 10), async (mint) => {
            const res = await fetchWithRetry(`https://rpc.shyft.to?api_key=${shyftKey}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: `shyft-${mint.slice(0, 8)}`, method: 'getAsset', params: { id: mint } }) }, 5000);
            if (!res.ok) return;
            await this.cb.recordShyftCalls(1, this._ctx);
            const data = await res.json();
            const asset = data?.result;
            if (!asset) return;
            const tokenInfo = asset.token_info || {};
            pairMap[mint] = { baseToken: { address: mint, symbol: tokenInfo.symbol || asset.content?.metadata?.symbol || '' }, priceUsd: String(tokenInfo.price_info?.price_per_token || 0), priceChange: { h1: 0 }, volume: { h1: 0 }, liquidity: { usd: 0 }, _liq: 0, _shyft: true };
        }, 5);
        return pairMap;
    }

    // ── Price implementations ──

    async _priceBirdeye(mint) {
        if (!this.env.BIRDEYE_API_KEY) return null;
        if (await this.cb.isOpen('birdeye')) { console.warn('[Birdeye] CB open — skipping _priceBirdeye'); return null; }
        const res = await fetchWithRetry(`https://public-api.birdeye.so/defi/price?address=${mint}`, { headers: { 'X-API-KEY': this.env.BIRDEYE_API_KEY, 'x-chain': 'solana' } }, 5000);
        if (res.status === 429) { this.setCooldown('birdeye'); this.cb.open('birdeye', 'rate_limit', this._ctx); return null; }
        if (!res.ok) return null;
        await this.cb.recordBirdeyeCalls(1, this._ctx);
        const data = await res.json();
        return data?.data?.value ?? null;
    }

    async _priceDexScreener(mint) {
        const res = await fetchWithRetry(`https://api.dexscreener.com/latest/dex/tokens/${mint}`, { headers: { Accept: 'application/json' } }, 5000);
        if (res.status === 429) { this.setCooldown('dexscreener'); this.cb.open('dexscreener', 'rate_limit', this._ctx); return null; }
        if (!res.ok) return null;
        const data = await res.json();
        const pair = (data.pairs ?? []).find(p => p.chainId === 'solana');
        return pair?.priceUsd ? parseFloat(pair.priceUsd) : null;
    }

    recordFailure(key) {
        if (key === 'fallback') return;
        this.failureCounts.set(key, (this.failureCounts.get(key) || 0) + 1);
    }

    recordSuccess(key) {
        if (key === 'fallback') return;
        this.failureCounts.set(key, 0);
    }
}

// ---------------------------------------------------------------------------
function normalizeTimestamp(ts) {
    if (!ts) return Date.now();
    const num = Number(ts);
    if (Number.isFinite(num)) {
        // Numeric unix timestamp — seconds (<1e12) or milliseconds.
        return num < 1e12 ? Math.floor(num * 1000) : Math.floor(num);
    }
    // ISO 8601 string (e.g. Shyft's "2026-06-14T22:42:47.000Z"). Without this,
    // Number() yields NaN and every Shyft swap was stamped Date.now() — which
    // made all sells look 0h old (age floor dropped them) and OHLCV peak
    // detection look past "now" (no candles) → zero fumbles. Returns ms.
    const parsed = Date.parse(ts);
    return Number.isFinite(parsed) ? parsed : Date.now();
}

/**
 * Fetch swap history via the RPCRouter (getSignaturesForAddress + getTransaction).
 * Replaces the old direct Helius Enhanced Transactions API call (100 credits/call)
 * with standard RPC calls through the router (10 credits each, circuit-breaker protected).
 */
// opts.diagnostics === true changes the return shape to
//   { trades, txAttempted, txFailed }
// where txAttempted is the count of getTransaction calls dispatched and
// txFailed is the count that threw (RPC error / timeout / rate-limit).
// Used by /ath to detect partially-degraded batches that parse some swaps
// but lose others silently (Codex P2 on PR #12). Without opts.diagnostics
// the function returns the trades array — backward compatible with the
// dashboard wallet-stats caller and any other consumer.
async function fetchSwapsViaRouter(walletAddress, router, limit = 50, opts = {}) {
    const wantDiagnostics = opts.diagnostics === true;
    const emptyResult = wantDiagnostics ? { trades: [], txAttempted: 0, txFailed: 0 } : [];
    if (!router || router.providers.length === 0) return emptyResult;
    try {
        const { data: sigData } = await router.call('getSignaturesForAddress', [walletAddress, { limit }], { timeout: 8000 });
        const sigs = Array.isArray(sigData?.result) ? sigData.result.filter(s => !s.err) : [];
        if (sigs.length === 0) return emptyResult;

        const WRAPPED_SOL = 'So11111111111111111111111111111111111111112';
        const trades = [];
        let txAttempted = 0;
        let txFailed = 0;

        // Parallelize getTransaction across the signature batch. Sequential
        // execution made limit > ~150 hit Cloudflare Worker CPU budgets;
        // concurrency-8 fan-out keeps RPC providers within their per-call
        // rate limits while letting /ath scan 500+ sigs in under 10s. The
        // router's circuit breaker / weighted failover handles per-call
        // failures gracefully across providers.
        const CONCURRENCY = 8;
        const fetchOne = async (sigInfo) => {
            try {
                const { data: txData } = await router.call('getTransaction', [sigInfo.signature, { maxSupportedTransactionVersion: 0 }], { timeout: 6000 });
                const tx = txData?.result;
                if (!tx || !tx.meta || tx.meta.err) return null;

                const accountKeys = tx.transaction?.message?.accountKeys || [];
                const walletIdx = accountKeys.findIndex(k => (typeof k === 'string' ? k : k?.pubkey) === walletAddress);
                if (walletIdx < 0) return null;

                const preBalances = tx.meta.preBalances || [];
                const postBalances = tx.meta.postBalances || [];
                const nativeSolDelta = (postBalances[walletIdx] - preBalances[walletIdx]) / 1e9;

                const preTokenMap = new Map();
                const postTokenMap = new Map();
                let preWsol = 0;
                let postWsol = 0;
                for (const tb of (tx.meta.preTokenBalances || [])) {
                    if (tb.owner !== walletAddress || !tb.mint) continue;
                    const amount = parseFloat(tb.uiTokenAmount?.uiAmountString || '0');
                    if (tb.mint === WRAPPED_SOL) {
                        preWsol += amount;
                    } else {
                        preTokenMap.set(tb.mint, { amount, mint: tb.mint });
                    }
                }
                for (const tb of (tx.meta.postTokenBalances || [])) {
                    if (tb.owner !== walletAddress || !tb.mint) continue;
                    const amount = parseFloat(tb.uiTokenAmount?.uiAmountString || '0');
                    if (tb.mint === WRAPPED_SOL) {
                        postWsol += amount;
                    } else {
                        postTokenMap.set(tb.mint, { amount, mint: tb.mint });
                    }
                }
                const wsolDelta = postWsol - preWsol;
                const combinedSolDelta = nativeSolDelta + wsolDelta;
                const side = combinedSolDelta < -0.005 ? 'BUY' : combinedSolDelta > 0.005 ? 'SELL' : null;
                if (!side) return null;

                const allMints = new Set([...preTokenMap.keys(), ...postTokenMap.keys()]);
                let bestMint = null;
                let bestDelta = 0;
                for (const mint of allMints) {
                    const pre = preTokenMap.get(mint)?.amount || 0;
                    const post = postTokenMap.get(mint)?.amount || 0;
                    const delta = post - pre;
                    if (Math.abs(delta) > Math.abs(bestDelta)) {
                        bestDelta = delta;
                        bestMint = mint;
                    }
                }
                if (!bestMint || Math.abs(bestDelta) < 0.000001) return null;

                return {
                    id: sigInfo.signature,
                    wallet_address: walletAddress,
                    mint: bestMint,
                    symbol: '',
                    side,
                    amount_sol: Math.abs(combinedSolDelta),
                    amount_token: Math.abs(bestDelta),
                    ts: (sigInfo.blockTime || Math.floor(Date.now() / 1000)) * 1000,
                };
            } catch {
                return 'FAILED';
            }
        };

        for (let i = 0; i < sigs.length; i += CONCURRENCY) {
            const batch = sigs.slice(i, i + CONCURRENCY);
            txAttempted += batch.length;
            const results = await Promise.all(batch.map(fetchOne));
            for (const r of results) {
                if (r === 'FAILED') txFailed++;
                else if (r) trades.push(r);
            }
        }
        return wantDiagnostics ? { trades, txAttempted, txFailed } : trades;
    } catch (e) {
        console.error('[Router] swap fetch error:', e?.message || e);
        return emptyResult;
    }
}

/**
 * Parse one Shyft transaction_history SWAP tx into a normalized trade, or null.
 * Shared by fetchShyftSwaps (single page) and fetchShyftSwapsDeep (paginated).
 */
function parseShyftSwapTx(tx, walletAddress) {
    const WRAPPED_SOL = 'So11111111111111111111111111111111111111112';
    if (tx?.type !== 'SWAP' || !tx?.actions?.length) return null;
    const swap = tx.actions.find(a => a.type === 'SWAP' || a.info?.swapper);
    if (!swap?.info) return null;
    const info = swap.info;
    const swapper = info.swapper || walletAddress;
    const tokenIn = info.tokens_swapped?.in;
    const tokenOut = info.tokens_swapped?.out;
    if (!tokenIn || !tokenOut) return null;
    const solIn = tokenIn.token_address === WRAPPED_SOL || tokenIn.token_address === 'SOL';
    const solOut = tokenOut.token_address === WRAPPED_SOL || tokenOut.token_address === 'SOL';
    let side, mint, symbol, amountSol, amountToken;
    if (solIn && !solOut) {            // spent SOL → BUY token
        side = 'BUY'; mint = tokenOut.token_address || ''; symbol = tokenOut.symbol || '';
        amountSol = Number(tokenIn.amount || 0); amountToken = Number(tokenOut.amount || 0);
    } else if (solOut && !solIn) {     // received SOL → SELL token
        side = 'SELL'; mint = tokenIn.token_address || ''; symbol = tokenIn.symbol || '';
        amountSol = Number(tokenOut.amount || 0); amountToken = Number(tokenIn.amount || 0);
    } else {
        return null;                   // token-to-token — skip
    }
    return {
        id: tx.signatures?.[0] || tx.transaction_hash || `shyft-${swapper}-${tx.timestamp || Date.now()}`,
        wallet_address: swapper,
        mint, symbol, side,
        amount_sol: amountSol,
        amount_token: amountToken,
        ts: normalizeTimestamp(tx.timestamp || tx.block_time),
    };
}

/**
 * Fetch parsed swap history from Shyft (flat-rate, no credit cost).
 * Returns same shape as fetchSwapsViaRouter() for compatibility.
 * Note: Shyft history is limited to ~3-4 days, max 100 txns per call.
 */
async function fetchShyftSwaps(walletAddress, apiKey, limit = 50, env = null, ctx = null, opts = {}) {
    // opts.bypassCb: skip the shared 'shyft' circuit breaker (see below).
    // opts.diag: return { trades, reason, status } instead of a bare array.
    const diag = opts.diag === true;
    const wrap = (trades, reason, status) => (diag ? { trades, reason, status: status ?? null } : trades);
    if (!apiKey) return wrap([], 'no_key');
    // CB pre-check: the shared 'shyft' circuit breaker tracks the RPC provider
    // (rpc.shyft.to). The REST transaction_history endpoint is a SEPARATE service
    // that can be healthy while the RPC CB is open (common on the FREE plan where
    // RPC is limited). Callers needing only REST swap history pass bypassCb:true
    // so an open RPC CB doesn't block a working endpoint.
    if (env && !opts.bypassCb) {
        const cb = new CircuitBreakerManager(env);
        await cb.loadAll();
        if (await cb.isOpen('shyft')) { console.warn('[Shyft] CB open — skipping fetchShyftSwaps'); return wrap([], 'cb_open'); }
    }
    try {
        const txNum = Math.min(limit, 50); // plan caps tx_num at 50; tx_num=100 -> HTTP 400 "Validation failed!" (verified live 2026-06)
        // NOTE: Shyft's param is `wallet`, NOT `account`. Sending `account` returns
        // HTTP 400 "Validation failed!" -> [] -> silent router fallback (the KOL
        // credit-burst path). Verified live 2026-06: wallet= returns 200 + swaps.
        const url = `https://api.shyft.to/sol/v1/wallet/transaction_history?network=mainnet-beta&wallet=${walletAddress}&tx_num=${txNum}&type=SWAP`;
        const res = await fetchWithTimeout(url, {
            method: 'GET',
            headers: { 'x-api-key': apiKey },
        }, 8000);
        if (!res.ok) {
            console.error('[Shyft] swap fetch failed:', res.status);
            return wrap([], `http_${res.status}`, res.status);
        }
        if (env) {
            const cb = new CircuitBreakerManager(env);
            await cb.recordShyftCalls(1, ctx);
        }
        const data = await res.json();
        if (!data?.success || !Array.isArray(data?.result)) return wrap([], 'bad_body', res.status);

        const trades = data.result.map((tx) => parseShyftSwapTx(tx, walletAddress)).filter(Boolean);
        return wrap(trades, trades.length ? 'ok' : 'no_swaps', res.status);
    } catch (e) {
        console.error('[Shyft] swap fetch error:', e?.message || e);
        return wrap([], 'exception');
    }
}

/**
 * Paginated Shyft swap history via the before_tx_signature cursor.
 * KOL wallets are hyperactive — a single tx_num=50 page covers only ~1-2h, far
 * too recent for any sell to have pumped yet (so peak detection finds nothing).
 * Paging back N×50 txs reaches sells from days ago that have had time to moon —
 * the actual fumbles. Bypasses the shared 'shyft' RPC circuit breaker (this REST
 * endpoint is a separate service). Returns { trades, reason, pages }.
 */
async function fetchShyftSwapsDeep(wallet, apiKey, pages = 6, env = null, ctx = null) {
    if (!apiKey) return { trades: [], reason: 'no_key', pages: 0 };
    const all = [];
    let cursor = null;
    let reason = 'ok';
    let fetched = 0;
    for (let p = 0; p < Math.max(1, pages); p++) {
        let url = `https://api.shyft.to/sol/v1/wallet/transaction_history?network=mainnet-beta&wallet=${wallet}&tx_num=50&type=SWAP`;
        if (cursor) url += `&before_tx_signature=${cursor}`;
        let res;
        try {
            res = await fetchWithTimeout(url, { method: 'GET', headers: { 'x-api-key': apiKey } }, 8000);
        } catch (e) { if (p === 0) reason = 'exception'; break; }
        if (!res.ok) { if (p === 0) reason = `http_${res.status}`; break; }
        let data;
        try { data = await res.json(); } catch { if (p === 0) reason = 'bad_body'; break; }
        if (!data?.success || !Array.isArray(data.result) || data.result.length === 0) {
            if (p === 0) reason = data?.success ? 'no_swaps' : 'bad_body';
            break;
        }
        fetched++;
        if (env) { const cb = new CircuitBreakerManager(env); await cb.recordShyftCalls(1, ctx); }
        for (const tx of data.result) {
            const t = parseShyftSwapTx(tx, wallet);
            if (t) all.push(t);
        }
        // Cursor = last RAW tx signature (not last parsed swap) for correct paging.
        const lastTx = data.result[data.result.length - 1];
        cursor = lastTx?.signatures?.[0] || lastTx?.transaction_hash || null;
        if (!cursor || data.result.length < 50) break; // no more pages
    }
    return { trades: all, reason: all.length ? 'ok' : reason, pages: fetched };
}

/**
 * Fetch parsed swap history with failover: Shyft (flat-rate) → Router RPC (credit-metered, tracked).
 * All Helius calls go through the RPCRouter for circuit-breaker protection and credit tracking.
 */
async function fetchSwapsWithFailover(walletAddress, env, limit = 50, router = null, ctx = null) {
    // Try Shyft first (flat-rate, no credit cost)
    if (env.SHYFT_API_KEY) {
        try {
            const trades = await fetchShyftSwaps(walletAddress, env.SHYFT_API_KEY, limit, env, ctx);
            if (trades.length > 0) {
                console.log(`[SwapFailover] Shyft returned ${trades.length} swaps for ${walletAddress.slice(0, 8)}`);
                return trades;
            }
            console.log(`[SwapFailover] Shyft returned 0 swaps for ${walletAddress.slice(0, 8)}, trying router`);
        } catch (e) {
            console.warn(`[SwapFailover] Shyft failed for ${walletAddress.slice(0, 8)}: ${e?.message}, trying router`);
        }
    }

    // Fallback via RPCRouter (circuit-breaker protected, credit-tracked)
    if (router) {
        try {
            const trades = await fetchSwapsViaRouter(walletAddress, router, limit);
            console.log(`[SwapFailover] Router returned ${trades.length} swaps for ${walletAddress.slice(0, 8)}`);
            return trades;
        } catch (e) {
            console.error(`[SwapFailover] Router failed for ${walletAddress.slice(0, 8)}: ${e?.message}`);
        }
    }

    console.warn(`[SwapFailover] All providers failed for ${walletAddress.slice(0, 8)}`);
    return [];
}

function computeTradeStatsFromSwaps(trades) {
    const sorted = [...trades].sort((a, b) => (a.ts || 0) - (b.ts || 0));
    const lotsByMint = new Map();

    let realizedTrades = 0;
    let totalPnlSol = 0;
    let bestTradeSol = null;
    let wins = 0;
    let losses = 0;

    for (const trade of sorted) {
        const mint = trade.mint || 'UNKNOWN';
        const amountSol = Number(trade.amount_sol || 0);
        const tokenAmount = Number(trade.amount_token || 0);
        const qty = tokenAmount > 0 ? tokenAmount : 1;

        if (trade.side === 'BUY') {
            const lots = lotsByMint.get(mint) || [];
            lots.push({ qty, costPerToken: amountSol / qty });
            lotsByMint.set(mint, lots);
            continue;
        }

        if (trade.side === 'SELL') {
            let qtyToSell = qty;
            const sellPricePerToken = amountSol / qty;
            const lots = lotsByMint.get(mint) || [];
            let pnl = 0;
            let matchedAnyLots = false;

            while (qtyToSell > 0 && lots.length > 0) {
                const lot = lots[0];
                const matchQty = Math.min(qtyToSell, lot.qty);
                pnl += (sellPricePerToken - lot.costPerToken) * matchQty;
                lot.qty -= matchQty;
                qtyToSell -= matchQty;
                matchedAnyLots = true;
                if (lot.qty <= 0) lots.shift();
            }

            lotsByMint.set(mint, lots);
            // Count all sells as realized trades — unmatched ones have pnl=0 (conservative estimate)
            realizedTrades += 1;
            totalPnlSol += pnl;
            bestTradeSol = bestTradeSol === null ? pnl : Math.max(bestTradeSol, pnl);
            if (pnl > 0) wins += 1; else losses += 1;
        }
    }

    const totalTrades = trades.length;
    const avgPnlSol = realizedTrades > 0 ? totalPnlSol / realizedTrades : 0;
    const winRate = realizedTrades > 0 ? Math.round((wins / realizedTrades) * 100) : 0;

    return {
        total_trades: totalTrades,
        win_count: wins,
        loss_count: losses,
        total_pnl_sol: totalPnlSol,
        best_trade_pnl_sol: bestTradeSol || 0,
        avg_hold_time_ms: 0,
    };
}

/**
 * Enrich trades with computed realized_pnl_sol using FIFO lot matching.
 * Mutates trades in-place, adding realized_pnl_sol and hold_time_ms to SELL trades.
 * BUY trades get realized_pnl_sol = null (unrealized).
 */
function enrichTradesWithPnl(trades) {
    const WRAPPED_SOL = 'So11111111111111111111111111111111111111112';
    const sorted = [...trades].sort((a, b) => (a.ts || 0) - (b.ts || 0));
    const lotsByMint = new Map();

    // Build a lookup to mutate original trades by id
    const tradeById = new Map(trades.map(t => [t.id, t]));

    for (const trade of sorted) {
        const mint = trade.mint || '';
        if (!mint || mint === WRAPPED_SOL) continue; // skip pure SOL transfers

        const amountSol = Number(trade.amount_sol || 0);
        const tokenAmount = Number(trade.amount_token || 0);
        const qty = tokenAmount > 0 ? tokenAmount : (amountSol > 0 ? 1 : 0);
        if (qty <= 0) continue;

        if (trade.side === 'BUY') {
            const lots = lotsByMint.get(mint) || [];
            lots.push({ qty, costPerToken: amountSol / qty, ts: trade.ts || 0 });
            lotsByMint.set(mint, lots);
            continue;
        }

        if (trade.side === 'SELL') {
            let qtyToSell = qty;
            const sellPricePerToken = amountSol / qty;
            const lots = lotsByMint.get(mint) || [];
            let pnl = 0;
            let earliestBuyTs = null;
            let matchedAnyLots = false;

            while (qtyToSell > 0 && lots.length > 0) {
                const lot = lots[0];
                const matchQty = Math.min(qtyToSell, lot.qty);
                pnl += (sellPricePerToken - lot.costPerToken) * matchQty;
                if (earliestBuyTs === null) earliestBuyTs = lot.ts;
                lot.qty -= matchQty;
                qtyToSell -= matchQty;
                matchedAnyLots = true;
                if (lot.qty <= 0) lots.shift();
            }

            lotsByMint.set(mint, lots);

            // Mutate the original trade (only if not already enriched by ZERØ extension)
            // Unmatched sells get pnl=0 (conservative) rather than null (hidden)
            const original = tradeById.get(trade.id);
            if (original && original.realized_pnl_sol == null) {
                original.realized_pnl_sol = Math.round(pnl * 1e9) / 1e9;
                if (earliestBuyTs && trade.ts && original.hold_time_ms == null) {
                    original.hold_time_ms = trade.ts - earliestBuyTs;
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
/**
 * Compute stats from trades that already have realized_pnl_sol populated by enrichTradesWithPnl.
 */
function computeStatsFromEnrichedTrades(trades) {
    const sells = trades.filter(t => t.side === 'SELL' && t.realized_pnl_sol != null);
    const wins = sells.filter(t => t.realized_pnl_sol > 0).length;
    const losses = sells.filter(t => t.realized_pnl_sol <= 0).length;
    const totalPnl = sells.reduce((s, t) => s + t.realized_pnl_sol, 0);
    const bestTrade = sells.length > 0 ? Math.max(...sells.map(t => t.realized_pnl_sol)) : 0;
    const holdTimes = sells.filter(t => t.hold_time_ms != null).map(t => t.hold_time_ms);
    const avgHold = holdTimes.length > 0 ? holdTimes.reduce((s, h) => s + h, 0) / holdTimes.length : 0;

    return {
        total_trades: trades.length,
        win_count: wins,
        loss_count: losses,
        total_pnl_sol: Math.round(totalPnl * 1e9) / 1e9,
        best_trade_pnl_sol: Math.round(bestTrade * 1e9) / 1e9,
        avg_hold_time_ms: Math.round(avgHold),
    };
}

// ---------------------------------------------------------------------------
// Shared Helpers
// ---------------------------------------------------------------------------

/**
 * Fetch SOL price and 1h change from DexScreener.
 * Returns { price, change1h } or defaults on failure.
 */
async function fetchSolPrice(fallbackPrice = 0) {
    try {
        const res = await fetchWithTimeout(
            'https://api.dexscreener.com/latest/dex/tokens/So11111111111111111111111111111111111111112',
            {}, 5000
        );
        if (!res.ok) return { price: fallbackPrice, change1h: 0 };
        const data = await res.json();
        const solPair = (data?.pairs || []).find(p => p.chainId === 'solana');
        if (solPair) {
            return {
                price: parseFloat(solPair.priceUsd || '0') || fallbackPrice,
                change1h: solPair.priceChange?.h1 || 0,
            };
        }
        return { price: fallbackPrice, change1h: 0 };
    } catch (e) {
        console.warn('[DexScreener] fetchSolPrice failed:', e?.message);
        return { price: fallbackPrice, change1h: 0 };
    }
}

// ---------------------------------------------------------------------------
// Market Pulse Helpers
// ---------------------------------------------------------------------------

function detectNarrativeBucket(text) {
    const t = (text || '').toLowerCase();
    if (/\b(ai|agent|gpt|llm|neural|bot|compute|agi)\b/.test(t)) return 'ai';
    if (/\b(dog|cat|pepe|frog|bear|bull|ape|monkey|animal|pet)\b/.test(t)) return 'animal';
    if (/\b(trump|maga|biden|elon|political|vote|america)\b/.test(t)) return 'political';
    if (/\b(game|play|rpg|quest|degen|casino|bet|gambl)\b/.test(t)) return 'gaming';
    if (/\b(moon|wen|based|chad|wagmi|ngmi|rich|pump)\b/.test(t)) return 'degen';
    return 'other';
}

function generateRecommendation(mqi, riskLabel, narratives, rugRate) {
    if (mqi < 20) return 'Extreme rug conditions. Most tokens scanned today are low quality. Consider sitting out until market quality improves.';
    if (mqi < 35) {
        const hotNarrative = narratives.find(n => n.trend === 'hot' && n.rugRate > 50);
        if (hotNarrative) return `High risk session. ${hotNarrative.bucket.toUpperCase()} tokens are hot but ${hotNarrative.rugRate}% have rug flags. Trade only confirmed projects.`;
        return 'Choppy conditions. Stick to tokens with LP burned and CA confirmed in bio. Avoid anything under 3h old.';
    }
    if (mqi < 55) return 'Mixed market quality. Avg trust score is moderate. Focus on tokens with strong on-chain signals before entering.';
    if (mqi < 70) return 'Decent market conditions. Standard diligence applies — check LP, mint authority, and dev holdings before trading.';
    return 'Clean session conditions. Market quality is above average. Still verify signals before entering — not a greenlight for blind entries.';
}

// Developer Enrichment (Helius)
// ---------------------------------------------------------------------------

/**
 * Fetch deployer and mint age information via multi-provider RPC.
 * Uses router for standard RPC calls, Helius for DAS-specific calls.
 * @param {string} ca - Token mint address
 * @param {object} env
 * @param {RPCRouter} router - Multi-provider RPC router
 * @returns {Promise<{ mintAgeDays: number|null, deployer: string|null, deployerMints30d: number|null, mintAuthority: string|null|undefined, freezeAuthority: string|null|undefined, metadataMutable: boolean|null, devHoldingsPct: number|null, deployerBalanceSol: number|null, deployerAgeDays: number|null, recentMints7d: number|null, status: string }>}
 */
async function fetchDevEnrichment(ca, env, router, opts = {}) {
    const { dexCreatedAt = null } = opts;
    const result = {
        mintAgeDays: null,
        deployer: null,
        deployerMints30d: null,
        // Tier 1: Authority signals (extracted from getAsset, no extra calls)
        mintAuthority: undefined,      // null = revoked, string = active, undefined = not fetched
        freezeAuthority: undefined,    // null = revoked, string = active, undefined = not fetched
        metadataMutable: null,         // true = mutable, false = immutable, null = unknown
        // Tier 1b + 2: Deployer-dependent signals (parallel calls after deployer resolved)
        devHoldingsPct: null,          // Deployer's % of total supply
        deployerBalanceSol: null,      // Deployer wallet SOL balance
        deployerAgeDays: null,         // Age of deployer wallet
        recentMints7d: null,           // Tokens created by deployer in last 7 days
        holderConcentrationPct: null,  // top-10 wallet % of circulating supply
        // TODO: filter LP pools via getMultipleAccounts owner lookup
        status: STATUS.NOT_SUPPORTED,
    };

    // Need at least one RPC provider configured
    if (!router || router.providers.length === 0) {
        console.log('[DevEnrichment] Skipped - no RPC providers configured');
        return result;
    }

    // 0. Launchpad-specific fast path: pump.fun bonding-curve PDA pagination.
    //    Runs BEFORE DAS so it survives DAS provider outages.
    //
    //    The pump.fun HTTP frontend API blocks Cloudflare-Worker traffic
    //    (HTTP 403 from their CF rules), so we resolve the deployer entirely
    //    on-chain. The bonding-curve PDA stops accumulating signatures at
    //    graduation (~$69K MC), so unlike the mint address (millions of
    //    swap sigs), it's tractable to paginate to genesis: USDUC has
    //    3,757 total PDA signatures; viral pre-graduation tokens cap
    //    in the 10K-30K range.
    //
    //    Algorithm:
    //      a. Derive bonding-curve PDA candidates (bumps 255→252)
    //      b. getAccountInfo on each → first one owned by pump program is canonical
    //      c. Paginate getSignaturesForAddress on the PDA backwards (≤6×1000)
    //      d. getTransaction on the oldest sig → fee payer = on-chain deployer
    //      e. Verify the genesis tx contains pump program's `create` instruction
    //         (discriminator [24,30,200,40,5,28,7,119]) — otherwise we got the
    //         oldest TRADE on a partially-paginated PDA, not creation.
    //      f. Use staticAccountKeys[0] (handles v0 txs from third-party launchers
    //         like Photon/BullX/Trojan that submit creates as v0 with LUTs)
    //
    //    Skip if ≥50% of RPC providers are CB-OPEN (avoid amplifying outages).
    let pumpfunVerified = false;
    let createdAt = null;
    let creator = null;
    let creationSig = null;
    // KV cache for resolved pump.fun deployers. Results are immutable per
    // mint (creator + creation timestamp never change), so no TTL — write
    // once per mint forever. Saves all 5-10 RPC calls on cache hit.
    // Stored in MARKET_PULSE_KV with `pumpfun_creator:{mint}` key prefix
    // (reuses an existing namespace; no new binding required).
    const PUMPFUN_KV_KEY = `pumpfun_creator:${ca}`;
    try {
        if (env?.MARKET_PULSE_KV) {
            const cached = await env.MARKET_PULSE_KV.get(PUMPFUN_KV_KEY, { type: 'json' });
            if (cached?.creator && typeof cached.creator === 'string') {
                creator = cached.creator;
                createdAt = typeof cached.createdAt === 'number' ? cached.createdAt : null;
                creationSig = typeof cached.creationSig === 'string' ? cached.creationSig : null;
                pumpfunVerified = true;
                console.log(`[DevEnrichment] pump.fun KV-cached ${ca.slice(0, 8)}: creator=${creator.slice(0, 8)} createdAt=${createdAt ? new Date(createdAt).toISOString() : 'null'}`);
            }
        }
    } catch (e) {
        console.log(`[DevEnrichment] pump.fun KV read failed for ${ca.slice(0, 8)}: ${e?.message || e}`);
    }
    try {
        // Skip on-chain resolution entirely if KV cache hit
        if (pumpfunVerified) {
            // No-op: cached values already populated above
        } else {
        const rpcProviders = router.providers.filter(p => p.capabilities.includes('standard'));
        const cbOpenCount = rpcProviders.filter(p => router.cb.isOpen(p.key)).length;
        const cbHealthy = rpcProviders.length === 0 || (cbOpenCount / rpcProviders.length) < 0.5;

        if (cbHealthy) {
            const candidates = await pumpBondingCurvePdaCandidates(ca, 4);
            let curvePda = null;
            for (const pda of candidates) {
                try {
                    const { data: pdaData } = await router.call('getAccountInfo', [pda, { encoding: 'base64' }], { timeout: 4000 });
                    const value = pdaData?.result?.value;
                    if (value?.owner === PUMP_PROGRAM_ID) {
                        curvePda = pda;
                        break;
                    }
                } catch { /* try next bump */ }
            }

            if (curvePda) {
                // Paginate PDA signatures to genesis. Cap at 6×1000 = 6K sigs;
                // beyond that the PDA isn't the right account or pagination
                // truly can't reach genesis (extremely viral pre-graduation
                // tokens) — mark unresolved rather than guess.
                const MAX_PAGES = 6;
                let oldestSig = null;
                let oldestBlockTime = null;
                let beforeSig = null;
                let foundOrigin = false;
                for (let page = 0; page < MAX_PAGES; page++) {
                    try {
                        const params = beforeSig
                            ? [curvePda, { limit: 1000, before: beforeSig }]
                            : [curvePda, { limit: 1000 }];
                        // Pin to `enrichment` capability (helius/shyft) — these
                        // providers retain deeper signature history than the
                        // standard RPCs (alchemy/quicknode), which prune older
                        // slots and return 0 sigs on `before` cursors past the
                        // pruning horizon. Mid-pagination empty page kills our
                        // ability to reach genesis on busy PDAs.
                        const { data: sigsData } = await router.call('getSignaturesForAddress', params, { capability: 'enrichment', timeout: 5000 });
                        const sigs = sigsData?.result || [];
                        if (sigs.length === 0) {
                            // Two interpretations:
                            //   (a) page 0 returned 0 → wallet/PDA truly empty (rare)
                            //   (b) mid-pagination 0 → RPC truncated history (common on public RPC,
                            //       but also happens on premium when the `before` cursor's parent
                            //       slot was pruned). We CANNOT trust oldestSig from prev page as
                            //       genesis — it might just be where this provider's index stops.
                            // Bail without setting foundOrigin — caller treats as unresolved.
                            console.log(`[DevEnrichment] pump.fun PDA ${ca.slice(0, 8)}: page ${page} returned 0 sigs (RPC truncation or empty PDA)`);
                            break;
                        }
                        const last = sigs[sigs.length - 1];
                        if (last?.signature) {
                            oldestSig = last.signature;
                            beforeSig = last.signature;
                            if (last.blockTime) oldestBlockTime = last.blockTime;
                        }
                        if (sigs.length < 1000) {
                            // Partial page → we walked all the way back to creation.
                            foundOrigin = true;
                            break;
                        }
                    } catch (e) {
                        console.warn(`[DevEnrichment] pump.fun PDA page ${page} failed for ${ca.slice(0, 8)}: ${e?.message}`);
                        break;
                    }
                }

                if (foundOrigin && oldestSig) {
                    console.log(`[DevEnrichment] pump.fun PDA ${ca.slice(0, 8)}: paginated to genesis sig=${oldestSig.slice(0, 12)} (curve=${curvePda.slice(0, 8)})`);
                    try {
                        const { data: txData } = await router.call(
                            'getTransaction',
                            [oldestSig, { maxSupportedTransactionVersion: 0, encoding: 'json' }],
                            { capability: 'enrichment', timeout: 5000 }
                        );
                        const tx = txData?.result;
                        if (!tx) {
                            console.log(`[DevEnrichment] pump.fun PDA ${ca.slice(0, 8)}: getTransaction returned null for sig=${oldestSig.slice(0, 12)}`);
                        }
                        const meta = tx?.meta;
                        const msg = tx?.transaction?.message;
                        // staticAccountKeys for v0 (LUT-using) txs; accountKeys for legacy
                        const accountKeys = msg?.staticAccountKeys || msg?.accountKeys || [];
                        const feePayerRaw = accountKeys[0];
                        const feePayer = typeof feePayerRaw === 'string' ? feePayerRaw : feePayerRaw?.pubkey;
                        console.log(`[DevEnrichment] pump.fun PDA ${ca.slice(0, 8)}: tx version=${tx?.version} accountKeys=${accountKeys.length} ixs=${msg?.instructions?.length || 0} feePayer=${feePayer?.slice(0, 8) || 'null'}`);

                        // Verify this is genuinely the create instruction. Pump program's
                        // `create` instruction has Anchor discriminator [24,30,200,40,5,28,7,119]
                        // (first 8 bytes of the instruction's base58-decoded data field).
                        // If we got an oldest TRADE rather than creation, discriminator won't match.
                        const instructions = msg?.instructions || [];
                        let isCreateIx = false;
                        for (const ix of instructions) {
                            const programIdx = ix?.programIdIndex;
                            const programKey = typeof accountKeys[programIdx] === 'string'
                                ? accountKeys[programIdx]
                                : accountKeys[programIdx]?.pubkey;
                            if (programKey !== PUMP_PROGRAM_ID) continue;
                            // ix.data is base58-encoded
                            try {
                                const ixBytes = base58Decode(ix.data);
                                if (ixBytes.length >= 8) {
                                    const disc = [ixBytes[0], ixBytes[1], ixBytes[2], ixBytes[3], ixBytes[4], ixBytes[5], ixBytes[6], ixBytes[7]];
                                    if (disc[0] === 24 && disc[1] === 30 && disc[2] === 200 && disc[3] === 40 &&
                                        disc[4] === 5 && disc[5] === 28 && disc[6] === 7 && disc[7] === 119) {
                                        isCreateIx = true;
                                        break;
                                    }
                                }
                            } catch { /* not base58 — ignore */ }
                        }

                        const txSucceeded = meta?.err === null || meta?.err === undefined;
                        if (isCreateIx && txSucceeded && feePayer && typeof feePayer === 'string' && feePayer.length >= 32) {
                            creator = feePayer;
                            createdAt = oldestBlockTime ? oldestBlockTime * 1000 : null;
                            creationSig = oldestSig;
                            pumpfunVerified = true;
                            console.log(`[DevEnrichment] pump.fun PDA-paginated ${ca.slice(0, 8)}: creator=${creator.slice(0, 8)} sig=${oldestSig.slice(0, 8)} createdAt=${createdAt ? new Date(createdAt).toISOString() : 'null'}`);
                            // Write-through KV cache (no TTL — immutable per mint).
                            // Failure is non-fatal; just costs us the next resolve.
                            if (env?.MARKET_PULSE_KV) {
                                env.MARKET_PULSE_KV.put(PUMPFUN_KV_KEY, JSON.stringify({
                                    creator,
                                    createdAt,
                                    creationSig,
                                    cachedAt: Date.now(),
                                })).catch(e => console.log(`[DevEnrichment] pump.fun KV write failed for ${ca.slice(0, 8)}: ${e?.message}`));
                            }
                        } else {
                            console.log(`[DevEnrichment] pump.fun PDA ${ca.slice(0, 8)}: oldest sig is not a create ix (isCreate=${isCreateIx} txOk=${txSucceeded} feePayer=${feePayer?.slice(0, 8) || 'null'})`);
                        }
                    } catch (e) {
                        console.warn(`[DevEnrichment] pump.fun getTransaction failed for ${ca.slice(0, 8)}: ${e?.message}`);
                    }
                } else if (oldestSig && !foundOrigin) {
                    console.log(`[DevEnrichment] pump.fun PDA ${ca.slice(0, 8)}: pagination capped at ${MAX_PAGES * 1000} sigs without reaching genesis`);
                }
            } else {
                // Either not a pump.fun token, or all PDA candidates failed — fall through
                console.log(`[DevEnrichment] pump.fun PDA ${ca.slice(0, 8)}: no candidate owned by pump program (not a pump.fun token)`);
            }
        } else {
            console.log(`[DevEnrichment] pump.fun PDA ${ca.slice(0, 8)}: skipped — ${cbOpenCount}/${rpcProviders.length} RPC providers CB-OPEN`);
        }
        }  // end: KV cache miss — on-chain resolution branch
    } catch (e) {
        console.log(`[DevEnrichment] pump.fun PDA lookup error for ${ca.slice(0, 8)}: ${e?.message || e}`);
    }

    try {
        // 1. Try DAS getAsset via router (routes to Helius/Shyft based on capability + weight)
        let assetRes = null;
        let dasAttempted = false;
        try {
            // Check if any DAS provider is configured and not CB-blocked
            const dasProviders = router.providers.filter(p => p.capabilities.includes('das'));
            const dasOpen = dasProviders.filter(p => router.cb.isOpen(p.key));
            const dasEligibleCheck = dasProviders.length > dasOpen.length;
            if (dasEligibleCheck) {
                dasAttempted = true;
                const { data } = await router.call('getAsset', { id: ca }, { capability: 'das', timeout: 5000 });
                if (data?.result) {
                    assetRes = { ok: true, json: async () => data };
                } else {
                    console.log(`[DevEnrichment] DAS getAsset returned no result for ${ca.slice(0, 8)} (data keys: ${Object.keys(data || {}).join(',')})`);
                }
            } else {
                console.log(`[DevEnrichment] DAS skipped for ${ca.slice(0, 8)}: ${dasOpen.length}/${dasProviders.length} DAS providers CB-OPEN (${dasOpen.map(p => p.key).join(',')})`);
            }
        } catch (e) {
            console.log(`[DevEnrichment] DAS getAsset threw for ${ca.slice(0, 8)}: ${e?.message || e}`);
        }

        // HARD-03: Distinguish "provider temporarily unavailable" from "not configured"
        // If DAS was attempted but failed (or skipped due to all providers CB-OPEN),
        // return PROVIDER_ERROR — UNLESS pump.fun already gave us the deployer.
        // In that case downgrade to OK (partial: deployer + mintAge present, but
        // authority signals + holder concentration null until DAS recovers).
        if (!assetRes) {
            if (pumpfunVerified) {
                result.deployer = creator;
                result.deployerSource = 'pumpfun_api';
                if (createdAt) {
                    const ageMs = Date.now() - createdAt;
                    result.mintAgeDays = Math.floor(ageMs / (86400 * 1000));
                }
                result.status = STATUS.OK;
                console.log(`[DevEnrichment] DAS unavailable for ${ca.slice(0, 8)} but pump.fun resolved — returning partial`);
                return result;
            }
            const hasDasProviders = router.providers.some(p => p.capabilities.includes('das'));
            if (hasDasProviders) {
                result.status = STATUS.PROVIDER_ERROR;
                console.log(`[DevEnrichment] DAS unavailable for ${ca.slice(0, 8)} — all DAS providers CB-blocked or failed`);
                return result;
            }
            return result;
        }

        let tokenSupply = null;  // raw supply (integer string)
        let tokenDecimals = null;

        if (assetRes?.ok) {
            const assetData = await assetRes.json();
            // Check for JSON-RPC error in response body (401, 429, etc.)
            if (assetData?.error) {
                console.warn(`[DevEnrichment] getAsset JSON-RPC error for ${ca.slice(0, 8)}: code ${assetData.error.code} - ${assetData.error.message}`);
            }
            const asset = assetData?.result;

            // Check for creation timestamp (don't overwrite pump.fun-verified value)
            if (!createdAt && asset?.content?.metadata?.created_at) {
                createdAt = asset.content.metadata.created_at;
            }

            // Check for creator info — pump.fun verification takes precedence
            // (DAS creators[] points at post-graduation authority for graduated tokens).
            if (!pumpfunVerified) {
                if (asset?.creators && asset.creators.length > 0) {
                    creator = asset.creators[0].address;
                }
                if (!creator && asset?.ownership?.owner) {
                    creator = asset.ownership.owner;
                }
            }

            // Tier 1: Extract authority signals from token_info
            const tokenInfo = asset?.token_info;
            if (tokenInfo) {
                // mint_authority: null means revoked (safe), string means active (risk)
                result.mintAuthority = tokenInfo.mint_authority ?? null;
                result.freezeAuthority = tokenInfo.freeze_authority ?? null;
                tokenSupply = tokenInfo.supply;
                tokenDecimals = tokenInfo.decimals;
            }

            // Metadata mutability: false = immutable (safe), true = mutable (risk)
            if (asset?.mutable !== undefined) {
                result.metadataMutable = asset.mutable;
            }

            console.log(`[DevEnrichment] DAS Asset data for ${ca.slice(0, 8)}: creators=${asset?.creators?.length || 0}, owner=${!!asset?.ownership?.owner}, tokenInfo=${!!tokenInfo}`);
        } else {
            console.warn(`[DevEnrichment] getAsset failed for ${ca.slice(0, 8)}: HTTP ${assetRes.status}`);
        }

        // 2. Fallback: Get mint account info to extract mint authority
        // Uses router for standard RPC (distributes load across providers)
        if (!creator) {
            try {
                const { data: mintData } = await router.call('getAccountInfo', [ca, { encoding: 'jsonParsed' }]);
                const parsedInfo = mintData?.result?.value?.data?.parsed?.info;
                const mintAuthority = parsedInfo?.mintAuthority;
                if (mintAuthority) {
                    creator = mintAuthority;
                }
                // Backfill authority signals if DAS didn't provide token_info
                if (result.mintAuthority === undefined && parsedInfo) {
                    result.mintAuthority = parsedInfo.mintAuthority ?? null;
                    result.freezeAuthority = parsedInfo.freezeAuthority ?? null;
                }
                // Backfill supply if not from DAS
                if (tokenSupply == null && parsedInfo?.supply) {
                    tokenSupply = parsedInfo.supply;
                    tokenDecimals = parsedInfo.decimals;
                }
            } catch (e) {
                console.warn(`[DevEnrichment] getAccountInfo failed for ${ca.slice(0, 8)}: ${e?.message}`);
            }
        } else {
            console.log(`[DevEnrichment] Skipping getAccountInfo for ${ca.slice(0, 8)}: creator already found`);
        }

        // 3. Get mint creation timestamp by paginating backwards through signatures
        //    (skipped if pump.fun PDA fast-path already resolved creationSig)
        if (!createdAt) {
            let oldestBlockTime = null;
            let beforeSig = null;
            let foundCreation = false;
            const maxPages = 5; // Limit pagination to avoid rate limits (covers ~5000 tx)

            for (let page = 0; page < maxPages; page++) {
                const params = beforeSig
                    ? [ca, { limit: 1000, before: beforeSig }]
                    : [ca, { limit: 1000 }];

                let signatures = [];
                try {
                    const { data: sigsData } = await router.call('getSignaturesForAddress', params, { timeout: 8000 });
                    signatures = sigsData?.result || [];
                } catch (e) {
                    console.warn(`[DevEnrichment] getSignaturesForAddress failed for ${ca.slice(0, 8)} (page ${page}): ${e?.message}`);
                    break;
                }

                if (signatures.length === 0) break; // No more signatures

                // Get the oldest signature from this batch
                const batchOldest = signatures[signatures.length - 1];
                if (batchOldest?.blockTime) {
                    oldestBlockTime = batchOldest.blockTime;
                    beforeSig = batchOldest.signature;
                }

                // If we got fewer than 1000 signatures, we've reached the token creation
                if (signatures.length < 1000) {
                    foundCreation = true;
                    creationSig = batchOldest.signature;
                    createdAt = oldestBlockTime * 1000;
                    console.log(`[DevEnrichment] Found token creation for ${ca.slice(0, 8)} at ${new Date(createdAt).toISOString()}`);
                    break;
                }
            }

            // If we didn't find creation (hit maxPages), don't guess - leave as null
            if (!foundCreation && oldestBlockTime) {
                console.log(`[DevEnrichment] Could not determine creation date for ${ca.slice(0, 8)} (high volume token)`);
                // createdAt remains null
            }
        }

        // 4. If deployer still unknown, extract fee payer from creation tx
        //    (handles pump.fun tokens where DAS creators and mint authority are empty/revoked)
        if (!creator && creationSig) {
            try {
                const { data: txData } = await router.call('getTransaction', [creationSig, { maxSupportedTransactionVersion: 0, encoding: 'json' }]);
                const msg = txData?.result?.transaction?.message;
                const accountKeys = msg?.accountKeys || msg?.staticAccountKeys || [];
                if (accountKeys.length > 0) {
                    // First account key is the fee payer (deployer)
                    const key = accountKeys[0];
                    creator = typeof key === 'string' ? key : key?.pubkey;
                    console.log(`[DevEnrichment] Deployer from creation tx for ${ca.slice(0, 8)}: ${creator?.slice(0, 8)}`);
                }
            } catch (e) {
                console.warn(`[DevEnrichment] Could not fetch creation tx: ${e?.message}`);
            }
        }

        result.deployer = creator;

        // Calculate mint age from creation timestamp
        if (createdAt) {
            const ageMs = Date.now() - createdAt;
            result.mintAgeDays = Math.floor(ageMs / (86400 * 1000));
        }

        // Cross-signal age-inversion guard. If the resolved `createdAt`
        // (from PDA pagination or DAS metadata) is significantly NEWER than
        // DexScreener's pool creation time, our resolved value is almost
        // certainly the Helius signature-retention horizon, not the actual
        // genesis. Real pump.fun graduation lag is hours-to-days, not weeks
        // — a 30-day gap is well above noise but still catches all real
        // horizon-pruning cases (Helius retains ~1yr).
        //
        // Action: suppress deployer-derived fields, recompute mintAgeDays
        // from DexScreener (more trustworthy than horizon-pruned RPC). Keep
        // authority + metadata signals (independent of pagination).
        const HORIZON_GAP_MS = 30 * 86400 * 1000;
        if (
            dexCreatedAt &&
            createdAt &&
            (dexCreatedAt - createdAt) > HORIZON_GAP_MS
        ) {
            const gapDays = Math.round((dexCreatedAt - createdAt) / 86400000);
            console.warn(
                `[DevEnrichment] HORIZON-PRUNE GUARD fired ${ca.slice(0, 8)}: ` +
                `resolved=${new Date(createdAt).toISOString()} ` +
                `dex=${new Date(dexCreatedAt).toISOString()} gap=${gapDays}d — suppressing deployer fields`
            );
            creator = null;
            creationSig = null;
            createdAt = null;
            pumpfunVerified = false;
            result.deployer = null;
            result.mintAgeDays = Math.floor((Date.now() - dexCreatedAt) / 86400000);
            // Mark the source explicitly so callers can distinguish this
            // class of failure from generic unresolved cases.
            result.deployerSource = 'unresolved_horizon_pruned';
        }

        // Fallback: when on-chain mint-age resolution failed entirely (no
        // creationSig from PDA pagination and DAS didn't surface created_at),
        // use DexScreener's pool creation timestamp as a lower-bound mint age.
        // For graduated pump.fun tokens, pool creation lags mint creation by
        // hours-to-days, so this slightly under-reports actual age but is
        // strictly more useful than null. Independent of deployer resolution.
        if (result.mintAgeDays === null && dexCreatedAt) {
            result.mintAgeDays = Math.floor((Date.now() - dexCreatedAt) / 86400000);
            console.log(`[DevEnrichment] mintAgeDays from dexCreatedAt for ${ca.slice(0, 8)}: ${result.mintAgeDays}d (lower bound — pool age)`);
        }

        // 4b. Holder concentration (top-10 wallets % of circulating supply).
        // Independent of deployer resolution — only needs the mint + supply.
        // Previously gated behind `if (creator)`, which silently skipped this call
        // for BONK/POPCAT/established tokens whose deployer can't be traced via
        // PDA pagination. Hoisted out so it runs for every token.
        if (tokenSupply) {
            try {
                const { data: largestData } = await router
                    .call('getTokenLargestAccounts', [ca], { capability: 'standard', timeout: 4000 })
                    .catch((e) => {
                        console.log('[DevEnrichment] getTokenLargestAccounts failed:', e?.message);
                        return { data: null };
                    });
                if (largestData?.result?.value) {
                    const list = largestData.result.value;
                    if (list.length > 0) {
                        const top10 = list.slice(0, 10);
                        let sum = 0n;
                        for (const entry of top10) {
                            if (entry?.amount) sum += BigInt(entry.amount);
                        }
                        const supply = BigInt(tokenSupply);
                        if (supply > 0n) {
                            const pctBasisPoints = Number((sum * 10000n) / supply);
                            result.holderConcentrationPct = pctBasisPoints / 100;
                            console.log(`[DevEnrichment] Holder concentration for ${ca.slice(0, 8)}: ${result.holderConcentrationPct.toFixed(2)}% (top ${top10.length}, incl. LP)`);
                        }
                    }
                }
            } catch (e) {
                console.log('[DevEnrichment] holder concentration parse failed:', e?.message);
            }
        }

        // 5. Parallel fan-out: fetch all deployer-dependent signals at once
        // All calls go through router for load distribution
        if (creator) {
            // DAS call helper (routes to Helius/Shyft via capability)
            const dasCall = (method, params) =>
                router.call(method, params, { capability: 'das', timeout: 5000 }).then(r => r.data).catch(() => null);

            // Standard RPC call helper (uses router for load distribution)
            const stdCall = (method, params) => router.call(method, params).then(r => r.data).catch(() => null);

            const [creatorAssetsData, devTokenData, deployerInfoData, deployerSigsData] = await Promise.all([
                // (a) getAssetsByCreator — DAS, routed to Helius/Shyft
                dasCall('getAssetsByCreator', {
                    creatorAddress: creator,
                    onlyVerified: false,
                    page: 1,
                    limit: 20,
                    sortBy: 'created',
                    sortDirection: 'desc'
                }),
                // (b) getTokenAccounts — DAS, routed to Helius/Shyft
                dasCall('getTokenAccounts', {
                    mint: ca,
                    owner: creator,
                    limit: 1
                }),
                // (c) getAccountInfo — standard RPC, uses router
                stdCall('getAccountInfo', [creator, { encoding: 'jsonParsed' }]),
                // (d) getSignaturesForAddress — standard RPC, uses router
                stdCall('getSignaturesForAddress', [creator, { limit: 1000 }]),
                // Note: getTokenLargestAccounts moved OUT of this block — see "4b. Holder concentration" above
            ]);

            // (a) Process creator assets: total count + 7-day count
            if (creatorAssetsData?.result) {
                const total = creatorAssetsData.result.total;
                if (total != null) {
                    result.deployerMints30d = total;
                }
                // Count assets created in last 7 days
                const sevenDaysAgo = Date.now() - (7 * 86400 * 1000);
                const items = creatorAssetsData.result.items || [];
                let recent7d = 0;
                for (const item of items) {
                    const created = item?.content?.metadata?.created_at;
                    if (created && new Date(created).getTime() > sevenDaysAgo) {
                        recent7d++;
                    }
                }
                result.recentMints7d = recent7d;
                console.log(`[DevEnrichment] Deployer ${creator.slice(0, 8)}: ${total} total, ${recent7d} in 7d`);
            }

            // (b) Process dev token holdings
            if (devTokenData?.result && tokenSupply) {
                const accounts = devTokenData.result.token_accounts || [];
                if (accounts.length > 0) {
                    const devBalance = Number(accounts[0]?.amount || 0);
                    const supply = Number(tokenSupply);
                    if (supply > 0) {
                        result.devHoldingsPct = Number(((devBalance / supply) * 100).toFixed(2));
                    }
                } else {
                    // Deployer has no token account for this mint — 0%
                    result.devHoldingsPct = 0;
                }
            }

            // (c) Process deployer wallet SOL balance
            if (deployerInfoData?.result?.value) {
                const lamports = deployerInfoData.result.value.lamports;
                if (lamports != null) {
                    result.deployerBalanceSol = Number((lamports / 1e9).toFixed(4));
                }
            }

            // (d) Process deployer wallet age from oldest signature.
            // Pre-2026-05-06: single-page (limit 1000), which under-reports age for
            // busy/bot wallets — we'd return "37 days" for a 65-day-old sniper wallet
            // because its 1000th-most-recent tx was 37 days ago. The USDUC investigation
            // surfaced this. Now we paginate up to 5x1000 sigs (covers ~5000 txs ≈ most
            // organic wallets fully; for true bots we mark deployerAgeIsLowerBound).
            if (deployerSigsData?.result) {
                let sigs = deployerSigsData.result;
                let oldest = sigs[sigs.length - 1];
                let beforeSig = oldest?.signature || null;
                let isLowerBound = false;

                // First page already maxed → paginate backwards. Cap at 5 pages
                // (5000 sigs) to bound RPC cost on heavy wallets.
                if (sigs.length >= 1000 && beforeSig) {
                    const MAX_PAGES = 5;
                    for (let page = 1; page < MAX_PAGES; page++) {
                        try {
                            const { data: pageData } = await router.call(
                                'getSignaturesForAddress',
                                [creator, { limit: 1000, before: beforeSig }],
                                { timeout: 5000 }
                            );
                            const pageSigs = pageData?.result || [];
                            if (pageSigs.length === 0) break;
                            const pageOldest = pageSigs[pageSigs.length - 1];
                            if (pageOldest?.signature) beforeSig = pageOldest.signature;
                            if (pageOldest?.blockTime) oldest = pageOldest;
                            // Reached wallet origin (incomplete page)
                            if (pageSigs.length < 1000) break;
                            // Hit the cap on the last iteration without finding origin
                            if (page === MAX_PAGES - 1) isLowerBound = true;
                        } catch (e) {
                            console.warn(`[DevEnrichment] deployer-age page ${page} failed: ${e?.message}`);
                            isLowerBound = true; // can't be sure we got all the way back
                            break;
                        }
                    }
                }

                if (oldest?.blockTime) {
                    const walletAgeMs = Date.now() - (oldest.blockTime * 1000);
                    result.deployerAgeDays = Math.floor(walletAgeMs / (86400 * 1000));
                    result.deployerAgeIsLowerBound = isLowerBound;
                    if (isLowerBound) {
                        console.log(`[DevEnrichment] Deployer wallet age ≥ ${result.deployerAgeDays} days (paginated ${5}x1000 sigs, still bot-volume)`);
                    }
                }
            }

            // (e) Holder concentration moved OUT of this block — see "4b. Holder concentration" above
        }

        // Sanity invariants — catch wrong-deployer attribution before it
        // surfaces in scoring or UI.
        //
        // (1) deployerAgeDays cannot be less than mintAgeDays (a wallet can't
        //     have deployed a token before it existed). When this fires, the
        //     "deployer" we resolved is almost certainly a current-authority
        //     signer / sniper / migration relayer, not the original creator —
        //     surfaced by the USDUC investigation 2026-05-06.
        // (2) Launchpad-agnostic: trust the deployer attribution only when we
        //     have on-chain proof from the creation tx's fee payer (creationSig
        //     resolved). DAS-only creators[] / ownership.owner / current
        //     mintAuthority point at post-graduation authority wallets for
        //     pump.fun, LetsBonk, Believe, Moonshot, Raydium LaunchLab,
        //     Meteora DBC, etc. — not the original creator. Suffix sniffing
        //     (e.g. `...pump`) is unreliable: most launchpads use random or
        //     vanity suffixes, and vanity suffixes can collide with legit
        //     tokens. Flag any (creator, !creationSig) combination as unresolved.
        const ageInversion = (
            typeof result.deployerAgeDays === 'number' &&
            typeof result.mintAgeDays === 'number' &&
            result.deployerAgeDays < result.mintAgeDays
        );
        // `creationSig` (on-chain fee-payer proof) OR `pumpfunVerified` (launchpad
        // API authoritative attribution) both count as deployer proof.
        const hasDeployerProof = !!creationSig || pumpfunVerified;
        const noCreationTxProof = !!creator && !hasDeployerProof;

        if (ageInversion) {
            console.warn(`[DevEnrichment] AGE INVARIANT VIOLATED for ${ca.slice(0, 8)}: deployerAgeDays=${result.deployerAgeDays} < mintAgeDays=${result.mintAgeDays}. Suppressing deployer fields.`);
            result.deployerSource = 'unresolved_age_inversion';
            // Suppress the misleading deployer-derived fields. Keep mintAgeDays,
            // mint/freeze authority, holder concentration — those are token-level,
            // not deployer-attribution-dependent.
            result.deployer = null;
            result.deployerAgeDays = null;
            result.deployerAgeIsLowerBound = null;
            result.deployerMints30d = null;
            result.recentMints7d = null;
            result.deployerBalanceSol = null;
            result.devHoldingsPct = null;
        } else if (noCreationTxProof) {
            // We have a "deployer" from DAS / mintAuthority but never reached
            // the original creation tx → could be any launchpad's post-graduation
            // authority. Refuse to trust it.
            console.warn(`[DevEnrichment] ${ca.slice(0, 8)} — DAS-only deployer (no creation tx proof); marking unresolved.`);
            result.deployerSource = 'unresolved_no_creation_tx';
            result.deployer = null;
            result.deployerAgeDays = null;
            result.deployerAgeIsLowerBound = null;
            result.deployerMints30d = null;
            result.recentMints7d = null;
            result.deployerBalanceSol = null;
            result.devHoldingsPct = null;
        } else if (result.deployerSource !== 'unresolved_horizon_pruned') {
            // Preserve `unresolved_horizon_pruned` if the cross-signal guard
            // already fired earlier in this function — don't reset it.
            if (pumpfunVerified) {
                result.deployerSource = 'pumpfun_api';
            } else {
                result.deployerSource = creationSig ? 'creation_tx' : (creator ? 'das_or_authority' : null);
            }
        }

        // Mark as OK if we successfully queried the token (even if data is limited)
        result.status = STATUS.OK;
        console.log(`[DevEnrichment] Complete for ${ca.slice(0, 8)}:`, {
            mintAgeDays: result.mintAgeDays,
            deployer: result.deployer?.slice(0, 8) || 'null',
            deployerSource: result.deployerSource,
            deployerMints30d: result.deployerMints30d,
            mintAuth: result.mintAuthority === null ? 'revoked' : result.mintAuthority === undefined ? 'unknown' : 'active',
            freezeAuth: result.freezeAuthority === null ? 'revoked' : result.freezeAuthority === undefined ? 'unknown' : 'active',
            mutable: result.metadataMutable,
            devHoldingsPct: result.devHoldingsPct,
            deployerBalanceSol: result.deployerBalanceSol,
            deployerAgeDays: result.deployerAgeDays,
            deployerAgeIsLowerBound: result.deployerAgeIsLowerBound,
            recentMints7d: result.recentMints7d,
            holderConcentrationPct: result.holderConcentrationPct,
        });

        return result;
    } catch (e) {
        console.warn('[DevEnrichment] Fetch failed:', e?.message || e);
        return result;
    }
}

// ---------------------------------------------------------------------------
// On-Chain Metadata Fetching (Fallback for DexScreener)
// ---------------------------------------------------------------------------

/**
 * Fetch on-chain token metadata from Solana via Helius.
 * Fallback for when DexScreener doesn't have socials.
 * @param {string} ca - Token mint address
 * @param {object} env
 * @returns {Promise<{ xUrl: string|null, websiteUrl: string|null, communityUrls: string[] }>}
 */
async function fetchOnChainMetadata(ca, env, router) {
    const result = { xUrl: null, websiteUrl: null, communityUrls: [] };

    try {
        // Use router for DAS getAsset (distributes across Helius/Shyft)
        let data = null;
        if (router) {
            try {
                const { data: rpcData } = await router.call('getAsset', { id: ca }, { capability: 'das', timeout: 5000 });
                data = rpcData;
            } catch { /* DAS not available via router */ }
        }

        if (!data) {
            // Fallback to public RPC if router failed
            const rpcUrl = 'https://api.mainnet-beta.solana.com';
            const res = await fetchWithTimeout(rpcUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 'zero-metadata', method: 'getAsset', params: { id: ca } })
            }, 5000);
            if (!res.ok) return result;
            data = await res.json();
        }

        if (data) {
            const content = data?.result?.content;
            const metadata = content?.metadata;
            const links = content?.links;
            const jsonUri = content?.json_uri;

            // Check links first (newer format)
            if (links) {
                // Skip community URLs in links.twitter - they'll be parsed separately
                if (links.twitter && !links.twitter.includes('/communities/')) {
                    const tw = links.twitter;
                    // Check if it's already a full URL
                    result.xUrl = (tw.includes('twitter.com') || tw.includes('x.com'))
                        ? tw
                        : `https://twitter.com/${tw.replace(/^@/, '')}`;
                }
                if (links.external_url) result.websiteUrl = links.external_url;
            }

            // Fallback to metadata fields (try multiple field name variants)
            if (metadata) {
                const twitterField = metadata.twitter || metadata.twitter_url || metadata.x || metadata.x_url || metadata.social_twitter;
                if (twitterField) {
                    const isCommunityUrl = twitterField.includes('/communities/');
                    if (isCommunityUrl) {
                        // Add to community URLs list
                        if (!result.communityUrls.includes(twitterField)) {
                            result.communityUrls.push(twitterField);
                        }
                    } else if (!result.xUrl) {
                        // Use as profile URL
                        if (twitterField.includes('twitter.com') || twitterField.includes('x.com')) {
                            result.xUrl = twitterField;
                        } else {
                            result.xUrl = `https://twitter.com/${twitterField.replace(/^@/, '')}`;
                        }
                    }
                }
            }

            if (!result.websiteUrl && metadata?.external_url) {
                result.websiteUrl = metadata.external_url;
            }

            // If still no results and json_uri exists, fetch it
            if ((!result.xUrl || !result.websiteUrl) && jsonUri) {
                try {
                    const jsonRes = await fetchWithTimeout(jsonUri, {}, 5000);
                    if (jsonRes.ok) {
                        const json = await jsonRes.json();

                        // Check various fields in the external JSON (try multiple field name variants)
                        const twitterField = json.twitter || json.twitter_url || json.x || json.x_url
                            || json.social?.twitter || json.socials?.twitter || json.socials?.x
                            || json.links?.twitter || json.links?.x;
                        if (twitterField) {
                            const isCommunityUrl = twitterField.includes('/communities/');
                            if (isCommunityUrl) {
                                // Add to community URLs list
                                if (!result.communityUrls.includes(twitterField)) {
                                    result.communityUrls.push(twitterField);
                                }
                            } else if (!result.xUrl) {
                                // Use as profile URL
                                if (twitterField.includes('twitter.com') || twitterField.includes('x.com')) {
                                    result.xUrl = twitterField;
                                } else {
                                    result.xUrl = `https://twitter.com/${twitterField.replace(/^@/, '')}`;
                                }
                            }
                        }

                        if (!result.websiteUrl) {
                            result.websiteUrl = json.website || json.website_url || json.external_url || json.url || json.homepage;
                        }
                    }
                } catch (e) {
                    console.warn('[OnChainMetadata] Failed to fetch json_uri:', e?.message);
                }
            }
        }

        if (result.xUrl || result.websiteUrl) {
            console.log(`[OnChainMetadata] Fetched for ${ca.slice(0, 8)}:`, result);
        }
        return result;
    } catch (e) {
        console.warn('[OnChainMetadata] Fetch failed:', e?.message || e);
        return result;
    }
}

// ---------------------------------------------------------------------------
// DexScreener
// ---------------------------------------------------------------------------

/**
 * Fetch DexScreener pair data and extract links.
 * @param {string} ca
 * @returns {Promise<{ xUrl: string|null, websiteUrl: string|null, websiteDomain: string|null, hasImage: boolean, socialLinkCount: number, symbol: string|null, name: string|null }>}
 */
async function fetchDexScreener(ca) {
    const result = {
        xUrl: null,
        websiteUrl: null,
        websiteDomain: null,
        hasImage: false,
        socialLinkCount: 0,
        symbol: null,
        name: null,
        // Phase 38 — surface metrics the public scanner Token panel needs.
        // Adding these here costs 0 API calls (DexScreener already returns
        // them in the same response we parse for socials/website).
        imageUrl: null,
        marketCap: null,
        liquidityUsd: null,
        volume24h: null,
        // Pair creation timestamp (ms). For graduated pump.fun tokens, this
        // is the PumpSwap/Raydium pool creation time — lags actual mint
        // creation by hours-to-days. Used as a lower bound on token age and
        // as the cross-signal for the deployer age-inversion guard.
        pairCreatedAt: null,
    };

    try {
        const res = await fetchWithTimeout(
            `https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(ca)}`
        );
        if (!res.ok) return result;

        const data = await res.json();
        const pairs = data?.pairs;
        if (!Array.isArray(pairs) || pairs.length === 0) return result;

        // Pick highest-liquidity pair
        const best = pairs.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0];
        if (!best) return result;

        result.symbol = best.baseToken?.symbol || null;
        result.name = best.baseToken?.name || null;
        // Token metrics — straight off the highest-liquidity pair.
        result.marketCap = typeof best.marketCap === 'number' ? best.marketCap : null;
        result.liquidityUsd = typeof best.liquidity?.usd === 'number' ? best.liquidity.usd : null;
        result.volume24h = typeof best.volume?.h24 === 'number' ? best.volume.h24 : null;
        result.pairCreatedAt = best.pairCreatedAt ? new Date(best.pairCreatedAt).getTime() : null;

        // If best pair has no info or no socials/websites, try other pairs
        let infoSource = best.info;
        if (!infoSource || (!infoSource.socials?.length && !infoSource.websites?.length)) {
            for (const pair of pairs) {
                if (pair !== best && pair.info && (pair.info.socials?.length || pair.info.websites?.length)) {
                    infoSource = pair.info;
                    console.log(`[Context] DexScreener: best pair had no info/socials, using pair ${pairs.indexOf(pair)}`);
                    break;
                }
            }
        }

        if (!infoSource) return result;

        result.hasImage = !!infoSource.imageUrl;
        result.imageUrl = infoSource.imageUrl || null;

        (infoSource.socials || []).forEach((s) => {
            result.socialLinkCount++;
            if (s.type === 'twitter' && s.url) result.xUrl = s.url;
            // Only X/Twitter links are relevant — other socials excluded
        });

        (infoSource.websites || []).forEach((w) => {
            result.socialLinkCount++;
            if (!result.websiteUrl && w.url) {
                result.websiteUrl = w.url;
                try {
                    result.websiteDomain = new URL(w.url).hostname;
                } catch (_) { /* ignore */ }
            }
        });
    } catch (e) {
        console.warn('[Context] DexScreener fetch failed:', e?.message || e);
    }

    return result;
}

// ---------------------------------------------------------------------------
// Website Metadata Fetching (Phase 1)
// ---------------------------------------------------------------------------

/**
 * Fetch website metadata: title, meta description, status code, TLS, redirects.
 * @param {string} websiteUrl
 * @returns {Promise<{ title: string|null, metaDescription: string|null, statusCode: number|null, tls: boolean|null, redirects: number, status: string, lastFetched: string }>}
 */
async function fetchWebsiteMetadata(websiteUrl) {
    const result = {
        title: null,
        metaDescription: null,
        statusCode: null,
        tls: null,
        redirects: 0,
        status: STATUS.PROVIDER_ERROR,
        lastFetched: new Date().toISOString(),
    };

    if (!websiteUrl) {
        result.status = STATUS.MISSING_IDENTIFIER;
        return result;
    }

    try {
        const parsedUrl = new URL(websiteUrl);
        result.tls = parsedUrl.protocol === 'https:';

        const res = await fetchWithTimeout(websiteUrl, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (compatible; ZeroBot/1.0)',
                'Accept': 'text/html',
            },
            redirect: 'follow',
        }, 8000);

        result.statusCode = res.status;
        result.redirects = res.redirected ? 1 : 0; // CF Workers don't expose redirect count, estimate

        if (!res.ok) {
            result.status = STATUS.PROVIDER_ERROR;
            return result;
        }

        const contentType = res.headers.get('content-type') || '';
        if (!contentType.includes('text/html')) {
            result.status = STATUS.PROVIDER_ERROR;
            return result;
        }

        // Read first 512KB
        const reader = res.body.getReader();
        const chunks = [];
        let totalBytes = 0;
        const maxBytes = 512 * 1024;

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            totalBytes += value.length;
            if (totalBytes >= maxBytes) break;
        }

        const decoder = new TextDecoder('utf-8', { fatal: false });
        const html = decoder.decode(
            chunks.reduce((acc, chunk) => {
                const merged = new Uint8Array(acc.length + chunk.length);
                merged.set(acc);
                merged.set(chunk, acc.length);
                return merged;
            }, new Uint8Array(0))
        );

        // Parse <title> or <meta property="og:title">
        const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
            || html.match(/<meta\s+property=["']og:title["'][^>]*content=["']([^"']*)["']/i)
            || html.match(/<meta\s+content=["']([^"']*)["'][^>]*property=["']og:title["']/i);
        if (titleMatch) {
            result.title = (titleMatch[1] || titleMatch[2] || '').replace(/<[^>]*>/g, '').trim().substring(0, 200);
        }

        // Parse <meta name="description"> (both attribute orders) or <meta property="og:description">
        const metaDescMatch = html.match(/<meta\s+name=["']description["']\s+content=["']([^"']*)["']/i)
            || html.match(/<meta\s+content=["']([^"']*)["']\s+name=["']description["']/i)
            || html.match(/<meta\s+property=["']og:description["']\s+content=["']([^"']*)["']/i)
            || html.match(/<meta\s+content=["']([^"']*)["']\s+property=["']og:description["']/i);
        if (metaDescMatch?.[1]) {
            result.metaDescription = metaDescMatch[1].trim().substring(0, 300);
        }

        result.status = STATUS.OK;
        return result;
    } catch (e) {
        console.warn('[Context] Website metadata fetch failed:', e?.message || e);
        result.status = STATUS.PROVIDER_ERROR;
        return result;
    }
}

// ---------------------------------------------------------------------------
// X Communities Parser (Phase 1)
// ---------------------------------------------------------------------------

/**
 * Regex patterns for X community URLs.
 * Matches: x.com/i/communities/<id>, x.com/communities/<id>,
 * twitter.com/i/communities/<id>, twitter.com/communities/<id>
 */
const X_COMMUNITY_REGEX = /https?:\/\/(?:x\.com|twitter\.com)\/(?:i\/)?communities\/(\d+)/gi;

/**
 * Parse website HTML for X Community links.
 * @param {string} html - Raw HTML string
 * @returns {Array<{ name: string, url: string }>}
 */
function parseXCommunities(html) {
    if (!html || typeof html !== 'string') return [];

    const communities = [];
    const seen = new Set();

    // Strategy 1: Find community URLs in anchor tags to extract both URL and name
    const anchorRegex = /<a[^>]*href=["']?(https?:\/\/(?:x\.com|twitter\.com)\/(?:i\/)?communities\/(\d+))[^"'\s]*["']?[^>]*>([\s\S]*?)<\/a>/gi;
    let match;

    while ((match = anchorRegex.exec(html)) !== null) {
        const url = match[1];
        const id = match[2];
        if (seen.has(id)) continue;
        seen.add(id);

        // Extract text content from anchor (strip HTML tags)
        let name = match[3].replace(/<[^>]*>/g, '').trim();
        if (!name || name.length > 100) name = null;

        communities.push({
            name: name || `X Community`,
            url: url,
            memberCount: null,
            activityLevel: 'unknown',
            evidence: ['Detected in project website HTML'],
        });
    }

    // Strategy 2: Find bare community URLs not inside anchors
    X_COMMUNITY_REGEX.lastIndex = 0;
    while ((match = X_COMMUNITY_REGEX.exec(html)) !== null) {
        const url = match[0];
        const id = match[1];
        if (seen.has(id)) continue;
        seen.add(id);

        communities.push({
            name: `X Community`,
            url: url,
            memberCount: null,
            activityLevel: 'unknown',
            evidence: ['URL found in project website HTML'],
        });
    }

    return communities;
}

/**
 * Fetch website HTML and parse for X Community links.
 * @param {string} websiteUrl
 * @returns {Promise<{ items: Array, status: string, lastFetched: string }>}
 */
async function fetchAndParseXCommunities(websiteUrl) {
    const result = {
        items: [],
        status: STATUS.MISSING_IDENTIFIER,
        lastFetched: new Date().toISOString(),
    };

    if (!websiteUrl) {
        return result;
    }

    try {
        const res = await fetchWithTimeout(websiteUrl, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (compatible; ZeroBot/1.0)',
                'Accept': 'text/html',
            },
        }, 6000);

        if (!res.ok) {
            result.status = STATUS.PROVIDER_ERROR;
            return result;
        }

        const contentType = res.headers.get('content-type') || '';
        if (!contentType.includes('text/html')) {
            result.status = STATUS.PROVIDER_ERROR;
            return result;
        }

        // Read only first 512KB to avoid memory issues
        const reader = res.body.getReader();
        const chunks = [];
        let totalBytes = 0;
        const maxBytes = 512 * 1024;

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            totalBytes += value.length;
            if (totalBytes >= maxBytes) break;
        }

        const decoder = new TextDecoder('utf-8', { fatal: false });
        const html = decoder.decode(
            chunks.reduce((acc, chunk) => {
                const merged = new Uint8Array(acc.length + chunk.length);
                merged.set(acc);
                merged.set(chunk, acc.length);
                return merged;
            }, new Uint8Array(0))
        );

        result.items = parseXCommunities(html);
        result.status = STATUS.OK; // OK even if items is empty - successful search
        return result;
    } catch (e) {
        console.warn('[Context] X communities fetch failed:', e?.message || e);
        result.status = STATUS.PROVIDER_ERROR;
        return result;
    }
}

// ---------------------------------------------------------------------------
// Twitter154 Provider (Feature-Flagged with Rate Limit Protection)
// ---------------------------------------------------------------------------

/**
 * Check if twitter-v24 enrichment is enabled.
 * @param {object} env - Worker environment bindings
 * @returns {boolean}
 */
function isTwitterV24Enabled(env) {
    return !!(env.TWITTER_V24_API_KEY && env.TWITTER_V24_ENABLED === 'true');
}

/**
 * Fetch X account profile from twitter-v24 API.
 * @param {string} handle - X handle without @
 * @param {object} env
 * @returns {Promise<object|null>} Raw twitter-v24 user object or null
 */
async function fetchTwitterV24Profile(handle, env) {
    if (!handle || !isTwitterV24Enabled(env)) return null;
    try {
        const url = "https://" + TWITTER_V24_HOST + "/user/details?username=" + encodeURIComponent(handle);
        // fetchWithRetry: one retry with backoff on 429 to absorb the common
        // per-second-window burst against the 5 req/s plan cap; 4xx (e.g. 403
        // revoked key) short-circuits without wasting a retry.
        const res = await fetchWithRetry(url, {
            headers: {
                'X-RapidAPI-Key': env.TWITTER_V24_API_KEY,
                'X-RapidAPI-Host': TWITTER_V24_HOST,
            },
        }, 6000, 1);
        if (res.status === 429) {
            console.warn('[TwitterV24] Rate limited on profile fetch (after retry)');
            return { _error: STATUS.RATE_LIMITED };
        }
        if (!res.ok) {
            console.warn("[TwitterV24] Profile fetch failed: " + res.status);
            return { _error: STATUS.PROVIDER_ERROR };
        }
        return await res.json();
    } catch (e) {
        console.warn('[TwitterV24] Profile fetch error:', e?.message || e);
        return { _error: STATUS.PROVIDER_ERROR };
    }
}

/**
 * Extract tweet text strings from a twitter-v24 /user/tweets response.
 *
 * The endpoint returns a full Twitter GraphQL timeline, NOT a flat array:
 *   data.user.result.timeline.timeline.instructions[]
 *     → (TimelineAddEntries).entries[]  OR  single pinned .entry
 *       → content.itemContent.tweet_results.result
 *         → legacy.full_text  (+ note_tweet for long-form)
 * The pinned tweet is surfaced first — which is exactly where memecoin devs
 * tend to post the CA — so it must be parsed, not skipped.
 *
 * Older/flat shapes are kept as a fallback in case the provider changes again.
 * @param {object} data - parsed JSON response
 * @returns {string[]} tweet texts (may be empty)
 */
function extractTweetTextsFromV24(data) {
    const texts = [];

    const pushFromResult = (result) => {
        if (!result) return;
        // Unwrap the visibility wrapper used for some tweets.
        const tw = result.__typename === 'TweetWithVisibilityResults' ? result.tweet : result;
        if (!tw) return;
        const legacyText = tw.legacy?.full_text || tw.legacy?.text || '';
        const noteText = tw.note_tweet?.note_tweet_results?.result?.text || '';
        const combined = `${legacyText} ${noteText}`.trim();
        if (combined) texts.push(combined);
    };

    const instructions =
        data?.data?.user?.result?.timeline?.timeline?.instructions ||
        data?.data?.user?.result?.timeline_v2?.timeline?.instructions ||
        data?.user?.result?.timeline?.timeline?.instructions ||
        null;

    if (Array.isArray(instructions)) {
        for (const inst of instructions) {
            // TimelineAddEntries carries entries[]; a pinned tweet arrives as a single .entry.
            const entries = Array.isArray(inst?.entries)
                ? inst.entries
                : (inst?.entry ? [inst.entry] : []);
            for (const entry of entries) {
                const item = entry?.content?.itemContent;
                if (item?.tweet_results?.result) pushFromResult(item.tweet_results.result);
                // Module/carousel entries nest tweets under content.items[].item.itemContent
                const modItems = entry?.content?.items;
                if (Array.isArray(modItems)) {
                    for (const mi of modItems) {
                        const r = mi?.item?.itemContent?.tweet_results?.result;
                        if (r) pushFromResult(r);
                    }
                }
            }
        }
        return texts;
    }

    // Fallback: older flat array shapes.
    const flat = data?.results || data?.data || data?.tweets;
    if (Array.isArray(flat)) {
        for (const tweet of flat) {
            const t = tweet?.text || tweet?.full_text || tweet?.legacy?.full_text || '';
            if (t) texts.push(t);
        }
    }
    return texts;
}

/**
 * Fetch recent tweets for a user and count mentions of a CA (twitter-v24).
 * @param {string} handle - X handle without @
 * @param {string} ca - Token contract address to search for
 * @param {object} env
 * @returns {Promise<{ caMentionCount: number, tweetsChecked: number }|null>}
 */
async function fetchCaMentionCountV24(handle, ca, env) {
    if (!handle || !ca || !isTwitterV24Enabled(env)) return null;
    try {
        const url = "https://" + TWITTER_V24_HOST + "/user/tweets?username=" + encodeURIComponent(handle) + "&limit=100";
        // fetchWithRetry: one retry with backoff on 429 — this is the call that
        // resolves caMentionCount (the CA-proof signal that lifts the 70 cap), so
        // it's worth absorbing a transient throttle rather than silently returning null.
        const res = await fetchWithRetry(url, {
            headers: {
                'X-RapidAPI-Key': env.TWITTER_V24_API_KEY,
                'X-RapidAPI-Host': TWITTER_V24_HOST,
            },
        }, 8000, 1);
        if (res.status === 429 || !res.ok) {
            console.warn(`[TwitterV24] Tweets fetch non-ok handle=${handle} status=${res.status}`);
            return null;
        }
        const data = await res.json();
        const texts = extractTweetTextsFromV24(data);
        if (texts.length === 0) {
            // Could be a legitimately empty account, or shape drift. Log topKeys so
            // a future provider change is diagnosable without a full raw dump.
            console.warn(`[TwitterV24] Tweets parsed-empty handle=${handle} topKeys=${Object.keys(data || {}).slice(0, 8).join(',')}`);
        }
        const caLower = ca.toLowerCase();
        const caShort = ca.slice(0, 8).toLowerCase();
        let mentionCount = 0;
        for (const text of texts) {
            const t = text.toLowerCase();
            if (t.includes(caLower) || t.includes(caShort)) mentionCount++;
        }
        console.log(`[TwitterV24] Tweets ok handle=${handle} checked=${texts.length} mentions=${mentionCount}`);
        return { caMentionCount: mentionCount, tweetsChecked: texts.length };
    } catch (e) {
        console.warn('[TwitterV24] Tweets fetch error:', e?.message || e);
        return null;
    }
}

function computeBotLikelihood(followerCount, listedCount, tweetCount, followingCount, accountAgeDays) {
    if (followerCount == null) return null;
    let riskScore = 0;
    const followersPerDay = accountAgeDays > 0 ? followerCount / accountAgeDays : followerCount;
    if (followersPerDay > 500 && accountAgeDays < 30) riskScore += 40;
    else if (followersPerDay > 200 && accountAgeDays < 14) riskScore += 25;
    if (listedCount != null) {
        const listedRatio = listedCount / Math.max(followerCount, 1);
        if (followerCount > 5000 && listedRatio < 0.0005) riskScore += 30;
        else if (followerCount > 1000 && listedRatio < 0.001) riskScore += 15;
    }
    if (tweetCount != null && tweetCount / Math.max(followerCount, 1) < 0.01) riskScore += 20;
    if (followingCount != null && followerCount > 100 && followingCount / followerCount > 5) riskScore += 15;
    return Math.min(100, riskScore);
}

function buildTwitterV24Enrichment(rawProfile, caData) {
    if (!rawProfile || rawProfile._error) {
        return {
            accountAgeDays: null,
            followerCount: null,
            followingCount: null,
            tweetCount: null,
            listedCount: null,
        verified: null,
        caMentionCount: null,
        displayName: null,
        description: null,
        userId: null,
        botLikelihoodScore: null,
        enrichmentStatus: rawProfile?._error || STATUS.NOT_SUPPORTED,
        };
    }
    // Parse nested response — try multiple known shapes
    const result = rawProfile?.data?.user?.result || rawProfile?.user?.result || rawProfile?.data?.user || rawProfile?.user || rawProfile || {};
    const legacy = result?.legacy || rawProfile?.legacy || {};
    const userId = result?.rest_id || legacy?.id_str || null;
    // Account age
    let accountAgeDays = null;
    const createdAt = legacy?.created_at || null;
    if (createdAt) {
        try {
            const createdMs = new Date(createdAt).getTime();
            if (!isNaN(createdMs)) accountAgeDays = Math.max(0, Math.floor((Date.now() - createdMs) / 86400000));
        } catch (_) { }
    }
    const followerCount = typeof legacy?.followers_count === 'number' ? legacy.followers_count : null;
    const followingCount = typeof legacy?.friends_count === 'number' ? legacy.friends_count : null;
    const tweetCount = typeof legacy?.statuses_count === 'number' ? legacy.statuses_count : null;
    const listedCount = typeof legacy?.listed_count === 'number' ? legacy.listed_count : null;
    const verified = typeof result?.is_blue_verified === 'boolean' ? result.is_blue_verified : typeof legacy?.verified === 'boolean' ? legacy.verified : null;
    const botLikelihoodScore = computeBotLikelihood(followerCount, listedCount, tweetCount, followingCount, accountAgeDays);
    return {
        accountAgeDays,
        followerCount,
        followingCount,
        tweetCount,
        listedCount,
        verified,
        caMentionCount: caData?.caMentionCount ?? null,
        displayName: legacy?.name || null,
        description: legacy?.description ?? null,
        userId,
        botLikelihoodScore,
        enrichmentStatus: STATUS.OK,
    };
}

// ---------------------------------------------------------------------------
// KV Handle Rename Tracking
// ---------------------------------------------------------------------------

/**
 * Track handle rename history for a userId.
 * KV key: `rename:<userId>`
 * Value: { lastHandle, renameCount, firstSeen, history: [{handle, ts}] }
 *
 * @param {string|null} userId
 * @param {string|null} currentHandle
 * @param {object} env - Worker env bindings (expects HANDLE_TRACKING KV)
 * @returns {Promise<{ renameCount: number, lastHandle: string|null }|null>}
 */
async function trackHandleRename(userId, currentHandle, env) {
    if (!userId || !currentHandle || !env?.HANDLE_TRACKING) return null;

    const key = `rename:${userId}`;

    try {
        const existing = await env.HANDLE_TRACKING.get(key, { type: 'json' });

        if (!existing) {
            // First time seeing this user
            const record = {
                lastHandle: currentHandle,
                renameCount: 0,
                firstSeen: new Date().toISOString(),
                history: [{ handle: currentHandle, ts: new Date().toISOString() }],
            };
            await env.HANDLE_TRACKING.put(key, JSON.stringify(record), {
                expirationTtl: 90 * 86400, // 90 days
            });
            return { renameCount: 0, lastHandle: currentHandle };
        }

        if (existing.lastHandle !== currentHandle) {
            // Handle changed — increment rename count
            existing.renameCount = (existing.renameCount || 0) + 1;
            existing.lastHandle = currentHandle;

            // Keep last 20 renames in history
            if (!existing.history) existing.history = [];
            existing.history.push({ handle: currentHandle, ts: new Date().toISOString() });
            if (existing.history.length > 20) {
                existing.history = existing.history.slice(-20);
            }

            await env.HANDLE_TRACKING.put(key, JSON.stringify(existing), {
                expirationTtl: 90 * 86400,
            });
        }

        return { renameCount: existing.renameCount || 0, lastHandle: existing.lastHandle };
    } catch (e) {
        console.warn('[KV] Handle rename tracking error:', e?.message || e);
        return null;
    }
}

// ---------------------------------------------------------------------------
// Context Builder
// ---------------------------------------------------------------------------

/**
 * Build ContextResponseV1 for a Solana token.
 * @param {string} ca
 * @param {object} env - Worker environment bindings
 * @param {RPCRouter} router - Multi-provider RPC router
 * @returns {Promise<object>}
 */
async function buildContext(ca, env, router) {
    // 1. Fetch DexScreener data
    const dex = await fetchDexScreener(ca);

    // 2. Fallback to on-chain metadata if DexScreener has no socials
    let onChainCommunityUrls = [];
    if (!dex.xUrl || !dex.websiteUrl) {
        console.log(`[Context] DexScreener missing socials for ${ca.slice(0, 8)}, fetching on-chain metadata`);
        const onChain = await fetchOnChainMetadata(ca, env, router);
        if (!dex.xUrl && onChain.xUrl) {
            dex.xUrl = onChain.xUrl;
            console.log(`[Context] Using on-chain X URL: ${onChain.xUrl}`);
        }
        if (!dex.websiteUrl && onChain.websiteUrl) {
            dex.websiteUrl = onChain.websiteUrl;
            dex.websiteDomain = onChain.websiteUrl ? new URL(onChain.websiteUrl).hostname : null;
            console.log(`[Context] Using on-chain website URL: ${onChain.websiteUrl}`);
        }
        if (onChain.communityUrls.length > 0) {
            onChainCommunityUrls = onChain.communityUrls;
            console.log(`[Context] Found ${onChainCommunityUrls.length} community URL(s) in on-chain metadata`);
        }
    }

    // 3. Fetch website metadata (Phase 1: always attempt if URL exists)
    const websiteMeta = await fetchWebsiteMetadata(dex.websiteUrl);

    // 4. Fetch X Communities from website (Phase 1: always attempt if URL exists)
    let xCommunities = await fetchAndParseXCommunities(dex.websiteUrl);

    // 4b. Merge on-chain community URLs with parsed communities
    if (onChainCommunityUrls.length > 0) {
        const existingUrls = new Set(xCommunities.items.map(c => c.url));
        for (const url of onChainCommunityUrls) {
            if (!existingUrls.has(url)) {
                xCommunities.items.push({
                    name: 'X Community',
                    url: url,
                    memberCount: null,
                    activityLevel: 'unknown',
                    evidence: ['Found in on-chain metadata']
                });
            }
        }
        if (xCommunities.items.length > 0 && xCommunities.status === STATUS.MISSING_IDENTIFIER) {
            xCommunities.status = STATUS.OK;
        }
    }

    // 5. Parse X handle
    const handle = parseXHandle(dex.xUrl);
    const handleClean = handle ? handle.replace(/^@/, '') : null;

    // 6. X enrichment: twitter-v24 (global KV dedup — see below)
    //    The twitter-v24 plan is hard-capped at 5 req/s and each scan makes TWO
    //    calls (profile + CA-mention). To honor "compute once, serve to all", the
    //    enrichment is cached in MARKET_PULSE_KV keyed by CA. A token enriched by
    //    ANY user, on ANY POP, via EITHER /context or /trust-score warms this for
    //    everyone — unlike the per-POP `caches.default` cache on /context, which
    //    does not share across datacenters. This is the lever that actually stops
    //    the 429s and the universal "capped at 70" symptom.
    let enrichment = null;
    const xEnrichCacheKey = handleClean ? `xenrich:v3:${ca}` : null; // unchanged — enrichment shape unchanged in v2.1

    // 6a. Global KV cache read — skip both V24 calls on hit.
    if (xEnrichCacheKey && env?.MARKET_PULSE_KV) {
        try {
            const cachedEnrich = await env.MARKET_PULSE_KV.get(xEnrichCacheKey, { type: 'json' });
            if (cachedEnrich && cachedEnrich.enrichmentStatus === STATUS.OK) {
                enrichment = cachedEnrich;
                console.log(`[XEnrich] cache hit ca=${ca.slice(0, 8)} handle=${handleClean}`);
            }
        } catch (_) {
            // Cache read failure is non-critical — fall through to live fetch.
        }
    }

    // 6b. Cache miss → live twitter-v24 fetch.
    if (!enrichment && isTwitterV24Enabled(env)) {
        const [v24Profile, v24CaData] = await Promise.all([
            fetchTwitterV24Profile(handleClean, env),
            fetchCaMentionCountV24(handleClean, ca, env),
        ]);
        if (v24Profile && !v24Profile._error) {
            enrichment = buildTwitterV24Enrichment(v24Profile, v24CaData);
            console.log(`[XEnrich] v24 ok handle=${handleClean}`);
            // 6c. Populate global cache — ONLY on success. Never cache the {} failure
            //     case: a transient 429/403 must not poison the cache and block the
            //     next attempt from healing. TTL is asymmetric — short when there's
            //     no CA-mention proof yet so a young token can heal once the dev
            //     tweets the CA; long once proof is established (stable signal).
            if (xEnrichCacheKey && env?.MARKET_PULSE_KV && enrichment.enrichmentStatus === STATUS.OK) {
                const ttl = (enrichment.caMentionCount || 0) > 0 ? 21600 : 1800; // 6h with proof, 30m without
                await env.MARKET_PULSE_KV
                    .put(xEnrichCacheKey, JSON.stringify(enrichment), { expirationTtl: ttl })
                    .catch(() => {});
            }
        } else {
            console.warn(`[XEnrich] v24 failed handle=${handleClean} error=${v24Profile?._error ?? 'null_profile'}`);
        }
    }
    if (!enrichment) {
        console.warn(`[XEnrich] v24 unavailable — no enrichment handle=${handleClean}`);
        enrichment = {};
    }

    const caInBio = enrichment?.description
        ? enrichment.description.toLowerCase().includes(ca.toLowerCase())
        : null;

    // 7. KV rename tracking (feature-flagged via KV binding presence)
    let renameData = null;
    if (enrichment.userId && handleClean) {
        renameData = await trackHandleRename(enrichment.userId, handleClean, env);
    }

    // 8. Dev enrichment (Helius)
    //    Pass DexScreener pairCreatedAt for the age-inversion guard inside
    //    fetchDevEnrichment — catches cases where PDA pagination hit the
    //    Helius retention horizon and returned a recent trader's tx as if
    //    it were genesis.
    const devEnrichment = await fetchDevEnrichment(ca, env, router, { dexCreatedAt: dex?.pairCreatedAt ?? null });

    // 9. Build X profile
    const xProfile = {
        url: dex.xUrl,
        handle: handle,
        status: dex.xUrl ? STATUS.OK : STATUS.MISSING_IDENTIFIER,
        // Enriched fields (from twitter-v24)
        accountAgeDays: enrichment.accountAgeDays,
        followerCount: enrichment.followerCount,
        followingCount: enrichment?.followingCount ?? null,
        tweetCount: enrichment?.tweetCount ?? null,
        listedCount: enrichment?.listedCount ?? null,
        verified: enrichment.verified,
        botLikelihoodScore: enrichment?.botLikelihoodScore ?? null,
        caMentionCount: enrichment.caMentionCount,
        displayName: enrichment.displayName,
        description: enrichment?.description ?? null,
        caInBio: caInBio,
        renameCount: renameData?.renameCount ?? null,
        enrichmentStatus: enrichment.enrichmentStatus,
    };

    // 10. Build full response
    return {
        schemaVersion: SCHEMA_VERSION,
        cacheVersion: 15, // bumped from 14 — Trust Score Formula v2.0.0 (tiered additive base, removed universal-70 cap, FieldStatus-aware data-quality discipline); invalidates stale v1-scored responses end-to-end
        token: {
            ca,
            name: dex.name || undefined,
            symbol: dex.symbol || undefined,
            hasImage: dex.hasImage,
            imageUrl: dex.imageUrl || undefined,
            marketCap: dex.marketCap || undefined,
            liquidity: dex.liquidityUsd || undefined,
            volume24h: dex.volume24h || undefined,
            pairCreatedAt: dex.pairCreatedAt || undefined,
        },
        links: {
            website: {
                url: dex.websiteUrl,
                status: dex.websiteUrl ? STATUS.OK : STATUS.MISSING_IDENTIFIER,
            },
            x: {
                url: dex.xUrl,
                status: dex.xUrl ? STATUS.OK : STATUS.MISSING_IDENTIFIER,
            },
        },
        x: {
            profile: xProfile,
            communities: xCommunities,
        },
        website: {
            url: dex.websiteUrl,
            domain: dex.websiteDomain,
            title: websiteMeta.title,
            metaDescription: websiteMeta.metaDescription,
            domainAgeDays: null, // Not implemented yet
            statusCode: websiteMeta.statusCode,
            tls: websiteMeta.tls,
            redirects: websiteMeta.redirects,
            lastFetched: websiteMeta.lastFetched,
            status: websiteMeta.status,
        },
        dev: {
            mintAgeDays: devEnrichment.mintAgeDays,
            deployer: devEnrichment.deployer,
            deployerMints30d: devEnrichment.deployerMints30d,
            // Tier 1: Authority signals
            mintAuthority: devEnrichment.mintAuthority,
            freezeAuthority: devEnrichment.freezeAuthority,
            metadataMutable: devEnrichment.metadataMutable,
            // Tier 1b + 2: Deployer-dependent signals
            devHoldingsPct: devEnrichment.devHoldingsPct,
            deployerBalanceSol: devEnrichment.deployerBalanceSol,
            deployerAgeDays: devEnrichment.deployerAgeDays,
            deployerAgeIsLowerBound: devEnrichment.deployerAgeIsLowerBound ?? null,
            deployerSource: devEnrichment.deployerSource ?? null,
            recentMints7d: devEnrichment.recentMints7d,
            holderConcentrationPct: devEnrichment.holderConcentrationPct,
            status: devEnrichment.status,
            lastFetched: devEnrichment.status === STATUS.OK ? new Date().toISOString() : null,
        },
        fetchedAt: new Date().toISOString(),
    };
}

/**
 * Parse X handle from URL.
 * @param {string|null} url
 * @returns {string|null}
 */
function parseXHandle(url) {
    if (!url || typeof url !== 'string') return null;
    try {
        const cleaned = url.trim().replace(/\/+$/, '').split('?')[0].split('#')[0];

        // Reject non-profile paths (communities, intent, explore, etc.)
        const reservedPaths = ['/i/', '/intent/', '/share/', '/search/', '/hashtag/', '/explore/', '/home/', '/communities/'];
        if (reservedPaths.some(p => cleaned.includes(p))) {
            return null;
        }

        // Match both profile URLs and status/tweet URLs
        // Profile: x.com/username or twitter.com/username
        // Status: x.com/username/status/123456
        // Other: x.com/username/with_replies, etc.
        const match = cleaned.match(/(?:twitter\.com|x\.com)\/([A-Za-z0-9_]{1,15})(?:\/|$)/i);
        return match ? `@${match[1].toLowerCase()}` : null;
    } catch (_) {
        return null;
    }
}

// ---------------------------------------------------------------------------
// Whop Membership Verification
// ---------------------------------------------------------------------------

const WHOP_API_BASE = 'https://api.whop.com/api/v1';

/**
 * SHA-256 hash a string and return hex.
 * @param {string} str
 * @returns {Promise<string>}
 */
async function sha256Hex(str) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
    return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Decode a base58-encoded string into a Uint8Array.
 * Used to extract raw Ed25519 public key bytes from a Solana wallet address.
 * @param {string} str - base58-encoded string
 * @returns {Uint8Array}
 */
function base58Decode(str) {
    const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
    const bytes = [0];
    for (const c of str) {
        const carry_start = ALPHABET.indexOf(c);
        if (carry_start < 0) throw new Error('invalid_base58');
        let carry = carry_start;
        for (let i = 0; i < bytes.length; i++) {
            carry += bytes[i] * 58;
            bytes[i] = carry & 0xff;
            carry >>>= 8;
        }
        while (carry > 0) {
            bytes.push(carry & 0xff);
            carry >>>= 8;
        }
    }
    // Leading '1's in base58 represent leading zero bytes
    for (const c of str) {
        if (c === '1') bytes.push(0);
        else break;
    }
    bytes.reverse();
    return new Uint8Array(bytes);
}

/**
 * Encode a Uint8Array as base58. Inverse of base58Decode.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function base58Encode(bytes) {
    const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
    if (bytes.length === 0) return '';
    const digits = [0];
    for (let i = 0; i < bytes.length; i++) {
        let carry = bytes[i];
        for (let j = 0; j < digits.length; j++) {
            carry += digits[j] << 8;
            digits[j] = carry % 58;
            carry = (carry / 58) | 0;
        }
        while (carry > 0) {
            digits.push(carry % 58);
            carry = (carry / 58) | 0;
        }
    }
    let leading = 0;
    while (leading < bytes.length && bytes[leading] === 0) leading++;
    let out = '1'.repeat(leading);
    for (let i = digits.length - 1; i >= 0; i--) out += ALPHABET[digits[i]];
    return out;
}

const PUMP_PROGRAM_ID = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';

/**
 * Generate candidate pump.fun bonding-curve PDAs for a mint, in canonical
 * findProgramAddress order (bump 255 → 252). The caller owner-checks each
 * candidate via getAccountInfo and accepts the first one owned by the pump
 * program. We can't validate "off-curve" in Web Crypto natively, so we just
 * try the top few bumps (canonical PDA is almost always the highest bump
 * that lands off-curve, statistically ~50% per bump → 4 candidates covers
 * ~94% of cases; rest fall through as "not pump.fun").
 *
 * @param {string} mintAddress - base58 mint address
 * @param {number} maxBumps - how many bumps to try (default 4)
 * @returns {Promise<string[]>}
 */
async function pumpBondingCurvePdaCandidates(mintAddress, maxBumps = 4) {
    const mintBytes = base58Decode(mintAddress);
    if (mintBytes.length !== 32) return [];
    const programBytes = base58Decode(PUMP_PROGRAM_ID);
    const seedPrefix = new TextEncoder().encode('bonding-curve');
    const PDA_MARKER = new TextEncoder().encode('ProgramDerivedAddress');
    const out = [];
    for (let i = 0; i < maxBumps; i++) {
        const bump = 255 - i;
        const buf = new Uint8Array(seedPrefix.length + 32 + 1 + programBytes.length + PDA_MARKER.length);
        let off = 0;
        buf.set(seedPrefix, off); off += seedPrefix.length;
        buf.set(mintBytes, off); off += 32;
        buf[off] = bump; off += 1;
        buf.set(programBytes, off); off += programBytes.length;
        buf.set(PDA_MARKER, off);
        const hashBuf = await crypto.subtle.digest('SHA-256', buf);
        out.push(base58Encode(new Uint8Array(hashBuf)));
    }
    return out;
}

/**
 * Verify an Ed25519 signature over a UTF-8 message using a Solana wallet address as public key.
 * @param {string} walletAddress - base58-encoded 32-byte Ed25519 public key
 * @param {string} signatureBase64 - base64-encoded 64-byte signature
 * @param {string} message - the original plaintext message that was signed
 * @returns {Promise<boolean>}
 */
async function verifyWalletSignature(walletAddress, signatureBase64, message) {
    try {
        const pubkeyBytes = base58Decode(walletAddress);
        if (pubkeyBytes.length !== 32) return false;
        const sigBytes = Uint8Array.from(atob(signatureBase64), c => c.charCodeAt(0));
        if (sigBytes.length !== 64) return false;
        const msgBytes = new TextEncoder().encode(message);
        const pubKey = await crypto.subtle.importKey(
            'raw',
            pubkeyBytes,
            { name: 'Ed25519' },
            false,
            ['verify']
        );
        return await crypto.subtle.verify('Ed25519', pubKey, sigBytes, msgBytes);
    } catch (_) {
        return false;
    }
}

/**
 * Fetch the total ZERO token balance (uiAmount) for a wallet across all token accounts.
 * @param {string} rpcUrl - Helius RPC endpoint with API key
 * @param {string} walletAddress - owner wallet address
 * @param {string} mintAddress - ZERO token mint address
 * @returns {Promise<number>}
 */
async function getZeroTokenBalance(rpcUrl, walletAddress, mintAddress) {
    try {
        const body = {
            jsonrpc: '2.0',
            id: 1,
            method: 'getTokenAccountsByOwner',
            params: [walletAddress, { mint: mintAddress }, { encoding: 'jsonParsed' }],
        };
        const res = await fetch(rpcUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        const data = await res.json();
        const accounts = data.result?.value ?? [];
        if (accounts.length === 0) return 0;
        return accounts.reduce((sum, acc) => {
            return sum + (acc.account?.data?.parsed?.info?.tokenAmount?.uiAmount ?? 0);
        }, 0);
    } catch (e) {
        console.error('[wallet/auth getZeroTokenBalance]', e?.message || e);
        return 0;
    }
}

/**
 * Rate-limit check via KV. Returns true if request should be blocked.
 * @param {string} ip
 * @param {object} env
 * @returns {Promise<boolean>}
 */
async function isRateLimited(ip, env) {
    if (!env?.LICENSE_CACHE) return false;
    const key = `ratelimit:${ip}`;
    try {
        const val = await env.LICENSE_CACHE.get(key, { type: 'json' });
        if (val && val.count >= 200) return true; // 200/hr per IP
        const count = (val?.count || 0) + 1;
        await env.LICENSE_CACHE.put(key, JSON.stringify({ count }), { expirationTtl: 3600 });
        return false;
    } catch (_) {
        return false;
    }
}

/**
 * Determine plan type from Whop membership response.
 *
 * Phase 37: all 3 ZERO plans (monthly/annual/lifetime) share the same
 * product_id (`prod_MV6E6MyAvkrXl`), distinguished by plan-level
 * `metadata.tier`. Read that first; fall back to renewal-period
 * heuristic for legacy memberships without metadata.
 *
 * @param {object} membership - Whop membership object
 * @param {string} productId - Which product ID matched (kept for legacy compat)
 * @param {object} env
 * @returns {string} 'monthly' | 'annual' | 'lifetime'
 */
function derivePlan(membership, productId, env) {
    // Phase 37: read tier from plan metadata (canonical path)
    const metaTier = membership?.plan?.metadata?.tier;
    if (metaTier === 'monthly' || metaTier === 'annual' || metaTier === 'lifetime') {
        return metaTier;
    }
    // Legacy fallback: lifetime via dedicated env var (still works if set to plan_id or product_id)
    if (productId === env.WHOP_PRODUCT_ID_LIFETIME) return 'lifetime';
    // Legacy fallback: distinguish monthly vs annual by renewal period length
    if (membership.renewal_period_start && membership.renewal_period_end) {
        const start = new Date(membership.renewal_period_start).getTime();
        const end = new Date(membership.renewal_period_end).getTime();
        const daysInPeriod = (end - start) / (86400 * 1000);
        if (daysInPeriod > 60) return 'annual';
    }
    return 'monthly';
}

/**
 * Handle POST /verify-membership
 * @param {Request} request
 * @param {object} env
 * @returns {Promise<Response>}
 */
async function handleVerifyMembership(request, env) {
    // Validate env
    if (!env.WHOP_API_KEY) {
        return json({ ok: false, error: 'server_misconfigured' }, 500);
    }

    // Rate limit by IP
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (await isRateLimited(ip, env)) {
        return json({ ok: false, error: 'rate_limited' }, 429);
    }

    // Parse body
    let body;
    try {
        body = await request.json();
    } catch (_) {
        return json({ ok: false, error: 'invalid_json' }, 400);
    }

    const { licenseKey, instanceId } = body;
    if (!licenseKey || typeof licenseKey !== 'string' || licenseKey.length < 4) {
        return json({ ok: false, error: 'invalid_key' }, 400);
    }

    // Crypto license key (ck_) — resolve from crypto_key KV instead of Whop API
    if (licenseKey.startsWith('ck_')) {
        const keyHash = await sha256Hex(licenseKey);
        const kv = env.CRYPTO_PAYMENTS || env.LICENSE_CACHE;
        const entitlement = await kv.get(`crypto_key:${keyHash}`, { type: 'json' });

        if (!entitlement) {
            return json({ ok: false, error: 'invalid_key' }, 404);
        }

        // Check expiry
        if (entitlement.expiresAt && new Date(entitlement.expiresAt).getTime() < Date.now()) {
            return json({
                ok: true, tier: 'free',
                membership: { valid: false, status: 'expired', plan: entitlement.plan, paymentMethod: 'crypto' },
            });
        }

        const membership = buildCryptoMembership(entitlement.plan, entitlement.expiresAt);
        console.log(`[verify-membership] Crypto key verified: ${licenseKey.slice(0, 6)}... plan=${entitlement.plan}`);
        return json({ ok: true, tier: 'elite', membership });
    }

    // Helper to check trial state for fallback
    const getTrialFallback = async () => {
        if (!instanceId || !env.TRIAL_STATE) return null;
        try {
            const trialRecord = await env.TRIAL_STATE.get(`trial:${instanceId}`, { type: 'json' });
            if (!trialRecord) return null;
            const nowFallback = Date.now();
            const timeExpiredFallback = trialRecord.expiresAt && nowFallback >= trialRecord.expiresAt;
            if (trialRecord.expired || timeExpiredFallback) return null;
            const msLeft = trialRecord.expiresAt - nowFallback;
            const daysLeft = Math.max(1, Math.ceil(msLeft / 86400000));
            return {
                active: true,
                daysRemaining: daysLeft,
                expiresAt: trialRecord.expiresAt,
                expired: false,
            };
        } catch (_) {
            return null;
        }
    };

    // Check KV cache first
    const cacheKey = `license:${await sha256Hex(licenseKey)}`;
    if (env.LICENSE_CACHE) {
        try {
            const cached = await env.LICENSE_CACHE.get(cacheKey, { type: 'json' });
            if (cached && cached.cachedAt && (Date.now() - cached.cachedAt) < 86400000) {
                console.log('[Whop] Returning cached license validation');
                // Include top-level `tier` so consumers that gate on it (e.g. the
                // extension's activateLicenseKey) treat a cache-hit the same as a
                // fresh verify. Without this, cache-warm re-verifies omitted `tier`
                // and wiped valid licenses. Mirrors the fresh-success shape below.
                const cachedTier = cached.membership?.valid ? 'elite' : 'free';
                return json({ ok: true, membership: cached.membership, tier: cachedTier, cachedAt: cached.cachedAt, fromCache: true });
            }
        } catch (_) { /* cache miss */ }
    }

    // Call Whop API: GET /memberships/{licenseKey}
    try {
        const res = await fetchWithTimeout(
            `${WHOP_API_BASE}/memberships/${encodeURIComponent(licenseKey)}`,
            {
                headers: {
                    'Authorization': `Bearer ${env.WHOP_API_KEY}`,
                    'Accept': 'application/json',
                },
            },
            8000
        );

        if (res.status === 404) {
            return json({ ok: false, error: 'invalid_key' }, 404);
        }

        if (res.status === 429) {
            return json({ ok: false, error: 'whop_rate_limited' }, 429);
        }

        if (!res.ok) {
            console.warn(`[Whop] API returned ${res.status}`);
            return json({ ok: false, error: 'verification_failed' }, 502);
        }

        const data = await res.json();

        // Validate product ID matches one of our products
        const memberProductId = data.product?.id || null;
        const validProductIds = [
            env.WHOP_PRODUCT_ID_ELITE,
            env.WHOP_PRODUCT_ID_LIFETIME,
        ].filter(Boolean);

        if (!memberProductId || !validProductIds.includes(memberProductId)) {
            console.warn(`[Whop] Product ID mismatch: received="${memberProductId}", expected=[${validProductIds.join(',')}]`);
            return json({ ok: false, error: 'invalid_product' }, 403);
        }

        // Check membership status
        const isValid = data.status === 'active' || data.status === 'trialing' || data.status === 'completed';
        const isTrialing = data.status === 'trialing';
        const plan = derivePlan(data, memberProductId, env);

        // Build capability-based feature flags (server is source of truth)
        const features = {
            professor: isValid,
            advancedStats: isValid,
            tiltDetection: isValid,
            disciplineScoring: isValid,
            tradePlan: isValid,
            sessionReplay: isValid,
            liveCoaching: isValid,
            narrativeTrust: isValid,
            shadowMode: isValid,
        };

        const membership = {
            valid: isValid,
            status: data.status,
            plan,
            tier: isValid ? 'elite' : 'free',
            expiresAt: plan === 'lifetime' ? null : (data.renewal_period_end || null),
            // New entitlement fields
            subscriptionStatus: data.status,
            trialRemaining: isTrialing ? (data.trial_sessions_remaining || 0) : 0,
            reason: isTrialing ? 'trial_remaining' : (isValid ? 'whop_active' : 'none'),
            features,
            featureOverrides: {}, // Remote kill-switch: set { FEATURE_NAME: false } to disable features without extension update
            remoteConfig: {
                // Server-controlled settings - change here to update all users without extension release
                trial: {
                    sessionsLimit: 5,  // Max sessions for promo trials
                },
                behavioral: {
                    fomoIntervalMs: 60000,       // FOMO detection: trades within this window
                    revengeWindowMs: 30000,      // Revenge trading: buy within this window after loss
                    oversizingPct: 50,           // Position size warning: % of balance
                    tiltLossStreak: 3,           // Tilt alert: consecutive losses
                    panicSellWindowMs: 45000,    // Panic sell: exit within this window of entry
                    lowVolumeThreshold: 500000,  // Market regime: warn below this 24h volume
                    highVolatilityPct: 50,       // Market regime: warn above this 24h change %
                    overtradingWindowMs: 300000, // Overtrading: 5 trades within this window
                    profitNeglectPeakPct: 10,    // Green-to-red alert: was up this %, now negative
                },
                limits: {
                    sessionHistoryMax: 10,       // Paper session history retention
                    eventLogMax: 100,            // Events per session
                    equityHistoryMax: 50,        // Equity chart data points
                },
            },
        };

        // Cache in KV (24h TTL)
        if (env.LICENSE_CACHE) {
            try {
                await env.LICENSE_CACHE.put(cacheKey, JSON.stringify({
                    membership,
                    cachedAt: Date.now(),
                }), { expirationTtl: 86400 });
            } catch (_) { /* non-critical */ }
        }

        // If license is valid, return elite tier (no trial fallback needed)
        if (membership.valid) {
            // Notify Discord on fresh (non-cached) verification — signals new/returning subscriber
            if (env.DISCORD_WEBHOOK_URL) {
                fetch(env.DISCORD_WEBHOOK_URL, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ content: `🔑 **Subscription verified** — ${plan} via Whop (license key)` }),
                }).catch(() => {});
            }
            return json({ ok: true, membership, tier: 'elite', trial: null, cachedAt: Date.now(), fromCache: false });
        }

        // License not valid — check for trial fallback
        const trialState = await getTrialFallback();
        const tier = trialState?.active ? 'elite' : 'free';

        return json({
            ok: true,
            membership,
            tier,
            trial: trialState,
            cachedAt: Date.now(),
            fromCache: false,
        });
    } catch (e) {
        console.error('[Whop] Verification error:', e?.message || e);
        return json({ ok: false, error: 'service_unavailable' }, 503);
    }
}

// ---------------------------------------------------------------------------
// Crypto Payment Handlers
// ---------------------------------------------------------------------------

/**
 * Build elite membership response shape for crypto payments.
 * Mirrors the verify-membership response format.
 */
function buildCryptoMembership(plan, expiresAt) {
    const features = {
        professor: true,
        advancedStats: true,
        tiltDetection: true,
        disciplineScoring: true,
        tradePlan: true,
        sessionReplay: true,
        liveCoaching: true,
        narrativeTrust: true,
        shadowMode: true,
    };

    return {
        valid: true,
        status: 'active',
        plan,
        tier: 'elite',
        expiresAt,
        paymentMethod: 'crypto',
        features,
        featureOverrides: {},
        remoteConfig: {
            trial: {
                sessionsLimit: 5,
            },
            behavioral: {
                fomoIntervalMs: 60000,
                revengeWindowMs: 30000,
                oversizingPct: 50,
                tiltLossStreak: 3,
                panicSellWindowMs: 45000,
                lowVolumeThreshold: 500000,
                highVolatilityPct: 50,
                overtradingWindowMs: 300000,
                profitNeglectPeakPct: 10,
            },
            limits: {
                sessionHistoryMax: 10,
                eventLogMax: 100,
                equityHistoryMax: 50,
            },
        },
    };
}

/**
 * POST /crypto/initiate-payment
 * Creates a pending payment record and returns treasury details.
 */
async function handleCryptoInitiatePayment(request, env) {
    try {
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        if (await isRateLimited(ip, env)) {
            return json({ ok: false, error: 'rate_limited' }, 429);
        }

        const body = await request.json();
        const { walletAddress, plan, instanceId } = body || {};

        if (!walletAddress || !isValidSolanaAddress(walletAddress)) {
            return json({ ok: false, error: 'invalid_wallet_address' }, 400);
        }

        if (!plan || (plan !== 'monthly' && plan !== 'lifetime')) {
            return json({ ok: false, error: 'invalid_plan' }, 400);
        }

        if (!instanceId || typeof instanceId !== 'string') {
            return json({ ok: false, error: 'invalid_instance_id' }, 400);
        }

        const paymentId = `pay_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
        const amount = plan === 'lifetime' ? CRYPTO_LIFETIME_AMOUNT_USDC : CRYPTO_PAYMENT_AMOUNT_USDC;
        const kv = env.CRYPTO_PAYMENTS || env.LICENSE_CACHE;

        const paymentRecord = {
            walletAddress,
            plan,
            amount,
            token: 'USDC',
            instanceId,
            createdAt: Date.now(),
            status: 'pending',
        };

        await kv.put(`payment:${paymentId}`, JSON.stringify(paymentRecord), { expirationTtl: 1800 });

        return json({
            ok: true,
            paymentId,
            treasury: env.TREASURY_WALLET,
            amount,
            token: 'USDC',
            tokenMint: USDC_MINT,
            expiresAt: Date.now() + CRYPTO_PAYMENT_WINDOW_MS,
        });
    } catch (e) {
        console.error('[crypto/initiate-payment]', e?.message || e);
        return json({ ok: false, error: 'internal_error' }, 500);
    }
}

/**
 * POST /crypto/verify-payment
 * Verifies on-chain USDC transfer to treasury and activates entitlement.
 */
async function handleCryptoVerifyPayment(request, env, rpcRouter) {
    try {
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        if (await isRateLimited(ip, env)) {
            return json({ ok: false, error: 'rate_limited' }, 429);
        }

        const body = await request.json();
        const { paymentId, walletAddress, txSignature } = body || {};

        if (!paymentId || typeof paymentId !== 'string') {
            return json({ ok: false, error: 'invalid_payment_id' }, 400);
        }

        if (!walletAddress || !isValidSolanaAddress(walletAddress)) {
            return json({ ok: false, error: 'invalid_wallet_address' }, 400);
        }

        const kv = env.CRYPTO_PAYMENTS || env.LICENSE_CACHE;

        // Load pending payment
        const payment = await kv.get(`payment:${paymentId}`, { type: 'json' });
        if (!payment) {
            return json({ ok: false, error: 'payment_expired' });
        }

        if (payment.status !== 'pending') {
            return json({ ok: false, error: 'payment_already_processed' });
        }

        // Verify wallet matches
        if (payment.walletAddress !== walletAddress) {
            return json({ ok: false, error: 'wallet_mismatch' }, 403);
        }

        // Check double-spend if txSignature provided
        if (txSignature) {
            const existingTx = await kv.get(`tx:${txSignature}`, { type: 'json' });
            if (existingTx) {
                return json({ ok: false, error: 'transaction_already_used' }, 409);
            }
        }

        const treasuryWallet = env.TREASURY_WALLET;
        if (!treasuryWallet) {
            console.error('[crypto/verify-payment] TREASURY_WALLET not configured');
            return json({ ok: false, error: 'service_unavailable' }, 503);
        }

        // On-chain verification
        let matchedSignature = null;
        let matchedAmount = 0;

        // If txSignature provided, check that specific transaction first
        if (txSignature) {
            const result = await verifyUsdcTransfer(rpcRouter, txSignature, walletAddress, treasuryWallet, payment.amount);
            if (result.valid) {
                matchedSignature = txSignature;
                matchedAmount = result.amount;
            }
        }

        // If no match yet, scan recent treasury transactions
        if (!matchedSignature) {
            try {
                const sigsResult = await rpcRouter.call('getSignaturesForAddress', [treasuryWallet, { limit: 20 }]);
                const signatures = sigsResult?.result || sigsResult || [];

                for (const sigInfo of signatures) {
                    const sig = sigInfo.signature || sigInfo;
                    if (typeof sig !== 'string') continue;

                    // Skip the txSignature we already checked
                    if (sig === txSignature) continue;

                    // Skip already-used transactions
                    const usedTx = await kv.get(`tx:${sig}`, { type: 'json' });
                    if (usedTx) continue;

                    const result = await verifyUsdcTransfer(rpcRouter, sig, walletAddress, treasuryWallet, payment.amount);
                    if (result.valid) {
                        matchedSignature = sig;
                        matchedAmount = result.amount;
                        break;
                    }
                }
            } catch (scanErr) {
                console.error('[crypto/verify-payment] Scan error:', scanErr?.message || scanErr);
            }
        }

        if (!matchedSignature) {
            return json({ ok: false, error: 'payment_not_found' });
        }

        // Payment verified - activate entitlement
        const expiresAt = payment.plan === 'lifetime'
            ? null
            : new Date(Date.now() + CRYPTO_ENTITLEMENT_MONTHLY_MS).toISOString();

        const walletHash = await sha256Hex(walletAddress);

        // Store tx to prevent replay (90-day TTL)
        await kv.put(`tx:${matchedSignature}`, JSON.stringify({
            paymentId,
            walletAddress,
            amount: matchedAmount,
            verifiedAt: Date.now(),
        }), { expirationTtl: 90 * 24 * 60 * 60 });

        // Store entitlement
        await kv.put(`crypto:${walletHash}`, JSON.stringify({
            walletAddress,
            plan: payment.plan,
            activatedAt: Date.now(),
            expiresAt,
            txSignature: matchedSignature,
            amount: matchedAmount,
            instanceId: payment.instanceId,
        }));

        // Store wallet-instance binding
        await kv.put(`wallet_instance:${walletHash}`, JSON.stringify({
            instanceId: payment.instanceId,
            linkedAt: Date.now(),
        }));

        // Delete pending payment
        await kv.delete(`payment:${paymentId}`);

        const membership = buildCryptoMembership(payment.plan, expiresAt);

        return json({
            ok: true,
            membership,
            tier: 'elite',
        });
    } catch (e) {
        console.error('[crypto/verify-payment]', e?.message || e);
        return json({ ok: false, error: 'internal_error' }, 500);
    }
}

/**
 * Verify a single transaction is a valid USDC transfer from sender to treasury.
 * Returns { valid: boolean, amount: number }
 */
async function verifyUsdcTransfer(rpcRouter, signature, senderWallet, treasuryWallet, expectedAmount) {
    try {
        const txResult = await rpcRouter.call('getTransaction', [signature, { maxSupportedTransactionVersion: 0 }]);
        const tx = txResult?.result || txResult;

        if (!tx || !tx.meta) return { valid: false, amount: 0 };

        const preBalances = tx.meta.preTokenBalances || [];
        const postBalances = tx.meta.postTokenBalances || [];

        // Find USDC balance changes for treasury (receiver) and sender
        let treasuryIncrease = 0;
        let senderDecrease = 0;

        // Check postTokenBalances for USDC entries
        for (const post of postBalances) {
            if (post.mint !== USDC_MINT) continue;

            const owner = post.owner;
            const postAmount = post.uiTokenAmount?.uiAmount || 0;

            // Find matching pre-balance
            const pre = preBalances.find(p => p.mint === USDC_MINT && p.owner === owner && p.accountIndex === post.accountIndex);
            const preAmount = pre?.uiTokenAmount?.uiAmount || 0;

            const delta = postAmount - preAmount;

            if (owner === treasuryWallet && delta > 0) {
                treasuryIncrease = delta;
            }
            if (owner === senderWallet && delta < 0) {
                senderDecrease = Math.abs(delta);
            }
        }

        // Verify treasury received expected amount (within tolerance)
        if (treasuryIncrease >= expectedAmount - CRYPTO_PAYMENT_TOLERANCE && senderDecrease > 0) {
            return { valid: true, amount: treasuryIncrease };
        }

        return { valid: false, amount: 0 };
    } catch (e) {
        console.error('[verifyUsdcTransfer]', e?.message || e);
        return { valid: false, amount: 0 };
    }
}

/**
 * POST /crypto/verify-entitlement
 * Checks if a wallet has an active crypto-paid entitlement.
 */
async function handleCryptoVerifyEntitlement(request, env) {
    try {
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        if (await isRateLimited(ip, env)) {
            return json({ ok: false, error: 'rate_limited' }, 429);
        }

        const body = await request.json();
        const { walletAddress } = body || {};

        if (!walletAddress || !isValidSolanaAddress(walletAddress)) {
            return json({ ok: false, error: 'invalid_wallet_address' }, 400);
        }

        const kv = env.CRYPTO_PAYMENTS || env.LICENSE_CACHE;
        const walletHash = await sha256Hex(walletAddress);
        const entitlement = await kv.get(`crypto:${walletHash}`, { type: 'json' });

        if (!entitlement) {
            return json({
                ok: true,
                membership: {
                    valid: false,
                    tier: 'free',
                    paymentMethod: null,
                },
                tier: 'free',
            });
        }

        // Check expiry for monthly plans
        if (entitlement.expiresAt && new Date(entitlement.expiresAt).getTime() < Date.now()) {
            return json({
                ok: true,
                membership: {
                    valid: false,
                    status: 'expired',
                    plan: entitlement.plan,
                    tier: 'free',
                    expiresAt: entitlement.expiresAt,
                    paymentMethod: 'crypto',
                },
                tier: 'free',
            });
        }

        // Active entitlement
        const membership = buildCryptoMembership(entitlement.plan, entitlement.expiresAt);

        return json({
            ok: true,
            membership,
            tier: 'elite',
        });
    } catch (e) {
        console.error('[crypto/verify-entitlement]', e?.message || e);
        return json({ ok: false, error: 'internal_error' }, 500);
    }
}

/**
 * POST /wallet/auth
 * Verify a wallet's Ed25519 signature, then grant Elite tier if:
 *   (a) The wallet has an active Helio/crypto entitlement in KV, OR
 *   (b) The wallet holds >= ZERO_TOKEN_MIN_BALANCE (default 4) of ZERO_TOKEN_MINT on-chain.
 *
 * Request body: { walletAddress: string, signature: string (base64), message: string }
 * Response:
 *   { ok: true, tier: 'elite', path: 'helio' }        — Helio/KV path
 *   { ok: true, tier: 'elite', path: 'token_holder', balance: number } — token holder path
 *   { ok: false, error: 'no_entitlement', ... }        — neither path qualifies
 */
async function handleWalletAuth(request, env, rpcRouter) {
    try {
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        if (await isRateLimited(ip, env)) {
            return json({ ok: false, error: 'rate_limited' }, 429);
        }

        const body = await request.json().catch(() => null);
        const { walletAddress, signature, message } = body || {};

        if (!walletAddress || !isValidSolanaAddress(walletAddress)) {
            return json({ ok: false, error: 'invalid_wallet_address' }, 400);
        }
        if (!signature || typeof signature !== 'string') {
            return json({ ok: false, error: 'missing_signature' }, 400);
        }
        if (!message || typeof message !== 'string' || message.length > 512) {
            return json({ ok: false, error: 'missing_or_invalid_message' }, 400);
        }

        // 1. Validate timestamp in message FIRST (cheap check, prevents replay)
        const tsMatch = message.match(/Timestamp:\s*(\d+)/);
        if (!tsMatch) return json({ ok: false, error: 'message_missing_timestamp' }, 400);
        const ts = parseInt(tsMatch[1], 10);
        const nowSec = Math.floor(Date.now() / 1000);
        if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > 300) {
            return json({ ok: false, error: 'message_expired' }, 401);
        }

        // 2. Validate the wallet address is inside the signed message
        if (!message.includes(walletAddress)) {
            return json({ ok: false, error: 'wallet_not_in_message' }, 401);
        }

        // 3. Verify the Ed25519 signature
        const valid = await verifyWalletSignature(walletAddress, signature, message);
        if (!valid) return json({ ok: false, error: 'invalid_signature' }, 401);

        // 4. Path A: Helio/crypto entitlement check (KV)
        const kv = env.CRYPTO_PAYMENTS || env.LICENSE_CACHE;
        if (kv) {
            const walletHash = await sha256Hex(walletAddress);
            const entitlement = await kv.get(`crypto:${walletHash}`, { type: 'json' });
            if (entitlement) {
                const stillValid = !entitlement.expiresAt || new Date(entitlement.expiresAt).getTime() > Date.now();
                if (stillValid) {
                    return json({ ok: true, tier: 'elite', path: 'helio' });
                }
            }
        }

        // 5. Path B: ZERO token holder check (on-chain)
        const zeroMint = env.ZERO_TOKEN_MINT;
        if (!zeroMint) {
            return json({ ok: false, error: 'no_entitlement', reason: 'token_path_not_configured' }, 403);
        }
        if (!isValidSolanaAddress(zeroMint)) {
            console.error('[wallet/auth] ZERO_TOKEN_MINT is set but invalid:', zeroMint);
            return json({ ok: false, error: 'no_entitlement', reason: 'token_mint_invalid' }, 403);
        }

        const minBalanceRaw = env.ZERO_TOKEN_MIN_BALANCE;
        const minBalance = minBalanceRaw != null ? parseFloat(minBalanceRaw) : 4;
        if (!Number.isFinite(minBalance) || minBalance < 0) {
            console.error('[wallet/auth] ZERO_TOKEN_MIN_BALANCE invalid:', minBalanceRaw);
            return json({ ok: false, error: 'no_entitlement', reason: 'min_balance_invalid' }, 403);
        }

        if (!env.HELIUS_API_KEY) {
            console.error('[wallet/auth] HELIUS_API_KEY missing');
            return json({ ok: false, error: 'rpc_unconfigured' }, 500);
        }
        const rpcUrl = `https://mainnet.helius-rpc.com/?api-key=${env.HELIUS_API_KEY}`;
        const balance = await getZeroTokenBalance(rpcUrl, walletAddress, zeroMint);
        if (balance >= minBalance) {
            return json({ ok: true, tier: 'elite', path: 'token_holder', balance });
        }

        return json({ ok: false, error: 'no_entitlement', balance, minBalance }, 403);
    } catch (e) {
        console.error('[wallet/auth]', e?.message || e);
        return json({ ok: false, error: 'internal_error' }, 500);
    }
}

/**
 * GET /wallet/token-check?wallet=ADDRESS
 * Unauthenticated, rate-limited on-chain balance check for session resume.
 * Re-verifies ZERO token holding on page refresh without requiring a new signature.
 *
 * Response:
 *   { ok: true, tier: 'elite'|'free', balance: number, minBalance: number, mintConfigured: boolean }
 *   { ok: false, error: 'rate_limited'|'invalid_wallet_address'|'rpc_unconfigured'|'internal_error' }
 */
async function handleWalletTokenCheck(request, env) {
    try {
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        if (await isRateLimited(ip, env)) {
            return json({ ok: false, error: 'rate_limited' }, 429);
        }

        const url = new URL(request.url);
        const wallet = url.searchParams.get('wallet');
        if (!wallet || !isValidSolanaAddress(wallet)) {
            return json({ ok: false, error: 'invalid_wallet_address' }, 400);
        }

        const zeroMint = env.ZERO_TOKEN_MINT;
        if (!zeroMint || !isValidSolanaAddress(zeroMint)) {
            return json({ ok: true, tier: 'free', balance: 0, minBalance: 0, mintConfigured: false });
        }

        const minBalanceRaw = env.ZERO_TOKEN_MIN_BALANCE;
        const minBalance = minBalanceRaw != null ? parseFloat(minBalanceRaw) : 4;

        if (!env.HELIUS_API_KEY) {
            console.error('[wallet/token-check] HELIUS_API_KEY missing');
            return json({ ok: false, error: 'rpc_unconfigured' }, 500);
        }
        const rpcUrl = `https://mainnet.helius-rpc.com/?api-key=${env.HELIUS_API_KEY}`;
        const balance = await getZeroTokenBalance(rpcUrl, wallet, zeroMint);
        const tier = balance >= minBalance ? 'elite' : 'free';

        return json({ ok: true, tier, balance, minBalance, mintConfigured: true });
    } catch (e) {
        console.error('[wallet/token-check]', e?.message || e);
        return json({ ok: false, error: 'internal_error' }, 500);
    }
}

/**
 * GET /wallet/token-balance?wallet=ADDRESS&mint=MINT
 *
 * Generic on-chain SPL token balance lookup. Used by Shadow Mode position
 * reconciliation: when the extension has an open position but the SELL was
 * missed by both bridge interception and RPC swap parsing, the client polls
 * this endpoint to detect a zero-balance condition and synthesize the SELL.
 *
 * Response:
 *   { ok: true, balance: number }    — balance in UI units (decimals applied)
 *   { ok: false, error: string }
 */
async function handleWalletTokenBalance(request, env) {
    try {
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        if (await isRateLimited(ip, env)) {
            return json({ ok: false, error: 'rate_limited' }, 429);
        }

        const url = new URL(request.url);
        const wallet = url.searchParams.get('wallet');
        const mint = url.searchParams.get('mint');

        if (!wallet || !isValidSolanaAddress(wallet)) {
            return json({ ok: false, error: 'invalid_wallet_address' }, 400);
        }
        if (!mint || !isValidSolanaAddress(mint)) {
            return json({ ok: false, error: 'invalid_mint_address' }, 400);
        }

        if (!env.HELIUS_API_KEY) {
            console.error('[wallet/token-balance] HELIUS_API_KEY missing');
            return json({ ok: false, error: 'rpc_unconfigured' }, 500);
        }
        const rpcUrl = `https://mainnet.helius-rpc.com/?api-key=${env.HELIUS_API_KEY}`;
        const balance = await getZeroTokenBalance(rpcUrl, wallet, mint);
        return json({ ok: true, balance });
    } catch (e) {
        console.error('[wallet/token-balance]', e?.message || e);
        return json({ ok: false, error: 'internal_error' }, 500);
    }
}

// ===========================================================================
// ===== handleTrustScore — GET /trust-score (Phase 38) =====
// ===========================================================================
// Public scanner endpoint. Wraps /trust + /context server-side.
//
// Trust Scanner is FREE FOREVER (decision 2026-05-26).
// The 10/day cap was the conversion-killer per the 5-specialist funnel audit:
// 59% of users adopted the scanner, 0% paid, and rate-limiting the wedge feature
// signals scarcity to a paranoid memecoin audience. Cache + per-mint thundering-
// herd protection remain; per-IP / per-instanceId daily cap is removed.
//
// Do NOT re-introduce a per-IP daily cap on /trust-score without explicit
// data showing the scanner is being abused at scale (>1000 req/hr per IP).
// Anyone proposing "Free 50/day" or "100/day" must show production data
// proving the cap drives paid conversion, not just deflects abuse.
//
// REQUIREMENTS.md FREE-01..05 references to "10/day Free quota" are SUPERSEDED
// by this change. The 30-min KV cache (in /trust + /context) and the per-mint
// thundering-herd guard (TRUST_SCORE_PER_MINT_CAP, below) remain — those protect
// cost + upstream APIs, not conversion funnels.
const TRUST_SCORE_PER_MINT_CAP = 100; // unique scans/min per mint before serving cached fallback
const TRUST_SCORE_MINT_BUCKET_TTL = 120; // 2 min — covers minute-bucket boundary skew

async function handleTrustScore(request, env, router, ctx) {
    try {
        const url = new URL(request.url);
        const mint = url.searchParams.get('mint');
        const instanceId = url.searchParams.get('instanceId');

        if (!mint || !isValidSolanaAddress(mint)) {
            return json({ ok: false, error: 'invalid_mint' }, 400, { 'Cache-Control': 'no-store' });
        }

        // Per-mint thundering-herd guard — protects upstream APIs when a single mint
        // gets hammered (e.g. viral pump). NOT a per-user cap.
        const mintGuard = await checkPerMintGuard(mint, env, ctx);

        // Build the scan: reuse buildContext + scoreTokenForFeed directly to avoid an
        // extra HTTP round-trip and to share the same cache layers as /trust + /context.
        const [scoring, context] = await Promise.all([
            scoreTokenForFeed(mint, env, router).catch((e) => {
                console.warn('[trust-score] scoring failed', mint, e?.message);
                return null;
            }),
            buildContext(mint, env, router).catch((e) => {
                console.warn('[trust-score] context failed', mint, e?.message);
                return null;
            }),
        ]);

        if (!scoring && !context) {
            return json({ ok: false, error: 'scan_unavailable', mint }, 503, { 'Cache-Control': 'no-store' });
        }

        // PostHog telemetry — best-effort, non-blocking. Includes v2 scoring fields
        // so the production distribution shift (v1 universal-70 → v2 differentiated)
        // is measurable without waiting on the extension Chrome Store release.
        if (env.POSTHOG_API_KEY && instanceId) {
            const evt = forwardToPostHog(env.POSTHOG_API_KEY, '$trust_score_scan', instanceId, {
                mint,
                cap_hit: mintGuard.capHit ? 1 : 0,
                score: scoring?.score ?? null,
                confidence: scoring?.confidence ?? null,
                band: scoring?.band ?? null,
                tier0_reason: scoring?.tier0Reason ?? null,
                formula_version: scoring?.formulaVersion ?? null,
                multiplier: scoring?.multiplier ?? null,
                coverage: scoring?.coverage ?? null,
                penalty_count: Array.isArray(scoring?.penalties) ? scoring.penalties.length : 0,
            }).catch(() => {});
            if (ctx?.waitUntil) ctx.waitUntil(evt);
        }

        const payload = {
            ok: true,
            mint,
            score: scoring?.score ?? null,
            confidence: scoring?.confidence ?? null,
            band: scoring?.band ?? null,
            tier0Reason: scoring?.tier0Reason ?? null,
            penalties: scoring?.penalties ?? [],
            breakdown: scoring ? {
                availableSignals: scoring.availableSignals,
                totalSignals: scoring.totalSignals,
                multiplier: scoring.multiplier,
                coverage: scoring.coverage,
                formulaVersion: scoring.formulaVersion,
            } : null,
            context: context ? {
                token: context.token,
                x: context.x,
                dev: context.dev,
                links: context.links,
                website: context.website,
            } : null,
            capHit: mintGuard.capHit || false,
            cacheVersion: 4, // bumped from 3 — Trust Score Formula v2 fields exposed (band, tier0Reason, formulaVersion, coverage)
        };

        // Cache-Control: short max-age on success, no-store on quota-sensitive paths.
        const cacheHeader = mintGuard.capHit ? 'public, max-age=30' : 'public, max-age=15';
        return json(payload, 200, { 'Cache-Control': cacheHeader });
    } catch (e) {
        console.error('[trust-score]', e?.message || e);
        return json({ ok: false, error: 'internal_error' }, 500, { 'Cache-Control': 'no-store' });
    }
}

// Per-mint thundering-herd guard. Tracks unique scans per mint per minute via
// scanner_mint:<mint>:<minute-bucket> KV counter. When the bucket exceeds
// TRUST_SCORE_PER_MINT_CAP, we DON'T 429 the user — instead we skip the
// per-instanceId quota write so popular mints don't burn user quotas, and we
// log a warn so the cron alert (Task 4) can pick it up. Cached responses from
// the trust + context cache layers absorb the actual upstream load.
async function checkPerMintGuard(mint, env, ctx) {
    if (!env?.MARKET_PULSE_KV) return { capHit: false, skipQuotaWrite: false };
    const minuteBucket = Math.floor(Date.now() / 60000);
    const key = `scanner_mint:${mint}:${minuteBucket}`;
    let count = 0;
    try {
        const raw = await env.MARKET_PULSE_KV.get(key).catch(() => null);
        count = raw ? parseInt(raw, 10) || 0 : 0;
    } catch (_) {
        return { capHit: false, skipQuotaWrite: false };
    }
    const next = count + 1;
    const write = env.MARKET_PULSE_KV
        .put(key, String(next), { expirationTtl: TRUST_SCORE_MINT_BUCKET_TTL })
        .catch(() => {});
    if (ctx?.waitUntil) ctx.waitUntil(write);

    const capHit = next > TRUST_SCORE_PER_MINT_CAP;
    if (capHit) {
        console.warn('[trust-score] per-mint cap hit', { mint, count: next, bucket: minuteBucket });
        // Best-effort daily counter for cron alert (Task 4) — keys by UTC day.
        const today = new Date().toISOString().slice(0, 10);
        const alertKey = `scanner_mint_capped:${today}`;
        const alertWrite = (async () => {
            const prev = await env.MARKET_PULSE_KV.get(alertKey).catch(() => null);
            const n = (prev ? parseInt(prev, 10) || 0 : 0) + 1;
            await env.MARKET_PULSE_KV.put(alertKey, String(n), { expirationTtl: 7 * 86400 }).catch(() => {});
        })().catch(() => {});
        if (ctx?.waitUntil) ctx.waitUntil(alertWrite);
    }
    return { capHit, skipQuotaWrite: capHit };
}

// ===========================================================================
// handleAth — GET /ath?wallet=<addr>  (Paper Hands Report)
// ===========================================================================
// Public marketing endpoint backing the /paper-hands page on get-zero.xyz.
// For each recent SELL by the wallet, computes the post-sell peak price in
// 1h/4h/24h/7d windows and aggregates "how much SOL did you fumble".
//
// Cost model: zero external API cost. DexPaprika (OHLCV) is free with no key;
// RPC for wallet trades runs through the existing rate-limited RPCRouter.
// Per-wallet response cached 15 min in MARKET_PULSE_KV — sharing the URL is
// effectively free.
//
// Rate limit: 10 cold scans/min per IP. Cached scans of the same wallet
// bypass the limit (KV read is fast and DexPaprika isn't touched).
//
// Response shape is the AthResult interface in
// zero-website/src/app/paper-hands/PaperHandsPage.tsx — keep in sync.

const ATH_MAX_SELLS_SCORED = 20;           // top N sells by SOL volume — caps DexPaprika fan-out
const ATH_CACHE_TTL_S = 900;               // 15 min — wallet results don't change often
const ATH_CACHE_KEY_VERSION = 'v10';       // bump: v9 fetched only 100 sigs (too narrow for heavy traders); v10 fetches 500 with parallelized getTransaction
const ATH_PEAK_WINDOWS_S = {
    '1h':  60 * 60,
    '4h':  4 * 60 * 60,
    '24h': 24 * 60 * 60,
    '7d':  7 * 24 * 60 * 60,
};
const ATH_RATE_LIMIT_KEY_TTL = 60;         // 1 min sliding window
const ATH_RATE_LIMIT_MAX = 10;             // 10 cold scans/min/IP

async function handleAth(request, env, router, ctx) {
    try {
        const url = new URL(request.url);
        const wallet = (url.searchParams.get('wallet') || '').trim();
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        // debug=1 returns aggregate counts (sigCount/trades/sells/failureRate)
        // without writing to cache. Counts only, no addresses or trade data —
        // safe to leave public. Used to diagnose suspicious no_trades cases
        // without redeploying.
        const debug = url.searchParams.get('debug') === '1';

        if (!wallet || !isValidSolanaAddress(wallet)) {
            return json({ ok: false, error: 'invalid_wallet' }, 400, { 'Cache-Control': 'no-store' });
        }

        // Cache hit short-circuit — every leg below is skippable.
        // Cache key includes a version suffix so we can invalidate poisoned
        // entries (e.g. no_trades:true cached during a transient RPC outage)
        // by bumping ATH_CACHE_KEY_VERSION without needing to delete individual
        // keys via wrangler (which we've found unreliable from local CLI).
        const cacheKey = `ath:${ATH_CACHE_KEY_VERSION}:${wallet}`;
        if (env.MARKET_PULSE_KV && !debug) {
            const cached = await env.MARKET_PULSE_KV.get(cacheKey, 'json').catch(() => null);
            if (cached && cached.ok) {
                return json({ ...cached, cached: true }, 200, { 'Cache-Control': 'public, max-age=60' });
            }
        }

        // Rate limit cold scans only (cached path above is free).
        if (env.MARKET_PULSE_KV) {
            const minuteBucket = Math.floor(Date.now() / 60000);
            const rlKey = `ath_rl:${ip}:${minuteBucket}`;
            const raw = await env.MARKET_PULSE_KV.get(rlKey).catch(() => null);
            const n = raw ? parseInt(raw, 10) || 0 : 0;
            if (n >= ATH_RATE_LIMIT_MAX) {
                return json({
                    ok: false,
                    error: 'rate_limited',
                    retryAfter: 60,
                }, 429, { 'Cache-Control': 'no-store', 'Retry-After': '60' });
            }
            // Await the increment so back-to-back parallel requests can't both
            // read n=0 and slip through past the cap. KV writes are fast (~5ms)
            // and we're already gating the expensive RPC/OHLCV fan-out below.
            // Bug caught by Codex on PR #3.
            await env.MARKET_PULSE_KV
                .put(rlKey, String(n + 1), { expirationTtl: ATH_RATE_LIMIT_KEY_TTL })
                .catch(() => {});
        }

        // Probe wallet signatures FIRST so we can distinguish two cases
        // that fetchSwapsViaRouter conflates:
        //   (a) RPC providers are all down/throttled → it returns [] silently
        //   (b) Wallet legitimately has no signatures → also returns []
        // If we don't separate these, a transient RPC outage caches a bogus
        // no_trades=true response and locks out the wallet for the cache TTL.
        // The previous bug: a single bad scan poisoned the cache for 5min.
        // Probe with limit:5 (not :1) so sigCount is meaningful downstream.
        // Used below to detect the case where the probe succeeds but the
        // bulk getTransaction batch in fetchSwapsViaRouter fails partway
        // and returns trades=[] — which previously got cached as no_trades.
        let sigCount = -1;
        try {
            const { data: sigData } = await router.call(
                'getSignaturesForAddress',
                [wallet, { limit: 5 }],
                { timeout: 6000 },
            );
            const sigs = Array.isArray(sigData?.result) ? sigData.result : [];
            sigCount = sigs.length;
        } catch (e) {
            console.warn('[ath] signature probe failed', wallet, e?.message);
            // Real RPC failure — don't cache, surface a retryable error.
            return json({
                ok: false,
                error: 'rpc_unavailable',
                retryAfter: 30,
            }, 503, { 'Cache-Control': 'no-store', 'Retry-After': '30' });
        }

        // Legitimate empty result: wallet has no signatures at all.
        if (sigCount === 0) {
            if (debug) {
                return json({
                    ok: true,
                    debug: true,
                    sigCount: 0,
                    probeSucceeded: true,
                    note: 'probe returned 0 sigs — wallet appears inactive (no rpc call to bulk fetch)',
                }, 200, { 'Cache-Control': 'no-store' });
            }
            const payload = {
                ok: true,
                no_trades: true,
                total_fumbled_sol: 0,
                total_fumbled_usd: 0,
                paper_hands_score: 100,
                total_sells: 0,
                fumble_count: 0,
                top_fumbles: [],
                sol_price_usd: 0,
                ts: Math.floor(Date.now() / 1000),
            };
            // TTL shortened from 900s (15 min) to 300s (5 min) so a transient
            // empty-probe result doesn't lock out a real wallet for a quarter
            // hour. If the probe is wrong, a retry within 5 min refreshes it.
            if (env.MARKET_PULSE_KV) {
                const w = env.MARKET_PULSE_KV
                    .put(cacheKey, JSON.stringify(payload), { expirationTtl: 300 })
                    .catch(() => {});
                if (ctx?.waitUntil) ctx.waitUntil(w);
            }
            return json(payload, 200, { 'Cache-Control': 'public, max-age=60' });
        }

        // Wallet has signatures → fetch full swap history via the router with
        // diagnostics so we can detect partially-degraded batches. Codex P2
        // on PR #12: the previous check used trades.length === 0 as the only
        // degradation signal, but fetchSwapsViaRouter swallows per-tx errors
        // silently — so a batch where some BUYs parsed but all SELLs failed
        // would return trades.length > 0 with sells.length === 0 and get
        // cached as a legitimate "buy-only wallet," masking the real failure.
        //
        // With diagnostics, txFailed/txAttempted gives us a real failure-rate
        // signal independent of which trades happened to parse. Threshold of
        // 50% catches the egregious cases without over-rejecting one-off
        // timeouts.
        const swapResult = await fetchSwapsViaRouter(wallet, router, 500, { diagnostics: true })
            .catch(() => ({ trades: [], txAttempted: 0, txFailed: 0 }));
        const trades = swapResult.trades;
        const txFailureRate = swapResult.txAttempted > 0
            ? swapResult.txFailed / swapResult.txAttempted
            : 0;
        const sells = trades.filter((t) => t.side === 'SELL' && t.amount_sol > 0 && t.amount_token > 0);

        // RPC-degraded gate runs BEFORE the sells.length check so it
        // catches truncated batches whether or not they happened to parse
        // any sells. PR #13 (Codex P2) moved this above sells.length.
        //
        // Triggers on:
        //   (a) trades.length === 0 AND sigCount >= 3
        //       — fetchSwapsViaRouter returned nothing despite signatures
        //         existing.
        //   (b) txFailureRate >= 0.5 AND sigCount >= 3
        //       — at least half the per-tx calls failed. Whatever did
        //         parse is a truncated view.
        //   (c) sells.length === 0 AND txFailed > 0 AND sigCount >= 3
        //       — strict zero-sells gate: a healthy router has 0 failures,
        //         so ANY RPC failure paired with a buy-only claim is
        //         suspicious. Asymmetric on purpose: we trust buy-only
        //         when there were 0 failures; we don't trust it when even
        //         one tx errored out (might have been a SELL).
        //
        // Threshold of 3 sigs: probe limit is 5; a wallet with 1-2 recent
        // sigs could legitimately be all-system-tx and should cache
        // normally.
        const tradesEmptyDegraded = trades.length === 0 && sigCount >= 3;
        const highFailureRate = txFailureRate >= 0.5 && sigCount >= 3;
        const strictZeroSellsGate = sells.length === 0 && swapResult.txFailed > 0 && sigCount >= 3;
        const degraded = tradesEmptyDegraded || highFailureRate || strictZeroSellsGate;

        if (debug) {
            return json({
                ok: true,
                debug: true,
                sigCount,
                txAttempted: swapResult.txAttempted,
                txFailed: swapResult.txFailed,
                failureRate: Number(txFailureRate.toFixed(4)),
                tradesParsed: trades.length,
                sells: sells.length,
                buys: trades.length - sells.length,
                degraded,
                degradedReason: tradesEmptyDegraded ? 'trades_empty'
                    : highFailureRate ? 'high_failure_rate'
                    : strictZeroSellsGate ? 'strict_zero_sells_gate'
                    : null,
            }, 200, { 'Cache-Control': 'no-store' });
        }

        if (degraded) {
            console.warn(
                `[ath] RPC degraded — sigCount=${sigCount} trades=${trades.length} sells=${sells.length} `
                + `txAttempted=${swapResult.txAttempted} txFailed=${swapResult.txFailed} `
                + `failureRate=${(txFailureRate * 100).toFixed(0)}% `
                + `reason=${tradesEmptyDegraded ? 'trades_empty' : highFailureRate ? 'high_failure_rate' : 'strict_zero_sells_gate'} `
                + `— returning 503, NOT caching`,
            );
            return json({
                ok: false,
                error: 'rpc_degraded',
                retryAfter: 30,
            }, 503, { 'Cache-Control': 'no-store', 'Retry-After': '30' });
        }

        if (sells.length === 0) {
            // No degradation (gated above), but no SELLs to score. Either a
            // small wallet with no swap-shaped tx (sigCount < 3) or a healthy
            // batch where the wallet legitimately has no SELLs (DCA-only /
            // hodler). Cache no_trades normally.
            const payload = {
                ok: true,
                no_trades: true,
                total_fumbled_sol: 0,
                total_fumbled_usd: 0,
                paper_hands_score: 100,
                total_sells: 0,
                fumble_count: 0,
                top_fumbles: [],
                sol_price_usd: 0,
                ts: Math.floor(Date.now() / 1000),
            };
            if (env.MARKET_PULSE_KV) {
                const w = env.MARKET_PULSE_KV
                    .put(cacheKey, JSON.stringify(payload), { expirationTtl: 300 })
                    .catch(() => {});
                if (ctx?.waitUntil) ctx.waitUntil(w);
            }
            return json(payload, 200, { 'Cache-Control': 'public, max-age=60' });
        }

        // Score the top N sells by SOL volume — covers the painful ones first.
        const sellsScored = [...sells]
            .sort((a, b) => b.amount_sol - a.amount_sol)
            .slice(0, ATH_MAX_SELLS_SCORED);

        // Fetch current SOL price once for USD conversions.
        const solPriceFetch = fetchSolPrice(180).catch(() => ({ price: 180 })); // fallback ~$180

        // Enrich for symbols in parallel with OHLCV fetches.
        const uniqueMints = Array.from(new Set(sellsScored.map((s) => s.mint)));
        const enrichFetch = router.enrich(uniqueMints).catch(() => []);

        // Parallel OHLCV fetches — bounded by ATH_MAX_SELLS_SCORED (default 20).
        // Each call is cached in KV, so repeat scans of the same wallet are fast.
        const ohlcvPromises = sellsScored.map((sell) => {
            const sellTs = Math.floor(sell.ts / 1000);
            const toTs = sellTs + ATH_PEAK_WINDOWS_S['7d'];
            return router.ohlcv(sell.mint, sellTs, toTs, '1h').catch(() => null);
        });

        const [solPriceResult, enrichResult, ohlcvResults] = await Promise.all([
            solPriceFetch,
            enrichFetch,
            Promise.all(ohlcvPromises),
        ]);

        const solPriceUsd = solPriceResult?.price > 0 ? solPriceResult.price : 180;
        // router.enrich() returns a map keyed by mint: { [mint]: { baseToken: { symbol } } }
        const symbolByMint = new Map();
        if (enrichResult && typeof enrichResult === 'object') {
            for (const [mint, info] of Object.entries(enrichResult)) {
                const sym = info?.baseToken?.symbol;
                if (sym) symbolByMint.set(mint, sym);
            }
        }

        // Fetch token total supply AND fallback symbol per unique mint from
        // DexPaprika's cached /tokens/<mint> response. The router.enrich()
        // path above populates symbolByMint via DexScreener/Birdeye/Helius/
        // Shyft, but none of those reliably index pump.fun memecoins, so
        // popular fumbles rendered as truncated mint addresses
        // (DSZe...pump). DexPaprika has the symbols and we're already
        // hitting it in _topPool — so this is two cache reads, zero new
        // external calls.
        const supplyByMint = new Map();
        const dexpaprikaSymbolByMint = new Map();
        await Promise.all(
            uniqueMints.map((mint) =>
                router._topPool(mint).then((info) => {
                    if (info?.totalSupply > 0) supplyByMint.set(mint, info.totalSupply);
                    if (info?.symbol) dexpaprikaSymbolByMint.set(mint, info.symbol);
                }).catch(() => {})
            ),
        );

        // Compute fumbles. For each scored sell, find the highest-window peak.
        const fumbles = [];
        for (let i = 0; i < sellsScored.length; i++) {
            const sell = sellsScored[i];
            const candles = ohlcvResults[i];
            if (!candles || candles.length === 0) continue;

            const sellTsSec = Math.floor(sell.ts / 1000);
            // Sell price per token in USD. We approximate with current SOL price
            // because we don't have historical SOL/USD candles handy — for recent
            // sells (last few days) the error is small and the USD figure remains
            // the absolute peg the user cares about.
            const sellPricePerTokenUsd = (sell.amount_sol * solPriceUsd) / sell.amount_token;

            let bestWindow = null;
            let bestPeakUsd = 0;
            // Track the candle (ts) that produced the best peak so we can
            // expose hours_to_peak and peak_pct for the share card's
            // "Biggest Fumble" context line. Without these the share card
            // can only show generic copy ("sold before a pump"), which the
            // trader panel correctly identified as manufactured-feeling.
            let bestPeakTs = 0;
            for (const [windowLabel, windowS] of Object.entries(ATH_PEAK_WINDOWS_S)) {
                const windowEnd = sellTsSec + windowS;
                let peak = 0;
                let peakTs = 0;
                for (const c of candles) {
                    if (c.ts < sellTsSec) continue;
                    if (c.ts > windowEnd) break;
                    if (c.high > peak) {
                        peak = c.high;
                        peakTs = c.ts;
                    }
                }
                if (peak > bestPeakUsd) {
                    bestPeakUsd = peak;
                    bestWindow = windowLabel;
                    bestPeakTs = peakTs;
                }
            }

            if (!bestWindow || bestPeakUsd <= sellPricePerTokenUsd) continue;

            const fumbledUsd = (bestPeakUsd - sellPricePerTokenUsd) * sell.amount_token;
            const fumbledSol = fumbledUsd / solPriceUsd;
            const peakPricePerTokenSol = bestPeakUsd / solPriceUsd;
            // peak_pct: percent rise from sell price to peak price. 412 = "412% pump".
            // Round to 1 decimal for display; the share card formats this further.
            const peakPct = Math.round(((bestPeakUsd - sellPricePerTokenUsd) / sellPricePerTokenUsd) * 1000) / 10;
            // hours_to_peak: time between sell and peak candle, in hours.
            // Floors at 0.5h since OHLCV is 1h-bucketed and the peak ts is the
            // start of the candle that contained the peak.
            const hoursToPeak = bestPeakTs > 0
                ? Math.max(0.5, Math.round(((bestPeakTs - sellTsSec) / 3600) * 10) / 10)
                : null;

            // peak_market_cap_usd: what the token was worth in aggregate at
            // its post-sell peak. More meaningful than per-token price for
            // sub-cent memecoins where the per-token figure is just zeros.
            // Falls back to null if total_supply was unavailable; the frontend
            // table guards on null.
            const supply = supplyByMint.get(sell.mint);
            const peakMarketCapUsd = supply ? bestPeakUsd * supply : null;

            fumbles.push({
                mint: sell.mint,
                // Symbol resolution order: enrich-provider result first,
                // then DexPaprika fallback. Most pump.fun fumbles hit the
                // DexPaprika fallback because enrich doesn't index them.
                symbol: symbolByMint.get(sell.mint) || dexpaprikaSymbolByMint.get(sell.mint) || '',
                sold_for_sol: sell.amount_sol,
                peak_price_per_token_sol: peakPricePerTokenSol,
                peak_market_cap_usd: peakMarketCapUsd, // for "MARKET CAP" col on page table
                peak_window: bestWindow,
                peak_pct: peakPct,                    // e.g. 412.3 → "412% pump"
                hours_to_peak: hoursToPeak,           // e.g. 2.5 → "Sold 2.5h before"
                fumbled_sol: fumbledSol,
                fumbled_usd: fumbledUsd,
                sell_ts: sellTsSec,
            });
        }

        const totalFumbledSol = fumbles.reduce((acc, f) => acc + f.fumbled_sol, 0);
        const totalFumbledUsd = fumbles.reduce((acc, f) => acc + f.fumbled_usd, 0);
        const fumbleCount = fumbles.length;
        const totalSells = sells.length;

        // Paper Hands Score: 100 - penalty.
        // Two factors, weighted:
        //   freqRatio = fumble_count / scored_sells  (0..1)
        //   magRatio  = total_fumbled_sol / total_sold_sol  (0..1, clamped)
        // Score = 100 - clamp((freqRatio*0.6 + magRatio*0.4) * 100, 0, 100).
        // A wallet that fumbled 50% of scored sells with 30% magnitude lands ~58.
        const totalScoredSoldSol = sellsScored.reduce((acc, s) => acc + s.amount_sol, 0) || 1;
        const freqRatio = fumbleCount / sellsScored.length;
        const magRatio = Math.min(totalFumbledSol / totalScoredSoldSol, 1);
        // Recalibrated 2026-05-24 after the panel review on V2 share-card
        // surfaced that the modal user landed in 60-79 with a card that
        // couldn't produce a postable identity for that band. The score
        // distribution didn't match the tier composition.
        //
        // V2 changes:
        // - freqRatio^0.7 (non-linear) penalizes even modest fumble
        //   frequencies — a 30% fumble rate used to lose 0.18 from this
        //   factor; now loses 0.42 (>2x).
        // - magRatio × 1.5 (clamped to 1.0) recognizes modest magnitudes —
        //   a 20% magnitude used to dilute to 8 pts; now contributes 12.
        // - Repeated-fumble floor: 3+ fumbles adds a flat 10-pt penalty,
        //   ensuring persistent paper-handing always lands lower bands.
        // - Weights rebalanced: freq 0.55 / mag 0.45 (was 0.6/0.4) — the
        //   panel wanted "you sold the green candles," and frequency is
        //   the behavioral marker.
        //
        // Calibration (informal, against sample wallets):
        //   10% freq + 5% mag   → ~80 (Diamond)
        //   20% freq + 12% mag  → ~62 (Slightly Cooked, rare)
        //   35% freq + 25% mag  → ~45 (Cardboard, modal)
        //   55% freq + 50% mag  → ~25 (Wet Paper Towel)
        //   80% freq + 80% mag  → ~5  (Toilet Paper)
        const freqCurve = Math.pow(freqRatio, 0.7);
        const magCurve = Math.min(magRatio * 1.5, 1);
        const repeatedFumbleFloor = fumbleCount >= 3 ? 10 : 0;
        const penalty = Math.max(0, Math.min(100,
            (freqCurve * 0.55 + magCurve * 0.45) * 100 + repeatedFumbleFloor
        ));
        const paperHandsScore = Math.round(100 - penalty);

        const topFumbles = [...fumbles]
            .sort((a, b) => b.fumbled_sol - a.fumbled_sol)
            .slice(0, 10);

        const payload = {
            ok: true,
            total_fumbled_sol: totalFumbledSol,
            total_fumbled_usd: totalFumbledUsd,
            paper_hands_score: paperHandsScore,
            total_sells: totalSells,
            fumble_count: fumbleCount,
            top_fumbles: topFumbles,
            // leak_rate: total fumbled SOL / total scored sold SOL, as a 0-100
            // percentage. The panel's quant (Maya) asked for a denominator that
            // makes the fumble number falsifiable. Same as the raw magRatio
            // computed above, just rounded for display.
            leak_rate_pct: Math.round(magRatio * 1000) / 10,
            sol_price_usd: solPriceUsd,
            ts: Math.floor(Date.now() / 1000),
        };

        if (env.MARKET_PULSE_KV) {
            const w = env.MARKET_PULSE_KV
                .put(cacheKey, JSON.stringify(payload), { expirationTtl: ATH_CACHE_TTL_S })
                .catch(() => {});
            if (ctx?.waitUntil) ctx.waitUntil(w);
        }

        return json(payload, 200, { 'Cache-Control': 'public, max-age=60' });
    } catch (e) {
        console.error('[ath]', e?.message || e);
        return json({ ok: false, error: 'internal_error' }, 500, { 'Cache-Control': 'no-store' });
    }
}

// ===========================================================================
// KOL Paper-Hands daily campaign  (precompute, never on-demand)
// ===========================================================================
// Marketing pipeline: a daily cron randomly samples KOLs from a Kolscan-derived
// roster, runs a LOAD-SAFE paper-hands scan on each, and caches the result so an
// operator can review + post share cards.
//
// Why precompute instead of hitting /ath on demand: KOL wallets are extremely
// high-volume and break the on-demand cold scan. /ath fans out up to 500
// getTransaction calls (~5k Helius credits/scan) in a burst that trips the daily
// credit cap AND the providers' rate limits -> txFailureRate crosses the 0.5
// `rpc_degraded` gate -> 503. A 503 is deliberately never cached, so every retry
// re-pays the full cost: KOL wallets can never earn a cache hit on /ath.
//
// This path sidesteps all of that:
//   1. Swaps come from Shyft's flat-rate parsed-history endpoint
//      (fetchSwapsWithFailover) — no per-tx Helius credits, recent rolling
//      window (~3-4 days) which is exactly the "fresh daily fumble" content.
//   2. Runs off-peak, paced, one wallet at a time (no burst).
//   3. Results persist to KV with a long TTL; the public share card reads
//      precomputed params, so the campaign never hammers RPC at view time.
//
// scorePaperHandsPayload() mirrors the fumble-scoring math inlined in handleAth
// (the live /ath endpoint). KEEP IN SYNC if the score curve changes there.
// (Follow-up: converge handleAth onto this helper under its own smoke test.)

const KOL_ROSTER_KV_KEY = 'kol:roster';          // { roster:[{handle,wallet}], updatedAt }
const KOL_PH_INDEX_KEY = 'kol:ph:index';         // { sampledAt, count, wallets:[summary] }
const KOL_PH_RESULT_PREFIX = 'kol:ph:';          // kol:ph:<wallet> -> full payload + {handle}
const KOL_PH_RESULT_TTL_S = 60 * 60 * 48;        // 48h
const KOL_PH_DEFAULT_SAMPLE = 6;                 // KOLs scanned per day
const KOL_PH_WINDOW_DAYS = 14;                    // look back up to 14 days for fumbles
const KOL_PH_PAGES = 6;                           // Shyft pages (50/page) -> ~2-3 days for active KOLs
const KOL_PH_MIN_SELL_AGE_H = 6;                  // only score sells >=6h old (token needs time to pump post-sell)

/**
 * Core fumble scorer. Takes a wallet's recent SELL trades and returns the
 * paper-hands payload (score, totals, top_fumbles). Reads market data via the
 * router (enrich / ohlcv / _topPool) + fetchSolPrice; no KV writes, no HTTP.
 * Mirrors handleAth's inline scorer — keep in sync.
 */
async function scorePaperHandsPayload(sells, router) {
    if (!sells || sells.length === 0) {
        return {
            ok: true, no_trades: true, total_fumbled_sol: 0, total_fumbled_usd: 0,
            paper_hands_score: 100, total_sells: 0, fumble_count: 0, top_fumbles: [],
            leak_rate_pct: 0, sol_price_usd: 0, ts: Math.floor(Date.now() / 1000),
        };
    }

    const sellsScored = [...sells]
        .sort((a, b) => b.amount_sol - a.amount_sol)
        .slice(0, ATH_MAX_SELLS_SCORED);

    const solPriceFetch = fetchSolPrice(180).catch(() => ({ price: 180 }));
    const uniqueMints = Array.from(new Set(sellsScored.map((s) => s.mint)));
    const enrichFetch = router.enrich(uniqueMints).catch(() => []);
    const ohlcvPromises = sellsScored.map((sell) => {
        const sellTs = Math.floor(sell.ts / 1000);
        const toTs = sellTs + ATH_PEAK_WINDOWS_S['7d'];
        return router.ohlcv(sell.mint, sellTs, toTs, '1h').catch(() => null);
    });
    const [solPriceResult, enrichResult, ohlcvResults] = await Promise.all([
        solPriceFetch, enrichFetch, Promise.all(ohlcvPromises),
    ]);
    const solPriceUsd = solPriceResult?.price > 0 ? solPriceResult.price : 180;

    const symbolByMint = new Map();
    if (enrichResult && typeof enrichResult === 'object') {
        for (const [mint, info] of Object.entries(enrichResult)) {
            const sym = info?.baseToken?.symbol;
            if (sym) symbolByMint.set(mint, sym);
        }
    }
    const supplyByMint = new Map();
    const dexpaprikaSymbolByMint = new Map();
    await Promise.all(uniqueMints.map((mint) =>
        router._topPool(mint).then((info) => {
            if (info?.totalSupply > 0) supplyByMint.set(mint, info.totalSupply);
            if (info?.symbol) dexpaprikaSymbolByMint.set(mint, info.symbol);
        }).catch(() => {})
    ));

    const fumbles = [];
    for (let i = 0; i < sellsScored.length; i++) {
        const sell = sellsScored[i];
        const candles = ohlcvResults[i];
        if (!candles || candles.length === 0) continue;
        const sellTsSec = Math.floor(sell.ts / 1000);
        const sellPricePerTokenUsd = (sell.amount_sol * solPriceUsd) / sell.amount_token;
        let bestWindow = null, bestPeakUsd = 0, bestPeakTs = 0;
        for (const [windowLabel, windowS] of Object.entries(ATH_PEAK_WINDOWS_S)) {
            const windowEnd = sellTsSec + windowS;
            let peak = 0, peakTs = 0;
            for (const c of candles) {
                if (c.ts < sellTsSec) continue;
                if (c.ts > windowEnd) break;
                if (c.high > peak) { peak = c.high; peakTs = c.ts; }
            }
            if (peak > bestPeakUsd) { bestPeakUsd = peak; bestWindow = windowLabel; bestPeakTs = peakTs; }
        }
        if (!bestWindow || bestPeakUsd <= sellPricePerTokenUsd) continue;
        const fumbledUsd = (bestPeakUsd - sellPricePerTokenUsd) * sell.amount_token;
        const fumbledSol = fumbledUsd / solPriceUsd;
        const peakPricePerTokenSol = bestPeakUsd / solPriceUsd;
        const peakPct = Math.round(((bestPeakUsd - sellPricePerTokenUsd) / sellPricePerTokenUsd) * 1000) / 10;
        const hoursToPeak = bestPeakTs > 0
            ? Math.max(0.5, Math.round(((bestPeakTs - sellTsSec) / 3600) * 10) / 10)
            : null;
        const supply = supplyByMint.get(sell.mint);
        const peakMarketCapUsd = supply ? bestPeakUsd * supply : null;
        fumbles.push({
            mint: sell.mint,
            symbol: symbolByMint.get(sell.mint) || dexpaprikaSymbolByMint.get(sell.mint) || '',
            sold_for_sol: sell.amount_sol,
            peak_price_per_token_sol: peakPricePerTokenSol,
            peak_market_cap_usd: peakMarketCapUsd,
            peak_window: bestWindow,
            peak_pct: peakPct,
            hours_to_peak: hoursToPeak,
            fumbled_sol: fumbledSol,
            fumbled_usd: fumbledUsd,
            sell_ts: sellTsSec,
        });
    }

    const totalFumbledSol = fumbles.reduce((a, f) => a + f.fumbled_sol, 0);
    const totalFumbledUsd = fumbles.reduce((a, f) => a + f.fumbled_usd, 0);
    const fumbleCount = fumbles.length;
    const totalSells = sells.length;
    const totalScoredSoldSol = sellsScored.reduce((a, s) => a + s.amount_sol, 0) || 1;
    const freqRatio = fumbleCount / sellsScored.length;
    const magRatio = Math.min(totalFumbledSol / totalScoredSoldSol, 1);
    const freqCurve = Math.pow(freqRatio, 0.7);
    const magCurve = Math.min(magRatio * 1.5, 1);
    const repeatedFumbleFloor = fumbleCount >= 3 ? 10 : 0;
    const penalty = Math.max(0, Math.min(100, (freqCurve * 0.55 + magCurve * 0.45) * 100 + repeatedFumbleFloor));
    const paperHandsScore = Math.round(100 - penalty);
    const topFumbles = [...fumbles].sort((a, b) => b.fumbled_sol - a.fumbled_sol).slice(0, 10);

    return {
        ok: true,
        total_fumbled_sol: totalFumbledSol,
        total_fumbled_usd: totalFumbledUsd,
        paper_hands_score: paperHandsScore,
        total_sells: totalSells,
        fumble_count: fumbleCount,
        top_fumbles: topFumbles,
        leak_rate_pct: Math.round(magRatio * 1000) / 10,
        sol_price_usd: solPriceUsd,
        ts: Math.floor(Date.now() / 1000),
    };
}

/**
 * Load-safe single-wallet paper-hands scan for KOL precompute. Uses the
 * Shyft-first failover fetcher (flat-rate, no getTransaction credit burst) and
 * a rolling recent-sell window. Returns the same payload shape as /ath.
 */
async function scanWalletPaperHands(wallet, env, router, ctx, opts = {}) {
    const windowDays = opts.windowDays || KOL_PH_WINDOW_DAYS;

    // Shyft-ONLY by design. We deliberately do NOT use fetchSwapsWithFailover
    // here: its router fallback is the ~5k-credit getTransaction burst that 503s
    // on high-volume KOL wallets. If Shyft is unavailable (missing/rotated key,
    // daily-cap circuit breaker open, or outage) we SKIP + FLAG the wallet
    // instead of silently detonating the Helius budget. The scorer still uses
    // the router for enrich/ohlcv/_topPool — those are free DexPaprika/
    // DexScreener calls, not the credit-burst path.
    if (!env.SHYFT_API_KEY) {
        return { ok: false, shyft_unavailable: true, reason: 'no_shyft_key', wallet, ts: Math.floor(Date.now() / 1000) };
    }
    // Paginated REST fetch (bypasses the RPC 'shyft' CB; that's a separate service).
    // Deep history is required: KOLs are hyperactive, so the last ~50 swaps are all
    // too recent to have pumped. We page back, then only score sells old enough to
    // have moved (KOL_PH_MIN_SELL_AGE_H) and within the lookback window.
    const pages = opts.pages || KOL_PH_PAGES;
    const res = await fetchShyftSwapsDeep(wallet, env.SHYFT_API_KEY, pages, env, ctx)
        .catch(() => ({ trades: [], reason: 'exception', pages: 0 }));
    const trades = res.trades || [];
    if (trades.length === 0) {
        // KOL wallets always have swap history — empty means Shyft failed, not a
        // genuine "no trades". Flag with the reason; never fall back to the router.
        return { ok: false, shyft_unavailable: true, reason: res.reason || 'shyft_empty', wallet, ts: Math.floor(Date.now() / 1000) };
    }

    const nowMs = Date.now();
    const cutoffMs = nowMs - windowDays * 86400 * 1000;
    const minAgeMs = KOL_PH_MIN_SELL_AGE_H * 3600 * 1000;
    const sells = trades
        // ts may arrive in seconds or ms depending on provider — normalize to ms.
        .map((t) => ({ ...t, ts: t.ts > 1e12 ? t.ts : t.ts * 1000 }))
        .filter((t) => t.side === 'SELL' && t.amount_sol > 0 && t.amount_token > 0
            && t.ts >= cutoffMs && (nowMs - t.ts) >= minAgeMs);
    const payload = await scorePaperHandsPayload(sells, router);
    payload.window_days = windowDays;
    payload.scanned_via = 'shyft_paged';
    payload.scanned_swaps = trades.length;
    payload.shyft_pages = res.pages;
    return payload;
}

/**
 * Build a self-contained, wallet-free share-card URL for the get-zero.xyz
 * /api/og/paper-hands route (direct/`s` param mode, private=1). The wallet is
 * never placed in the URL — only the score-encoded result.
 */
function buildPaperHandsCardUrl(payload, env) {
    const base = (env && env.PUBLIC_SITE_BASE) || 'https://www.get-zero.xyz'; // www is canonical; apex 308-redirects
    const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const top = payload.top_fumbles && payload.top_fumbles[0];
    const p = new URLSearchParams();
    p.set('s', String(payload.paper_hands_score ?? 100));
    p.set('fs', String(r2(payload.total_fumbled_sol)));
    p.set('fu', String(r2(payload.total_fumbled_usd)));
    p.set('n', String(payload.total_sells ?? 0));
    p.set('fc', String(payload.fumble_count ?? 0));
    if (payload.leak_rate_pct != null) p.set('lr', String(payload.leak_rate_pct));
    if (top) {
        if (top.symbol) p.set('sym', top.symbol);
        if (top.peak_pct != null) p.set('pct', String(top.peak_pct));
        if (top.hours_to_peak != null) p.set('hrs', String(top.hours_to_peak));
        p.set('tfs', String(r2(top.fumbled_sol)));
        p.set('tfu', String(r2(top.fumbled_usd)));
    }
    p.set('private', '1');
    return `${base}/api/og/paper-hands?${p.toString()}`;
}

/**
 * Daily KOL paper-hands cron: random-sample N from the roster, scan each
 * (paced, sequential — never burst), cache per-wallet results + a summary index.
 */
async function runKolPaperHandsCron(env, router, ctx, opts = {}) {
    const sample = opts.sample || KOL_PH_DEFAULT_SAMPLE;
    if (!env.MARKET_PULSE_KV) { console.warn('[kol-ph] no MARKET_PULSE_KV — abort'); return; }

    const rosterDoc = await env.MARKET_PULSE_KV.get(KOL_ROSTER_KV_KEY, 'json').catch(() => null);
    const roster = Array.isArray(rosterDoc?.roster) ? rosterDoc.roster : [];
    if (roster.length === 0) {
        console.warn('[kol-ph] roster empty — POST /admin/kol-roster to seed before the cron can run');
        return;
    }

    // Random sample without replacement (partial Fisher-Yates shuffle).
    const pool = [...roster];
    for (let i = pool.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    const picked = pool.slice(0, Math.min(sample, pool.length));

    const indexEntries = [];
    let shyftUnavailable = 0;
    const shyftReasons = [];
    for (const kol of picked) {
        if (!kol?.wallet || !isValidSolanaAddress(kol.wallet)) continue;
        try {
            const payload = await scanWalletPaperHands(kol.wallet, env, router, ctx);
            // Shyft-unavailable wallets are skipped + counted, never scored via
            // the credit-burst router path and never cached as a "result".
            if (!payload.ok || payload.shyft_unavailable) {
                shyftUnavailable++;
                shyftReasons.push({ handle: kol.handle, reason: payload.reason || 'unknown', status: payload.shyft_status ?? null });
                console.warn(`[kol-ph] ${kol.handle}: shyft_unavailable (${payload.reason || 'unknown'}${payload.shyft_status ? ' ' + payload.shyft_status : ''}) — skipped`);
                continue;
            }
            await env.MARKET_PULSE_KV.put(
                `${KOL_PH_RESULT_PREFIX}${kol.wallet}`,
                JSON.stringify({ ...payload, handle: kol.handle, wallet: kol.wallet }),
                { expirationTtl: KOL_PH_RESULT_TTL_S },
            ).catch(() => {});
            indexEntries.push({
                handle: kol.handle,
                wallet: kol.wallet,
                paper_hands_score: payload.paper_hands_score,
                total_fumbled_sol: payload.total_fumbled_sol,
                total_fumbled_usd: payload.total_fumbled_usd,
                fumble_count: payload.fumble_count,
                top_symbol: payload.top_fumbles?.[0]?.symbol || '',
                no_trades: !!payload.no_trades,
            });
            console.log(`[kol-ph] ${kol.handle}: score=${payload.paper_hands_score} fumbled=${(payload.total_fumbled_sol || 0).toFixed(2)}SOL fumbles=${payload.fumble_count}`);
        } catch (e) {
            console.warn(`[kol-ph] scan failed for ${kol.handle} (${kol.wallet.slice(0, 8)}): ${e?.message}`);
        }
    }

    // Rank the day's sample by total fumbled SOL — juiciest first for posting.
    indexEntries.sort((a, b) => (b.total_fumbled_sol || 0) - (a.total_fumbled_sol || 0));
    // shyft_unavailable > 0 (especially == picked.length) is the canary for a
    // rotated/expired key or an open Shyft circuit breaker — surfaced in the
    // preview so it can't fail silently.
    const shyftHealthy = shyftUnavailable < picked.length;
    await env.MARKET_PULSE_KV.put(
        KOL_PH_INDEX_KEY,
        JSON.stringify({
            sampledAt: Date.now(),
            count: indexEntries.length,
            sampled: picked.length,
            shyft_unavailable: shyftUnavailable,
            shyft_reasons: shyftReasons,
            shyft_healthy: shyftHealthy,
            wallets: indexEntries,
        }),
        { expirationTtl: KOL_PH_RESULT_TTL_S },
    ).catch(() => {});
    console.log(`[kol-ph] daily scan complete — ${indexEntries.length}/${picked.length} cached, ${shyftUnavailable} shyft_unavailable${shyftHealthy ? '' : ' ⚠️ SHYFT DOWN — check API key'}`);
}

/**
 * GET /crypto/payment-status?paymentId=xxx
 * Polls the status of a pending payment.
 */
async function handleCryptoPaymentStatus(request, env) {
    try {
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        if (await isRateLimited(ip, env)) {
            return json({ ok: false, error: 'rate_limited' }, 429);
        }

        const url = new URL(request.url);
        const paymentId = url.searchParams.get('paymentId');

        if (!paymentId || typeof paymentId !== 'string') {
            return json({ ok: false, error: 'invalid_payment_id' }, 400);
        }

        const kv = env.CRYPTO_PAYMENTS || env.LICENSE_CACHE;
        const payment = await kv.get(`payment:${paymentId}`, { type: 'json' });

        if (!payment) {
            // TTL expired or never existed
            return json({ ok: true, status: 'expired' });
        }

        if (payment.status === 'confirmed') {
            return json({
                ok: true,
                status: 'confirmed',
                membership: buildCryptoMembership(payment.plan, payment.expiresAt || null),
            });
        }

        return json({ ok: true, status: 'pending' });
    } catch (e) {
        console.error('[crypto/payment-status]', e?.message || e);
        return json({ ok: false, error: 'internal_error' }, 500);
    }
}

/**
 * GET /crypto/claim-key?wallet=ADDRESS
 * Returns the crypto license key for a wallet that has paid via Helio.
 * Called by the /payment-success page after Helio redirect.
 */
async function handleCryptoClaimKey(request, env) {
    try {
        const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
        if (await isRateLimited(ip, env)) {
            return json({ ok: false, error: 'rate_limited' }, 429);
        }

        const url = new URL(request.url);
        const wallet = url.searchParams.get('wallet');
        if (!wallet || !isValidSolanaAddress(wallet)) {
            return json({ ok: false, error: 'invalid_wallet' }, 400);
        }

        const kv = env.CRYPTO_PAYMENTS || env.LICENSE_CACHE;
        const walletHash = await sha256Hex(wallet);
        const claim = await kv.get(`crypto_claim:${walletHash}`, { type: 'json' });

        if (!claim) {
            return json({ ok: false, error: 'no_key_found' });
        }

        console.log(`[crypto/claim-key] Key claimed for wallet ${wallet.slice(0, 8)}...`);
        return json({ ok: true, cryptoKey: claim.cryptoKey, plan: claim.plan, expiresAt: claim.expiresAt });
    } catch (e) {
        console.error('[crypto/claim-key]', e?.message || e);
        return json({ ok: false, error: 'internal_error' }, 500);
    }
}

// ---------------------------------------------------------------------------
// Route: /context
// ---------------------------------------------------------------------------

async function handleContext(request, env, router) {
    // Rate limit by IP — this endpoint calls Helius + Twitter154
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (await isRateLimited(ip, env)) {
        return json({ ok: false, error: 'rate_limited' }, 429);
    }

    const url = new URL(request.url);
    const ca = url.searchParams.get('ca');

    if (!ca || !isValidSolanaAddress(ca)) {
        return json({ ok: false, error: 'Missing or invalid ca parameter' }, 400);
    }

    // Check Cache API (with cache buster version in key)
    const cache = caches.default;
    const cacheUrl = `${url.toString()}${url.toString().includes('?') ? '&' : '?'}_v=${CACHE_BUSTER_VERSION}`;
    const cacheKey = new Request(cacheUrl, { method: 'GET' });

    const cachedResponse = await cache.match(cacheKey);
    if (cachedResponse) {
        return cachedResponse;
    }

    // Build fresh context
    const context = await buildContext(ca, env, router);

    // Create cacheable response
    const response = json(context, 200, {
        'Cache-Control': `public, max-age=${CACHE_TTL_SECONDS}`,
    });

    // Store in cache (non-blocking)
    const responseToCache = response.clone();
    // @ts-ignore - waitUntil available in CF Workers
    try {
        await cache.put(cacheKey, responseToCache);
    } catch (_) {
        // Cache put failure is non-critical
    }

    return response;
}

// ---------------------------------------------------------------------------
// Route: /wallet/poll — Shadow Mode Swap Detection via Helius RPC
// ---------------------------------------------------------------------------

/**
 * Polls a wallet's recent transactions and returns parsed swap data.
 * Uses getSignaturesForAddress + getTransaction with the Helius API key.
 *
 * Query params:
 *   address  — Solana wallet address to poll
 *   after    — (optional) Cursor signature - only return transactions NEWER than this
 *
 * IMPORTANT: Helius `until` param means "older than", so we CANNOT use it for forward pagination.
 * Instead, we always fetch the N most recent transactions and filter client-side.
 */
// In-memory cache for wallet poll results — avoids redundant Helius RPC calls
// when the same wallet+cursor is polled multiple times within the TTL window.
const WALLET_POLL_CACHE = new Map();
const WALLET_POLL_CACHE_TTL_MS = 4_000; // 4 seconds — slightly under the 5s poll interval

async function handleWalletPoll(request, env, router) {
    // Need at least one RPC provider
    if (!router || router.providers.length === 0) {
        return json({ ok: false, error: 'No RPC providers configured' }, 503);
    }

    const url = new URL(request.url);
    const address = url.searchParams.get('address');
    const after = url.searchParams.get('after') || null;

    if (!address || address.length < 32 || address.length > 44) {
        return json({ ok: false, error: 'Invalid address' }, 400);
    }

    // Return cached result if the same wallet+cursor was polled very recently
    const cacheKey = `${address}:${after || ''}`;
    const cached = WALLET_POLL_CACHE.get(cacheKey);
    if (cached && Date.now() - cached.ts < WALLET_POLL_CACHE_TTL_MS) {
        return json(cached.result);
    }

    try {
        // Step 1: ALWAYS get the N most recent signatures (no until filter!)
        // We filter client-side to find transactions newer than the cursor
        // Uses router for load distribution across providers
        const { data: sigData } = await router.call('getSignaturesForAddress', [address, { limit: 10 }], { timeout: 10000 });
        const allSignatures = sigData?.result || [];

        if (allSignatures.length === 0) {
            const result = { ok: true, swaps: [], lastSignature: after };
            WALLET_POLL_CACHE.set(cacheKey, { ts: Date.now(), result });
            return json(result);
        }

        // Step 2: Filter to only signatures NEWER than the cursor
        // Helius returns signatures newest-first, so we take until we hit the cursor
        let signatures = [];
        if (after) {
            for (const sig of allSignatures) {
                if (sig.signature === after) break;  // Stop at cursor (we've seen this one)
                signatures.push(sig);
            }
        } else {
            // No cursor - this is initial poll, just capture cursor, don't process old trades
            // Return empty swaps but set cursor to newest sig
            const result = { ok: true, swaps: [], lastSignature: allSignatures[0]?.signature || null };
            WALLET_POLL_CACHE.set(cacheKey, { ts: Date.now(), result });
            return json(result);
        }

        // No new transactions since cursor
        if (signatures.length === 0) {
            const result = { ok: true, swaps: [], lastSignature: after };
            WALLET_POLL_CACHE.set(cacheKey, { ts: Date.now(), result });
            return json(result);
        }

        console.log(`[WalletPoll] Found ${signatures.length} new tx(s) for ${address.slice(0, 8)}... since cursor`);

        // Step 3: Parse each NEW transaction for swap activity
        const swaps = [];

        for (const sigInfo of signatures) {
            if (sigInfo.err) continue;

            try {
                const { data: txData } = await router.call('getTransaction', [sigInfo.signature, { maxSupportedTransactionVersion: 0 }], { timeout: 10000 });
                const tx = txData?.result;
                if (!tx) continue;

                const swap = await workerParseSwap(tx, address, sigInfo.signature, env);
                if (swap) {
                    const qc = swap.quoteCurrency || 'SOL';
                    console.log(`[WalletPoll] Detected swap: ${swap.side} ${swap.mint?.slice(0, 8)} ${swap.solAmount?.toFixed(4)} SOL (quote=${qc}, ${swap.quoteAmountUsd?.toFixed(4) || '?'} USD)`);
                    swaps.push(swap);
                }
            } catch (_) { /* skip individual tx errors */ }
        }

        // Update cursor to newest signature (always the first in the full list)
        const newLastSig = allSignatures[0]?.signature || after;
        const result = { ok: true, swaps, lastSignature: newLastSig };
        WALLET_POLL_CACHE.set(cacheKey, { ts: Date.now(), result });
        return json(result);
    } catch (e) {
        console.error('[WalletPoll] Error:', e?.message || e);
        return json({ ok: false, error: 'RPC error' }, 502);
    }
}

/**
 * Parse a raw Solana transaction for swaps.
 *
 * Detection model (handles SOL-quoted AND USDC-quoted pools, e.g. pump.fun USDC pools
 * shipped 2026-05-21):
 *
 *   1. Find the wallet's largest token delta (the meme/target token).
 *   2. Look for a counterparty USDC leg — any non-wallet owner whose USDC balance
 *      moved inversely to the wallet's token delta. If found, USDC is the true
 *      quote and its value is truthful (USDC ≈ $1).
 *   3. Else fall back to the wallet's native SOL delta (existing SOL-quoted path).
 *
 * Returns an object with both `solAmount` (SOL-equivalent for client back-compat)
 * AND `quoteCurrency` / `quoteAmountUsd` (truthful quote, used by the client to
 * compute WAC cost basis without gas/route inflation).
 */
async function workerParseSwap(tx, walletAddress, signature, env) {
    const meta = tx.meta;
    if (!meta || meta.err) return null;

    const accountKeys = tx.transaction?.message?.accountKeys || [];

    let walletIndex = -1;
    for (let i = 0; i < accountKeys.length; i++) {
        const key = typeof accountKeys[i] === 'string' ? accountKeys[i] : accountKeys[i]?.pubkey;
        if (key === walletAddress) { walletIndex = i; break; }
    }
    if (walletIndex === -1) {
        console.log(`[parseSwap] sig=${signature.slice(0,12)} wallet ${walletAddress.slice(0,8)}... not in accountKeys (versioned-tx with lookup tables?)`);
        return null;
    }

    const preLamports = meta.preBalances?.[walletIndex] || 0;
    const postLamports = meta.postBalances?.[walletIndex] || 0;
    const fee = (meta.fee || 0) / 1e9;
    const solDelta = (postLamports - preLamports) / 1e9;

    const WRAPPED_SOL = 'So11111111111111111111111111111111111111112';
    const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

    // Wallet's own non-quote token balances (the meme/target token)
    const preTokens = {};
    const postTokens = {};
    for (const tb of meta.preTokenBalances || []) {
        if (tb.owner === walletAddress && tb.mint !== WRAPPED_SOL && tb.mint !== USDC_MINT) {
            preTokens[tb.mint] = parseFloat(tb.uiTokenAmount?.uiAmountString || '0');
        }
    }
    for (const tb of meta.postTokenBalances || []) {
        if (tb.owner === walletAddress && tb.mint !== WRAPPED_SOL && tb.mint !== USDC_MINT) {
            postTokens[tb.mint] = parseFloat(tb.uiTokenAmount?.uiAmountString || '0');
        }
    }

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

    if (!bestMint || Math.abs(bestDelta) < 0.000001) {
        console.log(`[parseSwap] sig=${signature.slice(0,12)} no token delta: bestMint=${bestMint} bestDelta=${bestDelta}`);
        return null;
    }

    // Look for a USDC counterparty leg: sum USDC deltas across NON-wallet owners.
    // For a BUY (wallet's token delta > 0), the counterparty (pool) RECEIVED USDC,
    // so its USDC delta is positive. For a SELL, the pool PAID USDC out.
    // We sum across all non-wallet owners to handle multi-hop routes where USDC
    // flows through intermediate accounts.
    const usdcCounterpartyByOwner = new Map();
    for (const tb of meta.preTokenBalances || []) {
        if (tb.mint === USDC_MINT && tb.owner && tb.owner !== walletAddress) {
            const prev = usdcCounterpartyByOwner.get(tb.owner) || { pre: 0, post: 0 };
            prev.pre = parseFloat(tb.uiTokenAmount?.uiAmountString || '0');
            usdcCounterpartyByOwner.set(tb.owner, prev);
        }
    }
    for (const tb of meta.postTokenBalances || []) {
        if (tb.mint === USDC_MINT && tb.owner && tb.owner !== walletAddress) {
            const prev = usdcCounterpartyByOwner.get(tb.owner) || { pre: 0, post: 0 };
            prev.post = parseFloat(tb.uiTokenAmount?.uiAmountString || '0');
            usdcCounterpartyByOwner.set(tb.owner, prev);
        }
    }

    // The pool's USDC delta is the largest single-owner USDC delta whose sign
    // matches the wallet's token-delta sign (pool gained USDC when wallet gained tokens).
    let poolUsdcDelta = 0;
    let poolUsdcOwner = null;
    for (const [owner, { pre, post }] of usdcCounterpartyByOwner) {
        const d = post - pre;
        if (Math.sign(d) === Math.sign(bestDelta) && Math.abs(d) > Math.abs(poolUsdcDelta)) {
            poolUsdcDelta = d;
            poolUsdcOwner = owner;
        }
    }

    const USDC_DUST = 0.001; // 0.1¢ — well above any reasonable rounding noise
    const isUsdcQuoted = Math.abs(poolUsdcDelta) > USDC_DUST;

    // Wallet's own USDC delta (some routes — though not pump-amm USDC pools observed
    // 2026-05-21 — may show USDC moving directly through the wallet's ATA).
    let walletUsdcDelta = 0;
    for (const tb of meta.preTokenBalances || []) {
        if (tb.owner === walletAddress && tb.mint === USDC_MINT) {
            walletUsdcDelta -= parseFloat(tb.uiTokenAmount?.uiAmountString || '0');
        }
    }
    for (const tb of meta.postTokenBalances || []) {
        if (tb.owner === walletAddress && tb.mint === USDC_MINT) {
            walletUsdcDelta += parseFloat(tb.uiTokenAmount?.uiAmountString || '0');
        }
    }

    const side = bestDelta > 0 ? 'BUY' : 'SELL';

    if (isUsdcQuoted) {
        // USDC-quoted pool path. The pool's USDC delta is the true trade value.
        // Pool gained USDC on BUY (sign = +bestDelta), lost on SELL (sign = -bestDelta).
        // For BUY: poolUsdcDelta > 0, true quote spent by user (via route) = poolUsdcDelta USD.
        // For SELL: poolUsdcDelta < 0, true quote received by user (via route) = |poolUsdcDelta| USD.
        const quoteAmountUsd = Math.abs(poolUsdcDelta);

        // Get SOL/USD for back-compat solAmount field (client still does SOL-denominated math).
        let solPriceUsd = 0;
        try {
            if (env) {
                const sp = await getCachedSolPriceUsd(env);
                solPriceUsd = sp?.price || 0;
            }
        } catch (_) { /* fall through with solPriceUsd=0 */ }
        const solAmount = solPriceUsd > 0 ? quoteAmountUsd / solPriceUsd : 0;

        console.log(`[parseSwap] sig=${signature.slice(0,12)} USDC-QUOTED ${side} ${bestMint.slice(0,8)} poolUsdcDelta=${poolUsdcDelta.toFixed(6)} pool=${poolUsdcOwner?.slice(0,8)} walletUsdcDelta=${walletUsdcDelta.toFixed(6)} walletSolDelta=${solDelta.toFixed(6)} → solEquiv=${solAmount.toFixed(6)}`);

        return {
            side,
            mint: bestMint,
            solAmount,                      // SOL-equivalent for client back-compat
            tokenAmount: Math.abs(bestDelta),
            signature,
            quoteCurrency: 'USDC',
            quoteAmountUsd,                 // truthful USD value
        };
    }

    // SOL-quoted path (existing logic). Wallet's native SOL delta is the signal.
    const MIN_SOL_DELTA = 0.0001;
    if (side === 'BUY') {
        if (solDelta >= -MIN_SOL_DELTA) {
            console.log(`[parseSwap] sig=${signature.slice(0,12)} BUY but solDelta>=${-MIN_SOL_DELTA}: solDelta=${solDelta.toFixed(6)} (no USDC leg found either)`);
            return null;
        }
        const swapSolAmount = Math.abs(solDelta) - fee;
        if (swapSolAmount <= 0) return null;
        return {
            side: 'BUY',
            mint: bestMint,
            solAmount: swapSolAmount,
            tokenAmount: bestDelta,
            signature,
            quoteCurrency: 'SOL',
        };
    }

    // SELL
    if (solDelta <= MIN_SOL_DELTA) {
        console.log(`[parseSwap] sig=${signature.slice(0,12)} SELL but solDelta<=${MIN_SOL_DELTA}: solDelta=${solDelta.toFixed(6)} (no USDC leg found either)`);
        return null;
    }
    const swapSolAmount = solDelta + fee;
    if (swapSolAmount <= 0) return null;
    return {
        side: 'SELL',
        mint: bestMint,
        solAmount: swapSolAmount,
        tokenAmount: Math.abs(bestDelta),
        signature,
        quoteCurrency: 'SOL',
    };
}

// ---------------------------------------------------------------------------
// Route: /wallet/parse-tx — Parse a single transaction for swap details
// ---------------------------------------------------------------------------

/**
 * Lightweight endpoint for the RPC-intercept swap detection path.
 * Given a tx signature, fetches the transaction and parses it for swap data.
 * Also returns the fee payer (signing wallet) so the client can auto-detect
 * the correct wallet for future RPC polling.
 *
 * Query params:
 *   sig — Transaction signature to parse
 */
async function handleParseTx(request, env, router) {
    if (!router || router.providers.length === 0) {
        return json({ ok: false, error: 'No RPC providers configured' }, 503);
    }

    const url = new URL(request.url);
    const signature = url.searchParams.get('sig');

    if (!signature || signature.length < 60) {
        return json({ ok: false, error: 'Invalid signature' }, 400);
    }

    try {
        const { data: txData } = await router.call(
            'getTransaction',
            [signature, { maxSupportedTransactionVersion: 0 }],
            { timeout: 12000 }
        );

        const tx = txData?.result;
        if (!tx) {
            return json({ ok: false, error: 'Transaction not found (may still be confirming)' });
        }

        if (tx.meta?.err) {
            return json({ ok: false, error: 'Transaction failed on-chain' });
        }

        // Extract fee payer (first account key = signing wallet)
        const accountKeys = tx.transaction?.message?.accountKeys || [];
        const feePayer = typeof accountKeys[0] === 'string'
            ? accountKeys[0]
            : accountKeys[0]?.pubkey;

        if (!feePayer) {
            return json({ ok: false, error: 'Could not determine fee payer' });
        }

        // Parse swap using fee payer as the wallet
        const swap = await workerParseSwap(tx, feePayer, signature, env);

        if (!swap) {
            return json({ ok: true, swap: null, walletAddress: feePayer });
        }

        console.log(`[ParseTx] ${swap.side} ${swap.mint?.slice(0, 8)} ${swap.solAmount?.toFixed(4)} SOL wallet=${feePayer.slice(0, 8)}`);

        return json({
            ok: true,
            swap: {
                ...swap,
                walletAddress: feePayer,
            },
        });
    } catch (e) {
        console.error('[ParseTx] Error:', e?.message || e);
        return json({ ok: false, error: 'RPC error' }, 502);
    }
}

// ---------------------------------------------------------------------------
// Shared RugCheck — bundle/copycat/insider detection (cached in KV)
// ---------------------------------------------------------------------------

const RUGCHECK_API = 'https://api.rugcheck.xyz/v1/tokens';
const RUGCHECK_RISK_THRESHOLD = 40;
const RUGCHECK_INSIDER_THRESHOLD = 50; // 50+ insider wallets = farm
const RUGCHECK_CACHE_TTL = 21600; // 6 hours

/**
 * Check mints against RugCheck for bundle, copycat, and insider risks.
 * Results are cached in KV (6h TTL) to avoid redundant API calls across pipelines.
 * @returns {Promise<Set<string>>} Set of flagged mint addresses
 */
async function checkRugCheck(mints, env) {
    const flagged = new Set();
    const lpLockedMap = new Map(); // mint → boolean (true = locked/burned, false = unlocked)
    if (!mints || mints.length === 0) return { flagSet: flagged, lpLockedMap };
    const kv = env.MARKET_PULSE_KV;

    await Promise.allSettled(mints.map(async (mint) => {
        // Check KV cache first — new format: JSON { flagged, lpLocked }; legacy: plain string
        if (kv) {
            try {
                const cached = await kv.get(`rugcheck:${mint}`);
                if (cached !== null) {
                    // Try JSON format first (written by updated code)
                    try {
                        const parsed = JSON.parse(cached);
                        if (parsed.flagged) flagged.add(mint);
                        if (typeof parsed.lpLocked === 'boolean') lpLockedMap.set(mint, parsed.lpLocked);
                        return;
                    } catch {
                        // Legacy string format — 'flagged' or 'clean'
                        if (cached === 'flagged') { flagged.add(mint); return; }
                        if (cached === 'clean') return;
                    }
                }
            } catch { /* cache miss */ }
        }

        try {
            const res = await fetchWithTimeout(
                `${RUGCHECK_API}/${mint}/report`,
                { headers: { Accept: 'application/json' } },
                5000
            );
            if (!res.ok) return;
            const report = await res.json();

            const riskScore = report.score_normalised ?? Math.min(100, (report.score || 0) / 100);
            const risks = Array.isArray(report.risks) ? report.risks : [];
            const insiders = report.graphInsidersDetected || 0;

            const hasBundleRisk = risks.some(r =>
                typeof r === 'string'
                    ? r.toLowerCase().includes('bundle')
                    : (r?.name || r?.description || '').toLowerCase().includes('bundle')
            );
            const hasCopycat = risks.some(r =>
                typeof r === 'string'
                    ? r.toLowerCase().includes('copycat')
                    : (r?.name || r?.description || '').toLowerCase().includes('copycat')
            );
            const hasHighInsiders = insiders >= RUGCHECK_INSIDER_THRESHOLD;

            const isFlagged = riskScore >= RUGCHECK_RISK_THRESHOLD || hasBundleRisk || hasCopycat || hasHighInsiders;

            if (isFlagged) {
                flagged.add(mint);
                console.warn(`[RugCheck] ${mint.slice(0, 8)} FLAGGED — risk: ${riskScore}, bundle: ${hasBundleRisk}, copycat: ${hasCopycat}, insiders: ${insiders}`);
            }

            // Derive LP lock status from the same API response — zero extra cost.
            // Per the project conventions: lockers can be empty {} when no active lockers — check lpLockedPct directly.
            const lpInfo = report?.markets?.[0]?.lp || report?.lp || {};
            const lpLockedPct = parseFloat(lpInfo.lpLockedPct ?? lpInfo.lpLockedPercent ?? 0);
            const lpLocked = lpLockedPct >= 99; // true = locked/burned (good), false = unlocked (penalty)
            lpLockedMap.set(mint, lpLocked);

            // Cache result as JSON (includes LP status for future cache hits)
            if (kv) {
                kv.put(
                    `rugcheck:${mint}`,
                    JSON.stringify({ flagged: isFlagged, lpLocked }),
                    { expirationTtl: RUGCHECK_CACHE_TTL }
                ).catch(() => {});
            }
        } catch (e) {
            console.warn(`[RugCheck] ${mint.slice(0, 8)} error:`, e?.message);
        }
    }));

    return { flagSet: flagged, lpLockedMap };
}

// ---------------------------------------------------------------------------
// Dashboard Signal Scanner — /dashboard/opportunities
// DexScreener boosted tokens → Helius tx enrichment → Birdeye price verification
// ---------------------------------------------------------------------------

const OPP_MIN_LIQUIDITY_USD = 25000;
const OPP_MIN_VOLUME_1H_USD = 10000;
const OPP_MIN_PRICE_CHANGE_1H = -15; // % — exclude hard dumps, allow sideways/recovering
const OPP_MIN_PAIR_AGE_MS = 4 * 60 * 60 * 1000; // 4 hours — skip brand new pumps
const OPP_MIN_FDV_USD = 50000;
const OPP_MAX_FDV_USD = 500_000_000;

// Known legitimate token mints — used to detect copycat symbols
const KNOWN_MINTS = {
    'SOL': 'So11111111111111111111111111111111111111112',
    'JUP': 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
    'BONK': 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
    'WIF': 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm',
    'ORCA': 'orcaEKTdK7LKz57vaAYr9QeNsVEPfiu6QeMU1kektZE',
    'RAY': '4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R',
    'PYTH': 'HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3',
    'RENDER': 'rndrizKT3MK1iimdxRdWabcF7Zg7AR5T4nud4EkHBof',
    'POPCAT': '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr',
    'MEW': 'MEW1gQWJ3nEXg2qgERiKu7FAFj79PHvQVREQUzScPP5',
    'SAMO': '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU',
    'MNGO': 'MangoCzJ36AjZyKwVj3VnYU4GTonjfVEnJmvvWaxLac',
    'BOME': 'ukHH6c7mMyiWCf1b9pnWe25TSpkDDt3H5pQZgZ74J82',
};

/**
 * Fetch top-10 holder concentration for a mint, with 6-hour KV cache.
 * Returns { pct, cachedAt } on success, null on error (caller treats as unknown — no penalty).
 *
 * @param {string} mint - Solana token mint address
 * @param {Object} env  - Cloudflare Worker env bindings (MARKET_PULSE_KV)
 * @param {Object} router - RPC router
 * @returns {Promise<{pct: number, cachedAt: number}|null>}
 */
async function fetchHolderConcentrationCached(mint, env, router) {
    try {
        // Check KV cache first
        if (env.MARKET_PULSE_KV) {
            const cached = await env.MARKET_PULSE_KV.get(`holder_conc:${mint}`, 'json').catch(() => null);
            if (cached && typeof cached.pct === 'number') {
                console.log(`[HolderConc] ${mint.slice(0, 8)} — cache hit (${cached.pct.toFixed(1)}%)`);
                return cached;
            }
        }

        // Cache miss — fetch from RPC
        const { data } = await router.call('getTokenLargestAccounts', [mint]);
        const accounts = data?.result?.value;
        if (!Array.isArray(accounts) || accounts.length === 0) return null;

        // Total supply = sum of all returned amounts (Solana returns top 20)
        const allAmounts = accounts.map(a => parseFloat(a.uiAmount || 0));
        const totalSupply = allAmounts.reduce((s, v) => s + v, 0);
        if (totalSupply <= 0) return null;

        const top10 = allAmounts.slice(0, 10);
        const top10Sum = top10.reduce((s, v) => s + v, 0);
        const pct = (top10Sum / totalSupply) * 100;

        const entry = { pct, cachedAt: Date.now() };
        console.log(`[HolderConc] ${mint.slice(0, 8)} — fresh fetch (${pct.toFixed(1)}% top-10)`);

        // Write back to KV with 6h TTL
        if (env.MARKET_PULSE_KV) {
            env.MARKET_PULSE_KV
                .put(`holder_conc:${mint}`, JSON.stringify(entry), { expirationTtl: 21600 })
                .catch(() => {});
        }

        return entry;
    } catch (e) {
        console.warn(`[HolderConc] ${mint.slice(0, 8)} error:`, e?.message);
        return null;
    }
}

/**
 * Compute a conviction score (0–100) from forward-looking buy signals and on-chain quality.
 * Pure function — no awaits, no side effects.
 *
 * @param {Object} input
 * @param {number|null} input.buyPressureRatio    - h1 buys / (buys+sells), 0..1 (null if no h1 txns)
 * @param {number}      input.kolBuyCount         - weighted KOL accumulation count
 * @param {boolean|null} input.mintAuthorityActive - true = active (penalty), false = revoked (quality), null = unknown
 * @param {boolean|null} input.lpLocked           - true = locked (quality), false = unlocked (penalty), null = unknown
 * @param {number|null} input.holderConcPct       - 0..100, null = unknown (no penalty)
 * @param {number}      input.pairAgeMs           - ms since pair creation
 * @param {number|null} input.marketRegimeMultiplier - overall market multiplier (null treated as 1)
 * @returns {{ score: number, components: Object }}
 */
function computeConvictionScore({
    buyPressureRatio,
    kolBuyCount,
    mintAuthorityActive,
    lpLocked,
    holderConcPct,
    pairAgeMs,
    marketRegimeMultiplier,
}) {
    // Buy pressure score (0–30)
    let buyPressureScore = 0;
    if (buyPressureRatio !== null && buyPressureRatio !== undefined) {
        if (buyPressureRatio >= 0.6) buyPressureScore = 30;
        else if (buyPressureRatio >= 0.55) buyPressureScore = 22;
        else if (buyPressureRatio >= 0.5) buyPressureScore = 15;
        else if (buyPressureRatio >= 0.45) buyPressureScore = 8;
        else buyPressureScore = 0;
    }

    // KOL accumulation score (0–30)
    const kolAccumulationScore = Math.min(30, (kolBuyCount || 0) * 5);

    // On-chain quality score (0–25)
    let qualityScore = 0;
    if (mintAuthorityActive === false) qualityScore += 8;  // revoked = safe
    if (lpLocked === true) qualityScore += 10;             // locked LP = safe
    if (pairAgeMs >= 86400000) qualityScore += 7;          // >= 24h pair age

    // Penalties
    const mintAuthorityPenalty = mintAuthorityActive === true ? 15 : 0;
    const lpPenalty = lpLocked === false ? 12 : 0;
    let concentrationPenalty = 0;
    if (holderConcPct !== null && holderConcPct !== undefined) {
        if (holderConcPct >= 60) concentrationPenalty = 20;
        else if (holderConcPct >= 30) concentrationPenalty = 10;
    }

    const raw = buyPressureScore + kolAccumulationScore + qualityScore
        - mintAuthorityPenalty - lpPenalty - concentrationPenalty;
    const final = Math.max(0, Math.min(100, raw)) * (marketRegimeMultiplier ?? 1);

    return {
        score: Math.round(Math.max(0, Math.min(100, final))),
        components: {
            buyPressureScore,
            kolAccumulationScore,
            qualityScore,
            mintAuthorityPenalty,
            lpPenalty,
            concentrationPenalty,
        },
    };
}

async function buildOpportunityTokens(env, router, { fastMode = false } = {}) {
    const oppCfg = await loadPipelineConfig(env, 'opportunities');
    // Step 1: Discovery via router — automatically fails over across providers
    const trendingRankSet = new Set();
    let candidates = [];

    if (router) {
        candidates = await router.discover('trending', { limit: 40 });
        for (const c of candidates) trendingRankSet.add(c.mint);
    }

    if (candidates.length === 0) {
        console.warn('[Opp] No candidates from router');
        return [];
    }

    // Deduplicate and limit to top 40 for enrichment
    const seen = new Set();
    const deduped = [];
    for (const c of candidates) {
        if (!seen.has(c.mint)) { seen.add(c.mint); deduped.push(c); }
    }
    const toEnrich = deduped.slice(0, 40);
    console.log(`[Opp] ${toEnrich.length} candidates to enrich`);

    // Step 2: Enrichment via router — batch fetch pair details with failover
    let pairMap = router
        ? await router.enrich(toEnrich.map(c => c.mint))
        : {};
    console.log(`[Opp/enrich] ${Object.keys(pairMap).length} mints with pair data`);

    // Step 4: RPC enrichment — verify recent on-chain swap activity
    // Sort by liquidity (highest value candidates first)
    // Uses router for load distribution across providers
    // MVP: Phase 4 recent-activity enrichment disabled to save ~100 credits/run
    // Re-enable when scaling up — contributes heliusScore (max 10/50) and "Trend" tag
    const heliusBuyMap = {};

    // Step 4a: Weighted KOL buy scan — adaptive wallet weights from kol_state (PROMOTED wallets only)
    // COST-04: Cache KOL buy map for 2 hours to avoid redundant RPC calls across 30-min cron cycles
    const KOL_BUY_CACHE_TTL = 7200; // 2 hours
    let convictionBuyMap = new Map();
    let kolBuyCacheHit = false;
    if (env.MARKET_PULSE_KV) {
        try {
            const cached = await env.MARKET_PULSE_KV.get('kol_buy_map_cache', 'json');
            // Only use cache when it has actual results — empty cache falls through to fresh scan
            if (cached && cached.entries && cached.entries.length > 0 && (Date.now() - cached.cachedAt) < KOL_BUY_CACHE_TTL * 1000) {
                for (const [k, v] of cached.entries) convictionBuyMap.set(k, v);
                kolBuyCacheHit = true;
                console.log(`[Opp] KOL buy scan: cache hit (${convictionBuyMap.size} mints, age ${Math.round((Date.now() - cached.cachedAt) / 60000)}m)`);
            }
        } catch { /* cache miss */ }
    }
    if (!kolBuyCacheHit) {
        const { walletWeights, walletList } = await loadActiveKolWallets(env);
        convictionBuyMap = await buildKolBuyMap(walletList, walletWeights, router, {
            maxWallets: 10,
            sigsPerWallet: 5,
            txCap: fastMode ? 3 : 5,
        });
        console.log(`[Opp] KOL buy scan: ${convictionBuyMap.size} mints from ${Math.min(walletList.length, 10)} promoted wallets (weighted)`);
        if (env.MARKET_PULSE_KV && convictionBuyMap.size > 0) {
            env.MARKET_PULSE_KV.put('kol_buy_map_cache', JSON.stringify({ entries: [...convictionBuyMap.entries()], cachedAt: Date.now() }), { expirationTtl: KOL_BUY_CACHE_TTL }).catch(() => {});
        }
    }

    // Step 4b: Fresh holder check — filter tokens where top holders are mostly fresh wallets
    // Fresh wallet = created < 7 days ago (proxy: oldest signature < 7 days old)
    // If ≥ 60% of top-10 holders are fresh → likely coordinated/manipulated → exclude
    // Uses router for load distribution across providers
    // fastMode: reads KV cache only, no new RPC calls (protects Helius credit budget)
    const freshHolderFlagSet = new Set(); // mints flagged as fresh-wallet dominated
    if (fastMode) {
        // FastMode: reuse cached fresh_check results only, no new RPC calls
        if (env.MARKET_PULSE_KV) {
            const candidateMintsForFresh = toEnrich
                .filter(c => pairMap[c.mint])
                .sort((a, b) => (pairMap[b.mint]?._liq || 0) - (pairMap[a.mint]?._liq || 0))
                .slice(0, 10)
                .map(c => c.mint);
            for (const mint of candidateMintsForFresh) {
                try {
                    const cached = await env.MARKET_PULSE_KV.get(`fresh_check:${mint}`);
                    if (cached === 'flagged') freshHolderFlagSet.add(mint);
                } catch { /* skip */ }
            }
            console.log(`[Opp/fast] Fresh check used cached results only (${freshHolderFlagSet.size} flagged)`);
        }
    } else if (router && router.providers.length > 0) {
        const FRESH_WALLET_DAYS = 14;
        const FRESH_WALLET_CUTOFF_MS = FRESH_WALLET_DAYS * 24 * 60 * 60 * 1000;
        const FRESH_HOLDER_THRESHOLD = oppCfg.freshHolderThreshold ?? 0.15; // deep-heal adjustable
        const FRESH_CACHE_TTL = 21600; // 6hr — fresh wallet status doesn't change quickly, re-tighten when scaling up

        // Only check mints that have pair data (i.e. would pass to scoring)
        const checkMints = toEnrich
            .filter(c => pairMap[c.mint])
            .sort((a, b) => (pairMap[b.mint]?._liq || 0) - (pairMap[a.mint]?._liq || 0))
            .slice(0, 10)
            .map(c => c.mint);

        // Check KV cache for recently-checked mints to save RPC credits
        const uncheckedMints = [];
        if (env.MARKET_PULSE_KV) {
            for (const mint of checkMints) {
                try {
                    const cached = await env.MARKET_PULSE_KV.get(`fresh_check:${mint}`);
                    if (cached) {
                        // Use cached result — "flagged" or "clean"
                        if (cached === 'flagged') {
                            freshHolderFlagSet.add(mint);
                            console.log(`[Opp/FreshCheck] ${mint.slice(0, 8)} — cached flagged (skipping RPC)`);
                        } else {
                            console.log(`[Opp/FreshCheck] ${mint.slice(0, 8)} — cached clean (skipping RPC)`);
                        }
                    } else {
                        uncheckedMints.push(mint);
                    }
                } catch {
                    uncheckedMints.push(mint);
                }
            }
            console.log(`[Opp/FreshCheck] ${checkMints.length - uncheckedMints.length} cached, ${uncheckedMints.length} need RPC`);
        } else {
            uncheckedMints.push(...checkMints);
        }

        // Process mints sequentially to stay within CF concurrent fetch limits
        for (const mint of uncheckedMints) {
            try {
                // 1. Get top token holders
                const { data: largestData } = await router.call('getTokenLargestAccounts', [mint]);
                const accounts = largestData?.result?.value || [];
                if (accounts.length === 0) continue;

                // 2. Batch getAccountInfo for all top-10 token accounts
                const tokenAccounts = accounts.slice(0, 10).map(a => a.address).filter(Boolean);
                const { data: ownerBatchData } = await router.batchCall(
                    tokenAccounts.map(ta => ({ method: 'getAccountInfo', params: [ta, { encoding: 'jsonParsed' }] }))
                );
                const owners = (Array.isArray(ownerBatchData) ? ownerBatchData : [])
                    .map(r => r?.result?.value?.data?.parsed?.info?.owner)
                    .filter(Boolean);
                if (owners.length === 0) continue;

                // 3. Batch getSignaturesForAddress for all owners
                // limit: 10 is enough to check recent activity — 1000 was overkill and burned credits
                const { data: sigBatchData } = await router.batchCall(
                    owners.map(owner => ({ method: 'getSignaturesForAddress', params: [owner, { limit: 10 }] })),
                    { timeout: 6000 }
                );
                const walletBirthTimes = (Array.isArray(sigBatchData) ? sigBatchData : [])
                    .map(r => {
                        const sigs = Array.isArray(r?.result) ? r.result : [];
                        if (sigs.length === 0) return null;
                        const oldest = sigs[sigs.length - 1];
                        return oldest?.blockTime ? oldest.blockTime * 1000 : null;
                    })
                    .filter(t => t !== null);

                if (walletBirthTimes.length === 0) continue;
                const now = Date.now();
                const freshCount = walletBirthTimes.filter(t => (now - t) < FRESH_WALLET_CUTOFF_MS).length;
                const freshRate = freshCount / walletBirthTimes.length;
                console.log(`[Opp/FreshCheck] ${mint.slice(0, 8)} — ${freshCount}/${walletBirthTimes.length} fresh (${(freshRate * 100).toFixed(0)}%)`);
                const isFresh = freshRate >= FRESH_HOLDER_THRESHOLD;
                if (isFresh) {
                    freshHolderFlagSet.add(mint);
                    console.warn(`[Opp/FreshCheck] ${mint.slice(0, 8)} flagged — ${(freshRate * 100).toFixed(0)}% fresh wallets`);
                }
                // Cache result in KV to skip RPC next cycle
                if (env.MARKET_PULSE_KV) {
                    env.MARKET_PULSE_KV.put(`fresh_check:${mint}`, isFresh ? 'flagged' : 'clean', { expirationTtl: FRESH_CACHE_TTL }).catch(() => {});
                }
            } catch (e) {
                console.warn(`[Opp/FreshCheck] ${mint.slice(0, 8)} error:`, e?.message);
            }
        }
    }

    // Step 4c: RugCheck — filter out bundled/high-risk/insider tokens (shared, cached)
    const rugCheckMints = toEnrich
        .filter(c => pairMap[c.mint] && !freshHolderFlagSet.has(c.mint))
        .slice(0, 30)
        .map(c => c.mint);
    const { flagSet: rugFlagSet, lpLockedMap } = await checkRugCheck(rugCheckMints, env);
    console.log(`[Opp] RugCheck flagged ${rugFlagSet.size}/${rugCheckMints.length} tokens (lpLockedMap: ${lpLockedMap.size} entries)`);

    // Step 5a: Pre-compute scoring inputs for all scoreable mints (before the loop)

    // Identify mints that have pair data and passed hard gates so far
    const scoreableMints = toEnrich
        .filter(c => pairMap[c.mint] && !freshHolderFlagSet.has(c.mint) && !rugFlagSet.has(c.mint))
        .sort((a, b) => (parseFloat(pairMap[b.mint]?.liquidity?.usd || 0)) - (parseFloat(pairMap[a.mint]?.liquidity?.usd || 0)))
        .slice(0, 30)
        .map(c => c.mint);

    // Pre-fetch holder concentration for top-30 by liquidity (6h KV cache)
    // fastMode: read KV cache only — no new RPC calls (protects Helius credit budget)
    const holderConcMap = new Map();
    if (fastMode) {
        if (env.MARKET_PULSE_KV) {
            for (const m of scoreableMints.slice(0, 30)) {
                const cached = await env.MARKET_PULSE_KV.get(`holder_conc:${m}`, 'json').catch(() => null);
                if (cached) holderConcMap.set(m, { pct: cached.pct });
            }
        }
        console.log(`[Opp/fast] Holder concentration: ${holderConcMap.size}/${scoreableMints.slice(0, 30).length} from KV cache (no RPC)`);
    } else {
        const holderConcResults = await Promise.allSettled(
            scoreableMints.map(m => fetchHolderConcentrationCached(m, env, router))
        );
        scoreableMints.forEach((m, i) => {
            const r = holderConcResults[i];
            holderConcMap.set(m, r.status === 'fulfilled' ? r.value : null);
        });
    }

    // Pre-fetch mint authority and LP lock status from trust KV cache (warm from prior cron runs)
    const mintAuthMap = new Map();
    if (env.MARKET_PULSE_KV) {
        await Promise.allSettled(
            scoreableMints.map(async (m) => {
                try {
                    const cached = await env.MARKET_PULSE_KV.get(`trust:${m}`, 'json');
                    mintAuthMap.set(m, cached || undefined);
                } catch {
                    mintAuthMap.set(m, undefined);
                }
            })
        );
    }

    // Load prior opp_cache for activity-gated rescoring (carry-forward stable scores)
    let priorScoreMap = new Map();
    let priorHolderConcMap = new Map();
    if (env.MARKET_PULSE_KV) {
        try {
            const prior = await env.MARKET_PULSE_KV.get('opp_cache', 'json');
            for (const t of (prior?.tokens || [])) {
                priorScoreMap.set(t.mint, {
                    compositeScore: t.compositeScore,
                    convictionComponents: t.convictionComponents,
                    buyPressureRatio: t.buyPressureRatio,
                    holderConcPct: t.holderConcPct,
                    whyNowTags: t.whyNowTags,
                });
                if (t.holderConcPct != null) priorHolderConcMap.set(t.mint, t.holderConcPct);
            }
        } catch { /* first run or cache miss */ }
    }
    console.log(`[Opp] Pre-scoring: ${holderConcMap.size} holderConc, ${mintAuthMap.size} mintAuth, ${priorScoreMap.size} prior entries`);

    // Step 5: Score and build output
    // Hard-gate last resort: when admitHighRisk is set by selfHealPipelines, tokens that would
    // normally be excluded by fresh_wallets or rugcheck_fail are admitted with highRisk:true.
    // copycat and stablecoin exclusions are NEVER bypassed — those are hard stops regardless.
    const admitHighRisk = !!(oppCfg?.admitHighRisk);
    if (admitHighRisk) {
        console.log('[Opp] admitHighRisk=ON — fresh_wallets and rugcheck_fail tokens will be admitted as last resort');
    }

    const results = [];
    for (const c of toEnrich) {
        const pair = pairMap[c.mint];

        // Gate observability — evaluate all exclusion criteria, log the reason, then skip.
        // fresh_wallets and rugcheck_fail may be bypassed when admitHighRisk is active.
        const gateReason = (() => {
            if (!pair) return 'no_pair';
            const sym = (pair.baseToken?.symbol || c.symbol || '').toUpperCase();
            if (!sym) return 'no_symbol';
            if (STABLECOINS.has(sym)) return 'stablecoin';
            const _liq = parseFloat(pair.liquidity?.usd || 0);
            if (_liq < (oppCfg.minLiquidity || OPP_MIN_LIQUIDITY_USD)) return `low_liquidity:${Math.round(_liq)}`;
            if (parseFloat(pair.priceUsd || 0) <= 0) return 'zero_price';
            if (freshHolderFlagSet.has(c.mint)) return 'fresh_wallets';
            if (rugFlagSet.has(c.mint)) return 'rugcheck_fail';
            const _pca = pair.pairCreatedAt ? new Date(pair.pairCreatedAt).getTime() : 0;
            if (_pca > 0 && (Date.now() - _pca) < (oppCfg.minPairAgeMs ?? OPP_MIN_PAIR_AGE_MS)) return 'pair_too_young';
            const _fdv = parseFloat(pair.fdv || 0);
            if (_fdv > 0 && (_fdv < (oppCfg.minFdvUsd ?? OPP_MIN_FDV_USD) || _fdv > (oppCfg.maxFdvUsd ?? OPP_MAX_FDV_USD))) return `fdv_out_of_range:${Math.round(_fdv)}`;
            const known = KNOWN_MINTS[sym];
            if (known && known !== c.mint) return 'copycat';
            return null;
        })();

        // Determine highRisk admission: only fresh_wallets and rugcheck_fail are bypassable.
        // Hard stops (no_pair, no_symbol, stablecoin, low_liquidity, zero_price, pair_too_young,
        // fdv_out_of_range, copycat) are NEVER bypassed.
        let highRisk = false;
        if (gateReason) {
            const bypassable = gateReason === 'fresh_wallets' || gateReason === 'rugcheck_fail';
            if (bypassable && admitHighRisk) {
                highRisk = true;
                console.log(`[Opp/gate] ${c.mint.slice(0, 8)} (${(pair?.baseToken?.symbol || '').toUpperCase()}) admitted as highRisk: ${gateReason} (last resort)`);
            } else {
                console.log(`[Opp/gate] ${c.mint.slice(0, 8)} (${(pair?.baseToken?.symbol || '').toUpperCase()}) excluded: ${gateReason}`);
                continue;
            }
        }

        const symbol = (pair.baseToken?.symbol || c.symbol || '').toUpperCase();
        const priceUsd = parseFloat(pair.priceUsd || 0);
        const priceChange1h = parseFloat(pair.priceChange?.h1 || 0);
        const volume1h = parseFloat(pair.volume?.h1 || 0);
        const liquidityUsd = parseFloat(pair.liquidity?.usd || 0);

        // NOTE: volume1h and priceChange1h are no longer hard gates — demoted to soft signals
        // in computeConvictionScore. Trailing indicators excluded tokens that hadn't pumped yet.

        // Token age already checked in gateReason above — extract value for scoring use
        const pairCreatedAt = pair.pairCreatedAt ? new Date(pair.pairCreatedAt).getTime() : 0;

        // h1 buy pressure ratio — forward-looking signal (who is buying right now)
        const h1Buys = parseInt(pair.txns?.h1?.buys || 0, 10);
        const h1Sells = parseInt(pair.txns?.h1?.sells || 0, 10);
        const buyPressureRatio = (h1Buys + h1Sells) > 0 ? h1Buys / (h1Buys + h1Sells) : null;

        // KOL accumulation count (from trusted wallet scan above)
        const kolBuyCount = convictionBuyMap.get(c.mint) || 0;

        // Mint authority & LP from trust cache (three-case derivation):
        // undefined → unknown (no penalty), null → revoked (quality bonus), string → active (penalty)
        const trustCached = mintAuthMap.get(c.mint);
        const mintAuthorityActive = trustCached?.mintAuthority === undefined ? null
            : (trustCached.mintAuthority !== null);
        // LP lock status — prefer fresh RugCheck data (lpLockedMap) over trust cache fallback
        const lpLockedFromRug = lpLockedMap.has(c.mint) ? lpLockedMap.get(c.mint) : null;
        const lpLocked = (lpLockedFromRug !== null) ? lpLockedFromRug
            : (trustCached?.lpLocked === undefined ? null : !!trustCached.lpLocked);

        // Holder concentration from pre-fetched map
        const holderConcEntry = holderConcMap.get(c.mint);
        const holderConcPct = holderConcEntry?.pct ?? null;

        // Pair age
        const pairAgeMs = pairCreatedAt > 0 ? Date.now() - pairCreatedAt : 0;

        // Activity-gated rescoring: only rescore if a trigger event occurred.
        // Tokens with no recent activity carry forward cached compositeScore (saves compute, preserves stability).
        const priorEntry = priorScoreMap.get(c.mint);
        const priorHolderConc = priorHolderConcMap.get(c.mint);
        const trigger_kolBuy = kolBuyCount > 0;
        const trigger_buyPressure = buyPressureRatio !== null && buyPressureRatio >= 0.6;
        const trigger_holderDelta = (priorHolderConc != null && holderConcPct != null)
            ? Math.abs(holderConcPct - priorHolderConc) > 5 : false;
        const hasTrigger = trigger_kolBuy || trigger_buyPressure || trigger_holderDelta;

        let convictionScore, components, whyNowTags;

        if (!hasTrigger && priorEntry && typeof priorEntry.compositeScore === 'number') {
            // Carry forward cached score — no triggering event, token is stable
            convictionScore = priorEntry.compositeScore;
            components = priorEntry.convictionComponents || null;
            whyNowTags = Array.isArray(priorEntry.whyNowTags) ? [...priorEntry.whyNowTags] : [];
            if (!whyNowTags.includes('Cached')) whyNowTags.push('Cached');
        } else {
            // Full rescore — triggered by KOL buy, buy pressure spike, or holder delta
            const result = computeConvictionScore({
                buyPressureRatio,
                kolBuyCount,
                mintAuthorityActive,
                lpLocked,
                holderConcPct,
                pairAgeMs,
                marketRegimeMultiplier: 1,
            });
            convictionScore = result.score;
            components = result.components;
            whyNowTags = [];
            if (buyPressureRatio !== null && buyPressureRatio >= 0.6) whyNowTags.push('BuyPressure');
            if (kolBuyCount >= 2) whyNowTags.push('KOL');
            if (mintAuthorityActive === false && lpLocked === true) whyNowTags.push('Quality');
            if (trendingRankSet.has(c.mint)) whyNowTags.push('Narrative');
        }

        // Recovery detection: peaked in last 1-3 days, dipped, now volume + price recovering
        const priceChange6h = parseFloat(pair.priceChange?.h6 || 0);
        const priceChange24h = parseFloat(pair.priceChange?.h24 || 0);
        const volume24h = parseFloat(pair.volume?.h24 || 0);
        const avgHourlyVol = volume24h / 24;
        const isPeakRecovery = priceChange24h < 0 && priceChange6h > 0 && priceChange1h > 0;
        const volumeRecovering = avgHourlyVol > 0 && volume1h > avgHourlyVol * 1.5;
        const txnsBuys = parseInt(pair.txns?.h24?.buys || 0, 10);
        const hasOrganicBuys = txnsBuys >= 30;
        const isRecentLaunch = pairAgeMs >= 24 * 60 * 60 * 1000 && pairAgeMs <= 72 * 60 * 60 * 1000;
        let recoveryBonus = 0;
        if (isPeakRecovery && volumeRecovering && hasOrganicBuys && isRecentLaunch) {
            whyNowTags.push('Recovery');
            recoveryBonus = 8;
        }

        results.push({
            mint: c.mint,
            symbol,
            priceUsd,
            priceChange1h,
            volume1h,
            liquidityUsd,
            compositeScore: Math.min(100, convictionScore + (recoveryBonus || 0)),
            convictionComponents: components,
            buyPressureRatio,
            holderConcPct,
            mintAuthorityActive,
            lpLocked,
            whyNowTags,
            highRisk,
        });
    }

    console.log(`[Opp] ${results.length} tokens passed filters`);
    // Sort by compositeScore desc with buyPressureRatio tiebreak, cap at 50 results
    const sorted = results.sort((a, b) => {
        if (b.compositeScore !== a.compositeScore) return b.compositeScore - a.compositeScore;
        return (b.buyPressureRatio ?? 0) - (a.buyPressureRatio ?? 0);
    }).slice(0, oppCfg.outputCap ?? 50);

    // Trust score enrichment — enrich top 15 tokens with ZERØ trust scores.
    // Uses Promise.allSettled so a single failure never blocks the batch.
    // Side effect: pre-warms the /trust KV cache for each scored mint.
    // fastMode: read trust KV cache first — skip scoreTokenForFeed if cache is fresh (< 30 min).
    // This avoids ~55 RPC calls per token (buildContext + fetchDevEnrichment) every 5-min cycle.
    const TOP_N = 15;
    const head = sorted.slice(0, TOP_N);
    const tail = sorted.slice(TOP_N);

    const TRUST_CACHE_TTL_MS = 1800_000; // 30 min — matches KV expirationTtl on trust:{mint}
    const scored = await Promise.allSettled(
        head.map(async (t) => {
            if (fastMode && env.MARKET_PULSE_KV) {
                try {
                    const cached = await env.MARKET_PULSE_KV.get(`trust:${t.mint}`, 'json');
                    if (cached?.score != null && (Date.now() - (cached.cachedAt ?? 0)) < TRUST_CACHE_TTL_MS) {
                        return { score: cached.score, confidence: cached.confidence, penalties: cached.penalties ?? [], availableSignals: cached.breakdown?.availableSignals, totalSignals: cached.breakdown?.totalSignals, multiplier: cached.breakdown?.multiplier };
                    }
                } catch { /* cache miss — fall through to full score */ }
            }
            return scoreTokenForFeed(t.mint, env, router);
        })
    );

    const enrichedHead = head.map((t, i) => {
        const r = scored[i];
        if (r.status === 'fulfilled' && r.value && typeof r.value.score === 'number') {
            // Side-effect: populate /trust KV cache for this mint
            const cachePayload = {
                ok: true,
                ca: t.mint,
                score: r.value.score,
                confidence: r.value.confidence,
                penalties: r.value.penalties,
                breakdown: {
                    availableSignals: r.value.availableSignals,
                    totalSignals: r.value.totalSignals,
                    multiplier: r.value.multiplier,
                },
                cachedAt: Date.now(),
                cacheHit: false,
            };
            env.MARKET_PULSE_KV
                .put(`trust:${t.mint}`, JSON.stringify(cachePayload), { expirationTtl: 1800 })
                .catch(() => {});
            // Backstop write — keep last-known-good score fresh for failure fallback in handleTrust
            if (cachePayload.score != null) {
                env.MARKET_PULSE_KV
                    .put(`trust_backstop:${t.mint}`, JSON.stringify({ ...cachePayload, backstopAt: Date.now() }), { expirationTtl: TRUST_BACKSTOP_TTL })
                    .catch(() => {});
            }
            return { ...t, trustScore: r.value.score, trustPenalties: r.value.penalties };
        }
        return { ...t, trustScore: null, trustPenalties: [] };
    });

    const enrichedTail = tail.map((t) => ({ ...t, trustScore: null, trustPenalties: [] }));

    // fastMode: merge in prior full-cycle signals so a fast cycle never loses them.
    // trustScore and trustPenalties from full cycle survive across fast cycles.
    if (fastMode && env.MARKET_PULSE_KV) {
        try {
            const prior = await env.MARKET_PULSE_KV.get('opp_cache', 'json');
            const priorMap = new Map((prior?.tokens || []).map(t => [t.mint, t]));
            const allTokens = [...enrichedHead, ...enrichedTail];
            for (const t of allTokens) {
                const p = priorMap.get(t.mint);
                if (p) {
                    if (t.trustScore == null && p.trustScore != null) t.trustScore = p.trustScore;
                    if (!t.trustPenalties?.length && p.trustPenalties?.length) t.trustPenalties = p.trustPenalties;
                }
            }
        } catch { /* best effort */ }
    }

    const withSocial = await fetchSocialMomentum([...enrichedHead, ...enrichedTail], env);
    return withSocial;
}

// ---------------------------------------------------------------------------
// Overnight Gainers — /dashboard/overnight-gainers
// Curated "morning briefing" of tokens that gained big over 24h with quality checks:
// holder quality, organic buys, floor strength, community legitimacy
// ---------------------------------------------------------------------------

const ONG_MIN_PRICE_CHANGE_24H = 10;       // % — minimum overnight gain
const ONG_FALLBACK_PRICE_CHANGE_24H = 5;   // % — relaxed threshold if < 3 results
const ONG_MIN_PRICE_CHANGE_1H = -15;       // % — not in freefall
const ONG_MIN_LIQUIDITY_USD = 25000;
const ONG_MIN_VOLUME_24H = 25000;
const ONG_MIN_FDV_USD = 50000;
const ONG_MAX_FDV_USD = 500_000_000;
const ONG_MIN_PAIR_AGE_MS = 4 * 60 * 60 * 1000; // 4 hours
const ONG_MIN_BUY_TXS_24H = 50;            // minimum buy transactions (organic proxy)
const ONG_MIN_BUY_RATIO = 0.4;             // buy/(buy+sell) ratio (anti-bot)
const ONG_MIN_VOLUME_SPIKE = 1.5;          // h6 volume vs avg h6 volume ratio

/**
 * Build the Overnight Gainers list — tokens that gained big over 24h,
 * filtered by volume spikes, organic buy activity, and momentum signals.
 * Uses Router for ALL external calls (no direct fetch to providers).
 */
async function buildOvernightGainers(env, router) {
    if (!router) return [];

    // Read dynamic config (self-healing adjusts these)
    const cfg = await loadPipelineConfig(env, 'overnight');

    // Step 1: Broad candidate discovery via Router
    let candidates = []; // { mint, symbol }
    const trendingRankSet = new Set();

    try {
        const discovered = await router.discover('trending', { limit: 40 });
        for (const c of discovered) {
            if (c.mint && !candidates.find(x => x.mint === c.mint)) {
                candidates.push({ mint: c.mint, symbol: c.symbol || '' });
                trendingRankSet.add(c.mint);
            }
        }
    } catch (e) {
        console.warn('[ONG] Router discover failed:', e?.message);
    }

    // Also pull from existing caches (computed by prior cron steps, costs nothing)
    if (env.MARKET_PULSE_KV) {
        try {
            const tmCache = await env.MARKET_PULSE_KV.get('top_movers_cache', 'json');
            if (tmCache?.movers) {
                for (const m of tmCache.movers) {
                    if (m.mint && !candidates.find(c => c.mint === m.mint)) {
                        candidates.push({ mint: m.mint, symbol: m.symbol || '' });
                    }
                }
            }
        } catch { /* skip */ }
        try {
            const oppCache = await env.MARKET_PULSE_KV.get('opp_cache', 'json');
            if (oppCache?.tokens) {
                for (const t of oppCache.tokens) {
                    if (t.mint && !candidates.find(c => c.mint === t.mint)) {
                        candidates.push({ mint: t.mint, symbol: t.symbol || '' });
                    }
                }
            }
        } catch { /* skip */ }
    }

    // Deduplicate
    const seen = new Set();
    candidates = candidates.filter(c => { if (seen.has(c.mint)) return false; seen.add(c.mint); return true; });
    console.log(`[ONG] ${candidates.length} candidates from Router + caches`);

    if (candidates.length === 0) return [];

    // Step 2: Enrich via Router (multi-provider, weighted distribution)
    const mints = candidates.map(c => c.mint);
    let enriched = {};
    try {
        enriched = await router.enrich(mints);
    } catch (e) {
        console.warn('[ONG] Router enrich failed:', e?.message);
        return [];
    }

    // Step 3: Filter + Volume spike detection
    const filtered = [];
    for (const c of candidates) {
        const pair = enriched[c.mint];
        if (!pair) continue;

        const symbol = (pair.baseToken?.symbol || c.symbol || '').toUpperCase();
        if (STABLECOINS.has(symbol)) continue;

        const priceUsd = parseFloat(pair.priceUsd || 0);
        const priceChange24h = parseFloat(pair.priceChange?.h24 || 0);
        const priceChange6h = parseFloat(pair.priceChange?.h6 || 0);
        const priceChange1h = parseFloat(pair.priceChange?.h1 || 0);
        const volume24h = parseFloat(pair.volume?.h24 || 0);
        const volume6h = parseFloat(pair.volume?.h6 || 0);
        const volume1h = parseFloat(pair.volume?.h1 || 0);
        const liquidityUsd = parseFloat(pair.liquidity?.usd || 0);
        const fdv = parseFloat(pair.fdv || 0);
        const txnsBuys24h = parseInt(pair.txns?.h24?.buys || 0, 10);
        const txnsSells24h = parseInt(pair.txns?.h24?.sells || 0, 10);
        const totalTxns = txnsBuys24h + txnsSells24h;

        // Volume spike ratio: h6 volume compared to average 6h volume
        const avgVolume6h = volume24h / 4; // 24h / 4 periods of 6h
        const volumeRatio = avgVolume6h > 0 ? volume6h / avgVolume6h : 0;

        // Buy ratio (anti-bot filter)
        const buyRatio = totalTxns > 0 ? txnsBuys24h / totalTxns : 0;

        // Hard filters
        if (priceChange1h < (cfg.minPriceChange1h ?? ONG_MIN_PRICE_CHANGE_1H)) continue;
        if (liquidityUsd < (cfg.minLiquidity || ONG_MIN_LIQUIDITY_USD)) continue;
        if (volume24h < (cfg.minVolume24h || ONG_MIN_VOLUME_24H)) continue;
        if (priceUsd <= 0) continue;
        if (fdv > 0 && (fdv < (cfg.minFdvUsd ?? ONG_MIN_FDV_USD) || fdv > (cfg.maxFdvUsd ?? ONG_MAX_FDV_USD))) continue;

        // Pair age filter
        const pairCreatedAt = pair.pairCreatedAt ? new Date(pair.pairCreatedAt).getTime() : 0;
        if (pairCreatedAt > 0 && (Date.now() - pairCreatedAt) < (cfg.minPairAgeMs ?? ONG_MIN_PAIR_AGE_MS)) continue;

        // Copycat detection
        const knownMint = KNOWN_MINTS[symbol];
        if (knownMint && knownMint !== c.mint) continue;

        // Volume spike is mandatory — price-gain-only tokens must not surface
        const hasVolumeSpike = volumeRatio >= (cfg.minVolumeSpike || ONG_MIN_VOLUME_SPIKE);
        if (!hasVolumeSpike) continue;

        // Quality filters (organic proxy — no holder RPC needed)
        if (txnsBuys24h < (cfg.minBuyTxs24h || ONG_MIN_BUY_TXS_24H)) continue;
        if (buyRatio < (cfg.minBuyRatio || ONG_MIN_BUY_RATIO)) continue;

        // Pair age for display
        let pairAge = '';
        if (pairCreatedAt > 0) {
            const ageMs = Date.now() - pairCreatedAt;
            const ageDays = Math.floor(ageMs / (24 * 60 * 60 * 1000));
            pairAge = ageDays >= 1 ? `${ageDays}d` : `${Math.floor(ageMs / (60 * 60 * 1000))}h`;
        }

        filtered.push({
            mint: c.mint, symbol, priceUsd, priceChange24h, priceChange6h,
            priceChange1h, volume24h, volume6h, volume1h, liquidityUsd, fdv,
            txnsBuys24h, txnsSells24h, volumeRatio, buyRatio,
            pairAge, dex: pair.dexId || 'unknown',
        });
    }

    console.log(`[ONG] ${filtered.length} candidates passed filters`);

    // Step 3.5: RugCheck — filter bundled/high-risk/insider tokens (shared, cached)
    const { flagSet: ongRugFlagged } = await checkRugCheck(filtered.map(c => c.mint), env);
    const cleanFiltered = filtered.filter(c => !ongRugFlagged.has(c.mint));
    if (ongRugFlagged.size > 0) {
        console.log(`[ONG] RugCheck filtered ${ongRugFlagged.size} tokens (bundles/insiders/risk)`);
    }

    // Step 4: Score and rank
    const results = [];
    for (const c of cleanFiltered) {
        // Volume spike score (0-30)
        const volumeSpikeScore = Math.min(30, c.volumeRatio * 10);
        // Momentum score (0-25)
        const momentumScore = Math.min(25, Math.max(0, c.priceChange24h) / 2);
        // Organic activity score (0-25)
        const organicScore = Math.min(25, Math.log10(Math.max(1, c.txnsBuys24h)) * 8);
        // Liquidity score (0-20)
        const liquidityScore = Math.min(20, Math.log10(Math.max(1, c.liquidityUsd / 1000)) * 5);

        const overnightScore = Math.min(100, Math.round(volumeSpikeScore + momentumScore + organicScore + liquidityScore));

        // Quality tags
        const qualityTags = [];
        if (c.volumeRatio >= 2.0) qualityTags.push('Volume Spike');
        if (c.volumeRatio >= 1.5) qualityTags.push('Rising Volume');
        if (c.txnsBuys24h >= 200) qualityTags.push('Organic');
        if (c.buyRatio >= 0.55) qualityTags.push('Buy Pressure');
        if (c.priceChange24h >= 30) qualityTags.push('Breakout');
        if (c.liquidityUsd >= 100000) qualityTags.push('Deep Liquidity');
        if (trendingRankSet.has(c.mint)) qualityTags.push('Trending');

        results.push({
            symbol: c.symbol,
            mint: c.mint,
            priceUsd: c.priceUsd,
            priceChange24h: Math.round(c.priceChange24h * 10) / 10,
            priceChange1h: Math.round(c.priceChange1h * 10) / 10,
            volume24h: Math.round(c.volume24h),
            volume1h: Math.round(c.volume1h),
            liquidityUsd: Math.round(c.liquidityUsd),
            fdv: Math.round(c.fdv),
            volumeSpike: Math.round(c.volumeRatio * 100) / 100,
            buyRatio: Math.round(c.buyRatio * 100) / 100,
            organicScore: Math.round(organicScore),
            overnightScore,
            qualityTags,
            pairAge: c.pairAge,
            dex: c.dex,
        });
    }

    // Relaxed fallback if too few results
    if (results.length < 3) {
        console.log(`[ONG] Only ${results.length} results, applying relaxed threshold`);
        for (const c of candidates) {
            if (results.find(r => r.mint === c.mint)) continue;
            const pair = enriched[c.mint];
            if (!pair) continue;
            const pc24h = parseFloat(pair.priceChange?.h24 || 0);
            const vol24h = parseFloat(pair.volume?.h24 || 0);
            const liq = parseFloat(pair.liquidity?.usd || 0);
            if (pc24h >= (cfg.fallbackPriceChange24h ?? ONG_FALLBACK_PRICE_CHANGE_24H) && vol24h >= (cfg.fallbackMinVolume24h ?? 10000) && liq >= (cfg.fallbackMinLiquidity ?? 10000)) {
                const vol6h = parseFloat(pair.volume?.h6 || 0);
                const vr = vol24h > 0 ? vol6h / (vol24h / 4) : 0;
                if (vr < ONG_MIN_VOLUME_SPIKE) continue; // enforce volume spike floor in fallback
                results.push({
                    symbol: (pair.baseToken?.symbol || c.symbol || '').toUpperCase(),
                    mint: c.mint, priceUsd: parseFloat(pair.priceUsd || 0),
                    priceChange24h: Math.round(pc24h * 10) / 10,
                    priceChange1h: Math.round(parseFloat(pair.priceChange?.h1 || 0) * 10) / 10,
                    volume24h: Math.round(vol24h), volume1h: Math.round(parseFloat(pair.volume?.h1 || 0)),
                    liquidityUsd: Math.round(liq), fdv: Math.round(parseFloat(pair.fdv || 0)),
                    volumeSpike: Math.round(vr * 100) / 100,
                    buyRatio: 0, organicScore: 0, overnightScore: Math.round(pc24h / 2),
                    qualityTags: [], pairAge: '', dex: pair.dexId || 'unknown',
                });
            }
        }
    }

    console.log(`[ONG] ${results.length} tokens scored`);
    return results.sort((a, b) => b.overnightScore - a.overnightScore).slice(0, cfg.outputCap ?? 10);
}

// ---------------------------------------------------------------------------
// Dashboard Flow Monitor — /dashboard/whale-alerts
// DexScreener profiles → Helius large-swap detection → Birdeye size verification
// ---------------------------------------------------------------------------

// ---------- KOL wallet registry (adaptive, two-stage) ----------
// State shape (kol_state KV):
// {
//   wallets: {                       // PROMOTED — contribute to conviction
//     "<address>": {
//       source: "seed" | "discovered",
//       addedAt: <ms>,
//       outcomes: [{ ts, mint, entryPrice, exitPrice, returnPct }, ...],   // last 100, trimmed
//       weight: 0.2..1.0
//     }
//   },
//   candidates: [                    // STAGED — observed but NOT yet promoted
//     {
//       address: "<addr>",
//       firstSeenAt: <ms>,
//       outcomes: [{ ts, mint, returnPct, ... }]
//     }
//   ],
//   updatedAt: <ms>
// }

const KOL_OUTCOME_WINDOW_MS = 72 * 60 * 60 * 1000; // 72h rolling
const KOL_MAX_OUTCOMES_PER_WALLET = 100;
const KOL_PROMOTION_MIN_OUTCOMES = 3;
const KOL_PROMOTION_MIN_WIN_RATE = 0.6;
const KOL_PROMOTION_MIN_AVG_RETURN = 0.2;
const KOL_PROMOTION_ACTIVE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
const KOL_CANDIDATE_PRUNE_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

function parseKolWallets(env) {
    if (!env.KOL_WALLETS) return [];
    return env.KOL_WALLETS.split(/[,|]/).map(w => w.trim()).filter(Boolean);
}

async function loadKolState(env) {
    if (!env.MARKET_PULSE_KV) return { wallets: {}, candidates: [], updatedAt: 0 };
    try {
        const raw = await env.MARKET_PULSE_KV.get('kol_state', 'json');
        if (raw && raw.wallets) {
            if (!Array.isArray(raw.candidates)) raw.candidates = []; // forward-compat
            return raw;
        }
    } catch { /* ignore */ }
    return { wallets: {}, candidates: [], updatedAt: 0 };
}

async function saveKolState(env, state) {
    if (!env.MARKET_PULSE_KV) return;
    state.updatedAt = Date.now();
    if (!Array.isArray(state.candidates)) state.candidates = [];
    // Trim outcomes per wallet
    for (const addr of Object.keys(state.wallets)) {
        const w = state.wallets[addr];
        if (Array.isArray(w.outcomes) && w.outcomes.length > KOL_MAX_OUTCOMES_PER_WALLET) {
            w.outcomes = w.outcomes.slice(-KOL_MAX_OUTCOMES_PER_WALLET);
        }
    }
    try {
        await env.MARKET_PULSE_KV.put('kol_state', JSON.stringify(state)); // no TTL — long-lived
    } catch (e) {
        console.warn('[KOL] saveKolState failed:', e?.message);
    }
}

function computeKolWeight(wallet) {
    const now = Date.now();
    const recent = (wallet.outcomes || []).filter(o => (now - o.ts) <= KOL_OUTCOME_WINDOW_MS);
    if (recent.length < 3) return 1.0; // benefit of the doubt
    const wins = recent.filter(o => (o.returnPct || 0) > 0).length;
    const winRate = wins / recent.length;
    return Math.max(0.2, Math.min(1.0, winRate));
}

// Ensure all seed wallets are registered with default state. Mutates in place.
function ensureSeedWallets(state, env) {
    const seeds = parseKolWallets(env);
    for (const addr of seeds) {
        if (!state.wallets[addr]) {
            state.wallets[addr] = { source: 'seed', addedAt: Date.now(), outcomes: [], weight: 1.0 };
        }
    }
}

// Returns { state, walletWeights: Map<address, weight>, walletList: string[] }
// IMPORTANT: only considers state.wallets (PROMOTED). Candidates are excluded.
async function loadActiveKolWallets(env) {
    const state = await loadKolState(env);
    ensureSeedWallets(state, env);
    // Recompute weights every load (cheap)
    const walletWeights = new Map();
    for (const [addr, w] of Object.entries(state.wallets)) {
        const weight = computeKolWeight(w);
        w.weight = weight;
        walletWeights.set(addr, weight);
    }
    return { state, walletWeights, walletList: Array.from(walletWeights.keys()) };
}

// Replacement for the inline conviction scan in buildOpportunityTokens.
// Returns Map<mint, weightedCount> where weightedCount = sum of weights of wallets that bought.
// walletList must contain ONLY promoted wallets (state.wallets keys).
async function buildKolBuyMap(walletList, walletWeights, router, opts = {}) {
    const map = new Map();
    if (!walletList || walletList.length === 0) return map;
    const sigsPerWallet = opts.sigsPerWallet ?? 5;
    const txCap = opts.txCap ?? 5; // limit getTransaction calls per wallet
    const sample = walletList.slice(0, opts.maxWallets ?? 10);

    await throttledMap(sample, async (wallet) => {
        try {
            const { data } = await router.call('getSignaturesForAddress', [wallet, { limit: sigsPerWallet }], { timeout: 6000 });
            const sigs = (data?.result || []).filter(s => !s.err).slice(0, txCap);
            for (const sig of sigs) {
                try {
                    const { data: txData } = await router.call('getTransaction', [sig.signature, { maxSupportedTransactionVersion: 0 }], { timeout: 6000 });
                    const tx = txData?.result;
                    if (!tx?.meta) continue;
                    const pre = tx.meta.preTokenBalances || [];
                    const post = tx.meta.postTokenBalances || [];
                    for (const postBal of post) {
                        if (!postBal?.mint || postBal.owner !== wallet) continue;
                        const preBal = pre.find(p => p.mint === postBal.mint && p.owner === wallet);
                        const preAmt = parseFloat(preBal?.uiTokenAmount?.uiAmountString || '0');
                        const postAmt = parseFloat(postBal?.uiTokenAmount?.uiAmountString || '0');
                        if (postAmt > preAmt) {
                            const weight = walletWeights.get(wallet) ?? 1.0;
                            map.set(postBal.mint, (map.get(postBal.mint) || 0) + weight);
                        }
                    }
                } catch { /* skip individual tx */ }
            }
        } catch { /* skip wallet */ }
    }, 3);

    return map;
}

// Helper: should this candidate be promoted to state.wallets?
// Requires ALL of: >=3 outcomes, winRate > 0.6, avgReturn > 0.2, active in last 14 days.
function isCandidatePromotable(candidate) {
    const outcomes = Array.isArray(candidate.outcomes) ? candidate.outcomes : [];
    if (outcomes.length < KOL_PROMOTION_MIN_OUTCOMES) return false;

    const wins = outcomes.filter(o => (o.returnPct || 0) > 0).length;
    const winRate = wins / outcomes.length;
    if (winRate <= KOL_PROMOTION_MIN_WIN_RATE) return false;

    const avgReturn = outcomes.reduce((s, o) => s + (o.returnPct || 0), 0) / outcomes.length;
    if (avgReturn <= KOL_PROMOTION_MIN_AVG_RETURN) return false;

    const lastTs = Math.max(...outcomes.map(o => o.ts || 0));
    if ((Date.now() - lastTs) > KOL_PROMOTION_ACTIVE_WINDOW_MS) return false;

    return true;
}

// Evaluate all staged candidates and promote those passing ALL THREE criteria.
// Mutates state in place. Returns count promoted.
function evaluateCandidatesForPromotion(state) {
    if (!Array.isArray(state.candidates)) { state.candidates = []; return 0; }
    const now = Date.now();
    let promoted = 0;
    const remaining = [];
    for (const cand of state.candidates) {
        if (isCandidatePromotable(cand)) {
            // Promote into state.wallets at weight 1.0 (recomputed on next loadActiveKolWallets)
            if (!state.wallets[cand.address]) {
                state.wallets[cand.address] = {
                    source: 'discovered',
                    addedAt: cand.firstSeenAt || now,
                    outcomes: [...(cand.outcomes || [])],
                    weight: 1.0,
                };
                promoted++;
                console.log(`[KOL] Promoted candidate ${cand.address.slice(0, 8)}: ${cand.outcomes.length} outcomes`);
            }
            // do NOT add back to remaining
        } else {
            // Prune candidates older than 30 days with insufficient data
            const age = now - (cand.firstSeenAt || now);
            const hasFreshOutcome = (cand.outcomes || []).some(o => (now - (o.ts || 0)) <= KOL_PROMOTION_ACTIVE_WINDOW_MS);
            if (age > KOL_CANDIDATE_PRUNE_AGE_MS && !hasFreshOutcome) {
                console.log(`[KOL] Pruned stale candidate ${cand.address.slice(0, 8)} (age ${Math.round(age / 86400000)}d)`);
                continue;
            }
            remaining.push(cand);
        }
    }
    state.candidates = remaining;
    return promoted;
}

// Discover candidate wallets from recent activity on top opportunity mints.
// Stages new wallets in state.candidates (NOT state.wallets). Promotion is decided
// by evaluateCandidatesForPromotion at the end of the cycle, requiring ALL THREE criteria.
// Must be cheap: only runs in the full (*/30) cron, processes up to 5 candidates per cycle.
async function discoverHighPerformers(env, router, oppTokens) {
    if (!env.MARKET_PULSE_KV || !router) return;
    try {
        const state = await loadKolState(env);
        ensureSeedWallets(state, env);

        // Candidate selection: top oppTokens with conviction score >= 50, sample 5 mints
        const targetMints = (oppTokens || [])
            .filter(t => (t.compositeScore ?? 0) >= 50)
            .slice(0, 5)
            .map(t => t.mint);

        if (targetMints.length === 0) {
            // Still evaluate any pending candidates — they may have outcomes from prior cycles
            const promoted = evaluateCandidatesForPromotion(state);
            await saveKolState(env, state);
            console.log(`[KOL] Discovery skipped (no high-score targets); promoted ${promoted} candidates this cycle`);
            return;
        }

        // Index existing candidates by address for O(1) lookup
        const candidateIdx = new Map();
        for (const c of state.candidates) candidateIdx.set(c.address, c);

        for (const mint of targetMints) {
            try {
                const { data } = await router.call('getSignaturesForAddress', [mint, { limit: 20 }], { timeout: 6000 });
                const sigs = (data?.result || []).filter(s => !s.err).slice(0, 10);
                for (const sig of sigs) {
                    try {
                        const { data: txData } = await router.call('getTransaction', [sig.signature, { maxSupportedTransactionVersion: 0 }], { timeout: 6000 });
                        const tx = txData?.result;
                        if (!tx?.meta) continue;
                        const feePayer = tx.transaction?.message?.accountKeys?.[0];
                        if (!feePayer) continue;
                        if (state.wallets[feePayer]) continue; // already promoted
                        // Heuristic: was this a buy of `mint`?
                        const pre = tx.meta.preTokenBalances || [];
                        const post = tx.meta.postTokenBalances || [];
                        const preAmt = parseFloat(
                            (pre.find(p => p.mint === mint && p.owner === feePayer)?.uiTokenAmount?.uiAmountString) || '0'
                        );
                        const postAmt = parseFloat(
                            (post.find(p => p.mint === mint && p.owner === feePayer)?.uiTokenAmount?.uiAmountString) || '0'
                        );
                        if (postAmt <= preAmt) continue; // not a buy

                        // Stage as candidate (NOT promoted). Outcome returnPct is 0 at observation time —
                        // recordOutcome will fill in real PnL when realized in future cycles.
                        const observation = {
                            ts: (sig.blockTime ? sig.blockTime * 1000 : Date.now()),
                            mint,
                            entryPrice: null,
                            exitPrice: null,
                            returnPct: 0,
                        };
                        const existing = candidateIdx.get(feePayer);
                        if (existing) {
                            // Append outcome if mint not already tracked for this candidate
                            const dupe = (existing.outcomes || []).some(o => o.mint === mint && o.ts === observation.ts);
                            if (!dupe) existing.outcomes.push(observation);
                        } else {
                            const newCand = {
                                address: feePayer,
                                firstSeenAt: Date.now(),
                                outcomes: [observation],
                            };
                            state.candidates.push(newCand);
                            candidateIdx.set(feePayer, newCand);
                        }
                    } catch { /* skip */ }
                }
            } catch { /* skip mint */ }
        }

        // Run promotion evaluation at end of cycle — promotes any candidate that NOW passes all 3 criteria
        const promoted = evaluateCandidatesForPromotion(state);

        // Housekeeping: trim wallets older than 30 days with no recent outcomes
        const now = Date.now();
        for (const addr of Object.keys(state.wallets)) {
            const w = state.wallets[addr];
            if (w.source !== 'seed') {
                const recent = (w.outcomes || []).filter(o => (now - o.ts) <= KOL_PROMOTION_ACTIVE_WINDOW_MS);
                if (recent.length === 0 && (now - (w.addedAt || 0)) > KOL_CANDIDATE_PRUNE_AGE_MS) {
                    delete state.wallets[addr];
                }
            }
        }

        await saveKolState(env, state);
        console.log(`[KOL] Discovery cycle complete; promoted ${promoted}; registry size: ${Object.keys(state.wallets).length}; candidates: ${state.candidates.length}`);
    } catch (e) {
        console.warn('[KOL] discoverHighPerformers failed:', e?.message);
    }
}

// recordOutcome: called in future phases when we have realized PnL for a tracked wallet/mint pair.
// Updates BOTH promoted wallets and staged candidates (so promotion can use real returnPct).
async function recordOutcome(env, walletAddr, mint, returnPct) {
    if (!env.MARKET_PULSE_KV) return;
    const state = await loadKolState(env);
    if (state.wallets[walletAddr]) {
        state.wallets[walletAddr].outcomes.push({ ts: Date.now(), mint, returnPct });
    } else {
        // Update candidate if present
        const cand = (state.candidates || []).find(c => c.address === walletAddr);
        if (cand) {
            cand.outcomes.push({ ts: Date.now(), mint, returnPct });
        } else {
            state.candidates.push({
                address: walletAddr,
                firstSeenAt: Date.now(),
                outcomes: [{ ts: Date.now(), mint, returnPct }],
            });
        }
    }
    await saveKolState(env, state);
}

const WHALE_MIN_USD = 1_000;        // minimum USD value to qualify as whale move
const WHALE_USD_CRITICAL = 25_000;
const WHALE_USD_SIGNIFICANT = 5_000;

const WHALE_BLUECHIP_MINTS = {
    // Tier 1
    'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263': 'BONK',
    'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm': 'WIF',
    '6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN': 'TRUMP',
    '2zMMhcVQEXDtdE6vsFS7S7D5oUodfJHE8vd1gnBouauv': 'PENGU',
    '9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump': 'FARTCOIN',
    // Tier 2
    '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr': 'POPCAT',
    'CzLSujWBLFsSjncfkh59rUFqvafWcY5tzedWJSuypump': 'GOAT',
    '2qEHjDLDLbuBgRYvsxhc5D6uDWAivNFZGan56P1tpump': 'PNUT',
    'MEW1gQWJ3nEXg2qgERiKu7FAFj79PHvQVREQUzScPP5': 'MEW',
    'ukHH6c7mMyiWCf1b9pnWe25TSpkDDt3H5pQZgZ74J82': 'BOME',
    'FUAfBo2jgks6gB4Z4LfZkqSZgzNucisEHqnNebaRxM1P': 'MELANIA',
    'ED5nyyWEzpPPiWimP8vYm7sD7TD3LAt3Q3gRTWHzPJBY': 'MOODENG',
    'HeLp6NuQkmYB4pYWo2zYs22mESHXPQYzXbB8n4V98jwC': 'ai16z',
    'GJAFwWjJ3vnTsrQVabjBVK2TYB1YtRCQXRDfDgUnpump': 'ACT',
    // Tier 3
    'Df6yfrKC8kZE3KNkrHERKzAetSxbrWeniQfyJY4Jpump': 'CHILLGUY',
    '5z3EqYQo9HiCEs3R84RCDMu2n7anpDMxRhdK8PSWmrRC': 'PONKE',
    'WENWENvqqNya429ubCdR81ZmD69brwQaaBYY6p3LCpk': 'WEN',
    '3S8qX1MsMqRbiwKg2cQyx7nis1oHMgaCuc9c4VfvVdPN': 'MOTHER',
    'HhJpBhRRn4g56VsyLuT8DL5Bv31HkXqsrahTTUCZeZg4': 'MYRO',
    '63LfDmNb3MQ8mw9MtZ2To9bEA2M71kZUUGq5tiJxcqj9': 'GIGA',
    // DeFi/Infra
    'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN': 'JUP',
    '4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R': 'RAY',
};
const WHALE_WALLET_CACHE_TTL = 6 * 60 * 60; // 6 hours

async function buildWhaleAlerts(env, router) {
    if (!router || router.providers.length === 0) return [];
    const kv = env.MARKET_PULSE_KV;
    const whaleCfg = await loadPipelineConfig(env, 'whaleAlerts');

    // Read cached SOL price (populated by snapshot step before whale alerts)
    let solPrice = 130; // ultimate fallback
    if (kv) {
        try {
            const solCached = await kv.get('sol_price_cache', 'json');
            if (solCached?.price) solPrice = solCached.price;
        } catch {}
    }

    // Step 1: Discover whale wallets from blue-chip top holders (cached)
    const cacheTtl = whaleCfg.walletCacheTtl ?? WHALE_WALLET_CACHE_TTL;
    let whaleWallets = []; // [{wallet, source: 'BONK', ...}]
    let fromCache = false;

    if (kv) {
        try {
            const cached = await kv.get('whale_wallets_cache', 'json');
            if (cached && cached.wallets && (Date.now() - cached.cachedAt) < cacheTtl * 1000) {
                whaleWallets = cached.wallets;
                fromCache = true;
                console.log(`[Whale] Using cached whale wallets: ${whaleWallets.length} wallets`);
            }
        } catch { /* cache miss */ }
    }

    if (!fromCache) {
        // Pick 8 random blue-chips to check this cycle (rotate to spread load)
        const allMints = Object.keys(WHALE_BLUECHIP_MINTS);
        const shuffled = allMints.sort(() => Math.random() - 0.5);
        const sampleMints = shuffled.slice(0, whaleCfg.sampleSize || 8);
        console.log(`[Whale] Sampling ${sampleMints.length} blue-chips for top holders: ${sampleMints.map(m => WHALE_BLUECHIP_MINTS[m]).join(', ')}`);

        // Known program/exchange addresses to exclude (these are not individual traders)
        const EXCLUDED_WALLETS = new Set([
            '11111111111111111111111111111111',               // System Program
            'TokenkegQEcLwMHV1kN8MWyQNMAh2FmxC7YSFfM1jsaR', // Token Program
            'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',  // Associated Token Program
            '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1',  // Raydium Authority
            '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8',  // Raydium AMM
            'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc',   // Orca Whirlpool
        ]);

        const walletSet = new Set();
        for (const mint of sampleMints) {
            try {
                const { data } = await router.call('getTokenLargestAccounts', [mint]);
                const accounts = data?.result?.value || [];
                // Skip top holders (usually exchange/protocol wallets), take next positions
                const tokenAddresses = accounts.slice(whaleCfg.holderSliceStart ?? 2, whaleCfg.holderSliceEnd ?? 8).map(a => a.address).filter(Boolean);
                if (tokenAddresses.length === 0) continue;

                const { data: ownerBatch } = await router.batchCall(
                    tokenAddresses.map(ta => ({ method: 'getAccountInfo', params: [ta, { encoding: 'jsonParsed' }] }))
                );
                const owners = (Array.isArray(ownerBatch) ? ownerBatch : [])
                    .map(r => r?.result?.value?.data?.parsed?.info?.owner)
                    .filter(Boolean);

                for (const owner of owners) {
                    // Filter out known programs, exchanges, and short addresses (likely system accounts)
                    if (EXCLUDED_WALLETS.has(owner)) continue;
                    if (owner.length < 32) continue;
                    if (!walletSet.has(owner)) {
                        walletSet.add(owner);
                        whaleWallets.push({ wallet: owner, source: WHALE_BLUECHIP_MINTS[mint] });
                    }
                }
            } catch (e) {
                console.warn(`[Whale] Failed to get holders for ${WHALE_BLUECHIP_MINTS[mint]}:`, e?.message);
            }
        }

        console.log(`[Whale] Discovered ${whaleWallets.length} unique whale wallets`);

        // Cache the wallet list
        if (kv && whaleWallets.length > 0) {
            kv.put('whale_wallets_cache', JSON.stringify({ wallets: whaleWallets, cachedAt: Date.now() }), { expirationTtl: cacheTtl }).catch(() => {});
        }
    }

    if (whaleWallets.length === 0) return [];

    // Step 2: Scan whale wallet activity — look for recent swaps
    const alerts = [];
    const timeWindow = whaleCfg.timeWindowMs ?? 7200000;
    const twoHoursAgo = Math.floor((Date.now() - timeWindow) / 1000);
    const seenTxs = new Set();

    // COST-08: Reduced from 30→15 wallets, 10→5 sigs per wallet to cut getSignaturesForAddress + getTransaction calls
    const walletsToScan = whaleWallets.slice(0, whaleCfg.walletsToScan || 15);
    await throttledMap(walletsToScan, async ({ wallet, source }) => {
        const { data: sigData } = await router.call('getSignaturesForAddress', [wallet, { limit: whaleCfg.txLimit || 5 }], { timeout: 6000 });
        const sigs = Array.isArray(sigData?.result) ? sigData.result : [];

        for (const sigInfo of sigs) {
            if (sigInfo.err) continue;
            if (sigInfo.blockTime && sigInfo.blockTime < twoHoursAgo) continue; // only recent
            if (seenTxs.has(sigInfo.signature)) continue;
            seenTxs.add(sigInfo.signature);

            try {
                const { data: txData } = await router.call('getTransaction', [sigInfo.signature, { maxSupportedTransactionVersion: 0 }], { timeout: 6000 });
                const tx = txData?.result;
                if (!tx || !tx.meta || tx.meta.err) continue;

                // Find token balance changes for this wallet
                const preTokenMap = new Map();
                const postTokenMap = new Map();
                for (const tb of (tx.meta.preTokenBalances || [])) {
                    if (tb.owner === wallet && tb.mint) {
                        preTokenMap.set(tb.mint, parseFloat(tb.uiTokenAmount?.uiAmountString || '0'));
                    }
                }
                for (const tb of (tx.meta.postTokenBalances || [])) {
                    if (tb.owner === wallet && tb.mint) {
                        postTokenMap.set(tb.mint, parseFloat(tb.uiTokenAmount?.uiAmountString || '0'));
                    }
                }

                // Find the largest token change (the swap)
                const WRAPPED_SOL = 'So11111111111111111111111111111111111111112';
                const allMintKeys = new Set([...preTokenMap.keys(), ...postTokenMap.keys()]);
                let bestMint = null;
                let bestDelta = 0;
                let bestSide = 'BUY';

                for (const tokenMint of allMintKeys) {
                    if (tokenMint === WRAPPED_SOL) continue;
                    const pre = preTokenMap.get(tokenMint) || 0;
                    const post = postTokenMap.get(tokenMint) || 0;
                    const delta = post - pre;
                    if (Math.abs(delta) > Math.abs(bestDelta)) {
                        bestDelta = delta;
                        bestMint = tokenMint;
                        bestSide = delta > 0 ? 'BUY' : 'SELL';
                    }
                }

                if (!bestMint || Math.abs(bestDelta) < 0.000001) continue;

                // Skip non-Solana wrapped tokens (WETH, CBBTC, etc.)
                const knownNonSolana = new Set([
                    '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs', // WETH
                    'cbBTCi2cNqFPcADEFQFmHBEjwKDBiUrh3BmmGGRjdwt',  // CBBTC
                    '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh', // WBTC
                ]);
                if (knownNonSolana.has(bestMint)) continue;

                // Check SOL balance change for USD estimation
                const accountKeys = tx.transaction?.message?.accountKeys || [];
                const walletIdx = accountKeys.findIndex(k => (typeof k === 'string' ? k : k?.pubkey) === wallet);
                const preBalances = tx.meta.preBalances || [];
                const postBalances = tx.meta.postBalances || [];
                const solDelta = walletIdx >= 0 ? Math.abs((postBalances[walletIdx] - preBalances[walletIdx]) / 1e9) : 0;
                // solPrice read from KV cache at function top (fallback 130)
                let estimatedUsd = solDelta * solPrice;

                // Cap USD estimate at $10M — anything higher is likely a program/LP operation, not a trade
                if (estimatedUsd > 10_000_000) continue;

                // Skip if it's just a fee or trivial amount
                if (estimatedUsd < 50 && solDelta < 0.5) continue;

                const significanceFlag = estimatedUsd >= WHALE_USD_CRITICAL ? 'critical'
                    : estimatedUsd >= WHALE_USD_SIGNIFICANT ? 'significant' : 'normal';

                alerts.push({
                    id: `w-${sigInfo.signature.slice(0, 16)}`,
                    ts: (sigInfo.blockTime || Math.floor(Date.now() / 1000)) * 1000,
                    symbol: WHALE_BLUECHIP_MINTS[bestMint] || '',
                    mint: bestMint,
                    side: bestSide,
                    amountSol: parseFloat(solDelta.toFixed(4)),
                    sizeUsd: parseFloat(estimatedUsd.toFixed(0)),
                    significanceFlag,
                    followThroughScore: 0,
                    walletAddress: `${wallet.slice(0, 4)}...${wallet.slice(-4)}`,
                    walletFull: wallet,
                    isSmartMoney: true,
                    knownHoldings: [{ symbol: source, mint: '', valueUsd: 0 }],
                    portfolioValueUsd: 0,
                });
            } catch { /* skip individual tx */ }
        }
    }, 5);

    // Step 3: Enrich alerts with token symbols/prices via Router
    const uniqueAlertMints = [...new Set(alerts.filter(a => a.symbol === '').map(a => a.mint))];
    if (uniqueAlertMints.length > 0 && router) {
        try {
            const enriched = await router.enrich(uniqueAlertMints);
            for (const alert of alerts) {
                if (alert.symbol === '' && enriched[alert.mint]) {
                    alert.symbol = (enriched[alert.mint].baseToken?.symbol || '').toUpperCase();
                    const priceUsd = parseFloat(enriched[alert.mint].priceUsd || 0);
                    if (priceUsd > 0 && alert.sizeUsd === 0) {
                        alert.sizeUsd = Math.round(Math.abs(bestDelta) * priceUsd);
                    }
                }
            }
        } catch (e) {
            console.warn('[Whale] Enrichment failed:', e?.message);
        }
    }

    console.log(`[Whale] ${alerts.length} whale alerts from ${walletsToScan.length} wallets`);

    // Sort by USD size desc, deduplicate by tx signature
    const seen = new Set();
    return alerts
        .filter(a => { if (seen.has(a.id)) return false; seen.add(a.id); return true; })
        .sort((a, b) => b.sizeUsd - a.sizeUsd)
        .slice(0, whaleCfg.outputCap ?? 25);
}

const STABLECOINS = new Set([
    'USDT', 'USDC', 'DAI', 'BUSD', 'UST', 'FRAX', 'TUSD', 'PAX', 'GUSD', 'EURT', 'USDP',
    // Common Solana stablecoins/wraps
    'USDCe', 'wUSDC', 'wUSDT', 'UXD Protocol', 'UXD', 'mSOL', // mSOL is not a stablecoin but often excluded from trending
]);

// ---------------------------------------------------------------------------
// Top Movers Discovery — DexPaprika (primary) + DexScreener (enrich) + Birdeye (fallback)
// ---------------------------------------------------------------------------

const DEXPAPRIKA_DISCOVERY_DEFAULT_URL = 'https://api.dexpaprika.com/networks/solana/pools';
const DEXPAPRIKA_TOKEN_DETAILS_BASE_URL = 'https://api.dexpaprika.com/networks/solana/tokens';
const BIRDEYE_DISCOVERY_URL = 'https://public-api.birdeye.so/defi/tokenlist';

const DEFAULT_TOP_MOVERS_SOURCE_PRIORITY = ['dexpaprika', 'dexscreener', 'birdeye'];

async function fetchDexPaprikaDiscoveryCandidates(env) {
    const baseUrl = env.DEXPAPRIKA_DISCOVERY_URL || DEXPAPRIKA_DISCOVERY_DEFAULT_URL;
    try {
        const allPools = [];
        for (const page of [1, 2]) {
            try {
                const url = `${baseUrl}?limit=100&page=${page}&sort_by=volume_24h&sort_dir=desc`;
                const res = await fetchWithRetry(url, {
                    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; zero-context-api/1.0)', Accept: 'application/json' },
                }, 8000);
                console.log(`[DexPaprika] page ${page} status: ${res.status}`);
                if (!res.ok) continue;
                const data = await res.json();
                if (Array.isArray(data?.pools)) {
                    allPools.push(...data.pools);
                    console.log(`[DexPaprika] page ${page} got ${data.pools.length} pools`);
                }
            } catch (pageErr) {
                console.warn(`[DexPaprika] page ${page} error:`, pageErr?.message);
            }
        }

        if (allPools.length === 0) {
            console.warn('[DexPaprika] no pools returned from any page');
            return [];
        }

        const SOL_MINT = 'So11111111111111111111111111111111111111112';
        const candidates = [];

        for (const pool of allPools) {
            const tokens = Array.isArray(pool.tokens) ? pool.tokens : [];
            if (tokens.length < 2) continue;

            const baseToken = tokens.find(t => {
                const sym = (t.symbol || '').toUpperCase();
                return t.id !== SOL_MINT && !STABLECOINS.has(sym) && sym.length > 0 && sym.length <= 12;
            });
            if (!baseToken) continue;

            const symbol = (baseToken.symbol || '').toUpperCase();
            const mint = baseToken.id || '';
            if (!mint) continue;

            const priceChange1h = pool.last_price_change_usd_1h;
            if (priceChange1h === null || priceChange1h === undefined) continue;

            const volume24h = parseFloat(pool.volume_usd || 0);
            if (volume24h < 50000) continue;

            candidates.push({
                symbol,
                mint,
                priceChange1h: parseFloat(priceChange1h),
                volume1h: volume24h / 24,
                priceUsd: parseFloat(pool.price_usd || 0),
                dex: pool.dex_name || 'unknown',
            });
        }

        console.log(`[DexPaprika] parsed ${candidates.length} valid candidates from ${allPools.length} pools`);

        const seen = new Map();
        for (const c of candidates) {
            if (!seen.has(c.mint) || seen.get(c.mint).volume1h < c.volume1h) {
                seen.set(c.mint, c);
            }
        }

        return Array.from(seen.values()).sort((a, b) => b.priceChange1h - a.priceChange1h).slice(0, 20);
    } catch (e) {
        console.error('[DexPaprika] discovery error:', e?.message || e);
        return [];
    }
}

async function fetchBirdeyeDiscoveryCandidates(env, ctx) {
    if (!env.BIRDEYE_API_KEY) {
        console.warn('[Birdeye] BIRDEYE_API_KEY not configured, skipping fallback.');
        return [];
    }
    const cb = new CircuitBreakerManager(env);
    await cb.loadAll();
    if (await cb.isOpen('birdeye')) { console.warn('[Birdeye] CB open — skipping fetchBirdeyeDiscoveryCandidates'); return []; }
    const baseUrl = env.BIRDEYE_DISCOVERY_URL || BIRDEYE_DISCOVERY_URL;
    try {
        const res = await fetchWithRetry(
            `${baseUrl}?sort_by=v24hUSD&sort_type=desc&offset=0&limit=50`,
            { headers: { 'X-API-KEY': env.BIRDEYE_API_KEY, 'x-chain': 'solana' } },
            8000
        );
        if (!res.ok) { console.warn('[Birdeye] fetch failed:', res.status); return []; }
        await cb.recordBirdeyeCalls(1, ctx);
        const data = await res.json();
        const tokens = Array.isArray(data?.data?.tokens) ? data.data.tokens : [];
        return tokens
            .filter(t => !STABLECOINS.has((t.symbol || '').toUpperCase()) && parseFloat(t.v1hUSD || 0) >= 5000)
            .map(t => ({
                symbol: (t.symbol || '').toUpperCase(),
                mint: t.address || '',
                priceChange1h: parseFloat(t.priceChange1hPercent || 0),
                volume1h: parseFloat(t.v1hUSD || 0),
                priceUsd: parseFloat(t.price || 0),
                dex: 'birdeye',
            }))
            .slice(0, 20);
    } catch (e) {
        console.error('[Birdeye] discovery error:', e?.message || e);
        return [];
    }
}

async function fetchDexScreenerDiscoveryCandidates() {
    try {
        const res = await fetchWithRetry(
            'https://api.dexscreener.com/token-profiles/latest/v1',
            { headers: { Accept: 'application/json' } },
            7000
        );
        if (!res.ok) { console.warn('[DexScreener/discovery] fetch failed:', res.status); return []; }
        const items = await res.json();
        if (!Array.isArray(items)) return [];

        const candidates = [];
        for (const item of items) {
            if (item.chainId !== 'solana' || !item.tokenAddress) continue;
            const symbol = (item.header || item.description || '').split(/\s/)[0].toUpperCase();
            if (!symbol || STABLECOINS.has(symbol)) continue;
            candidates.push({
                symbol,
                mint: item.tokenAddress,
                priceChange1h: 0,
                volume1h: 0,
                priceUsd: 0,
                dex: 'dexscreener',
            });
        }
        console.log(`[DexScreener/discovery] ${candidates.length} Solana candidates from profiles`);

        const seen = new Map();
        for (const c of candidates) {
            if (!seen.has(c.mint)) seen.set(c.mint, c);
        }
        return Array.from(seen.values()).slice(0, 20);
    } catch (e) {
        console.error('[DexScreener/discovery] error:', e?.message);
        return [];
    }
}

async function fetchTopMovers(env, router) {
    if (env.MARKET_PULSE_KV) {
        try {
            const cached = await env.MARKET_PULSE_KV.get('top_movers_cache', 'json');
            if (cached && cached.movers && (Date.now() - cached.cachedAt) < 35 * 60 * 1000) {
                console.log('[TopMovers] KV cache hit');
                return cached.movers;
            }
        } catch (e) { console.warn('[TopMovers] KV read error:', e?.message); }
    }

    // Use router for discovery — automatically fails over across providers
    const candidates = router
        ? await router.discover('topMovers', { limit: 20 })
        : await fetchDexPaprikaDiscoveryCandidates(env);
    console.log(`[TopMovers] Router returned ${candidates.length} candidates`);

    const top8 = candidates
        .sort((a, b) => b.priceChange1h - a.priceChange1h)
        .slice(0, 8);

    if (env.MARKET_PULSE_KV && top8.length > 0) {
        try {
            await env.MARKET_PULSE_KV.put('top_movers_cache', JSON.stringify({ movers: top8, cachedAt: Date.now() }), { expirationTtl: 7200 });
        } catch (e) { console.warn('[TopMovers] KV write error:', e?.message); }
    } else if (env.MARKET_PULSE_KV && top8.length === 0) {
        // Extend existing cache TTL so stale data survives until next successful refresh
        try {
            const existing = await env.MARKET_PULSE_KV.get('top_movers_cache', 'text');
            if (existing) {
                await env.MARKET_PULSE_KV.put('top_movers_cache', existing, { expirationTtl: 7200 });
                console.log('[TopMovers] Extended stale cache TTL (no fresh data)');
                return JSON.parse(existing).movers || [];
            }
        } catch { /* best effort */ }
    }

    return top8;
}

// ---------------------------------------------------------------------------
// Route: /promo/redeem
// ---------------------------------------------------------------------------

/**
 * Handle POST /promo/redeem — Redeem a promo code for Elite trial
 * @param {Request} request
 * @param {object} env
 * @returns {Promise<Response>}
 */
async function handlePromoRedeem(request, env) {
    // Rate limit by IP to prevent promo code brute-forcing
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (await isRateLimited(ip, env)) {
        return json({ ok: false, error: 'rate_limited' }, 429);
    }

    // Parse body
    let body;
    try {
        body = await request.json();
    } catch (_) {
        return json({ ok: false, error: 'invalid_json' }, 400);
    }

    const { code, instanceId } = body;
    if (!code || !instanceId) {
        return json({ ok: false, error: 'missing_params' }, 400);
    }

    // Validate instanceId length (KV keys limited to 512 bytes)
    if (typeof instanceId !== 'string' || instanceId.length > 128) {
        return json({ ok: false, error: 'invalid_instance_id' }, 400);
    }

    const normalizedCode = String(code).toUpperCase().trim();
    // Only allow alphanumeric promo codes
    if (normalizedCode.length < 3 || normalizedCode.length > 32 || !/^[A-Z0-9_]+$/.test(normalizedCode)) {
        return json({ ok: false, error: 'invalid_code' }, 400);
    }

    // Check if instance already used a promo
    if (env.TRIAL_STATE) {
        try {
            const existingTrial = await env.TRIAL_STATE.get(`trial:${instanceId}`, { type: 'json' });
            if (existingTrial) {
                return json({ ok: false, error: 'already_used' }, 400);
            }
        } catch (_) { /* KV error, continue */ }
    }

    // Validate promo code
    if (!env.PROMO_CODES) {
        return json({ ok: false, error: 'server_misconfigured' }, 500);
    }

    let promo;
    try {
        promo = await env.PROMO_CODES.get(`promo:${normalizedCode}`, { type: 'json' });
    } catch (_) {
        return json({ ok: false, error: 'service_error' }, 500);
    }

    if (!promo || !promo.active) {
        return json({ ok: false, error: 'invalid_code' }, 400);
    }

    // Check expiration
    if (promo.expiresAt && new Date(promo.expiresAt) < new Date()) {
        return json({ ok: false, error: 'code_expired' }, 400);
    }

    // Check redemption limit
    if (promo.maxRedemptions && (promo.currentRedemptions || 0) >= promo.maxRedemptions) {
        return json({ ok: false, error: 'code_exhausted' }, 400);
    }

    // -----------------------------------------------------------------------
    // AUTOTRIAL reinstall-farming guard (auto-trial scope ONLY)
    // -----------------------------------------------------------------------
    // WHY: Uninstalling the extension wipes chrome.storage.local, so a reinstall
    // mints a brand-new instanceId. The extension then auto-redeems the reserved
    // `AUTOTRIAL_WELCOME` code, which only deduped on `trial:${instanceId}` — a
    // fresh instanceId always passes, granting unlimited 7-day trials per device.
    // We add a device fingerprint (salted IP hash + salted UA hash) ledger that
    // blocks a repeat AUTOTRIAL grant from the same device within the tunable
    // window below.
    //
    // SCOPE: This guard runs ONLY for AUTOTRIAL_WELCOME. Manual promo codes are
    // 100% unaffected — they keep their own maxRedemptions / per-instance logic.
    //
    // FAIL-OPEN: Every KV read/write here is wrapped in try/catch. Any error, a
    // missing TRIAL_ATTEMPT_LEDGER binding, or a missing ATTRIBUTION_SALT results
    // in the trial being GRANTED exactly as before. We never throw and never block
    // a legitimate trial on infra failure — at worst we fall back to the
    // pre-existing per-instance dedupe.
    //
    // The fingerprint key is computed ONCE here and reused for the post-create
    // write below (do not recompute it differently in two places).
    // -----------------------------------------------------------------------
    const TRIAL_FINGERPRINT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000; // 30d reinstall-farming block window — tune here
    const isAutoTrial = normalizedCode === 'AUTOTRIAL_WELCOME';
    let trialFingerprintKey = null;
    if (isAutoTrial) {
        if (!env.TRIAL_ATTEMPT_LEDGER || !env.ATTRIBUTION_SALT) {
            console.warn('[Trial] AUTOTRIAL fingerprint guard skipped (fail-open):',
                !env.TRIAL_ATTEMPT_LEDGER ? 'TRIAL_ATTEMPT_LEDGER binding missing' : 'ATTRIBUTION_SALT secret missing');
        } else {
            try {
                const ipHash = await hashIp(ip, env.ATTRIBUTION_SALT);
                const uaHash = await hashUa(request.headers.get('User-Agent') || '', env.ATTRIBUTION_SALT);
                trialFingerprintKey = `trial_attempt:${ipHash}:${uaHash}`;
                console.log(`[Trial] AUTOTRIAL fingerprint computed ip=${ipHash.slice(0, 8)} ua=${uaHash.slice(0, 8)}`);
                const priorAttempt = await env.TRIAL_ATTEMPT_LEDGER.get(trialFingerprintKey, { type: 'json' });
                if (priorAttempt && typeof priorAttempt.grantedAt === 'number'
                    && (Date.now() - priorAttempt.grantedAt) < TRIAL_FINGERPRINT_WINDOW_MS) {
                    console.log(`[Trial] AUTOTRIAL fingerprint HIT — rejected reinstall-farming (key=${trialFingerprintKey.slice(0, 24)}..., age=${Math.round((Date.now() - priorAttempt.grantedAt) / 86400000)}d)`);
                    return json({ ok: false, error: 'trial_fingerprint_limit' }, 400);
                }
                console.log('[Trial] AUTOTRIAL fingerprint MISS — granting + will record');
            } catch (e) {
                // Fail-open: any KV/hash error means we grant the trial as before.
                console.warn('[Trial] AUTOTRIAL fingerprint guard error (fail-open, granting):', e?.message);
                trialFingerprintKey = null;
            }
        }
    }

    // Create trial record — 7 days default, 30 days for users who arrived
    // via a /r/<code> referral link (Phase 48). For AUTOTRIAL_WELCOME this
    // gives referred users the extended trial even if the AttributionBeacon
    // fires after auto-redeem on welcome.
    const now = Date.now();
    const STANDARD_TRIAL_MS = 7 * 24 * 60 * 60 * 1000;
    const REFERRAL_TRIAL_DURATION_MS = 30 * 24 * 60 * 60 * 1000;
    let trialDurationMs = STANDARD_TRIAL_MS;
    let extendedViaReferral = false;
    try {
        const attribution = await env.INSTALL_ATTRIBUTION.get(
            `install:${instanceId}`, { type: 'json' }
        );
        if (attribution && attribution.matched) {
            trialDurationMs = REFERRAL_TRIAL_DURATION_MS;
            extendedViaReferral = true;
        }
    } catch (_) { /* fall back to standard */ }

    const trialRecord = {
        code: normalizedCode,
        activatedAt: now,
        expiresAt: now + trialDurationMs,
        expired: false,
    };
    if (extendedViaReferral) {
        trialRecord.extendedViaReferral = true;
        trialRecord.extendedAt = now;
    }

    try {
        await env.TRIAL_STATE.put(`trial:${instanceId}`, JSON.stringify(trialRecord));
    } catch (e) {
        console.error('[Trial] Failed to create trial record:', e?.message);
        return json({ ok: false, error: 'service_error' }, 500);
    }

    // Record the AUTOTRIAL device fingerprint AFTER the trial is successfully
    // created, reusing the key computed in the pre-check above. Fail-open: a
    // write error never fails the request (the user already has their trial).
    // trialFingerprintKey is null for manual codes and when the guard was
    // skipped/errored, so this block is a no-op outside the auto-trial path.
    if (trialFingerprintKey) {
        try {
            await env.TRIAL_ATTEMPT_LEDGER.put(
                trialFingerprintKey,
                JSON.stringify({ grantedAt: now, instanceId }),
                { expirationTtl: Math.floor(TRIAL_FINGERPRINT_WINDOW_MS / 1000) }
            );
            console.log(`[Trial] AUTOTRIAL fingerprint recorded (key=${trialFingerprintKey.slice(0, 24)}..., ttl=${Math.floor(TRIAL_FINGERPRINT_WINDOW_MS / 1000)}s)`);
        } catch (e) {
            console.warn('[Trial] AUTOTRIAL fingerprint record failed (fail-open):', e?.message);
        }
    }

    // Telemetry: a 30-day referral trial was granted directly at redeem time
    // (AUTOTRIAL_WELCOME with a matched referrer). Mirrors the /attribution/match
    // extension path so both converge as `trial_extended` in analytics.
    if (extendedViaReferral && env.POSTHOG_API_KEY) {
        forwardToPostHog(env.POSTHOG_API_KEY, 'trial_extended', instanceId, {
            instance_id: instanceId,
            days_limit: 30,
            extended_via_referral: true,
            source: 'promo_redeem',
        }).catch(e => console.error('[Trial] PostHog trial_extended failed:', e?.message));
    }

    // Increment promo redemption count (best effort)
    try {
        promo.currentRedemptions = (promo.currentRedemptions || 0) + 1;
        await env.PROMO_CODES.put(`promo:${normalizedCode}`, JSON.stringify(promo));
    } catch (_) { /* non-critical */ }

    // If this is a referral code, also credit the referrer with 7 days
    if (promo.type === 'referral' && promo.referrerId && env.TRIAL_STATE && env.QUEST_STATE) {
        try {
            const referrerId = promo.referrerId;
            // Extend referrer's trial
            let referrerTrial = await env.TRIAL_STATE.get(`trial:${referrerId}`, { type: 'json' }).catch(() => null);
            const now = Date.now();
            const REFERRAL_REWARD_MS = 7 * 24 * 60 * 60 * 1000;

            if (referrerTrial) {
                const base = Math.max(referrerTrial.expiresAt || now, now);
                referrerTrial.expiresAt = base + REFERRAL_REWARD_MS;
                referrerTrial.expired = false;
                referrerTrial.expiredAt = null;
            } else {
                referrerTrial = {
                    code: `REFERRAL_${normalizedCode}`,
                    activatedAt: now,
                    expiresAt: now + REFERRAL_REWARD_MS,
                    expired: false,
                    source: 'referral',
                };
            }
            await env.TRIAL_STATE.put(`trial:${referrerId}`, JSON.stringify(referrerTrial));

            // Mark invite-friend quest as complete for referrer
            let referrerProgress = await env.QUEST_STATE.get(`quests:${referrerId}`, { type: 'json' }).catch(() => null);
            if (!referrerProgress) referrerProgress = { completed: [], totalDaysEarned: 0, referralCode: null };
            if (!referrerProgress.completed.includes('invite-friend')) {
                referrerProgress.completed.push('invite-friend');
                referrerProgress.totalDaysEarned += 7;
                await env.QUEST_STATE.put(`quests:${referrerId}`, JSON.stringify(referrerProgress));
            }

            console.log(`[Referral] Referrer ${referrerId.slice(0, 12)}... credited +7d for code ${normalizedCode}`);

            if (env.DISCORD_WEBHOOK_URL) {
                fetch(env.DISCORD_WEBHOOK_URL, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        content: `🤝 **Referral redeemed** | code: ${normalizedCode} | referrer: ${referrerId.slice(0, 12)}... +7d | referee: ${instanceId.slice(0, 12)}... +7d`,
                    }),
                }).catch(() => {});
            }
        } catch (e) {
            console.error('[Referral] Failed to credit referrer:', e?.message);
        }
    }

    const daysRemaining = Math.ceil(trialDurationMs / 86400000);
    console.log(`[Trial] Promo ${normalizedCode} redeemed by ${instanceId.slice(0, 12)}... expires in ${daysRemaining} days${extendedViaReferral ? ' (referral-extended)' : ''}`);

    return json({
        ok: true,
        tier: 'elite',
        trial: {
            active: true,
            daysRemaining,
            daysLimit: daysRemaining,
            expiresAt: trialRecord.expiresAt,
            expired: false,
        },
    });
}

// ---------------------------------------------------------------------------
// Route: /card/create + /card/:id (Shareable Trade Cards)
// ---------------------------------------------------------------------------

/**
 * Handle POST /card/create — Store trade card data for shareable links
 * @param {Request} request
 * @param {object} env
 * @returns {Promise<Response>}
 */
async function handleCardCreate(request, env) {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (await isRateLimited(ip, env)) {
        return json({ ok: false, error: 'rate_limited' }, 429);
    }

    let body;
    try {
        body = await request.json();
    } catch (_) {
        return json({ ok: false, error: 'invalid_json' }, 400);
    }

    const { stats, mode, instanceId } = body;
    if (!stats || typeof stats !== 'object') {
        return json({ ok: false, error: 'missing_stats' }, 400);
    }

    if (!env.CARDS) {
        return json({ ok: false, error: 'server_misconfigured' }, 500);
    }

    // Generate a short, URL-safe card ID
    const cardId = generateShortId(8);

    // Sanitize and store only the fields we need
    const card = {
        id: cardId,
        pnlSol: parseFloat(stats.pnlSol) || 0,
        winRate: Math.min(100, Math.max(0, parseFloat(stats.winRate) || 0)),
        wins: parseInt(stats.wins) || 0,
        losses: parseInt(stats.losses) || 0,
        streak: String(stats.streak || '0').slice(0, 10),
        disciplineScore: Math.min(100, Math.max(0, parseInt(stats.disciplineScore) || 100)),
        totalTrades: parseInt(stats.totalTrades) || 0,
        mode: ['paper', 'shadow', 'analysis'].includes(mode) ? mode : 'paper',
        createdAt: Date.now(),
    };

    try {
        // 30-day TTL
        await env.CARDS.put(`card:${cardId}`, JSON.stringify(card), {
            expirationTtl: 30 * 24 * 60 * 60,
        });
    } catch (e) {
        console.error('[Card] Failed to store card:', e?.message);
        return json({ ok: false, error: 'service_error' }, 500);
    }

    const cardUrl = `https://get-zero.xyz/card/${cardId}`;
    console.log(`[Card] Created ${cardId} | P&L: ${card.pnlSol} SOL | ${cardUrl}`);

    return json({ ok: true, cardId, url: cardUrl });
}

/**
 * Handle GET /card/:id — Retrieve trade card data
 * @param {string} cardId
 * @param {object} env
 * @returns {Promise<Response>}
 */
async function handleCardGet(cardId, env) {
    if (!env.CARDS) {
        return json({ ok: false, error: 'server_misconfigured' }, 500);
    }

    if (!cardId || cardId.length > 16) {
        return json({ ok: false, error: 'invalid_id' }, 400);
    }

    const card = await env.CARDS.get(`card:${cardId}`, { type: 'json' }).catch(() => null);
    if (!card) {
        return json({ ok: false, error: 'not_found' }, 404);
    }

    return json({ ok: true, card }, 200, {
        'Cache-Control': 'public, max-age=3600',
    });
}

// ---------------------------------------------------------------------------
// Route: /quests/* (Quest System)
// ---------------------------------------------------------------------------

/** Quest definitions — served via GET /quests/config so they can be updated without extension releases */
const QUEST_DEFINITIONS = [
    { id: 'first-trade',   label: 'Complete your first paper trade',     rewardDays: 1, autoDetect: true  },
    { id: 'five-trades',   label: 'Complete 5 paper trades',             rewardDays: 2, autoDetect: true  },
    { id: 'ten-sessions',  label: 'Complete 10 trading sessions',        rewardDays: 3, autoDetect: true  },
    { id: 'give-email',    label: 'Provide your email',                  rewardDays: 1, autoDetect: true  },
    { id: 'join-discord',  label: 'Join the ZERO Discord',              rewardDays: 1, autoDetect: false },
    { id: 'share-trade',   label: 'Share a trade card to X',            rewardDays: 3, autoDetect: false },
    { id: 'invite-friend', label: 'Invite a friend (both get 7 days)',  rewardDays: 7, autoDetect: false },
    { id: 'chrome-review', label: 'Leave a Chrome Web Store review',    rewardDays: 3, autoDetect: false },
];

/**
 * GET /quests/config — Return quest definitions
 */
function handleQuestsConfig() {
    return json({
        ok: true,
        quests: QUEST_DEFINITIONS.map(q => ({
            id: q.id,
            label: q.label,
            rewardDays: q.rewardDays,
            autoDetect: q.autoDetect,
        })),
    }, 200, { 'Cache-Control': 'public, max-age=300' });
}

/**
 * POST /quests/complete — Mark a quest as completed and extend trial
 * @param {Request} request
 * @param {object} env
 */
async function handleQuestComplete(request, env) {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (await isRateLimited(ip, env)) {
        return json({ ok: false, error: 'rate_limited' }, 429);
    }

    let body;
    try { body = await request.json(); } catch (_) {
        return json({ ok: false, error: 'invalid_json' }, 400);
    }

    const { instanceId, questId, proof } = body;
    if (!instanceId || typeof instanceId !== 'string' || instanceId.length > 128) {
        return json({ ok: false, error: 'invalid_instance_id' }, 400);
    }
    if (!questId || typeof questId !== 'string') {
        return json({ ok: false, error: 'missing_quest_id' }, 400);
    }

    // Validate quest exists
    const questDef = QUEST_DEFINITIONS.find(q => q.id === questId);
    if (!questDef) {
        return json({ ok: false, error: 'unknown_quest' }, 400);
    }

    if (!env.QUEST_STATE || !env.TRIAL_STATE) {
        return json({ ok: false, error: 'server_misconfigured' }, 500);
    }

    // Load quest progress
    let progress;
    try {
        progress = await env.QUEST_STATE.get(`quests:${instanceId}`, { type: 'json' });
    } catch (_) { /* continue */ }
    if (!progress) {
        progress = { completed: [], totalDaysEarned: 0, referralCode: null };
    }

    // Check if already completed
    if (progress.completed.includes(questId)) {
        return json({ ok: false, error: 'already_completed' }, 400);
    }

    // Validate proof for non-autoDetect quests
    if (!questDef.autoDetect && questId !== 'invite-friend') {
        // For share-trade, join-discord, chrome-review — accept self-reported proof
        // Future: validate tweet URLs, Discord membership via bot, etc.
        if (!proof && questId !== 'join-discord') {
            // join-discord is self-reported (user clicked the link)
        }
    }

    // Mark quest complete
    progress.completed.push(questId);
    progress.totalDaysEarned += questDef.rewardDays;

    try {
        await env.QUEST_STATE.put(`quests:${instanceId}`, JSON.stringify(progress));
    } catch (e) {
        console.error('[Quest] Failed to save progress:', e?.message);
        return json({ ok: false, error: 'service_error' }, 500);
    }

    // Extend or create trial
    const daysToAdd = questDef.rewardDays;
    const msToAdd = daysToAdd * 24 * 60 * 60 * 1000;
    let trialRecord;
    try {
        trialRecord = await env.TRIAL_STATE.get(`trial:${instanceId}`, { type: 'json' });
    } catch (_) { /* continue */ }

    const now = Date.now();
    if (trialRecord) {
        // Extend existing trial
        const currentExpiry = trialRecord.expiresAt || now;
        const base = Math.max(currentExpiry, now); // Don't extend from the past
        trialRecord.expiresAt = base + msToAdd;
        trialRecord.expired = false;
        trialRecord.expiredAt = null;
    } else {
        // Create new trial from quest
        trialRecord = {
            code: `QUEST_${questId}`,
            activatedAt: now,
            expiresAt: now + msToAdd,
            expired: false,
            source: 'quest',
        };
    }

    try {
        await env.TRIAL_STATE.put(`trial:${instanceId}`, JSON.stringify(trialRecord));
    } catch (e) {
        console.error('[Quest] Failed to update trial:', e?.message);
    }

    const daysRemaining = Math.max(0, Math.ceil((trialRecord.expiresAt - now) / (24 * 60 * 60 * 1000)));

    // Discord notification
    if (env.DISCORD_WEBHOOK_URL) {
        fetch(env.DISCORD_WEBHOOK_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                content: `🏆 **Quest completed** | ${questDef.label} | +${daysToAdd}d Elite | instance: ${instanceId.slice(0, 12)}... | total earned: ${progress.totalDaysEarned}d`,
            }),
        }).catch(() => {});
    }

    console.log(`[Quest] ${questId} completed by ${instanceId.slice(0, 12)}... +${daysToAdd}d | total: ${progress.totalDaysEarned}d`);

    return json({
        ok: true,
        quest: questId,
        daysEarned: daysToAdd,
        totalDaysEarned: progress.totalDaysEarned,
        daysRemaining,
        trial: {
            active: true,
            expiresAt: trialRecord.expiresAt,
            daysRemaining,
        },
    });
}

/**
 * GET /quests/progress?instanceId=xxx — Return quest progress
 * @param {Request} request
 * @param {object} env
 */
async function handleQuestsProgress(request, env) {
    const url = new URL(request.url);
    const instanceId = url.searchParams.get('instanceId');
    if (!instanceId || instanceId.length > 128) {
        return json({ ok: false, error: 'missing_instance_id' }, 400);
    }

    if (!env.QUEST_STATE) {
        return json({ ok: false, error: 'server_misconfigured' }, 500);
    }

    let progress;
    try {
        progress = await env.QUEST_STATE.get(`quests:${instanceId}`, { type: 'json' });
    } catch (_) { /* continue */ }

    if (!progress) {
        progress = { completed: [], totalDaysEarned: 0, referralCode: null };
    }

    return json({
        ok: true,
        completed: progress.completed,
        totalDaysEarned: progress.totalDaysEarned,
        referralCode: progress.referralCode,
        quests: QUEST_DEFINITIONS.map(q => ({
            ...q,
            completed: progress.completed.includes(q.id),
        })),
    });
}

// ---------------------------------------------------------------------------
// Route: /referral/* (Referral System — part of Quest Engine)
// ---------------------------------------------------------------------------

/**
 * POST /referral/generate — Create a unique referral code for a user
 * @param {Request} request
 * @param {object} env
 */
async function handleReferralGenerate(request, env) {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (await isRateLimited(ip, env)) {
        return json({ ok: false, error: 'rate_limited' }, 429);
    }

    let body;
    try { body = await request.json(); } catch (_) {
        return json({ ok: false, error: 'invalid_json' }, 400);
    }

    const { instanceId: rawInstanceId, userId } = body;
    const instanceId = rawInstanceId || userId;
    if (!instanceId || typeof instanceId !== 'string' || instanceId.length > 128) {
        return json({ ok: false, error: 'invalid_instance_id' }, 400);
    }

    if (!env.QUEST_STATE || !env.PROMO_CODES) {
        return json({ ok: false, error: 'server_misconfigured' }, 500);
    }

    // Check if user already has a referral code
    let progress;
    try {
        progress = await env.QUEST_STATE.get(`quests:${instanceId}`, { type: 'json' });
    } catch (_) { /* continue */ }
    if (!progress) {
        progress = { completed: [], totalDaysEarned: 0, referralCode: null };
    }

    if (progress.referralCode) {
        return json({
            ok: true,
            code: progress.referralCode,
            shareUrl: `https://get-zero.xyz/ref/${progress.referralCode}`,
            alreadyExists: true,
        });
    }

    // Generate unique referral code: ZERO-XXXXXX
    const code = 'ZERO-' + generateShortId(6);

    // Store in PROMO_CODES with referral metadata
    try {
        await env.PROMO_CODES.put(`promo:${code}`, JSON.stringify({
            active: true,
            type: 'referral',
            referrerId: instanceId,
            maxRedemptions: 50,
            currentRedemptions: 0,
            createdAt: Date.now(),
            // No expiresAt — referral codes don't expire
        }));
    } catch (e) {
        console.error('[Referral] Failed to create promo:', e?.message);
        return json({ ok: false, error: 'service_error' }, 500);
    }

    // Save code to quest progress
    progress.referralCode = code;
    try {
        await env.QUEST_STATE.put(`quests:${instanceId}`, JSON.stringify(progress));
    } catch (_) { /* non-critical */ }

    console.log(`[Referral] Code ${code} created for ${instanceId.slice(0, 12)}...`);

    return json({
        ok: true,
        code,
        shareUrl: `https://get-zero.xyz/ref/${code}`,
    });
}

/**
 * GET /referral/stats?instanceId=xxx — Get referral stats
 */
async function handleReferralStats(request, env) {
    const url = new URL(request.url);
    const instanceId = url.searchParams.get('instanceId') || url.searchParams.get('userId');
    if (!instanceId || instanceId.length > 128) {
        return json({ ok: false, error: 'missing_instance_id' }, 400);
    }

    if (!env.QUEST_STATE || !env.PROMO_CODES) {
        return json({ ok: false, error: 'server_misconfigured' }, 500);
    }

    let progress;
    try {
        progress = await env.QUEST_STATE.get(`quests:${instanceId}`, { type: 'json' });
    } catch (_) { /* continue */ }

    if (!progress?.referralCode) {
        return json({ ok: true, code: null, totalReferrals: 0, daysEarned: 0 });
    }

    // Look up promo to get redemption count
    let promo;
    try {
        promo = await env.PROMO_CODES.get(`promo:${progress.referralCode}`, { type: 'json' });
    } catch (_) { /* continue */ }

    return json({
        ok: true,
        code: progress.referralCode,
        shareUrl: `https://get-zero.xyz/ref/${progress.referralCode}`,
        totalReferrals: promo?.currentRedemptions || 0,
        daysEarned: (promo?.currentRedemptions || 0) * 7,
    });
}

// ---------------------------------------------------------------------------
// Route: /email/subscribe
// ---------------------------------------------------------------------------

/**
 * Handle POST /email/subscribe — Capture an email and send a welcome promo code
 * @param {Request} request
 * @param {object} env
 * @returns {Promise<Response>}
 */
// ---------------------------------------------------------------------------
// Route: /feedback/submit  (Phase B2-worker)
// ---------------------------------------------------------------------------

/**
 * POST /feedback/submit — Anonymous user-feedback ingest.
 *
 * Body shape:
 *   {
 *     id:         string  (required, ≤128)  — client-generated submission id
 *     trigger:    string  (≤100)            — which trigger site fired the prompt
 *                                             (paywall_dismiss | aha_recommend | loss_pitch_no_upgrade | other)
 *     choice:     string  (required, ≤200)  — user-selected option id or label
 *     other_text: string  (≤500)            — free-text "Other:" follow-up
 *     instanceId: string  (required, ≤128)  — anonymous extension instance id
 *     context:    object  (optional)        — small extra context (tier, mode, etc.)
 *   }
 *
 * Rate limit: 10 submissions / hour / instanceId (MARKET_PULSE_KV-backed).
 * Storage:    FEEDBACK_LEDGER KV — key `feedback:{ts}:{instanceId}:{id}`
 * PII:        instanceId + choice + context only. NO email, NO wallet, NO raw IP.
 *             Optionally a salted IP hash (truncated SHA-256) if ATTRIBUTION_SALT set.
 * Forwards:   Discord (DISCORD_FEEDBACK_WEBHOOK) + PostHog (`user_feedback_received`)
 *             — both best-effort, fire-and-forget, never fail the request.
 */
async function handleFeedbackSubmit(request, env) {
    if (!env.FEEDBACK_LEDGER) {
        return json({
            ok: false,
            error: 'FEEDBACK_LEDGER not bound',
            hint: 'Operator: run `npx wrangler kv namespace create FEEDBACK_LEDGER` and paste the returned id into wrangler.toml (replace PLACEHOLDER_FEEDBACK_LEDGER_ID), then redeploy.',
        }, 503);
    }

    let body;
    try {
        body = await request.json();
    } catch (_) {
        return json({ ok: false, error: 'invalid_json' }, 400);
    }

    const id = typeof body?.id === 'string' ? body.id.trim() : '';
    const instanceId = typeof body?.instanceId === 'string' ? body.instanceId.trim() : '';
    const trigger = typeof body?.trigger === 'string' ? body.trigger.trim() : '';
    const choice = typeof body?.choice === 'string' ? body.choice.trim() : '';
    const otherText = typeof body?.other_text === 'string' ? body.other_text.trim() : '';
    const context = (body?.context && typeof body.context === 'object') ? body.context : null;

    if (!id || id.length > 128) {
        return json({ ok: false, error: 'invalid_id' }, 400);
    }
    if (!instanceId || instanceId.length > 128) {
        return json({ ok: false, error: 'invalid_instance_id' }, 400);
    }
    if (!choice || choice.length > 200) {
        return json({ ok: false, error: 'invalid_choice' }, 400);
    }
    if (trigger.length > 100) {
        return json({ ok: false, error: 'invalid_trigger' }, 400);
    }
    if (otherText.length > 500) {
        return json({ ok: false, error: 'other_text_too_long' }, 400);
    }

    // Rate limit: 10 / hour / instanceId via MARKET_PULSE_KV
    if (env.MARKET_PULSE_KV) {
        const hourBucket = Math.floor(Date.now() / 3600000);
        const rateKey = `feedback-rate:${instanceId}:${hourBucket}`;
        try {
            const current = await env.MARKET_PULSE_KV.get(rateKey);
            const count = current ? parseInt(current, 10) : 0;
            if (count >= 10) {
                return json({ ok: false, error: 'rate_limited' }, 429);
            }
            await env.MARKET_PULSE_KV.put(rateKey, String(count + 1), { expirationTtl: 3600 });
        } catch (e) {
            // KV transient error — do not block submission
            console.warn('[Feedback] rate-limit KV error:', e?.message);
        }
    }

    // Salted IP hash (defensive: only if ATTRIBUTION_SALT is configured)
    let ipHash = null;
    if (env.ATTRIBUTION_SALT) {
        try {
            const ip = request.headers.get('CF-Connecting-IP') || '';
            if (ip) ipHash = (await sha256Hex(`${env.ATTRIBUTION_SALT}:${ip}`)).slice(0, 16);
        } catch (_) { /* skip */ }
    }

    const ua = (request.headers.get('User-Agent') || '').slice(0, 200);
    const ts = Date.now();

    const record = {
        id,
        trigger: trigger || null,
        choice,
        other_text: otherText || null,
        instanceId,
        context: context || null,
        ts,
        ua,
        ip_hash: ipHash,
    };

    // Persist to FEEDBACK_LEDGER (no TTL — operator-managed retention)
    const storageKey = `feedback:${ts}:${instanceId}:${id}`;
    try {
        await env.FEEDBACK_LEDGER.put(storageKey, JSON.stringify(record));
    } catch (e) {
        console.error('[Feedback] KV write failed:', e?.message);
        return json({ ok: false, error: 'service_error' }, 500);
    }

    // Optional: Discord forward (fire-and-forget)
    if (env.DISCORD_FEEDBACK_WEBHOOK) {
        const safeOther = otherText ? otherText.slice(0, 400) : '';
        const tierStr = context && typeof context.tier === 'string' ? ` | tier: ${context.tier}` : '';
        const modeStr = context && typeof context.mode === 'string' ? ` | mode: ${context.mode}` : '';
        const summary = `💬 **Feedback** | trigger: \`${trigger || 'unspecified'}\` | choice: \`${choice}\`${tierStr}${modeStr} | instance: \`${instanceId.slice(0, 12)}…\``;
        const lines = [summary];
        if (safeOther) lines.push(`> ${safeOther.replace(/\n/g, ' ')}`);
        fetch(env.DISCORD_FEEDBACK_WEBHOOK, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: lines.join('\n') }),
        }).catch(() => { /* best-effort */ });
    }

    // Optional: PostHog capture (fire-and-forget — never block the response)
    if (env.POSTHOG_API_KEY) {
        const phPayload = {
            api_key: env.POSTHOG_API_KEY,
            event: 'user_feedback_received',
            distinct_id: instanceId,
            properties: {
                feedback_id: id,
                trigger: trigger || null,
                choice,
                has_other_text: !!otherText,
                other_text: otherText ? otherText.slice(0, 500) : null,
                ...(context ? { context } : {}),
                $lib: 'zero-worker',
            },
            timestamp: new Date(ts).toISOString(),
        };
        fetchWithTimeout('https://app.posthog.com/capture/', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(phPayload),
        }, 3000).catch(() => { /* best-effort */ });
    }

    console.log(`[Feedback] stored trigger=${trigger || 'n/a'} choice=${choice.slice(0, 40)} instance=${instanceId.slice(0, 12)}…`);
    return json({ ok: true, id });
}

async function handleEmailSubscribe(request, env) {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (await isRateLimited(ip, env)) {
        return json({ ok: false, error: 'rate_limited' }, 429);
    }

    let body;
    try {
        body = await request.json();
    } catch (_) {
        return json({ ok: false, error: 'invalid_json' }, 400);
    }

    const { email, source, instanceId, referralCode } = body;
    if (!email || typeof email !== 'string') {
        return json({ ok: false, error: 'missing_email' }, 400);
    }

    // Basic email validation
    const normalizedEmail = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) || normalizedEmail.length > 254) {
        return json({ ok: false, error: 'invalid_email' }, 400);
    }

    if (!env.EMAIL_LIST) {
        return json({ ok: false, error: 'server_misconfigured' }, 500);
    }

    // Granular consent (D-01..D-05). Old callers (pre-52 extension/website builds)
    // POST without consentTypes — default to ['reports'] so capture keeps working,
    // but ALWAYS run double opt-in: consentType is set only on confirm-link click.
    const consentTypes = (Array.isArray(body.consentTypes) ? body.consentTypes : [])
        .filter((t) => t === 'reports' || t === 'promos');
    const effectiveConsent = consentTypes.length ? consentTypes : ['reports'];

    // Check for existing CONFIRMED subscription (consentType set). A record that
    // exists with consentType null is a prior un-confirmed signup — re-issue a token.
    const existing = await env.EMAIL_LIST.get(`email:${normalizedEmail}`, { type: 'json' }).catch(() => null);
    if (existing && !existing.unsubscribed && existing.consentType) {
        return json({ ok: true, alreadySubscribed: true });
    }

    // Promo code is generated now but the PROMO_CODES entry + welcome email are
    // DEFERRED to handleEmailConfirm (no promo for un-confirmed signups). [A1]
    const promoCode = 'WELCOME' + generateShortId(6);
    const ipHash = await hashIp(ip, env.ATTRIBUTION_SALT).catch(() => null);

    // Store email record with consent fields NULL until the confirm link is clicked.
    // D-05 field-name mapping: timestamp->consentTimestamp, copyVersion->consentCopyVersion.
    const record = {
        email: normalizedEmail,
        source: source || 'unknown',
        instanceId: instanceId || null,
        referralCode: referralCode || null,
        promoCode,
        subscribedAt: Date.now(),
        unsubscribed: false,
        consentType: null,
        consentTimestamp: null,
        consentCopyVersion: null,
        ipHash,
    };

    try {
        await env.EMAIL_LIST.put(`email:${normalizedEmail}`, JSON.stringify(record));
    } catch (e) {
        console.error('[Email] Failed to store email:', e?.message);
        return json({ ok: false, error: 'service_error' }, 500);
    }

    // Issue a single-use 48h confirm token (shared mechanism with legacy re-permission, D-07)
    // and send the confirmation email (NOT the promo) — double opt-in (D-06).
    try {
        const token = await issueConfirmToken(env, {
            email: normalizedEmail,
            consentTypes: effectiveConsent,
            promoCode,
            ipHash,
            purpose: 'subscribe',
        });
        await sendConsentEmail(env, { email: normalizedEmail, token, mode: 'confirm' });
    } catch (e) {
        console.error('[Email] Failed to issue confirm token:', e?.message);
        return json({ ok: false, error: 'service_error' }, 500);
    }

    // Discord notification (best effort)
    if (env.DISCORD_WEBHOOK_URL) {
        fetch(env.DISCORD_WEBHOOK_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                content: `📧 **New email capture (awaiting confirm)** | source: ${source || 'unknown'} | consent: ${effectiveConsent.join(',')}${instanceId ? ` | instance: ${instanceId.slice(0, 12)}...` : ''}`,
            }),
        }).catch(() => {});
    }

    console.log(`[Email] Captured ${normalizedEmail.slice(0, 3)}***@${normalizedEmail.split('@')[1]} from ${source || 'unknown'} — awaiting confirmation`);

    return json({ ok: true, awaitingConfirmation: true });
}

/**
 * Handle email unsubscribe — GET /email/unsubscribe?email=x or POST /email/unsubscribe
 * @param {Request} request
 * @param {object} env
 * @returns {Promise<Response>}
 */
async function handleEmailUnsubscribe(request, env) {
    if (!env.EMAIL_LIST) {
        return json({ ok: false, error: 'server_misconfigured' }, 500);
    }

    // RFC 8058 one-click: the List-Unsubscribe-Post POST carries `email` in the
    // URL query (body is `List-Unsubscribe=One-Click`, form-encoded — not JSON).
    // Read the query param first for both GET and POST; fall back to JSON body.
    const url = new URL(request.url);
    let email = url.searchParams.get('email');
    if (!email && request.method === 'POST') {
        try {
            const body = await request.json();
            email = body && body.email;
        } catch (_) {
            // one-click form body is not JSON — ignore and fall through to missing_email
        }
    }

    if (!email || typeof email !== 'string') {
        return json({ ok: false, error: 'missing_email' }, 400);
    }

    const normalizedEmail = email.trim().toLowerCase();
    const existing = await env.EMAIL_LIST.get(`email:${normalizedEmail}`, { type: 'json' }).catch(() => null);

    if (existing) {
        existing.unsubscribed = true;
        existing.unsubscribedAt = Date.now();
        await env.EMAIL_LIST.put(`email:${normalizedEmail}`, JSON.stringify(existing));
    }

    // Return a simple HTML page for GET requests (from email links)
    if (request.method === 'GET') {
        return new Response(
            '<html><body style="font-family: sans-serif; text-align: center; padding: 60px; background: #0a0a0a; color: #e0e0e0;"><h2>Unsubscribed</h2><p>You have been removed from the ZERO mailing list.</p></body></html>',
            { status: 200, headers: { 'Content-Type': 'text/html' } }
        );
    }

    // RFC 8058 one-click: respond with an empty 200 body (no JSON, no redirect).
    return new Response(null, { status: 200 });
}

// Public base for confirm / unsubscribe links embedded in emails (custom domain
// routed to this worker — matches the existing unsubscribe link convention).
const EMAIL_LINK_BASE = 'https://api.get-zero.xyz';

/**
 * Generate a single-use, URL-safe, 256-bit (32-byte) confirmation token.
 * NOT generateShortId — confirm tokens must be unguessable (T-52-01-01).
 * @returns {string}
 */
function generateConfirmTokenString() {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Create and persist a confirm:<token> record in EMAIL_LIST with a 48h TTL.
 * Shared by double opt-in (handleEmailSubscribe) and legacy re-permission (D-07).
 * @returns {Promise<string>} the token string
 */
async function issueConfirmToken(env, { email, consentTypes, promoCode, ipHash, purpose }) {
    const token = generateConfirmTokenString();
    const expiresAt = Date.now() + 48 * 3600 * 1000;
    await env.EMAIL_LIST.put(`confirm:${token}`, JSON.stringify({
        email,
        consentTypes: Array.isArray(consentTypes) && consentTypes.length ? consentTypes : ['reports'],
        promoCode: promoCode || null,
        copyVersion: 1,
        ipHash: ipHash || null,
        purpose: purpose || 'subscribe',
        expiresAt,
    }), { expirationTtl: 48 * 3600 });
    return token;
}

/**
 * Send a double-opt-in confirmation (mode 'confirm') or legacy re-permission
 * (mode 'repermission') email via Resend. Best-effort; no-op without RESEND_API_KEY.
 * Carries RFC 8058 List-Unsubscribe + List-Unsubscribe-Post headers.
 */
async function sendConsentEmail(env, { email, token, mode }) {
    if (!env.RESEND_API_KEY) { console.error('[Email] RESEND_API_KEY missing — confirm/repermission NOT sent'); return; }
    const confirmUrl = `${EMAIL_LINK_BASE}/email/confirm?token=${encodeURIComponent(token)}`;
    const unsubUrl = `${EMAIL_LINK_BASE}/email/unsubscribe?email=${encodeURIComponent(email)}`;
    const isRepermission = mode === 'repermission';
    const subject = isRepermission
        ? 'One step to keep receiving ZERO updates'
        : 'Confirm your ZERO subscription';
    const lead = isRepermission
        ? 'You previously gave ZERO your email. To keep receiving updates under our new consent model, please confirm below. If you do nothing, we will not email you again.'
        : 'Thanks for signing up. Click below to confirm your subscription and activate your free Elite trial code.';
    const html = `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 520px; margin: 0 auto; padding: 32px 20px; color: #e0e0e0; background: #0a0a0a;">
            <h1 style="color: #00ff88; font-size: 24px; margin-bottom: 8px;">${isRepermission ? 'Confirm to stay subscribed' : 'Confirm your subscription'}</h1>
            <p style="font-size: 15px; line-height: 1.6; color: #b0b0b0;">${lead}</p>
            <div style="text-align: center; margin: 28px 0;">
                <a href="${confirmUrl}" style="display:inline-block;background:#00ff88;color:#000;padding:14px 28px;border-radius:6px;font-size:15px;font-weight:700;text-decoration:none;">Confirm subscription</a>
            </div>
            <p style="font-size: 13px; line-height: 1.6; color: #888;">This link is valid for 48 hours. If you did not request this, ignore this email.</p>
            <hr style="border: none; border-top: 1px solid #222; margin: 24px 0;">
            <p style="font-size: 12px; color: #666;">You are receiving this because your email was submitted at get-zero.xyz. <a href="${unsubUrl}" style="color: #666;">Unsubscribe</a></p>
        </div>
    `;
    try {
        const fromAddr = env.RESEND_FROM_EMAIL || 'ZERO <hello@get-zero.xyz>';
        const resp = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${env.RESEND_API_KEY}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                from: fromAddr,
                to: [email],
                subject,
                html,
                headers: {
                    'List-Unsubscribe': `<${unsubUrl}>`,
                    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
                },
            }),
        });
        if (!resp.ok) {
            const errBody = await resp.text().catch(() => '');
            console.error(`[Email] ${mode} send REJECTED by Resend: status=${resp.status} from="${fromAddr}" body=${errBody.slice(0, 400)}`);
        } else {
            console.log(`[Email] ${mode} send accepted by Resend (status=${resp.status}) from="${fromAddr}" to=${email.slice(0, 3)}***`);
        }
    } catch (e) {
        console.error('[Email] confirm/repermission send threw:', e?.message);
    }
}

/**
 * Send the deferred welcome + promo email AFTER a confirm-link click. Best-effort.
 */
async function sendWelcomePromoEmail(env, { email, promoCode }) {
    if (!env.RESEND_API_KEY || !promoCode) return;
    const unsubUrl = `${EMAIL_LINK_BASE}/email/unsubscribe?email=${encodeURIComponent(email)}`;
    try {
        await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${env.RESEND_API_KEY}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                from: env.RESEND_FROM_EMAIL || 'ZERO <hello@get-zero.xyz>',
                to: [email],
                subject: 'Your free Elite trial code is inside',
                html: `
                    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 520px; margin: 0 auto; padding: 32px 20px; color: #e0e0e0; background: #0a0a0a;">
                        <h1 style="color: #00ff88; font-size: 24px; margin-bottom: 8px;">Welcome to ZERO</h1>
                        <p style="font-size: 15px; line-height: 1.6; color: #b0b0b0;">Subscription confirmed. Here is your free 7-day Elite trial code:</p>
                        <div style="background: #111; border: 1px solid #00ff8840; border-radius: 8px; padding: 20px; text-align: center; margin: 24px 0;">
                            <code style="font-size: 28px; font-weight: bold; color: #00ff88; letter-spacing: 2px;">${promoCode}</code>
                        </div>
                        <p style="font-size: 14px; line-height: 1.6; color: #b0b0b0;">Open the ZERO extension, click the promo code input, and paste this code to unlock Elite features for 7 days. No credit card needed.</p>
                        <hr style="border: none; border-top: 1px solid #222; margin: 24px 0;">
                        <p style="font-size: 12px; color: #666;">You are receiving this because you confirmed your subscription at get-zero.xyz. <a href="${unsubUrl}" style="color: #666;">Unsubscribe</a></p>
                    </div>
                `,
                headers: {
                    'List-Unsubscribe': `<${unsubUrl}>`,
                    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
                },
            }),
        });
    } catch (e) {
        console.error('[Email] welcome+promo send failed:', e?.message);
    }
}

/**
 * Render the confirm-link landing page (UI-SPEC Surface 3). state ∈
 * 'success' | 'already' | 'expired'. Fully inline styles, no external CSS.
 */
function renderConfirmLandingHtml(state) {
    const isSuccess = state === 'success';
    const icon = isSuccess ? '✓' : '✕';
    const iconColor = isSuccess ? '#00ff88' : '#ef4444';
    let heading; let body; let cta = '';
    if (isSuccess) {
        heading = 'Confirmed.';
        body = 'You are subscribed. Your first session report arrives after your next trading session.';
        cta = '<a href="https://get-zero.xyz" style="display:inline-block;background:#00ff88;color:#000;padding:12px 24px;border-radius:6px;font-size:14px;font-weight:700;text-decoration:none;">Open ZERO</a>';
    } else if (state === 'expired') {
        heading = 'This link has expired.';
        body = 'Confirmation links are valid for 48 hours. Return to the ZERO extension or get-zero.xyz and resubscribe.';
    } else {
        heading = 'Already confirmed.';
        body = 'Your subscription is active. You can close this tab.';
    }
    const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="background:#0a0a0a;color:#e0e0e0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;margin:0;">
  <div style="max-width:480px;margin:80px auto;text-align:center;background:#0a0a0a;color:#e0e0e0;padding:40px 24px;border-radius:12px;">
    <div style="font-size:48px;margin-bottom:16px;color:${iconColor};">${icon}</div>
    <h2 style="color:${iconColor};font-size:22px;font-weight:700;margin:0 0 12px;">${heading}</h2>
    <p style="font-size:15px;color:#b0b0b0;line-height:1.6;margin:0 0 24px;">${body}</p>
    ${cta}
  </div>
</body></html>`;
    return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html' } });
}

/**
 * GET /email/confirm?token=<token> — double-opt-in confirm landing.
 * Sets consentType on the email: record, single-use deletes the token, then
 * sends the deferred welcome+promo email. Returns success/already/expired HTML.
 */
async function handleEmailConfirm(request, env) {
    if (!env.EMAIL_LIST) return renderConfirmLandingHtml('expired');
    const url = new URL(request.url);
    const token = url.searchParams.get('token');
    if (!token) return renderConfirmLandingHtml('expired');

    const tokenRec = await env.EMAIL_LIST.get(`confirm:${token}`, { type: 'json' }).catch(() => null);
    // Not found → consumed (single-use) or never existed → "already confirmed" (never a 500).
    if (!tokenRec) return renderConfirmLandingHtml('already');

    // Explicit expiry check (KV TTL also auto-deletes, but check defends test + clock skew).
    if (typeof tokenRec.expiresAt === 'number' && Date.now() > tokenRec.expiresAt) {
        await env.EMAIL_LIST.delete(`confirm:${token}`).catch(() => {});
        return renderConfirmLandingHtml('expired');
    }

    const normalizedEmail = (tokenRec.email || '').trim().toLowerCase();
    const record = (await env.EMAIL_LIST.get(`email:${normalizedEmail}`, { type: 'json' }).catch(() => null)) || {
        email: normalizedEmail,
        subscribedAt: Date.now(),
    };
    record.consentType = (Array.isArray(tokenRec.consentTypes) ? tokenRec.consentTypes : ['reports']).join(',');
    record.consentTimestamp = Date.now();
    record.consentCopyVersion = tokenRec.copyVersion || 1;
    record.ipHash = record.ipHash || tokenRec.ipHash || null;
    record.unsubscribed = false;
    if (!record.promoCode && tokenRec.promoCode) record.promoCode = tokenRec.promoCode;

    await env.EMAIL_LIST.put(`email:${normalizedEmail}`, JSON.stringify(record));
    // Single-use: consume the token so a replay lands on the "already" state (T-52-01-02).
    await env.EMAIL_LIST.delete(`confirm:${token}`).catch(() => {});

    // Deferred promo: create the PROMO_CODES entry + send welcome email now (best-effort).
    const promoCode = tokenRec.promoCode || record.promoCode;
    if (promoCode && env.PROMO_CODES) {
        try {
            await env.PROMO_CODES.put(`promo:${promoCode}`, JSON.stringify({
                active: true,
                type: 'email_welcome',
                email: normalizedEmail,
                maxRedemptions: 1,
                currentRedemptions: 0,
                createdAt: Date.now(),
                expiresAt: Date.now() + (30 * 24 * 60 * 60 * 1000),
            }));
        } catch (e) {
            console.error('[Email] Failed to create promo on confirm:', e?.message);
        }
    }
    await sendWelcomePromoEmail(env, { email: normalizedEmail, promoCode });

    console.log(`[Email] Confirmed ${normalizedEmail.slice(0, 3)}***@${normalizedEmail.split('@')[1]} consent=${record.consentType}`);
    return renderConfirmLandingHtml('success');
}

/**
 * POST /email/admin/repermission[?dryRun=true] — admin-gated one-time legacy
 * re-permission sweep. Scans EMAIL_LIST for records with no consentType and
 * (unless dryRun) sends a re-permission email, capped at 50/run. D-08.
 */
async function handleLegacyRepermission(request, env) {
    if (!isAdminAuthorized(request, env)) return json({ ok: false, error: 'unauthorized' }, 401);
    if (!env.EMAIL_LIST) return json({ ok: false, error: 'server_misconfigured' }, 500);

    const url = new URL(request.url);
    const dryRun = url.searchParams.get('dryRun') === 'true';
    const MAX_PER_RUN = 50;

    let cursor;
    let sent = 0;
    let skipped = 0;
    let capped = false;
    const preview = []; // dry-run only: addresses that would receive the re-permission email
    while (true) {
        const list = await env.EMAIL_LIST.list({ prefix: 'email:', limit: 100, cursor });
        for (const key of list.keys) {
            const rec = await env.EMAIL_LIST.get(key.name, { type: 'json' }).catch(() => null);
            if (!rec || rec.unsubscribed || rec.consentType) { skipped++; continue; }
            if (sent >= MAX_PER_RUN) { capped = true; break; }
            if (!dryRun) {
                const token = await issueConfirmToken(env, {
                    email: rec.email,
                    consentTypes: ['reports'],
                    promoCode: rec.promoCode || null,
                    ipHash: rec.ipHash || null,
                    purpose: 'repermission',
                });
                await sendConsentEmail(env, { email: rec.email, token, mode: 'repermission' });
            } else if (rec.email) {
                preview.push(rec.email);
            }
            sent++;
        }
        if (capped || list.list_complete || !list.cursor) break;
        cursor = list.cursor;
    }
    // Admin-gated endpoint: on dry-run, return the actual addresses for operator review.
    return json({ ok: true, sent, skipped, dryRun, capped, ...(dryRun ? { emails: preview } : {}) });
}

/**
 * POST /email/admin/delete?email=<addr> — admin-gated hard delete of an EMAIL_LIST
 * record. Serves the GDPR right-to-deletion (dev@get-zero.xyz requests) and operator
 * cleanup. Removes the email:<addr> record; confirm:/sent: markers self-expire (TTL).
 */
async function handleEmailDelete(request, env) {
    if (!isAdminAuthorized(request, env)) return json({ ok: false, error: 'unauthorized' }, 401);
    if (!env.EMAIL_LIST) return json({ ok: false, error: 'server_misconfigured' }, 500);
    const url = new URL(request.url);
    let email = url.searchParams.get('email');
    if (!email) { try { const b = await request.json(); email = b && b.email; } catch (_) { /* query-only is fine */ } }
    if (!email || typeof email !== 'string') return json({ ok: false, error: 'missing_email' }, 400);
    const normalizedEmail = email.trim().toLowerCase();
    const existed = await env.EMAIL_LIST.get(`email:${normalizedEmail}`).catch(() => null);
    await env.EMAIL_LIST.delete(`email:${normalizedEmail}`).catch(() => {});
    console.log(`[Email] admin deleted ${normalizedEmail.slice(0, 3)}***@${normalizedEmail.split('@')[1] || ''} (existed=${!!existed})`);
    return json({ ok: true, deleted: !!existed, email: normalizedEmail });
}

/**
 * Generate a short alphanumeric ID for promo codes.
 * @param {number} length
 * @returns {string}
 */
function generateShortId(length) {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // No 0/O/1/I confusion
    let result = '';
    const array = new Uint8Array(length);
    crypto.getRandomValues(array);
    for (let i = 0; i < length; i++) {
        result += chars[array[i] % chars.length];
    }
    return result;
}

// ---------------------------------------------------------------------------
// Route: /trial/session
// ---------------------------------------------------------------------------

/**
 * Handle POST /trial/session — Record a session start for trial tracking
 * @param {Request} request
 * @param {object} env
 * @returns {Promise<Response>}
 */
async function handleTrialSession(request, env) {
    // Rate limit by IP to prevent session count manipulation
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (await isRateLimited(ip, env)) {
        return json({ ok: false, error: 'rate_limited' }, 429);
    }

    // Parse body
    let body;
    try {
        body = await request.json();
    } catch (_) {
        return json({ ok: false, error: 'invalid_json' }, 400);
    }

    const { instanceId } = body;
    if (!instanceId || typeof instanceId !== 'string' || instanceId.length > 128) {
        return json({ ok: false, error: 'missing_instance_id' }, 400);
    }

    if (!env.TRIAL_STATE) {
        return json({ ok: false, error: 'server_misconfigured' }, 500);
    }

    // Fetch trial record
    let trialRecord;
    try {
        trialRecord = await env.TRIAL_STATE.get(`trial:${instanceId}`, { type: 'json' });
    } catch (_) {
        return json({ ok: false, error: 'service_error' }, 500);
    }

    // No trial record — return free tier
    if (!trialRecord) {
        return json({ ok: true, tier: 'free', trial: null });
    }

    // Check time-based expiry
    const nowTs = Date.now();
    const timeExpired = trialRecord.expiresAt && nowTs >= trialRecord.expiresAt;

    // Mark expired if not already done
    if ((trialRecord.expired || timeExpired) && !trialRecord.expiredAt) {
        trialRecord.expired = true;
        trialRecord.expiredAt = nowTs;
        try {
            await env.TRIAL_STATE.put(`trial:${instanceId}`, JSON.stringify(trialRecord));
        } catch (_) { /* non-critical */ }
    }

    if (trialRecord.expired || timeExpired) {
        return json({
            ok: true,
            tier: 'free',
            trial: {
                active: false,
                daysRemaining: 0,
                expiresAt: trialRecord.expiresAt || null,
                expired: true,
            },
        });
    }

    const msRemaining = trialRecord.expiresAt - nowTs;
    const daysRemaining = Math.max(1, Math.ceil(msRemaining / 86400000));
    const tier = 'elite';
    console.log(`[Trial] Session ping for ${instanceId.slice(0, 12)}...: ${daysRemaining}d remaining (tier: ${tier})`);

    return json({
        ok: true,
        tier,
        trial: {
            active: true,
            daysRemaining,
            daysLimit: trialRecord.extendedViaReferral ? 30 : 7,
            expiresAt: trialRecord.expiresAt,
            expired: false,
        },
    });
}

// ---------------------------------------------------------------------------
// Route: /trial/status
// ---------------------------------------------------------------------------

/**
 * Handle POST /trial/status — Get trial status without incrementing session count
 * @param {Request} request
 * @param {object} env
 * @returns {Promise<Response>}
 */
async function handleTrialStatus(request, env) {
    // Parse body
    let body;
    try {
        body = await request.json();
    } catch (_) {
        return json({ ok: false, error: 'invalid_json' }, 400);
    }

    const { instanceId } = body;
    if (!instanceId || typeof instanceId !== 'string' || instanceId.length > 128) {
        return json({ ok: false, error: 'missing_instance_id' }, 400);
    }

    if (!env.TRIAL_STATE) {
        return json({ ok: true, tier: 'free', trial: null });
    }

    // Fetch trial record
    let trialRecord;
    try {
        trialRecord = await env.TRIAL_STATE.get(`trial:${instanceId}`, { type: 'json' });
    } catch (_) {
        return json({ ok: true, tier: 'free', trial: null });
    }

    // No trial record
    if (!trialRecord) {
        return json({ ok: true, tier: 'free', trial: null });
    }

    const nowStatus = Date.now();
    const timeExpiredStatus = trialRecord.expiresAt && nowStatus >= trialRecord.expiresAt;
    const isExpired = trialRecord.expired || timeExpiredStatus;
    const tier = isExpired ? 'free' : 'elite';
    const msRemainingStatus = isExpired ? 0 : (trialRecord.expiresAt - nowStatus);
    const daysRemainingStatus = isExpired ? 0 : Math.max(1, Math.ceil(msRemainingStatus / 86400000));

    return json({
        ok: true,
        tier,
        trial: {
            active: !isExpired,
            daysRemaining: daysRemainingStatus,
            daysLimit: trialRecord.extendedViaReferral ? 30 : 7,
            expiresAt: trialRecord.expiresAt || null,
            expired: isExpired,
        },
    });
}

// ---------------------------------------------------------------------------
// Route: /analytics/ingest
// ---------------------------------------------------------------------------

/**
 * Handle POST /analytics/ingest — Forward PostHog events
 * @param {Request} request
 * @param {object} env
 * @returns {Promise<Response>}
 */
async function handleAnalyticsIngest(request, env) {
    if (!env.POSTHOG_API_KEY) {
        console.error('[Analytics] POSTHOG_API_KEY not configured');
        return json({ ok: false, error: 'server_misconfigured' }, 500);
    }

    // Parse body
    let body;
    try {
        body = await request.json();
    } catch (_) {
        return json({ ok: false, error: 'invalid_json' }, 400);
    }

    const { events } = body;
    if (!Array.isArray(events) || events.length === 0) {
        return json({ ok: false, error: 'missing_events' }, 400);
    }

    try {
        // Forward each event to PostHog /capture/ endpoint
        const results = await Promise.allSettled(
            events.map(event =>
                fetchWithTimeout('https://app.posthog.com/capture/', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({
                        api_key: env.POSTHOG_API_KEY,
                        ...event,
                    }),
                }, 5000)
            )
        );

        const forwarded = results.filter(r => r.status === 'fulfilled' && r.value.ok).length;
        console.log(`[Analytics] Forwarded ${forwarded}/${events.length} events to PostHog`);

        return json({ ok: true, forwarded });
    } catch (e) {
        console.error('[Analytics] Forward error:', e?.message || e);
        return json({ ok: false, error: 'forward_failed' }, 500);
    }
}

// ---------------------------------------------------------------------------
// Route: /config — Remote Config (available to ALL users)
// ---------------------------------------------------------------------------

/**
 * Handle GET /config — Return remote config for all users
 * This endpoint is unauthenticated - config is not sensitive.
 * Allows kill-switch, feature flags, and behavioral params to reach free users.
 * @param {Request} request
 * @param {object} env
 * @returns {Promise<Response>}
 */
async function handleConfig(request, env) {
    const config = {
        _version: 2,
        _updatedAt: new Date().toISOString(),
        trial: {
            sessionsLimit: 5,
        },
        behavioral: {
            fomoIntervalMs: 60000,
            revengeWindowMs: 30000,
            oversizingPct: 50,
            tiltLossStreak: 3,
            panicSellWindowMs: 45000,
            lowVolumeThreshold: 500000,
            highVolatilityPct: 50,
            overtradingWindowMs: 300000,
            profitNeglectPeakPct: 10,
        },
        limits: {
            sessionHistoryMax: 10,
            eventLogMax: 100,
            equityHistoryMax: 50,
        },
        features: {
            // Feature kill-switches (emergency disable without extension update)
            professor: true,
            advancedStats: true,
            tiltDetection: true,
            disciplineScoring: true,
            tradePlan: true,
            sessionReplay: true,
            liveCoaching: true,
            narrativeTrust: true,
            shadowMode: true,
        },
        growth: {
            emailCaptureEnabled: true,
            questsEnabled: true, // Phase 3 — quest system live
            referralsEnabled: true, // Phase 3 — referral system live
            shareCardEnabled: true, // Phase 2 — trade cards live
        },
    };

    return json({ ok: true, config }, 200, {
        'Cache-Control': 'public, max-age=300', // 5 minute cache
    });
}

// ---------------------------------------------------------------------------
// Route: /trades/*
// ---------------------------------------------------------------------------

/**
 * Authenticate a trade sync request via Whop license key.
 * Returns { ok: true, licenseKeyHash } or { ok: false, error, status }.
 * Reuses existing /verify-membership logic.
 * @param {Request} request
 * @param {object} env
 * @returns {Promise<{ ok: boolean, licenseKeyHash?: string, error?: string, status?: number }>}
 */
async function authenticateTradeRequest(request, env) {
    const authHeader = request.headers.get('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
        return { ok: false, error: 'missing_auth', status: 401 };
    }

    const token = authHeader.slice(7).trim();
    if (!token || token.length < 4) {
        return { ok: false, error: 'invalid_key', status: 401 };
    }

    // Demo mode bypass: DEMO_SECRET token only valid for demo wallet
    // Demo mode bypass: requires both DEMO_SECRET and DEMO_WALLET env vars to be explicitly set
    if (env.DEMO_SECRET && env.DEMO_WALLET && token === env.DEMO_SECRET) {
        const url = new URL(request.url);
        const wallet = url.searchParams.get('wallet') || '';
        if (wallet === env.DEMO_WALLET) {
            return { ok: true, licenseKeyHash: 'demo', userId: 'demo', tier: 'elite' };
        }
        return { ok: false, error: 'unauthorized', status: 401 };
    }

    // JWT path: tokens issued by our OAuth callback start with eyJ
    if (token.startsWith('eyJ')) {
        const clientSecret = env.WHOP_CLIENT_SECRET || '';
        const payload = await verifyJwt(token, clientSecret).catch(() => null);
        if (!payload?.sub || payload?.tier !== 'elite') {
            return { ok: false, error: 'unauthorized', status: 401 };
        }
        const tokenHash = await sha256Hex(token);
        return { ok: true, licenseKeyHash: tokenHash, userId: payload.sub, tier: payload.tier };
    }

    // Legacy license key path
    const licenseKey = token;
    const verifyRequest = new Request('https://api.get-zero.xyz/verify-membership', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'CF-Connecting-IP': request.headers.get('CF-Connecting-IP') || 'trade-sync',
        },
        body: JSON.stringify({ licenseKey }),
    });

    const verifyResponse = await handleVerifyMembership(verifyRequest, env);
    const verification = await verifyResponse.json().catch(() => null);
    if (!verifyResponse.ok || !verification?.ok || verification?.tier === 'free') {
        const status = verifyResponse.status === 429 ? 429 : 403;
        return { ok: false, error: 'not_elite', status };
    }

    const licenseKeyHash = await sha256Hex(licenseKey);
    return { ok: true, licenseKeyHash };
}

async function handleTradesSync(request, env) {
    const auth = await authenticateTradeRequest(request, env);
    if (!auth.ok) return json({ ok: false, error: auth.error }, auth.status || 403);

    if (!env.TRADES_DB) {
        return json({ ok: false, error: 'trades_db_unavailable' }, 500);
    }

    const body = await request.json().catch(() => null);
    if (!body?.trades || !Array.isArray(body.trades) || !body.walletAddress) {
        return json({ ok: false, error: 'invalid_body' }, 400);
    }

    const { trades, walletAddress } = body;
    if (trades.length === 0) return json({ ok: true, synced: 0 });
    if (trades.length > 500) return json({ ok: false, error: 'too_many_trades' }, 400);

    const stmt = env.TRADES_DB.prepare(`
        INSERT OR REPLACE INTO trades
        (id, wallet_address, license_key_hash, mint, symbol, side, amount_sol, amount_tokens,
         price_sol, realized_pnl_sol, hold_time_ms, trust_score, mode, ts, session_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const batch = trades.map((t) => stmt.bind(
        t.id,
        walletAddress,
        auth.licenseKeyHash,
        t.mint || null,
        t.symbol || null,
        t.side || null,
        t.amountSol ?? null,
        t.amountTokens ?? null,
        t.priceSol ?? null,
        t.realizedPnlSol ?? null,
        t.holdTimeMs ?? null,
        t.trustScore ?? null,
        t.mode || 'shadow',
        t.ts || Date.now(),
        t.sessionId || null
    ));

    await env.TRADES_DB.batch(batch);
    await updateWalletStats(walletAddress, auth.licenseKeyHash, env);

    return json({ ok: true, synced: trades.length });
}

async function handleTradesFetch(request, env) {
    const auth = await authenticateTradeRequest(request, env);
    if (!auth.ok) return json({ ok: false, error: auth.error }, auth.status || 403);

    if (!env.TRADES_DB) {
        return json({ ok: false, error: 'trades_db_unavailable' }, 500);
    }

    const url = new URL(request.url);
    const walletAddress = url.searchParams.get('wallet');
    const since = Number.parseInt(url.searchParams.get('since') || '0', 10);
    const parsedLimit = Number.parseInt(url.searchParams.get('limit') || '500', 10);
    const limit = Number.isFinite(parsedLimit) ? Math.min(parsedLimit, 500) : 500;

    if (!walletAddress) return json({ ok: false, error: 'missing_wallet' }, 400);

    const { results } = await env.TRADES_DB.prepare(`
        SELECT * FROM trades
        WHERE wallet_address = ? AND license_key_hash = ? AND ts > ?
        ORDER BY ts DESC LIMIT ?
    `).bind(walletAddress, auth.licenseKeyHash, Number.isFinite(since) ? since : 0, limit).all();

    return json({ ok: true, trades: results, count: results.length });
}

async function handleTradesStats(request, env) {
    const auth = await authenticateTradeRequest(request, env);
    if (!auth.ok) return json({ ok: false, error: auth.error }, auth.status || 403);

    if (!env.TRADES_DB) {
        return json({ ok: false, error: 'trades_db_unavailable' }, 500);
    }

    const url = new URL(request.url);
    const walletAddress = url.searchParams.get('wallet');
    if (!walletAddress) return json({ ok: false, error: 'missing_wallet' }, 400);

    const stats = await env.TRADES_DB.prepare(`
        SELECT * FROM wallet_stats WHERE wallet_address = ? AND license_key_hash = ?
    `).bind(walletAddress, auth.licenseKeyHash).first();

    return json({ ok: true, stats: stats || null });
}

async function updateWalletStats(walletAddress, licenseKeyHash, env) {
    const agg = await env.TRADES_DB.prepare(`
        SELECT
          COUNT(*) as total_trades,
          SUM(CASE WHEN side='BUY' THEN 1 ELSE 0 END) as total_buys,
          SUM(CASE WHEN side='SELL' THEN 1 ELSE 0 END) as total_sells,
          SUM(CASE WHEN side='SELL' AND realized_pnl_sol > 0 THEN 1 ELSE 0 END) as win_count,
          SUM(CASE WHEN side='SELL' AND realized_pnl_sol <= 0 THEN 1 ELSE 0 END) as loss_count,
          SUM(CASE WHEN side='SELL' THEN realized_pnl_sol ELSE 0 END) as total_pnl_sol,
          AVG(CASE WHEN side='SELL' AND hold_time_ms IS NOT NULL THEN hold_time_ms END) as avg_hold_time_ms,
          MAX(realized_pnl_sol) as best_trade_pnl_sol,
          MIN(CASE WHEN side='SELL' THEN realized_pnl_sol END) as worst_trade_pnl_sol,
          MAX(ts) as last_trade_ts
        FROM trades WHERE wallet_address = ? AND license_key_hash = ?
    `).bind(walletAddress, licenseKeyHash).first();

    await env.TRADES_DB.prepare(`
        INSERT OR REPLACE INTO wallet_stats
        (wallet_address, license_key_hash, total_trades, total_buys, total_sells,
         win_count, loss_count, total_pnl_sol, avg_hold_time_ms, best_trade_pnl_sol,
         worst_trade_pnl_sol, last_trade_ts, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
        walletAddress,
        licenseKeyHash,
        agg?.total_trades ?? 0,
        agg?.total_buys ?? 0,
        agg?.total_sells ?? 0,
        agg?.win_count ?? 0,
        agg?.loss_count ?? 0,
        agg?.total_pnl_sol ?? 0,
        agg?.avg_hold_time_ms ?? null,
        agg?.best_trade_pnl_sol ?? null,
        agg?.worst_trade_pnl_sol ?? null,
        agg?.last_trade_ts ?? null,
        Date.now()
    ).run();
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

// === OAUTH HELPERS ===
function generateCodeVerifier() {
    const arr = new Uint8Array(32);
    crypto.getRandomValues(arr);
    return Array.from(arr).map(b => b.toString(16).padStart(2,'0')).join(''); // 64-char hex, safe chars
}

async function generateCodeChallenge(verifier) {
    const data = new TextEncoder().encode(verifier);
    const hash = await crypto.subtle.digest('SHA-256', data);
    const bytes = new Uint8Array(hash);
    // base64url encode
    const b64 = btoa(Array.from(bytes).map(b => String.fromCharCode(b)).join(''));
    return b64.replace(/\+/g,'-').replace(/\//g,'_').replace(/=/g,'');
}

async function signJwt(payload, secret) {
    const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).replace(/\+/g,'-').replace(/\//g,'_').replace(/=/g,'');
    const body = btoa(JSON.stringify(payload)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=/g,'');
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name:'HMAC', hash:'SHA-256' }, false, ['sign']);
    const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${header}.${body}`));
    const sigB64 = btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=/g,'');
    return `${header}.${body}.${sigB64}`;
}

async function verifyJwt(token, secret) {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name:'HMAC', hash:'SHA-256' }, false, ['verify']);
    const sigBytes = Uint8Array.from(atob(parts[2].replace(/-/g,'+').replace(/_/g,'/')), c => c.charCodeAt(0));
    const valid = await crypto.subtle.verify('HMAC', key, sigBytes, new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
    if (!valid) return null;
    const payload = JSON.parse(atob(parts[1].replace(/-/g,'+').replace(/_/g,'/')));
    if (payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
}
// === END OAUTH HELPERS ===

// ---------------------------------------------------------------------------
// Self-Healing Pipeline — Dynamic Config + Auto-Adjustment
// ---------------------------------------------------------------------------

function getDefaultPipelineConfig() {
    return {
        overnight: {
            minPriceChange24h: 10,
            minVolume24h: 25000,
            minBuyTxs24h: 50,
            minBuyRatio: 0.4,
            minVolumeSpike: 1.5,
            minLiquidity: 25000,
            consecutiveEmpty: 0,
            // Extended — deep-heal adjustable via KV
            fallbackPriceChange24h: 5,
            minPriceChange1h: -15,
            minFdvUsd: 50000,
            maxFdvUsd: 500_000_000,
            minPairAgeMs: 14400000,
            fallbackMinVolume24h: 10000,
            fallbackMinLiquidity: 10000,
            outputCap: 10,
        },
        opportunities: {
            minLiquidity: 25000,
            minVolume1h: 10000,
            minPriceChange1h: -15,
            consecutiveEmpty: 0,
            // Extended — deep-heal adjustable via KV
            minPairAgeMs: 14400000,
            minFdvUsd: 50000,
            maxFdvUsd: 500_000_000,
            freshHolderThreshold: 0.15,
            outputCap: 20,
        },
        whaleAlerts: {
            sampleSize: 8,
            walletsToScan: 30,
            txLimit: 10,
            consecutiveEmpty: 0,
            // Extended — deep-heal adjustable via KV
            minUsd: 1000,
            walletCacheTtl: 21600,
            timeWindowMs: 7200000,
            holderSliceStart: 2,
            holderSliceEnd: 8,
            outputCap: 25,
        },
        routerWeights: {},
        lastAdjustedAt: null,
        adjustmentHistory: [],
    };
}

async function loadPipelineConfig(env, pipeline) {
    const defaults = getDefaultPipelineConfig()[pipeline];
    if (!defaults) return {};
    if (!env.MARKET_PULSE_KV) return defaults;
    try {
        const config = await env.MARKET_PULSE_KV.get('pipeline_config', 'json');
        return config?.[pipeline] ? { ...defaults, ...config[pipeline] } : defaults;
    } catch { return defaults; }
}

/**
 * Worker-side kill-switch for social scoring via remote config (NO deploy required to flip).
 * Read pipeline_config from MARKET_PULSE_KV. Default ON if key missing or malformed.
 * Disable with:
 *   wrangler kv:key put --namespace-id=<MARKET_PULSE_KV_ID> pipeline_config '{"socialScoringEnabled":false}'
 * Re-enable with:
 *   wrangler kv:key put --namespace-id=<MARKET_PULSE_KV_ID> pipeline_config '{"socialScoringEnabled":true}'
 */
async function isSocialScoringEnabled(env) {
    if (!env.MARKET_PULSE_KV) return true;
    try {
        const cfg = await env.MARKET_PULSE_KV.get('pipeline_config', 'json');
        // Explicit false disables; everything else (true, missing, null, malformed) enables.
        if (cfg && cfg.socialScoringEnabled === false) return false;
    } catch { /* default on */ }
    return true;
}

/**
 * Resolve twitter handle for a mint from the trust cache.
 * Returns null if no handle is found — tokens without a known handle are skipped for social enrichment.
 * @param {string} mint
 * @param {object} env
 * @returns {Promise<string|null>}
 */
async function resolveTwitterHandleForMint(mint, env) {
    if (!env.MARKET_PULSE_KV) return null;
    try {
        const trust = await env.MARKET_PULSE_KV.get(`trust:${mint}`, 'json');
        // Trust cache includes a metadata block from the enrichment pipeline (Phase 6)
        const handle = trust?.metadata?.twitterHandle
            || trust?.socials?.twitter
            || trust?.twitter
            || null;
        if (handle) return handle.replace(/^@/, '').replace(/^https?:\/\/(www\.)?(twitter|x)\.com\/@?/, '');
    } catch { /* skip */ }
    return null;
}

/**
 * Enrich top 5 tokens (by compositeScore) with Twitter social momentum signals.
 * Uses cached KV snapshots with delta tracking (1h TTL) for follower/tweet velocity.
 * Tokens beyond top 5 have NO socialMomentum key — the key is absent, not null.
 * Controlled by isSocialScoringEnabled() kill-switch (no deploy required).
 * @param {Array} tokens - Sorted token list from buildOpportunityTokens
 * @param {object} env
 * @returns {Promise<Array>} Tokens with socialMomentum added to top 5 (when handle known + data available)
 */
async function fetchSocialMomentum(tokens, env) {
    if (!await isSocialScoringEnabled(env)) {
        console.log('[Social] disabled by remote kill-switch (pipeline_config.socialScoringEnabled=false)');
        return tokens; // unchanged — no social field added
    }

    const top5 = tokens.slice(0, 5);
    if (top5.length === 0) return tokens;

    const out = [...tokens];
    for (let i = 0; i < top5.length; i++) {
        const t = top5[i];
        try {
            // Resolve twitter handle from on-chain metadata cache (best effort)
            // If no handle is available, do NOT add a social field — leave the key absent.
            const handle = await resolveTwitterHandleForMint(t.mint, env);
            if (!handle) continue;

            const rawProfile = await fetchTwitterV24Profile(handle, env);
            if (!rawProfile || rawProfile._error) continue;

            // Parse the raw profile into normalized fields
            const profile = buildTwitterV24Enrichment(rawProfile, null);
            if (profile.enrichmentStatus !== 'ok') continue;

            const caResult = await fetchCaMentionCountV24(handle, t.mint, env).catch(() => null);
            const caMentions = caResult?.caMentionCount ?? 0;

            // Delta tracking — compare against prior 1h snapshot
            let direction = null;
            let tweetCountDelta = 0;
            let followerDelta = 0;
            if (env.MARKET_PULSE_KV) {
                const prior = await env.MARKET_PULSE_KV.get(`social_snap:${t.mint}`, 'json').catch(() => null);
                if (prior) {
                    tweetCountDelta = (profile.tweetCount || 0) - (prior.tweetCount || 0);
                    followerDelta = (profile.followerCount || 0) - (prior.followerCount || 0);
                    const followerPct = (prior.followerCount > 0) ? followerDelta / prior.followerCount : 0;
                    if (followerPct > 0.05 || tweetCountDelta > 2) direction = 'increasing';
                    else if (followerPct < -0.02 || tweetCountDelta < 0) direction = 'decreasing';
                    else direction = 'flat';
                }
                // Write new snapshot (1h TTL)
                await env.MARKET_PULSE_KV.put(
                    `social_snap:${t.mint}`,
                    JSON.stringify({ tweetCount: profile.tweetCount || 0, followerCount: profile.followerCount || 0, ts: Date.now() }),
                    { expirationTtl: 3600 }
                ).catch(() => {});
            }

            // Attach social block ONLY for tokens with data (key absent for tokens 6+)
            const idx = out.findIndex(o => o.mint === t.mint);
            if (idx >= 0) {
                out[idx] = {
                    ...out[idx],
                    socialMomentum: {
                        handle,
                        verified: !!profile.verified,
                        tweetCount: profile.tweetCount || 0,
                        tweetCountDelta,
                        followerCount: profile.followerCount || 0,
                        followerDelta,
                        caMentionCount: caMentions,
                        direction,
                    },
                };
            }
        } catch (e) {
            console.warn(`[Social] ${t.symbol || t.mint?.slice(0, 8)} failed:`, e?.message);
        }
    }
    return out;
}

/**
 * Self-heal: auto-adjust thresholds when pipelines return 0 results,
 * tighten back when results are healthy. Adjusts router weights for failing providers.
 */
async function selfHealPipelines(diag, env, healthResults) {
    const kv = env.MARKET_PULSE_KV;
    if (!kv) {
        console.error('[Self-Heal] No KV namespace — aborting');
        return;
    }

    // Debug: confirm function is reached
    console.log(`[Self-Heal] Running. diag.steps keys: ${Object.keys(diag.steps || {}).join(', ')}`);
    if (env.DISCORD_WEBHOOK_URL) {
        await fetch(env.DISCORD_WEBHOOK_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: `🩺 **[Self-Heal] Function reached.** Steps: ${Object.entries(diag.steps || {}).map(([k, v]) => `${k}=${v.ok ? (v.count ?? 'ok') : 'FAIL'}`).join(', ')}` }),
        }).catch(() => {});
    }

    let config;
    try {
        config = await kv.get('pipeline_config', 'json');
    } catch { /* KV error */ }
    if (!config) config = getDefaultPipelineConfig();
    const defaults = getDefaultPipelineConfig();
    const adjustments = [];

    // --- Overnight Gainers ---
    if (diag.steps.overnightGainers?.ok && diag.steps.overnightGainers.count === 0) {
        config.overnight.consecutiveEmpty = (config.overnight.consecutiveEmpty || 0) + 1;
        if (config.overnight.consecutiveEmpty >= 1) {
            const relaxMap = {
                minPriceChange24h: { step: -3, floor: 3 },
                minVolume24h: { step: -5000, floor: 5000 },
                minBuyTxs24h: { step: -10, floor: 10 },
                minBuyRatio: { step: -0.05, floor: 0.25 },
                minVolumeSpike: { step: -0.2, floor: 0.8 },
                minLiquidity: { step: -5000, floor: 5000 },
            };
            for (const [key, { step, floor }] of Object.entries(relaxMap)) {
                const current = config.overnight[key];
                const relaxed = Math.max(floor, current + step);
                if (relaxed !== current) {
                    config.overnight[key] = relaxed;
                    adjustments.push(`ONG ${key}: ${current} → ${relaxed}`);
                }
            }
        }
    } else if (diag.steps.overnightGainers?.ok && diag.steps.overnightGainers.count >= 5) {
        config.overnight.consecutiveEmpty = 0;
        const tightenMap = { minPriceChange24h: 1, minVolume24h: 2500, minBuyTxs24h: 5 };
        for (const [key, step] of Object.entries(tightenMap)) {
            const current = config.overnight[key];
            const target = defaults.overnight[key];
            if (current < target) {
                const tightened = Math.min(target, current + step);
                config.overnight[key] = tightened;
                adjustments.push(`ONG ${key}: ${current} → ${tightened} (tightening)`);
            }
        }
    } else if (diag.steps.overnightGainers?.ok) {
        config.overnight.consecutiveEmpty = 0;
    }

    // --- Opportunities ---
    const OPP_LOW_COUNT_THRESHOLD = 10;
    const oppCount = diag.steps.opportunities?.count ?? 0;
    const oppOk = !!diag.steps.opportunities?.ok;
    const oppProviderCaused = !!diag.steps.opportunities?.providerCaused; // HARD-02

    if (oppOk && oppCount < OPP_LOW_COUNT_THRESHOLD && !oppProviderCaused) { // HARD-02: skip relaxation when low count is due to provider failures
        config.opportunities.consecutiveEmpty = (config.opportunities.consecutiveEmpty || 0) + 1;
        const deficit = OPP_LOW_COUNT_THRESHOLD - oppCount;
        const relaxFactor = Math.min(1, deficit / OPP_LOW_COUNT_THRESHOLD);

        const relaxMap = {
            minLiquidity: { defaultVal: defaults.opportunities.minLiquidity, floor: 5000 },
            minVolume1h: { defaultVal: defaults.opportunities.minVolume1h, floor: 2000 },
            minPairAgeMs: { defaultVal: defaults.opportunities.minPairAgeMs ?? 14_400_000, floor: 3_600_000 },
            minFdvUsd: { defaultVal: defaults.opportunities.minFdvUsd ?? 50_000, floor: 10_000 },
            maxFdvUsd: { defaultVal: defaults.opportunities.maxFdvUsd ?? 500_000_000, floor: null, ceiling: 1_000_000_000 },
        };

        for (const [key, cfg] of Object.entries(relaxMap)) {
            const current = config.opportunities[key] ?? cfg.defaultVal;
            if (key === 'maxFdvUsd') {
                const target = cfg.defaultVal + (cfg.ceiling - cfg.defaultVal) * relaxFactor;
                const relaxed = Math.min(cfg.ceiling, Math.round(target));
                if (relaxed !== current) {
                    config.opportunities[key] = relaxed;
                    adjustments.push(`OPP ${key}: ${current} → ${relaxed} (relax ×${relaxFactor.toFixed(2)})`);
                }
            } else {
                const target = cfg.defaultVal - (cfg.defaultVal - cfg.floor) * relaxFactor;
                const relaxed = Math.max(cfg.floor, Math.round(target));
                if (relaxed !== current) {
                    config.opportunities[key] = relaxed;
                    adjustments.push(`OPP ${key}: ${current} → ${relaxed} (relax ×${relaxFactor.toFixed(2)})`);
                }
            }
        }

        const atFloor =
            (config.opportunities.minLiquidity ?? defaults.opportunities.minLiquidity) <= 5000 &&
            (config.opportunities.minPairAgeMs ?? defaults.opportunities.minPairAgeMs ?? 14_400_000) <= 3_600_000 &&
            (config.opportunities.minFdvUsd ?? defaults.opportunities.minFdvUsd ?? 50_000) <= 10_000;
        config.opportunities.admitHighRisk = (oppCount === 0 && atFloor);
        if (config.opportunities.admitHighRisk) {
            adjustments.push(`OPP admitHighRisk: ON (last resort — count=0 at floor)`);
        }
    } else if (oppOk && oppCount >= OPP_LOW_COUNT_THRESHOLD) {
        config.opportunities.consecutiveEmpty = 0;
        config.opportunities.admitHighRisk = false;
        const tightenMap = {
            minLiquidity: { step: 2500, target: defaults.opportunities.minLiquidity },
            minVolume1h: { step: 1000, target: defaults.opportunities.minVolume1h },
            minPairAgeMs: { step: 1_800_000, target: defaults.opportunities.minPairAgeMs ?? 14_400_000 },
            minFdvUsd: { step: 5000, target: defaults.opportunities.minFdvUsd ?? 50_000 },
            maxFdvUsd: { step: -25_000_000, target: defaults.opportunities.maxFdvUsd ?? 500_000_000 },
        };
        for (const [key, { step, target }] of Object.entries(tightenMap)) {
            const current = config.opportunities[key] ?? target;
            if (key === 'maxFdvUsd') {
                if (current > target) {
                    config.opportunities[key] = Math.max(target, current + step);
                    adjustments.push(`OPP ${key}: ${current} → ${config.opportunities[key]} (tightening)`);
                }
            } else {
                if (current < target) {
                    config.opportunities[key] = Math.min(target, current + step);
                    adjustments.push(`OPP ${key}: ${current} → ${config.opportunities[key]} (tightening)`);
                }
            }
        }
    } else if (oppOk) {
        config.opportunities.consecutiveEmpty = 0;
        config.opportunities.admitHighRisk = false;
    }

    // --- Whale Alerts ---
    // walletsToScan and txLimit are NOT self-healed — escalating them directly drives Helius credit
    // overruns (15 wallets × 5 txs is the current ceiling). Only sampleSize
    // (blue-chip sampling breadth) is allowed to grow, and only after 3 consecutive empty cycles.
    // COST-05: Cached results are skipped — self-heal only reacts to fresh scan results.
    const whaleIsCached = !!diag.steps.whaleAlerts?.cached;
    if (!whaleIsCached && diag.steps.whaleAlerts?.ok && diag.steps.whaleAlerts.count === 0) {
        config.whaleAlerts.consecutiveEmpty = (config.whaleAlerts.consecutiveEmpty || 0) + 1;
        if (config.whaleAlerts.consecutiveEmpty >= 3) {
            if (config.whaleAlerts.sampleSize < 15) {
                config.whaleAlerts.sampleSize = Math.min(15, config.whaleAlerts.sampleSize + 2);
                adjustments.push(`WHALE sampleSize: → ${config.whaleAlerts.sampleSize}`);
            }
        }
    } else if (!whaleIsCached && diag.steps.whaleAlerts?.ok && diag.steps.whaleAlerts.count >= 3) {
        config.whaleAlerts.consecutiveEmpty = 0;
        if (config.whaleAlerts.sampleSize > defaults.whaleAlerts.sampleSize) {
            config.whaleAlerts.sampleSize = Math.max(defaults.whaleAlerts.sampleSize, config.whaleAlerts.sampleSize - 1);
            adjustments.push(`WHALE sampleSize: → ${config.whaleAlerts.sampleSize} (tightening)`);
        }
    } else if (!whaleIsCached && diag.steps.whaleAlerts?.ok) {
        config.whaleAlerts.consecutiveEmpty = 0;
    }
    // When cached: do not modify consecutiveEmpty — let the next fresh scan drive self-heal

    // --- Router weight adjustment for provider failures ---
    if (healthResults) {
        for (const [provider, status] of Object.entries(healthResults)) {
            if (status !== 'ok' && status !== 'no_key' && status !== 'cooldown') {
                // Provider is down — reduce weight
                const currentWeight = config.routerWeights[provider];
                const defaultWeight = RPC_PROVIDERS[provider]?.weight || 25;
                const reduced = Math.max(5, (currentWeight || defaultWeight) - 5);
                if (reduced !== (currentWeight || defaultWeight)) {
                    config.routerWeights[provider] = reduced;
                    adjustments.push(`ROUTER ${provider}: weight → ${reduced} (was ${currentWeight || defaultWeight})`);
                }
            } else if (status === 'ok') {
                // Provider healthy — restore weight toward default
                const currentWeight = config.routerWeights[provider];
                const defaultWeight = RPC_PROVIDERS[provider]?.weight || 25;
                if (currentWeight && currentWeight < defaultWeight) {
                    const restored = Math.min(defaultWeight, currentWeight + 2);
                    config.routerWeights[provider] = restored;
                    if (restored === defaultWeight) delete config.routerWeights[provider]; // remove override
                    adjustments.push(`ROUTER ${provider}: weight → ${restored} (restoring)`);
                }
            }
        }
    }

    // --- Always persist config (so consecutiveEmpty counter accumulates across cycles) ---
    await kv.put('pipeline_config', JSON.stringify(config), { expirationTtl: 7 * 86400 }).catch(() => {});

    // --- Notify on adjustments ---
    if (adjustments.length > 0) {
        config.lastAdjustedAt = Date.now();
        config.adjustmentHistory = [
            { ts: Date.now(), changes: adjustments },
            ...(config.adjustmentHistory || []).slice(0, 4),
        ];
        await kv.put('pipeline_config', JSON.stringify(config), { expirationTtl: 7 * 86400 }).catch(() => {});

        if (env.DISCORD_WEBHOOK_URL) {
            fetch(env.DISCORD_WEBHOOK_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    content: `🔧 **[Self-Heal] Auto-adjusted pipeline config:**\n${adjustments.map(a => `• ${a}`).join('\n')}`,
                }),
            }).catch(() => {});
        }
        console.log(`[Self-Heal] ${adjustments.length} adjustments: ${adjustments.join('; ')}`);
    } else {
        // Always notify with current state so we can debug
        if (env.DISCORD_WEBHOOK_URL) {
            const hasEmpty = (config.overnight.consecutiveEmpty || 0) > 0 || (config.opportunities.consecutiveEmpty || 0) > 0 || (config.whaleAlerts.consecutiveEmpty || 0) > 0;
            if (hasEmpty) {
                fetch(env.DISCORD_WEBHOOK_URL, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        content: `🔍 **[Self-Heal] No adjustments possible** — all thresholds at floor\nCounters: ONG=${config.overnight.consecutiveEmpty}, OPP=${config.opportunities.consecutiveEmpty}, WHALE=${config.whaleAlerts.consecutiveEmpty}\nONG thresholds: gain=${config.overnight.minPriceChange24h}%, vol=${config.overnight.minVolume24h}, buys=${config.overnight.minBuyTxs24h}, ratio=${config.overnight.minBuyRatio}, spike=${config.overnight.minVolumeSpike}\nOPP thresholds: liq=${config.opportunities.minLiquidity}, vol1h=${config.opportunities.minVolume1h}`,
                    }),
                }).catch(() => {});
            }
        }
        console.log(`[Self-Heal] No adjustments needed. Empty counters: ONG=${config.overnight.consecutiveEmpty}, OPP=${config.opportunities.consecutiveEmpty}, WHALE=${config.whaleAlerts.consecutiveEmpty}`);
    }
}


// ---------------------------------------------------------------------------
// Behavioral Analytics & Dashboard Endpoints
// ---------------------------------------------------------------------------

/**
 * POST /analytics/behavioral — Ingest behavioral events from extension
 * Accepts SESSION_SUMMARY, COACHING_INTERACTION, SAFEGUARD_TRIGGERED, etc.
 */
// C4: Numeric validation helper — rejects NaN, Infinity, enforces range
function validateNum(val, fallback = 0, min = null, max = null) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    if (min !== null && n < min) return fallback;
    if (max !== null && n > max) return fallback;
    return n;
}

// M8: clientId format validation
const CLIENT_ID_RE = /^[a-zA-Z0-9_.-]{8,128}$/;

async function handleBehavioralIngest(request, env) {
    // M7: Validate payload size — check header AND parsed body
    const contentLength = parseInt(request.headers.get('content-length') || '0', 10);
    if (contentLength > 1_000_000) {
        return json({ ok: false, error: 'payload_too_large' }, 413);
    }

    let body;
    try { body = await request.json(); } catch (_) {
        return json({ ok: false, error: 'invalid_json' }, 400);
    }

    // M7: Backup size check when Content-Length is missing/spoofed
    try {
        if (JSON.stringify(body).length > 1_000_000) {
            return json({ ok: false, error: 'payload_too_large' }, 413);
        }
    } catch (_) { /* stringify failure = body is not serializable */ }

    // Trust header only for clientId (prevents spoofing via body)
    const clientId = request.headers.get('X-Zero-Client-Id');
    // M8: Format validation
    if (!clientId || !CLIENT_ID_RE.test(clientId)) {
        return json({ ok: false, error: 'invalid_client_id' }, 400);
    }

    const events = body.events || (body.type ? [body] : []);
    if (events.length === 0) return json({ ok: false, error: 'no_events' }, 400);

    let inserted = 0;
    let failed = 0;
    for (const evt of events.slice(0, 50)) { // Cap at 50 events per request
        try {
            const id = evt.eventId || crypto.randomUUID();
            const ts = validateNum(evt.ts, Date.now(), 0);
            const type = evt.type || evt.payload?.type;
            const payload = evt.payload || evt;

            // C4: All numeric fields validated
            if (type === 'SESSION_SUMMARY') {
                await env.TRADES_DB.prepare(`
                    INSERT OR IGNORE INTO session_summaries (id, client_id, event_ts, mode, session_id, duration_min, trade_count, wins, losses, win_rate, realized_pnl_sol, discipline_score, behavior_json, strategy_counts_json, coaching_json, tier)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `).bind(
                    id, clientId, ts,
                    String(payload.mode || 'paper').slice(0, 20),
                    String(payload.sessionId || '').slice(0, 64),
                    validateNum(payload.durationMin, 0, 0, 100000),
                    validateNum(payload.tradeCount, 0, 0, 10000),
                    validateNum(payload.wins, 0, 0, 10000),
                    validateNum(payload.losses, 0, 0, 10000),
                    validateNum(payload.winRate, 0, 0, 100),
                    validateNum(payload.realizedPnlSol, 0),
                    validateNum(payload.disciplineScore, 100, 0, 100),
                    JSON.stringify(payload.behavior || {}).slice(0, 4096),
                    JSON.stringify(payload.strategyCounts || {}).slice(0, 2048),
                    JSON.stringify(payload.coaching || {}).slice(0, 4096),
                    String(payload.tier || 'free').slice(0, 10),
                ).run();
                inserted++;
            } else if (type === 'COACHING_INTERACTION') {
                await env.TRADES_DB.prepare(`
                    INSERT OR IGNORE INTO coaching_events (id, client_id, event_ts, action, trigger_id, confidence, mode)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                `).bind(
                    id, clientId, ts,
                    String(payload.action || 'unknown').slice(0, 20),
                    String(payload.triggerId || 'unknown').slice(0, 50),
                    validateNum(payload.confidence, 0.5, 0, 1),
                    String(payload.mode || 'paper').slice(0, 20),
                ).run();
                inserted++;
            } else if (type === 'SAFEGUARD_TRIGGERED') {
                await env.TRADES_DB.prepare(`
                    INSERT OR IGNORE INTO safeguard_events (id, client_id, event_ts, type, action, time_spent_ms, mode)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                `).bind(
                    id, clientId, ts,
                    String(payload.type || 'unknown').slice(0, 50),
                    String(payload.action || 'unknown').slice(0, 20),
                    validateNum(payload.timeSpentMs, 0, 0, 600000),
                    String(payload.mode || 'paper').slice(0, 20),
                ).run();
                inserted++;
            } else if (['SHARE_GENERATED', 'WHAT_IF_COMPUTED', 'TRADER_PROFILE_UPDATE'].includes(type)) {
                await env.TRADES_DB.prepare(`
                    INSERT OR IGNORE INTO engagement_events (id, client_id, event_ts, type, mode, tier, data_json)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                `).bind(
                    id, clientId, ts,
                    type, String(payload.mode || 'paper').slice(0, 20),
                    String(payload.tier || 'free').slice(0, 10),
                    JSON.stringify(payload).slice(0, 8192),
                ).run();
                inserted++;
            }
        } catch (e) {
            console.error('[behavioral-ingest] Event insert failed:', e?.message);
            failed++;
        }
    }

    // M4: Return ok:false when all events failed
    return json({ ok: inserted > 0 || events.length === 0, inserted, failed, total: events.length });
}

/**
 * GET /api/benchmarks/:type — Percentile distributions for peer comparison
 * Types: discipline, winRate
 */
async function handleBenchmarks(request, env) {
    const url = new URL(request.url);
    const type = url.pathname.split('/').pop();

    if (!['discipline', 'winRate'].includes(type)) {
        return json({ ok: false, error: 'invalid_type' }, 400);
    }

    // Check cache first
    try {
        const cached = await env.TRADES_DB.prepare(
            'SELECT data_json, updated_at FROM benchmark_cache WHERE metric = ?'
        ).bind(type).first();

        if (cached && (Date.now() - cached.updated_at) < 3600000) {
            try {
                return json({ ok: true, ...JSON.parse(cached.data_json), cached: true });
            } catch (e) {
                // M5: Invalidate corrupted cache before recomputing
                console.error('[benchmarks] Cache corruption, invalidating:', e?.message);
                try { await env.TRADES_DB.prepare('DELETE FROM benchmark_cache WHERE metric = ?').bind(type).run(); } catch (_) {}
            }
        }
    } catch (_) { /* cache miss */ }

    const thirtyDaysAgo = Date.now() - (30 * 24 * 60 * 60 * 1000);

    // C7: Use separate prepared statements instead of dynamic column interpolation
    const query = type === 'discipline'
        ? 'SELECT discipline_score as val FROM session_summaries WHERE event_ts > ? AND discipline_score IS NOT NULL ORDER BY discipline_score ASC LIMIT 100000'
        : 'SELECT win_rate as val FROM session_summaries WHERE event_ts > ? AND win_rate IS NOT NULL ORDER BY win_rate ASC LIMIT 100000';

    try {
        // C6: LIMIT 100000 prevents unbounded memory consumption
        const rows = await env.TRADES_DB.prepare(query).bind(thirtyDaysAgo).all();

        const values = (rows?.results || []).map(r => r.val).filter(v => v != null && Number.isFinite(v));
        if (values.length < 10) {
            return json({ ok: true, type, totalTraders: values.length, percentiles: null, message: 'Insufficient data' });
        }

        const pct = (p) => {
            const idx = Math.min(Math.ceil(values.length * p / 100) - 1, values.length - 1);
            return values[Math.max(0, idx)] || 0;
        };
        const result = {
            type,
            totalTraders: values.length,
            percentiles: {
                p10: Math.round(pct(10)),
                p25: Math.round(pct(25)),
                p50: Math.round(pct(50)),
                p75: Math.round(pct(75)),
                p90: Math.round(pct(90)),
            },
            generatedAt: new Date().toISOString(),
        };

        try {
            await env.TRADES_DB.prepare(`
                INSERT OR REPLACE INTO benchmark_cache (metric, data_json, updated_at) VALUES (?, ?, ?)
            `).bind(type, JSON.stringify(result), Date.now()).run();
        } catch (_) { /* cache write failure is non-critical */ }

        return json({ ok: true, ...result });
    } catch (e) {
        console.error('[benchmarks]', e?.message);
        return json({ ok: false, error: 'service_error' }, 500);
    }
}

/**
 * GET /api/cohorts/behavioral — Cohort breakdown by trader profile type
 */
async function handleCohortsBehavioral(request, env) {
    const thirtyDaysAgo = Date.now() - (30 * 24 * 60 * 60 * 1000);

    try {
        // Use json_extract to push aggregation to SQL instead of loading all rows
        const rows = await env.TRADES_DB.prepare(`
            SELECT
                COALESCE(json_extract(behavior_json, '$.profile'), 'Unknown') as profile,
                COUNT(*) as cnt,
                AVG(win_rate) as avg_wr,
                AVG(discipline_score) as avg_disc
            FROM session_summaries WHERE event_ts > ?
            GROUP BY profile
        `).bind(thirtyDaysAgo).all();

        const cohorts = {};
        let totalTraders = 0;
        for (const row of (rows?.results || [])) {
            cohorts[row.profile] = {
                count: row.cnt,
                avgWinRate: +(row.avg_wr || 0).toFixed(1),
                avgDiscipline: Math.round(row.avg_disc || 0),
            };
            totalTraders += row.cnt;
        }

        return json({
            ok: true,
            cohorts,
            totalTraders,
            period: 'last_30_days',
        });
    } catch (e) {
        console.error('[cohorts/behavioral]', e?.message);
        return json({ ok: false, error: 'service_error' }, 500);
    }
}

/**
 * GET /api/cohorts/coaching — Coaching effectiveness by trigger type
 */
async function handleCohortsCoaching(request, env) {
    const thirtyDaysAgo = Date.now() - (30 * 24 * 60 * 60 * 1000);

    try {
        const rows = await env.TRADES_DB.prepare(`
            SELECT trigger_id, action, COUNT(*) as cnt
            FROM coaching_events WHERE event_ts > ?
            GROUP BY trigger_id, action
        `).bind(thirtyDaysAgo).all();

        const triggers = {};
        let totalInteractions = 0;
        for (const row of (rows?.results || [])) {
            const tid = row.trigger_id || 'unknown';
            if (!triggers[tid]) triggers[tid] = { shown: 0, heeded: 0, dismissed: 0 };
            if (row.action === 'shown') triggers[tid].shown += row.cnt;
            else if (row.action === 'heeded') triggers[tid].heeded += row.cnt;
            else if (row.action === 'dismissed') triggers[tid].dismissed += row.cnt;
            totalInteractions += row.cnt;
        }

        return json({
            ok: true,
            triggers,
            totalInteractions,
            period: 'last_30_days',
        });
    } catch (e) {
        console.error('[cohorts/coaching]', e?.message);
        return json({ ok: false, error: 'service_error' }, 500);
    }
}

/**
 * GET /api/metrics/safeguards — Safeguard trigger rates and user responses
 */
async function handleMetricsSafeguards(request, env) {
    const thirtyDaysAgo = Date.now() - (30 * 24 * 60 * 60 * 1000);

    try {
        const rows = await env.TRADES_DB.prepare(`
            SELECT type, action, COUNT(*) as cnt, AVG(time_spent_ms) as avg_time
            FROM safeguard_events WHERE event_ts > ?
            GROUP BY type, action
        `).bind(thirtyDaysAgo).all();

        const safeguards = {};
        for (const row of (rows?.results || [])) {
            const t = row.type || 'unknown';
            if (!safeguards[t]) safeguards[t] = { triggered: 0, proceeded: 0, cancelled: 0, avgTimeSpentMs: 0 };
            if (row.action === 'proceeded') { safeguards[t].proceeded += row.cnt; safeguards[t].avgTimeSpentMs = Math.round(row.avg_time || 0); }
            else if (row.action === 'cancelled') safeguards[t].cancelled += row.cnt;
            safeguards[t].triggered += row.cnt;
        }

        return json({ ok: true, safeguards, period: 'last_30_days' });
    } catch (e) {
        console.error('[metrics/safeguards]', e?.message);
        return json({ ok: false, error: 'service_error' }, 500);
    }
}

/**
 * GET /api/metrics/engagement — Feature usage and viral actions
 */
async function handleMetricsEngagement(request, env) {
    const thirtyDaysAgo = Date.now() - (30 * 24 * 60 * 60 * 1000);

    try {
        const rows = await env.TRADES_DB.prepare(`
            SELECT type, COUNT(*) as cnt
            FROM engagement_events WHERE event_ts > ?
            GROUP BY type
        `).bind(thirtyDaysAgo).all();

        const metrics = {};
        for (const row of (rows?.results || [])) {
            metrics[row.type] = row.cnt;
        }

        return json({ ok: true, metrics, period: 'last_30_days' });
    } catch (e) {
        console.error('[metrics/engagement]', e?.message);
        return json({ ok: false, error: 'service_error' }, 500);
    }
}

/**
 * DELETE /user/data — Purge all server-side data for a client
 */
async function handleDeleteUserData(request, env) {
    // Require license key auth
    const authHeader = request.headers.get('Authorization') || '';
    const licenseKey = authHeader.replace(/^Bearer\s+/, '').trim();
    if (!licenseKey) {
        return json({ ok: false, error: 'unauthorized' }, 401);
    }

    let body;
    try { body = await request.json(); } catch (_) {
        return json({ ok: false, error: 'invalid_json' }, 400);
    }

    const clientId = body.clientId;
    if (!clientId || !CLIENT_ID_RE.test(clientId)) {
        return json({ ok: false, error: 'invalid_client_id' }, 400);
    }

    // C5: Verify license is valid AND the request includes the matching client header
    // This prevents user A from deleting user B's data with A's license key
    const headerClientId = request.headers.get('X-Zero-Client-Id');
    if (!headerClientId || headerClientId !== clientId) {
        return json({ ok: false, error: 'client_id_mismatch' }, 403);
    }

    try {
        const cached = licenseKey.length > 10 ? await env.LICENSE_CACHE.get(`license:${licenseKey}`, 'json') : null;
        if (!cached || !cached.valid) {
            return json({ ok: false, error: 'invalid_license' }, 403);
        }
    } catch (_) {
        return json({ ok: false, error: 'auth_check_failed' }, 500);
    }

    const deleted = {};
    try {
        const r1 = await env.TRADES_DB.prepare('DELETE FROM session_summaries WHERE client_id = ?').bind(clientId).run();
        deleted.sessions = r1?.meta?.changes || 0;
        const r2 = await env.TRADES_DB.prepare('DELETE FROM coaching_events WHERE client_id = ?').bind(clientId).run();
        deleted.coachingEvents = r2?.meta?.changes || 0;
        const r3 = await env.TRADES_DB.prepare('DELETE FROM safeguard_events WHERE client_id = ?').bind(clientId).run();
        deleted.safeguardEvents = r3?.meta?.changes || 0;
        const r4 = await env.TRADES_DB.prepare('DELETE FROM engagement_events WHERE client_id = ?').bind(clientId).run();
        deleted.engagementEvents = r4?.meta?.changes || 0;
    } catch (e) {
        console.error('[delete-user-data]', e?.message);
        return json({ ok: false, error: 'service_error' }, 500);
    }

    console.log(`[DELETE] User data purged for ${clientId.slice(0, 12)}...`, deleted);
    return json({ ok: true, deleted });
}

// ===========================================================================
// ===== Trust scoring (ported from narrative-trust.js) =====
// Ported from: src/modules/core/narrative-trust.js
// parseFullRugcheck ported from: src/services/rugcheck/client.js
// These helpers must stay in exact algorithmic parity with the extension source.
// When changing scoring logic, update BOTH files and note the sync in your commit.
// ===========================================================================

/**
 * Count detected (OK status) links in context.
 * Mirrors the _countDetectedLinks helper in narrative-trust.js.
 * @param {Object|null} context
 * @returns {number}
 */
function _countDetectedLinks(context) {
    if (!context?.links) return 0;
    let count = 0;
    if (context.links.x?.status === STATUS.OK) count++;
    if (context.links.website?.status === STATUS.OK) count++;
    return count;
}

// Trust-score formula version emitted in the response payload so PostHog events
// and downstream consumers can distinguish v1 (universal-70 bug) from v2.
const SCORE_FORMULA_VERSION = '2.0.0';

/**
 * Graded-score lookup. Evaluates a series of [predicate, points] pairs in order;
 * the FIRST predicate that matches contributes its points. Returns 0 if value is
 * null/undefined or if no predicate matches. Used by _calculateScore v2 to grade
 * continuous signals (dev holdings, mint age, follower count, etc.) into bands.
 * @param {number|null|undefined} value
 * @param {Array<[(v: number) => boolean, number]>} ladder
 * @returns {number}
 */
function _grade(value, ladder) {
    if (value == null) return 0;
    for (const [test, points] of ladder) {
        if (test(value)) return points;
    }
    return 0;
}

/**
 * Synthesise a social object from the already-fetched context payload.
 * The extension builds this from SocialX adapter field status; the worker
 * builds it inline from the context response.
 * @param {Object|null} context
 * @returns {Object}
 */
function buildSocialFromContext(context) {
    const xUrl = context?.x?.profile?.url;
    const xStatus = context?.x?.profile?.status;
    return {
        presence: !!xUrl,
        status: xStatus ?? STATUS.MISSING_IDENTIFIER,
        handle: context?.x?.profile?.handle ?? null,
        url: xUrl ?? null,
        activityBucket: 'unknown',
    };
}

/**
 * Parse a raw RugCheck API response into a RugcheckResult shape.
 * Ported from _parseReport in src/services/rugcheck/client.js.
 * Handles all documented RugCheck API quirks (lockers as object, transferFee variants, etc.)
 * @param {Object} data - Raw RugCheck API response
 * @returns {Object} RugcheckResult
 */
function parseFullRugcheck(data) {
    const now = new Date();

    // --- rugged ---
    const rugged = data.rugged === true;

    // --- rugScore ---
    const rugScore = typeof data.score === 'number' ? data.score : null;

    // --- LP lock/burn signals ---
    // API may return lockers as {} (empty object) instead of [] when no lockers exist
    const lockers = Array.isArray(data.lockers) ? data.lockers : [];
    const markets = Array.isArray(data.markets) ? data.markets : [];
    const firstMarket = markets[0] || null;
    const lp = firstMarket?.lp || null;

    let lpLocked = null;
    let lpBurned = null;
    let lpLockedPct = null;
    let lpLockDurationDays = null;

    if (lp != null) {
        // Market data present — default to not-locked/not-burned, upgrade on positive evidence
        lpLocked = false;
        lpBurned = false;

        if (lockers.length > 0) {
            const activeLockers = lockers.filter((l) => (l.lockedPct || 0) > 0);
            if (activeLockers.length > 0) {
                lpLocked = true;
                lpLockedPct = activeLockers.reduce((sum, l) => sum + (l.lockedPct || 0), 0);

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

        // When lockers is empty (API returns {} instead of []), check lp.lpLockedPct directly.
        // >= 99% means burned/locked.
        if (!lpLocked && !lpBurned) {
            const directLpLockedPct = lp.lpLockedPct || 0;
            if (directLpLockedPct >= 99) {
                lpBurned = true;
                lpLocked = true;
                lpLockedPct = directLpLockedPct;
            }
        }

        // Burned: market LP 100% locked AND burn address in lockers (or lockers empty) AND burnedPct > 90
        const burnedPct = lp.burnedPct || 0;
        const marketLpLockedPct = lp.lpLockedPct || 0;
        const BURN_ADDRESSES = new Set([
            '1nc1nerator11111111111111111111111111111111',
            'burnAddressFFfnmkSfZkdBDGph6iZMKnXiGrAL3E',
            'So11111111111111111111111111111111111111112',
        ]);
        const hasBurnLocker =
            lockers.length === 0 ||
            lockers.some((l) => l.address && BURN_ADDRESSES.has(l.address));

        if (marketLpLockedPct === 100 && hasBurnLocker && burnedPct > 90) {
            lpBurned = true;
            lpLocked = true;
        }
    }

    // --- Insider signals ---
    let graphInsidersDetected = null;
    let insiderPct = null;

    if (Array.isArray(data.insiderNetworks)) {
        graphInsidersDetected = data.insiderNetworks.length;
        insiderPct = data.insiderNetworks.reduce((sum, n) => sum + (n.pct || 0), 0);
    } else if (Array.isArray(data.topHolders)) {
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
            (r) => typeof r === 'string' && r.toLowerCase().includes('rugged')
        ).length;
    }

    // --- Transfer fee ---
    // Extension quirk: prefer transferFeeBasisPoints, fall back to .pct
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
        status: 'ok',
        lastFetched: now.toISOString(),
    };
}

/**
 * Calculate trust score from context, social, and rugcheck data.
 * EXACTLY mirrors NarrativeTrust._calculateScore in narrative-trust.js —
 * same weights, same caps, same penalty ids, same return shape.
 * Do NOT deviate from the extension source without updating both files.
 *
 * @param {Object|null} context  - ContextResponseV1 from buildContext()
 * @param {Object|null} social   - Social object from buildSocialFromContext()
 * @param {Object|null} rugcheck - RugcheckResult from parseFullRugcheck()
 * @returns {{ score: number|null, confidence: string, availableSignals: number, totalSignals: number, penalties: string[], multiplier: number }}
 */
function _calculateScore(context, social, rugcheck) {
    // ===== DATA-QUALITY RESOLUTION (FieldStatus-aware) =====
    // Adversarial-agent discipline: null = unknown (fetch failed / unfetched),
    // 0 = verified-zero (fetched successfully, signal confirmed absent). The
    // two MUST be distinguished so a twitter-v24 DoS can't lift the cap by
    // forcing caMentionCount to null.
    const xProfile = context?.x?.profile || {};
    const xStatus = xProfile.enrichmentStatus;
    const xEnriched = xStatus === STATUS.OK || xStatus === STATUS.STALE_CACHED;
    const xFetchFailed = xStatus === STATUS.PROVIDER_ERROR || xStatus === STATUS.RATE_LIMITED;

    const accountAge_verified = xEnriched && xProfile.accountAgeDays != null
        ? xProfile.accountAgeDays : null;
    const caMentions_verified = xEnriched && xProfile.caMentionCount != null
        ? xProfile.caMentionCount : null;
    const caInBio = xProfile.caInBio;
    const followerCount = xProfile.followerCount || 0;
    const botLikelihoodScore = xProfile.botLikelihoodScore;

    const dev = context?.dev || {};
    const mintAgeDays = dev.mintAgeDays;
    const mintAgeHours = mintAgeDays != null ? mintAgeDays * 24 : null;
    const devHoldingsPct = dev.devHoldingsPct;
    const holderConcentrationPct = dev.holderConcentrationPct; // top-10 wallet % (incl. LP)

    const liquidityUsd = context?.token?.liquidity;

    // insiderPct = sum of detected insider-network percentages from RugCheck.
    // This is the bundle-supply % flagged by post-rug forensic analysis as the
    // #1 empirical rug predictor (LIBRA 84% in 3 wallets, WOLF 82% bundled at launch).
    const insiderPct = rugcheck?.insiderPct;

    const penalties = [];

    // ===== TIER 0: HARD DISQUALIFIERS =====
    // Confirmed rugged -> instant 0. Honeypot fee -> ceiling 15. These short-circuit.
    if (rugcheck?.rugged === true) {
        return {
            score: 0, confidence: 'high', band: 'danger',
            tier0Reason: 'rugged', multiplier: 0,
            penalties: ['rugged'],
            availableSignals: 0, totalSignals: 0, coverage: 1,
            formulaVersion: SCORE_FORMULA_VERSION,
        };
    }
    if ((rugcheck?.transferFeePct || 0) >= 5) {
        return {
            score: 15, confidence: 'high', band: 'danger',
            tier0Reason: 'transfer_fee', multiplier: 1,
            penalties: ['transfer_fee'],
            availableSignals: 0, totalSignals: 0, coverage: 1,
            formulaVersion: SCORE_FORMULA_VERSION,
        };
    }
    // Ceiling-based Tier-0: serial rugger, fresh-concentrated launch, bundle attack,
    // and extreme holder concentration. Each lowers the score ceiling without
    // killing it entirely (a token with a bad ceiling but other positive signals
    // still scores in the danger band — communicates "high risk" without 0).
    let ceiling = null;
    let tier0Reason = null;
    if ((rugcheck?.creatorRuggedTokens || 0) >= 2) {
        ceiling = 25;
        tier0Reason = 'serial_rugger';
    }
    if (mintAgeHours != null && mintAgeHours < 1 && (devHoldingsPct ?? 0) > 30) {
        ceiling = Math.min(ceiling ?? 100, 30);
        tier0Reason = tier0Reason || 'fresh_concentrated';
    }
    // Bundle attack — RugCheck-detected insider networks holding >50% of supply.
    // Forensic agent: LIBRA had 84% in 3 wallets pre-rug; WOLF had 82% bundled.
    if (insiderPct != null && insiderPct > 50) {
        ceiling = Math.min(ceiling ?? 100, 20);
        tier0Reason = tier0Reason || 'bundled_supply';
    }
    // Extreme top-10 holder concentration — universal kill-switch per all 3 pro-trader
    // perspectives. Note holderConcentrationPct includes LP, so threshold is higher
    // than a pure-wallet count (LP commonly occupies the largest holder slot).
    if (holderConcentrationPct != null && holderConcentrationPct > 85) {
        ceiling = Math.min(ceiling ?? 100, 30);
        tier0Reason = tier0Reason || 'extreme_concentration';
    }

    // ===== TIERED BASE SCORE (start at 50 neutral) =====
    let base = 50;
    let availableSignals = 0;
    let totalSignals = 0;

    // --- Tier 1: On-chain safety (mint/freeze authority, LP secured) ---
    // Bidirectional: revoked = bonus, active = penalty (asymmetry punishes bad explicitly).
    //
    // matScale: pump.fun bonding-curve launches revoke mint/freeze by default — so
    // a 1-day-old pump.fun token shows the same "safe" signature as a 2-year-old
    // verified project. Scale Tier 1 credit by token maturity so revocation only
    // counts as strong evidence once the token has survived the launch window.
    // Active authorities still get the full -5/-4 penalty regardless of age.
    const matScale =
        mintAgeDays == null ? 0.5 :
        mintAgeDays > 30 ? 1.0 :
        mintAgeDays > 7 ? 0.6 :
        0.3;
    totalSignals++;
    if (dev.mintAuthority !== undefined) {
        availableSignals++;
        if (dev.mintAuthority === null) base += Math.round(8 * matScale);
        else { base -= 5; penalties.push('mint_active'); }
    }
    totalSignals++;
    if (dev.freezeAuthority !== undefined) {
        availableSignals++;
        if (dev.freezeAuthority === null) base += Math.round(5 * matScale);
        else { base -= 4; penalties.push('freeze_active'); }
    }
    totalSignals++;
    if (rugcheck?.lpBurned != null || rugcheck?.lpLocked != null) {
        availableSignals++;
        const lpSecured = rugcheck.lpBurned === true ||
            (rugcheck.lpLocked === true && (rugcheck.lpLockDurationDays || 0) > 30);
        if (lpSecured) base += 7;
        else { base -= 8; penalties.push('lp_unsecured'); }
    }

    // --- Tier 2: Moderate (dev holdings, insider networks, rugScore) ---
    totalSignals++;
    if (devHoldingsPct != null) {
        availableSignals++;
        base += _grade(devHoldingsPct, [
            [v => v < 5, +8],
            [v => v < 10, +5],
            [v => v < 20, 0],
            [v => v < 30, -4],
            [v => true, -8],
        ]);
    }
    totalSignals++;
    if (rugcheck?.graphInsidersDetected != null) {
        availableSignals++;
        base += _grade(rugcheck.graphInsidersDetected, [
            [v => v === 0, +6],
            [v => v <= 1, +2],
            [v => v <= 3, -3],
            [v => true, -6],
        ]);
    }
    totalSignals++;
    if (rugcheck?.rugScore != null) {
        availableSignals++;
        base += _grade(rugcheck.rugScore, [
            [v => v < 200, +6],
            [v => v < 400, +2],
            [v => v < 700, -3],
            [v => true, -6],
        ]);
    }
    // Insider/bundle supply % (sub-Tier-0 threshold — Tier-0 caps it >50%).
    // Empirically the #1 rug predictor per forensic agent. Sub-50% bundle is still
    // a real risk signal but doesn't fully cap the score.
    totalSignals++;
    if (insiderPct != null) {
        availableSignals++;
        base += _grade(insiderPct, [
            [v => v < 5, +5],
            [v => v < 15, +1],
            [v => v < 30, -5],
            [v => true, -10],
        ]);
    }
    // Top-10 holder concentration (incl. LP). Asymmetric grading: for tokens
    // with mintAge < 7d, "well-distributed top-10" can be sybil distribution
    // (many wallets owned by same actor) — don't reward it. But still penalize
    // genuine concentration. Mature tokens get the full bonus/penalty range.
    totalSignals++;
    if (holderConcentrationPct != null) {
        availableSignals++;
        if (mintAgeDays != null && mintAgeDays < 7) {
            base += _grade(holderConcentrationPct, [
                [v => v < 50, 0],
                [v => v < 70, -3],
                [v => true, -8],
            ]);
        } else {
            base += _grade(holderConcentrationPct, [
                [v => v < 30, +6],
                [v => v < 50, +2],
                [v => v < 70, -3],
                [v => true, -8],
            ]);
        }
    }

    // --- Tier 3: Maturity (mint age, liquidity) — THE BONK FIX ---
    // mintAge is evidence in itself; an established token that hasn't rugged
    // is empirically less likely to. This replaces the v1 cap-on-missing-X.
    totalSignals++;
    if (mintAgeDays != null) {
        availableSignals++;
        base += _grade(mintAgeDays, [
            [v => v > 365, +10],
            [v => v > 90, +7],
            [v => v > 30, +3],
            [v => v > 7, 0],
            [v => true, -5],
        ]);
    }
    totalSignals++;
    if (liquidityUsd != null) {
        availableSignals++;
        base += _grade(liquidityUsd, [
            [v => v > 500000, +5],
            [v => v > 100000, +3],
            [v => v > 25000, +1],
            [v => true, 0],
        ]);
    }

    // --- Tier 4: Social evidence (never gates; skipped if not verified) ---
    // X presence: real negative signal for tokens with no X at all.
    // Differentiate verified vs unverified: a URL that resolved to a real user
    // account (xEnriched) is a stronger signal than a URL that exists but
    // couldn't be enriched (community link, invalid handle, etc.).
    totalSignals++;
    if (social?.status !== STATUS.NOT_SUPPORTED) {
        availableSignals++;
        if (social?.presence === true) {
            base += xEnriched ? 3 : 1;
        } else {
            base -= 3;
        }
    }
    totalSignals++;
    if (accountAge_verified != null) {
        availableSignals++;
        base += _grade(accountAge_verified, [
            [v => v > 365, +5],
            [v => v > 90, +3],
            [v => v > 30, +1],
            [v => true, -2],
        ]);
    }
    // CA-mention signal is age-gated: for tokens >180 days old, the dev's recent
    // tweets are about price/community, not the contract. BONK/WIF dev teams
    // transitioned to DAOs years ago. Counting "0 mentions" as a signal at all
    // wrongly penalizes long-established projects.
    if (mintAgeDays == null || mintAgeDays <= 180) {
        totalSignals++;
        if (caMentions_verified !== null) {
            availableSignals++;
            base += _grade(caMentions_verified, [
                [v => v >= 3, +4],
                [v => v >= 1, +2],
                [v => true, 0],
            ]);
        }
    }
    // CA-in-bio requires corroboration (account age >=365d OR caMentions >=1)
    // to defeat the bio-flash attack. Bio alone on a young account doesn't lift score.
    const caInBio_corroborated = caInBio === true && (
        (accountAge_verified ?? 0) >= 365 ||
        (caMentions_verified ?? 0) >= 1
    );
    totalSignals++;
    if (caInBio != null) {
        availableSignals++;
        if (caInBio_corroborated) base += 6;
    }

    // Fresh-and-unverifiable penalty: brand-new token whose X account couldn't be
    // verified (community URL, missing handle, or enrichment failed) is the
    // ALIENS-class pattern — paranoid traders need this NOT to land in the 70s.
    // Distinct from the impersonation multiplier (which targets aged celebrity
    // handles) — this targets "no provenance at all" on a fresh launch.
    if (mintAgeDays != null && mintAgeDays < 7 && !xEnriched) {
        base -= 12;
        penalties.push('fresh_unverifiable');
    }

    let score = Math.max(0, Math.min(100, base));
    let multiplier = 1.0;

    // ===== MULTIPLICATIVE PENALTIES =====
    // Impersonation: established X handle that didn't tweet/pin CA on a fresh launch.
    // GATE: only fires on tokens with mintAge<=30d (or unknown). Bonk-class tokens
    // with mintAge=1000+ days are NOT impersonation candidates — that's just normal
    // for an old project. Threshold lowered to >=10k followers per adversarial agent
    // (modal Solana dev cohort is 10-50k, currently unprotected at >50k).
    if (
        (mintAgeDays == null || mintAgeDays <= 30) &&
        accountAge_verified != null &&
        accountAge_verified > 365 &&
        caMentions_verified === 0 &&
        !caInBio_corroborated
    ) {
        if (followerCount >= 50000) {
            let m = 0.30;
            if (mintAgeHours != null && mintAgeHours < 1) m = 0.65;
            else if (mintAgeHours != null && mintAgeHours < 2) m = 0.55;
            else if (mintAgeHours != null && mintAgeHours < 6) m = 0.45;
            multiplier *= m;
            penalties.push('possible_impersonation_high');
        } else if (followerCount >= 10000) {
            let m = 0.65;
            if (mintAgeHours != null && mintAgeHours < 1) m = 0.85;
            else if (mintAgeHours != null && mintAgeHours < 2) m = 0.78;
            else if (mintAgeHours != null && mintAgeHours < 6) m = 0.72;
            multiplier *= m;
            penalties.push('possible_impersonation_mid');
        }
    }
    // Bot likelihood (kept from v1 — empirically tuned)
    if ((botLikelihoodScore || 0) > 60) {
        multiplier *= 0.7;
        penalties.push('high_bot_likelihood');
    } else if ((botLikelihoodScore || 0) > 40) {
        multiplier *= 0.85;
        penalties.push('elevated_bot_likelihood');
    }

    // ===== APPLY TIER-0 CEILING THEN MULTIPLIER =====
    if (ceiling != null) {
        score = Math.min(score, ceiling);
        if (tier0Reason) penalties.push(tier0Reason);
    }
    let finalScore = Math.max(0, Math.min(100, Math.round(score * multiplier)));

    // ===== CONFIDENCE (separate field — only caps UPSIDE, never floors) =====
    const coverage = totalSignals > 0 ? availableSignals / totalSignals : 0;
    let confidence = coverage >= 0.7 ? 'high' : coverage >= 0.4 ? 'medium' : 'low';
    if (xFetchFailed && confidence === 'high') confidence = 'medium';
    if (confidence === 'low' && finalScore > 75) finalScore = 75;

    const band = finalScore >= 80 ? 'good' : finalScore >= 50 ? 'caution' : 'danger';

    return {
        score: finalScore,
        confidence,
        band,
        tier0Reason,
        multiplier,
        penalties,
        availableSignals,
        totalSignals,
        coverage,
        formulaVersion: SCORE_FORMULA_VERSION,
    };
}

// ===========================================================================
// ===== scoreTokenForFeed — shared scoring pipeline =====
// ===========================================================================

/**
 * Run the full trust-scoring pipeline for a single mint.
 * Shared by handleTrust (HTTP endpoint) and buildOpportunityTokens (cron enrichment).
 * Returns the raw _calculateScore result object on success, or null on total failure.
 *
 * @param {string} mint - Solana token mint address
 * @param {Object} env  - Cloudflare Worker env bindings
 * @param {Object} router - RPC router
 * @returns {Promise<{score:number|null, confidence:string, availableSignals:number, totalSignals:number, penalties:string[], multiplier:number}|null>}
 */
async function scoreTokenForFeed(mint, env, router) {
    const context = await buildContext(mint, env, router).catch(() => null);
    let rugcheck = null;
    try {
        const rcRes = await fetchWithTimeout(
            `https://api.rugcheck.xyz/v1/tokens/${mint}/report`,
            { headers: { Accept: 'application/json' } },
            5000
        );
        if (rcRes.ok) {
            rugcheck = parseFullRugcheck(await rcRes.json());
        }
    } catch (_) {
        // RugCheck failure is non-fatal — score with whatever we have
    }
    const social = buildSocialFromContext(context);
    return _calculateScore(context, social, rugcheck);
}

// ===========================================================================
// ===== handleSessionClose — POST /extension/session-close =====
// ===========================================================================

/**
 * Compute hourly buckets from SELL trades, keyed by UTC hour (0-23).
 * Returns a sparse object — only hours with trades are present.
 * Dashboard aggregates these across sessions; UTC is the storage contract.
 */
function computeHourlyBuckets(trades) {
    const sells = (trades || []).filter(t => t.side === 'SELL');
    const buckets = {};
    for (const trade of sells) {
        const hour = new Date(trade.ts).getUTCHours();
        if (!buckets[hour]) buckets[hour] = { pnl: 0, trades: 0, wins: 0, losses: 0 };
        buckets[hour].trades++;
        buckets[hour].pnl += trade.realizedPnlSol || 0;
        if ((trade.realizedPnlSol || 0) > 0) buckets[hour].wins++;
        else if ((trade.realizedPnlSol || 0) < 0) buckets[hour].losses++;
    }
    return buckets;
}

/**
 * Compute MCap buckets from SELL trades using 5 ranges.
 * Trades without marketCapUsdAtFill (missing or 0) are skipped.
 * All 5 buckets are always present in the returned object.
 */
const MCAP_RANGES = [
    { label: '<1M', max: 1e6 },
    { label: '1-5M', max: 5e6 },
    { label: '5-20M', max: 20e6 },
    { label: '20-100M', max: 100e6 },
    { label: '>100M', max: Infinity },
];
function computeMcapBuckets(trades) {
    const sells = (trades || []).filter(t => t.side === 'SELL' && (t.marketCapUsdAtFill || 0) > 0);
    const buckets = {};
    for (const { label } of MCAP_RANGES) {
        buckets[label] = { pnl: 0, trades: 0, wins: 0, losses: 0, winRate: 0 };
    }
    for (const trade of sells) {
        const mc = trade.marketCapUsdAtFill || 0;
        for (const range of MCAP_RANGES) {
            if (mc <= range.max) {
                const b = buckets[range.label];
                b.trades++;
                b.pnl += trade.realizedPnlSol || 0;
                if ((trade.realizedPnlSol || 0) > 0) b.wins++;
                else if ((trade.realizedPnlSol || 0) < 0) b.losses++;
                break;
            }
        }
    }
    for (const b of Object.values(buckets)) {
        b.winRate = b.trades > 0 ? (b.wins / b.trades) * 100 : 0;
    }
    return buckets;
}

function computeExtendedMetrics(trades, equityHistory) {
    const sells = (trades || []).filter(t => t.side === 'SELL');

    // Max drawdown from equity history
    let maxDrawdown = 0;
    if (Array.isArray(equityHistory) && equityHistory.length > 0) {
        let peak = equityHistory[0].equity ?? 0;
        for (const point of equityHistory) {
            const eq = point.equity ?? 0;
            if (eq > peak) peak = eq;
            const drawdown = peak - eq;
            if (drawdown > maxDrawdown) maxDrawdown = drawdown;
        }
    }

    const holdsWithTime = sells.filter(t => (t.holdTimeMs || 0) > 0);
    const avgHoldTimeMs = holdsWithTime.length > 0
        ? Math.round(holdsWithTime.reduce((sum, t) => sum + (t.holdTimeMs || 0), 0) / holdsWithTime.length)
        : 0;

    const pnls = sells.map(t => t.realizedPnlSol || 0);
    const bestTradeSol = pnls.length > 0 ? Math.max(...pnls) : 0;
    const worstTradeSol = pnls.length > 0 ? Math.min(...pnls) : 0;

    // Payoff ratio = avg win / |avg loss|. Null when there are no wins or no losses.
    // The dashboard renders null as "—" (em dash), NEVER as "0x" or "∞".
    const winPnls = pnls.filter(p => p > 0);
    const lossPnls = pnls.filter(p => p < 0);
    let payoffRatio = null;
    if (winPnls.length > 0 && lossPnls.length > 0) {
        const avgWin = winPnls.reduce((a, b) => a + b, 0) / winPnls.length;
        const avgLoss = lossPnls.reduce((a, b) => a + b, 0) / lossPnls.length;
        if (avgLoss !== 0) {
            payoffRatio = avgWin / Math.abs(avgLoss);
        }
    }

    return { maxDrawdown, avgHoldTimeMs, bestTradeSol, worstTradeSol, payoffRatio };
}

/**
 * POST /extension/session-close
 * Body: { instanceId, sessionId, mode, startTime, endTime, realizedPnlSol,
 *         disciplineScore, equityHistory, trades, behavior, tier }
 * Upserts session_summaries with server-computed extended metrics.
 * Uses session_id as idempotency key (INSERT OR REPLACE) — safe to retry.
 */
async function handleSessionClose(request, env) {
    try {
        const body = await request.json();
        if (!body || !body.sessionId) {
            return new Response(JSON.stringify({ ok: false, error: 'missing_session_id' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
        }

        const { maxDrawdown, avgHoldTimeMs, bestTradeSol, worstTradeSol, payoffRatio } = computeExtendedMetrics(body.trades, body.equityHistory);
        const hourlyBuckets = computeHourlyBuckets(body.trades);
        const mcapBuckets = computeMcapBuckets(body.trades);

        const sells = (body.trades || []).filter(t => t.side === 'SELL');
        const winCount = sells.filter(t => (t.realizedPnlSol || 0) > 0).length;
        const lossCount = sells.filter(t => (t.realizedPnlSol || 0) < 0).length;
        const winRate = sells.length > 0 ? winCount / sells.length : 0;
        const durationMin = body.startTime && body.endTime ? Math.max(0, Math.round((body.endTime - body.startTime) / 60000)) : 0;
        const clientId = body.instanceId || 'unknown';

        // INSERT OR REPLACE using composite id (client_id:session_id) — idempotent retries
        await env.TRADES_DB.prepare(`
            INSERT OR REPLACE INTO session_summaries (
                id, client_id, event_ts, mode, session_id,
                duration_min, trade_count, wins, losses, win_rate,
                realized_pnl_sol, discipline_score, behavior_json, strategy_counts_json, coaching_json, tier,
                max_drawdown_sol, avg_hold_time_ms, best_trade_sol, worst_trade_sol, payoff_ratio,
                equity_curve_json, raw_trades_json,
                hourly_buckets_json, mcap_buckets_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).bind(
            `${clientId}:${body.sessionId}`,
            clientId,
            body.endTime || Date.now(),
            body.mode || 'paper',
            body.sessionId,
            durationMin,
            body.trades?.length || 0,
            winCount,
            lossCount,
            winRate,
            body.realizedPnlSol || 0,
            body.disciplineScore || 100,
            JSON.stringify(body.behavior || {}),
            null,  // strategy_counts_json — not computed in Phase 9
            null,  // coaching_json — not computed in Phase 9
            body.tier || 'free',
            maxDrawdown,
            avgHoldTimeMs,
            bestTradeSol,
            worstTradeSol,
            payoffRatio,
            JSON.stringify(body.equityHistory || []),
            JSON.stringify(body.trades || []),
            JSON.stringify(hourlyBuckets),
            JSON.stringify(mcapBuckets),
        ).run();

        // Phase 52 (52-02): also persist a compact KV snapshot for the 52-03 report
        // cron sweep (keyed by instanceId, 72h TTL). Best-effort — never fails the close.
        try { await writeSessionSnapshot(env, body); } catch (e) { console.warn('[session-close] snapshot write failed:', e?.message); }

        return new Response(JSON.stringify({ ok: true, sessionId: body.sessionId }), {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
        });
    } catch (err) {
        console.error('[session-close] error:', err);
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { 'Content-Type': 'application/json' } });
    }
}

/**
 * Persist a compact per-instance session snapshot for the 52-03 report cron sweep.
 * Keyed `session_snapshot:<instanceId>` in MARKET_PULSE_KV, 72h TTL. Stores the
 * PRECOMPUTED debrief fields so the sweep builds the report by TRUSTING them — it
 * does NOT recompute computeDebriefModel server-side (single-tier per RESEARCH
 * responsibility map). PII-free: keyed by instanceId, carries no email.
 * @returns {Promise<{ok:boolean,error?:string,status:number}>}
 */
/**
 * Precompute the report hook + numbers at snapshot WRITE time (when trades are
 * available). The 52-03 sweep TRUSTS these — it never recomputes at sweep time.
 * Mirrors the D-12 thresholds in the extension's computeDebriefModel.
 */
function computeReportHook(body) {
    const trades = Array.isArray(body.trades) ? body.trades : [];
    const sells = trades.filter((t) => t && t.side === 'SELL');
    const startEquity = body.startEquity != null ? body.startEquity : 10;
    const peakEquity = body.peakEquity != null ? body.peakEquity : startEquity;
    const eh = Array.isArray(body.equityHistory) ? body.equityHistory : [];
    const lastEq = eh.length ? (eh[eh.length - 1].equity ?? eh[eh.length - 1].e) : undefined;
    const closeEquity = lastEq != null ? lastEq : (startEquity + (body.realizedPnlSol || 0));
    const peakGainSol = Math.max(0, peakEquity - startEquity);
    const givebackSol = Math.max(0, peakEquity - closeEquity);
    const givebackPct = peakGainSol > 0 ? (givebackSol / peakGainSol) * 100 : 0;
    const bestWinSol = sells.length ? Math.max(0, ...sells.map((t) => t.realizedPnlSol || 0)) : 0;
    let hookType;
    if (peakGainSol > 0.1 && givebackPct > 40) hookType = 'giveback';
    else if (bestWinSol > 0.05) hookType = 'best_win';
    else hookType = 'percentile';
    const topTrades = sells
        .slice()
        .sort((a, b) => (b.realizedPnlSol || 0) - (a.realizedPnlSol || 0))
        .slice(0, 3)
        .map((t) => ({ symbol: t.symbol || '—', side: t.side || 'SELL', realizedPnlSol: t.realizedPnlSol || 0 }));
    return { hookType, peakGainSol, givebackSol, givebackPct, bestWinSol, closeEquity, topTrades };
}

async function writeSessionSnapshot(env, body) {
    if (!env || !env.MARKET_PULSE_KV) return { ok: false, error: 'kv_unbound', status: 500 };
    const instanceId = body && body.instanceId;
    const sessionId = body && body.sessionId;
    if (!instanceId || !sessionId) return { ok: false, error: 'missing_instance_or_session', status: 400 };

    const trades = Array.isArray(body.trades) ? body.trades : [];
    const hook = computeReportHook(body);
    const snapshot = {
        instanceId,
        sessionId,
        mode: body.mode || 'paper',
        startTime: body.startTime || null,
        endTime: body.endTime || Date.now(),
        // Precomputed debrief fields — 52-03 trusts these, never recomputes:
        realized: body.realizedPnlSol || 0,
        disciplineScore: body.disciplineScore != null ? body.disciplineScore : 100,
        tradeCount: trades.length,
        peakEquity: body.peakEquity != null ? body.peakEquity : null,
        startEquity: body.startEquity != null ? body.startEquity : null,
        protectGainsFrequency: body.protectGainsFrequency || 0,
        equityHistory: Array.isArray(body.equityHistory) ? body.equityHistory.slice(-50) : [],
        tier: body.tier || 'free',
        // Precomputed report hook (D-12) + top trades for the Elite breakdown:
        hookType: hook.hookType,
        peakGainSol: hook.peakGainSol,
        givebackSol: hook.givebackSol,
        givebackPct: hook.givebackPct,
        bestWinSol: hook.bestWinSol,
        topTrades: hook.topTrades,
        capturedAt: Date.now(),
    };
    await env.MARKET_PULSE_KV.put(
        `session_snapshot:${instanceId}`,
        JSON.stringify(snapshot),
        { expirationTtl: 72 * 3600 },
    );
    return { ok: true, status: 200 };
}

/**
 * POST /session/snapshot — direct snapshot ingestion (parallel to the
 * /extension/session-close drain, which also writes the snapshot). Stores ONLY;
 * never authorizes a send — the 52-03 cron's consentType filter is the send gate.
 */
async function handleSessionSnapshot(request, env) {
    let body;
    try { body = await request.json(); } catch (_) {
        return json({ ok: false, error: 'invalid_json' }, 400);
    }
    const res = await writeSessionSnapshot(env, body);
    if (!res.ok) return json({ ok: false, error: res.error }, res.status);
    console.log(`[session-snapshot] stored instance=${String(body.instanceId).slice(0, 12)} session=${body.sessionId}`);
    return json({ ok: true });
}

// ===========================================================================
// Forensic-replay session report (52-03) — template + channel-agnostic deliver
// ===========================================================================

const REPORTS_FROM_DEFAULT = 'ZERO <reports@get-zero.xyz>'; // apex (Resend-verified); see 52-03 SUMMARY for the mail.subdomain deviation
const REPORTS_TELEGRAM_BOT = 'Reports_ZEROBOT'; // 52-04: dedicated reports bot (separate from support)

function escapeReportHtml(s) {
    if (s == null) return '';
    return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function _fmtSol(n) {
    const v = Number(n || 0);
    return `${v >= 0 ? '+' : ''}${v.toFixed(2)} SOL`;
}

/** Subject line is hook-adaptive (D-12 / Copywriting Contract). */
function reportSubject(debrief) {
    const d = debrief || {};
    if (d.hookType === 'giveback') return `You were up ${Number(d.peakGainSol || 0).toFixed(2)} SOL. Here's the moment it turned.`;
    if (d.hookType === 'best_win') return `Your best trade today: +${Number(d.bestWinSol || 0).toFixed(2)} SOL.`;
    return `Your discipline beat ${d.percentile ?? d.disciplineScore ?? 0}% of traders today.`;
}

/** Free-tier single gated tease sentence (D-13 / Copywriting Contract). */
function _reportGatedTease(d) {
    if (d.hookType === 'giveback') return `You gave back ${Number(d.givebackSol || 0).toFixed(2)} SOL after your peak.`;
    if (d.hookType === 'best_win') return `You locked in ${Number(d.bestWinSol || 0).toFixed(2)} SOL. See how your exits compared.`;
    return `You held discipline longer than ${d.percentile ?? d.disciplineScore ?? 0}% of sessions we've tracked.`;
}

/**
 * Render the forensic-replay email HTML (table-based, 560px). Hook → scorecard →
 * gated-tease/elite-detail → CTA → footer (D-15). Detail gated by opts.isFreeUser
 * (D-13). Forbidden vocabulary (FOMO/tilt/ROI/profit/get-rich) is never emitted.
 */
function renderForensicReportHtml(debrief, opts = {}) {
    const d = debrief || {};
    const isFree = opts.isFreeUser !== false; // default to gated (safer)
    const headline = escapeReportHtml(reportSubject(d));
    const realized = Number(d.realizedSol || 0);
    const realizedColor = realized >= 0 ? '#00ff88' : '#ef4444';
    const sub = `${escapeReportHtml(d.sessionDateStr || '')} · ${Number(d.durationMin || 0)} min session · ${Number(d.tradeCount || 0)} trades`;

    const givebackCell = d.hookType === 'giveback'
        ? `<td style="padding:0 14px;border-right:1px solid #333"><div style="font-size:22px;font-weight:700;color:#ef4444;font-family:monospace">${escapeReportHtml(Number(d.givebackSol || 0).toFixed(2))} SOL</div><div style="font-size:12px;color:#888888;text-transform:uppercase;letter-spacing:0.8px">Peak give-back</div></td>`
        : '';

    const scorecard = `
      <table cellpadding="0" cellspacing="0" width="100%" style="background:#1a1a1a;border:1px solid #00ff8840;border-radius:8px;margin:16px 0"><tr>
        <td style="padding:20px 14px;border-right:1px solid #333"><div style="font-size:22px;font-weight:700;color:${realizedColor};font-family:monospace">${escapeReportHtml(_fmtSol(realized))}</div><div style="font-size:12px;color:#888888;text-transform:uppercase;letter-spacing:0.8px">Realized</div></td>
        <td style="padding:0 14px;border-right:1px solid #333"><div style="font-size:22px;font-weight:700;color:#e0e0e0;font-family:monospace">${Number(d.disciplineScore ?? 0)}/100</div><div style="font-size:12px;color:#888888;text-transform:uppercase;letter-spacing:0.8px">Discipline</div></td>
        <td style="padding:0 14px"><div style="font-size:22px;font-weight:700;color:#e0e0e0;font-family:monospace">${Number(d.tradeCount || 0)}</div><div style="font-size:12px;color:#888888;text-transform:uppercase;letter-spacing:0.8px">Trades</div></td>
        ${givebackCell}
      </tr></table>`;

    let detail;
    if (isFree) {
        detail = `
          <p style="font-size:15px;color:#b0b0b0;font-style:italic;margin:12px 0">${escapeReportHtml(_reportGatedTease(d))}</p>
          <div style="position:relative;background:rgba(20,20,20,0.88);border-radius:6px;height:120px;text-align:center;line-height:120px"><span style="font-size:12px;color:#e0e0e0;font-weight:700">Full timeline unlocked with Elite</span></div>`;
    } else {
        const rows = (Array.isArray(d.topTrades) ? d.topTrades : []).map((t) =>
            `<tr><td style="padding:4px 8px;font-family:monospace;font-size:12px;color:#b0b0b0">${escapeReportHtml(t.symbol)}</td><td style="padding:4px 8px;font-family:monospace;font-size:12px;color:#888">${escapeReportHtml(t.side)}</td><td style="padding:4px 8px;font-family:monospace;font-size:12px;color:${(t.realizedPnlSol || 0) >= 0 ? '#00ff88' : '#ef4444'}">${escapeReportHtml(_fmtSol(t.realizedPnlSol))}</td></tr>`,
        ).join('');
        detail = `
          <div data-elite-breakdown="1" style="margin:12px 0">
            <div style="font-size:13px;color:#b0b0b0;margin:8px 0">Peak ◆ ${escapeReportHtml(Number(d.peakGainSol || 0).toFixed(2))} SOL above start · gave back ▼ ${escapeReportHtml(Number(d.givebackSol || 0).toFixed(2))} SOL · closed ● ${escapeReportHtml(_fmtSol(realized))}</div>
            <table cellpadding="0" cellspacing="0" width="100%" style="margin-top:8px">${rows}</table>
          </div>`;
    }

    const trialLine = (isFree && opts.trialActive)
        ? `<p style="font-size:12px;color:#888;text-align:center;margin-top:8px">Your Elite trial has ${Number(opts.trialDaysRemaining || 0)} days left.</p>`
        : (isFree ? `<p style="font-size:12px;color:#888;text-align:center;margin-top:8px">Your trial expired — Elite unlocks the full breakdown.</p>` : '');

    const instanceId = escapeReportHtml(opts.instanceId || '');
    const email = escapeReportHtml(opts.email || '');
    const tgLink = `https://t.me/${encodeURIComponent(REPORTS_TELEGRAM_BOT)}?start=${encodeURIComponent(opts.instanceId || '')}`;
    const unsubUrl = `https://zero-context-api.zerodata1.workers.dev/email/unsubscribe?email=${encodeURIComponent(opts.email || '')}`;

    return `<!doctype html><html><body style="margin:0;background:#0a0a0a"><table cellpadding="0" cellspacing="0" width="100%" style="background:#0a0a0a"><tr><td align="center" style="padding:24px 12px">
      <table cellpadding="0" cellspacing="0" width="560" style="max-width:560px;background:#111;border-radius:8px"><tr><td style="padding:32px 24px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
        <div style="font-size:12px;color:#666666;text-transform:uppercase;letter-spacing:1.5px">ZERO — Session Report</div>
        <h1 style="font-size:24px;font-weight:700;color:#00ff88;line-height:1.2;margin:0 0 8px 0">${headline}</h1>
        <div style="font-size:12px;color:#888;margin:4px 0 0 0">${sub}</div>
        ${scorecard}
        ${detail}
        <div style="text-align:center;margin:24px 0 0">
          <a href="https://get-zero.xyz" style="display:inline-block;background:#00ff88;color:#000;border-radius:6px;padding:16px 28px;font-size:15px;font-weight:700;text-decoration:none">See Your Full Breakdown</a>
        </div>
        ${trialLine}
        <p style="font-size:12px;color:#666;text-align:center;margin:16px 0 0">Prefer Telegram? Link your account for instant delivery.<br><a href="${tgLink}" style="color:#0088cc;font-weight:700;text-decoration:none">Get this on Telegram instead →</a></p>
        <hr style="border:none;border-top:1px solid #222;margin:24px 0">
        <div style="color:#666;font-size:12px;text-align:center">Sent by ZERO · get-zero.xyz<br><a href="${unsubUrl}" style="color:#666">Unsubscribe</a> · <a href="https://get-zero.xyz/privacy" style="color:#666">Privacy Policy</a></div>
        <div style="display:none">${instanceId}${email}</div>
      </td></tr></table>
    </td></tr></table></body></html>`;
}

/**
 * Plain-text rendering (MANDATORY — used as the email text/plain part and reused
 * by 52-04's Telegram adapter). No HTML tags.
 */
function renderForensicReportText(debrief, opts = {}) {
    const d = debrief || {};
    const isFree = opts.isFreeUser !== false;
    const lines = [
        'ZERO — Session Report',
        reportSubject(d),
        '',
        `Realized: ${_fmtSol(d.realizedSol)}  |  Discipline: ${Number(d.disciplineScore ?? 0)}/100  |  Trades: ${Number(d.tradeCount || 0)}`,
    ];
    if (d.hookType === 'giveback') lines.push(`Peak give-back: ${Number(d.givebackSol || 0).toFixed(2)} SOL`);
    lines.push('');
    lines.push(isFree ? 'Full timeline + key moments unlock with Elite.' : 'Full breakdown: see your top trades and the 3 key moments below.');
    lines.push('See your full breakdown: https://get-zero.xyz');
    lines.push('Unsubscribe: https://zero-context-api.zerodata1.workers.dev/email/unsubscribe');
    return lines.join('\n');
}

/**
 * Email delivery adapter (Resend). Carries RFC 8058 List-Unsubscribe headers and
 * sends both html + text parts. A 429 / daily_quota_exceeded returns
 * { ok:false, capped:true } instead of throwing (Pitfall 7).
 */
async function deliverViaEmail(report, env) {
    if (!env || !env.RESEND_API_KEY) return { ok: false, error: 'resend_unconfigured' };
    const unsubUrl = `https://zero-context-api.zerodata1.workers.dev/email/unsubscribe?email=${encodeURIComponent(report.email)}`;
    try {
        const resp = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${env.RESEND_API_KEY}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                from: env.RESEND_FROM_EMAIL || REPORTS_FROM_DEFAULT,
                to: [report.email],
                subject: report.subject,
                html: report.htmlBody,
                text: report.textBody,
                headers: {
                    'List-Unsubscribe': `<${unsubUrl}>`,
                    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
                },
            }),
        });
        if (resp.status === 429) return { ok: false, capped: true, error: 'daily_quota_exceeded' };
        if (!resp.ok) {
            const txt = await resp.text().catch(() => '');
            if (/quota|rate|429/i.test(txt)) return { ok: false, capped: true, error: 'daily_quota_exceeded' };
            return { ok: false, error: `resend_${resp.status}` };
        }
        return { ok: true };
    } catch (e) {
        return { ok: false, error: e?.message || 'send_failed' };
    }
}

/**
 * Channel-agnostic delivery seam (D-19). Email implemented; Telegram stubbed
 * (52-04 fills deliverViaTelegram).
 */
async function deliverReport(report, channel, env) {
    if (channel === 'email') return deliverViaEmail(report, env);
    if (channel === 'telegram') {
        // Look up the chatId for this instance; fall back to email if not linked (D-17/D-19).
        if (!env || !env.EMAIL_LIST || !report || !report.instanceId) return { ok: false, error: 'no_telegram_link' };
        const chatId = await env.EMAIL_LIST.get(`tg:instance:${report.instanceId}`).catch(() => null);
        if (!chatId) return { ok: false, error: 'no_telegram_link' };
        return deliverViaTelegram(chatId, report.textBody, env);
    }
    return { ok: false, error: 'unknown_channel' };
}

// ── Session-report cron sweep (52-03) ─────────────────────────────────────

const REPORT_DAILY_CAP = 95; // Resend free-tier 100/day, with safety margin (D-10)

/**
 * Dedup marker key: sent:<type>:<instanceId>:<YYYY-MM-DD> (D-10).
 * Concrete forms: `sent:forensic:<id>:<date>` (lapsed report) and
 * `sent:digest:<id>:<date>` (end-of-day digest). 48h TTL.
 */
function reportDedupKey(kind, instanceId, today) {
    return `sent:${kind}:${instanceId}:${today}`;
}

/**
 * PURE per-record decision. Returns { action: 'forensic'|'digest'|null, reason }.
 * Filter order (Pitfall 1 — consent gate is #2, before any snapshot work):
 *   1) not unsubscribed  2) consentType includes 'reports'  3) has instanceId
 *   4) has a snapshot   then: lapsed → forensic; active + 22:00 UTC tick → digest.
 */
function classifyReportRecord(rec, snapshot, now, reportLapsedHours, cronHourUtc) {
    if (!rec || rec.unsubscribed) return { action: null, reason: 'unsubscribed_or_missing' };
    if (!rec.consentType || !String(rec.consentType).includes('reports')) return { action: null, reason: 'no_reports_consent' };
    if (!rec.instanceId) return { action: null, reason: 'no_instance' };
    if (!snapshot) return { action: null, reason: 'no_snapshot' };
    const endedAt = snapshot.endTime || snapshot.capturedAt || 0;
    const hoursSinceEnd = (now - endedAt) / 3600000;
    if (hoursSinceEnd >= reportLapsedHours) return { action: 'forensic', reason: 'lapsed' };
    if (cronHourUtc === 22) return { action: 'digest', reason: 'active_eod' };
    return { action: null, reason: 'active_not_eod' };
}

/** Map the trusted precomputed snapshot fields to the report template's debrief shape. */
function buildDebriefFromSnapshot(s) {
    const durationMin = s.startTime && s.endTime ? Math.max(0, Math.round((s.endTime - s.startTime) / 60000)) : 0;
    return {
        hookType: s.hookType || 'percentile',
        peakGainSol: s.peakGainSol || 0,
        givebackSol: s.givebackSol || 0,
        givebackPct: s.givebackPct || 0,
        bestWinSol: s.bestWinSol || 0,
        realizedSol: s.realized || 0,
        disciplineScore: s.disciplineScore != null ? s.disciplineScore : 0,
        tradeCount: s.tradeCount || 0,
        percentile: s.disciplineScore != null ? s.disciplineScore : 0,
        topTrades: Array.isArray(s.topTrades) ? s.topTrades : [],
        durationMin,
        sessionDateStr: '',
    };
}

/** Remote-config-driven lapsed threshold (Q2 — retune without redeploy). Default 24h. */
async function readReportLapsedHours(env) {
    try {
        const rc = await env.MARKET_PULSE_KV.get('remote_config', { type: 'json' });
        const v = rc && Number(rc.reportLapsedHours);
        if (Number.isFinite(v) && v > 0) return v;
    } catch (_) { /* default below */ }
    return 24;
}

/**
 * Hourly sweep: send forensic reports to consented LAPSED users (24h+, config-driven),
 * and a single end-of-day digest to ACTIVE users on the 22:00 UTC tick. Dedup via
 * sent:<type>:<id>:<date> markers; honors the Resend daily cap (returns early, never
 * throws on 429). TRUSTS the precomputed snapshot fields — no server-side recompute.
 */
async function sweepSessionReports(env) {
    if (!env || !env.EMAIL_LIST || !env.MARKET_PULSE_KV) return { ok: false, error: 'kv_unbound' };
    const now = Date.now();
    const today = new Date(now).toISOString().slice(0, 10);
    const cronHourUtc = new Date(now).getUTCHours();
    const reportLapsedHours = await readReportLapsedHours(env);

    const sentCountKey = `email_reports_sent:${today}`;
    let sentToday = parseInt((await env.MARKET_PULSE_KV.get(sentCountKey)) || '0', 10) || 0;

    let sent = 0; let skipped = 0; let capped = false; let cursor;
    while (true) {
        const list = await env.EMAIL_LIST.list({ prefix: 'email:', limit: 100, cursor });
        for (const key of list.keys) {
            if (sentToday >= REPORT_DAILY_CAP) { capped = true; break; }
            const rec = await env.EMAIL_LIST.get(key.name, { type: 'json' }).catch(() => null);
            const snapshot = rec && rec.instanceId
                ? await env.MARKET_PULSE_KV.get(`session_snapshot:${rec.instanceId}`, { type: 'json' }).catch(() => null)
                : null;
            const decision = classifyReportRecord(rec, snapshot, now, reportLapsedHours, cronHourUtc);
            if (!decision.action) { skipped++; continue; }

            const kind = decision.action; // 'forensic' | 'digest'
            const dedupKey = reportDedupKey(kind, rec.instanceId, today);
            if (await env.EMAIL_LIST.get(dedupKey)) { skipped++; continue; }

            const debrief = buildDebriefFromSnapshot(snapshot);
            const isFreeUser = (snapshot.tier || rec.tier || 'free') !== 'paid';
            const report = {
                email: rec.email,
                instanceId: rec.instanceId,
                subject: reportSubject(debrief),
                htmlBody: renderForensicReportHtml(debrief, { isFreeUser, email: rec.email, instanceId: rec.instanceId, trialActive: false }),
                textBody: renderForensicReportText(debrief, { isFreeUser }),
                tier: snapshot.tier || 'free',
            };
            const res = await deliverReport(report, 'email', env);
            if (res && res.capped) { capped = true; break; }
            if (res && res.ok) {
                await env.EMAIL_LIST.put(dedupKey, '1', { expirationTtl: 48 * 3600 });
                sentToday++; sent++;
            } else {
                skipped++;
            }
        }
        if (capped || list.list_complete || !list.cursor) break;
        cursor = list.cursor;
    }
    await env.MARKET_PULSE_KV.put(sentCountKey, String(sentToday), { expirationTtl: 24 * 3600 });
    console.log(`[SessionReport] sweep sent=${sent} skipped=${skipped} capped=${capped} cap=${sentToday}/${REPORT_DAILY_CAP}`);
    return { ok: true, sent, skipped, capped };
}

// ── Telegram delivery + linking (52-04) ───────────────────────────────────

const TELEGRAM_INSTANCE_RE = /^inst_[a-z0-9_-]+$/i;

/** Low-level Bot API send. text is report.textBody (guaranteed by 52-03). */
async function deliverViaTelegram(chatId, text, env) {
    if (!env || !env.TELEGRAM_BOT_TOKEN) return { ok: false, error: 'telegram_unconfigured' };
    if (!chatId) return { ok: false, error: 'no_telegram_link' };
    try {
        const resp = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: chatId, text: text || '' }),
        });
        if (!resp.ok) return { ok: false, error: `telegram_${resp.status}` };
        return { ok: true };
    } catch (e) {
        return { ok: false, error: e?.message || 'telegram_send_failed' };
    }
}

/**
 * POST /telegram/webhook — Bot API update handler. Validates the secret-token
 * header (401 on mismatch); on `/start <instanceId>` validates the id and stores
 * the chatId↔instanceId mapping (D-18), then confirms. Non-/start messages no-op 200.
 */
async function handleTelegramWebhook(request, env) {
    if (request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== (env && env.TELEGRAM_WEBHOOK_SECRET)) {
        return json({ ok: false, error: 'unauthorized' }, 401);
    }
    let update;
    try { update = await request.json(); } catch (_) { return json({ ok: true }); }

    const msg = update && update.message;
    const chatId = msg && msg.chat && msg.chat.id;
    const textRaw = (msg && msg.text) || '';
    const m = /^\/start(?:@\w+)?\s+(\S+)/.exec(textRaw);

    if (m && chatId != null && env && env.EMAIL_LIST) {
        const instanceId = m[1];
        // Validate BEFORE storing (Pitfall 3 + the project conventions validate-before-store).
        if (TELEGRAM_INSTANCE_RE.test(instanceId) && instanceId.length < 64) {
            await env.EMAIL_LIST.put(`tg:instance:${instanceId}`, String(chatId));
            await env.EMAIL_LIST.put(`tg:chat:${chatId}`, instanceId);
            console.log(`[Telegram] linked chat=${String(chatId).slice(0, 8)} instance=${instanceId.slice(0, 12)}`);
            await deliverViaTelegram(chatId, '✓ Linked! Your ZERO session reports will arrive here.', env);
        } else {
            console.log('[Telegram] /start with invalid instanceId — ignored');
        }
    }
    return json({ ok: true });
}

// ===========================================================================
// handleInsights — GET /insights — cross-session PnL leak synthesis
// ===========================================================================

async function correlateBehaviorStatic(env, clientId, fieldName) {
    // fieldName is whitelisted at caller (tiltFrequency, fomoTrades, panicSells only)
    const rows = await env.TRADES_DB.prepare(`
        SELECT
            CASE WHEN COALESCE(json_extract(behavior_json, '$.${fieldName}'), 0) > 0 THEN 1 ELSE 0 END as has_behavior,
            AVG(realized_pnl_sol) as avg_pnl,
            COUNT(*) as session_count
        FROM session_summaries
        WHERE client_id = ?
        GROUP BY has_behavior
    `).bind(clientId).all();

    const result = { withCount: 0, withAvg: 0, withoutCount: 0, withoutAvg: 0 };
    for (const row of rows?.results || []) {
        if (row.has_behavior === 1) {
            result.withCount = row.session_count || 0;
            result.withAvg = row.avg_pnl || 0;
        } else {
            result.withoutCount = row.session_count || 0;
            result.withoutAvg = row.avg_pnl || 0;
        }
    }
    return result;
}

async function aggregateHourlyLeaks(env, clientId) {
    const rows = await env.TRADES_DB.prepare(`
        SELECT hourly_buckets_json FROM session_summaries
        WHERE client_id = ? AND hourly_buckets_json IS NOT NULL
    `).bind(clientId).all();

    const agg = {};
    let dataPoints = 0;
    for (const row of rows?.results || []) {
        let buckets = null;
        try { buckets = JSON.parse(row.hourly_buckets_json); } catch (_) { continue; }
        if (!buckets || typeof buckets !== 'object') continue;
        for (const [hourStr, data] of Object.entries(buckets)) {
            const h = parseInt(hourStr, 10);
            if (isNaN(h) || h < 0 || h > 23) continue;
            if (!agg[h]) agg[h] = { pnl: 0, trades: 0 };
            agg[h].pnl += (data?.pnl || 0);
            agg[h].trades += (data?.trades || 0);
            dataPoints += (data?.trades || 0);
        }
    }

    const entries = Object.entries(agg);
    if (entries.length === 0) return null;

    let worstHour = null, worstHourPnl = Infinity;
    let bestHour = null, bestHourPnl = -Infinity;
    for (const [hourStr, data] of entries) {
        if (data.pnl < worstHourPnl) { worstHour = parseInt(hourStr, 10); worstHourPnl = data.pnl; }
        if (data.pnl > bestHourPnl)  { bestHour  = parseInt(hourStr, 10); bestHourPnl  = data.pnl; }
    }
    return { worstHour, worstHourPnl, bestHour, bestHourPnl, dataPoints };
}

async function aggregateMcapLeaks(env, clientId) {
    const rows = await env.TRADES_DB.prepare(`
        SELECT mcap_buckets_json FROM session_summaries
        WHERE client_id = ? AND mcap_buckets_json IS NOT NULL
    `).bind(clientId).all();

    const agg = {};
    for (const row of rows?.results || []) {
        let buckets = null;
        try { buckets = JSON.parse(row.mcap_buckets_json); } catch (_) { continue; }
        if (!buckets || typeof buckets !== 'object') continue;
        for (const [label, data] of Object.entries(buckets)) {
            if (!agg[label]) agg[label] = { pnl: 0, trades: 0 };
            agg[label].pnl += (data?.pnl || 0);
            agg[label].trades += (data?.trades || 0);
        }
    }

    const qualified = Object.entries(agg).filter(([, d]) => d.trades >= 3);
    if (qualified.length === 0) return null;

    let worstBucket = null, worstBucketPnl = Infinity;
    let bestBucket = null, bestBucketPnl = -Infinity;
    for (const [label, data] of qualified) {
        if (data.pnl < worstBucketPnl) { worstBucket = label; worstBucketPnl = data.pnl; }
        if (data.pnl > bestBucketPnl)  { bestBucket  = label; bestBucketPnl  = data.pnl; }
    }
    return { worstBucket, worstBucketPnl, bestBucket, bestBucketPnl };
}

function pickLeakType(behaviorCorrelations, mcapLeak, timeLeak, totalSessions) {
    const candidates = [];
    for (const [name, corr] of Object.entries(behaviorCorrelations)) {
        if (corr.withCount >= 2 && corr.withoutCount >= 2) {
            const delta = corr.withAvg - corr.withoutAvg;
            if (delta < 0) candidates.push({ leakType: name, delta, corr });
        }
    }
    candidates.sort((a, b) => a.delta - b.delta);
    const top = candidates[0];

    if (top) {
        const { leakType, corr } = top;
        const labelMap = { tilt: 'tilt events', fomo: 'FOMO trades', panic: 'panic sells' };
        const label = labelMap[leakType] || leakType;
        const withAvg = corr.withAvg.toFixed(3);
        const withoutAvg = corr.withoutAvg.toFixed(3);
        const withSign = corr.withAvg >= 0 ? '+' : '';
        const withoutSign = corr.withoutAvg >= 0 ? '+' : '';
        return {
            leakType,
            withAvgPnl: corr.withAvg,
            withoutAvgPnl: corr.withoutAvg,
            sessionCount: corr.withCount + corr.withoutCount,
            sentence: `Sessions with ${label} average ${withSign}${withAvg} SOL vs ${withoutSign}${withoutAvg} SOL without.`,
        };
    }

    if (mcapLeak && mcapLeak.worstBucket && mcapLeak.worstBucketPnl < 0) {
        const sign = mcapLeak.worstBucketPnl >= 0 ? '+' : '';
        return {
            leakType: 'mcap',
            withAvgPnl: mcapLeak.worstBucketPnl,
            withoutAvgPnl: mcapLeak.bestBucketPnl,
            sessionCount: totalSessions,
            sentence: `Your ${mcapLeak.worstBucket} MCap trades total ${sign}${mcapLeak.worstBucketPnl.toFixed(3)} SOL — your weakest bucket.`,
        };
    }

    if (timeLeak && timeLeak.worstHour != null && timeLeak.worstHourPnl < 0) {
        const sign = timeLeak.worstHourPnl >= 0 ? '+' : '';
        return {
            leakType: 'time',
            withAvgPnl: timeLeak.worstHourPnl,
            withoutAvgPnl: timeLeak.bestHourPnl,
            sessionCount: totalSessions,
            sentence: `Your worst trading hour is ${timeLeak.worstHour}:00 UTC with ${sign}${timeLeak.worstHourPnl.toFixed(3)} SOL net.`,
        };
    }

    return {
        leakType: null,
        withAvgPnl: 0,
        withoutAvgPnl: 0,
        sessionCount: totalSessions,
        sentence: 'No clear PnL leak detected yet — your patterns look balanced so far.',
    };
}

async function handleInsights(request, env) {
    try {
        const dtAuth = await verifyDashboardToken(request, env);
        if (!dtAuth.ok) {
            const legacyAuth = await authenticateTradeRequest(request, env).catch(() => ({ ok: false }));
            if (!legacyAuth.ok) return withCors(json({ ok: false, error: 'unauthorized' }, 401), request);
        }

        const url = new URL(request.url);
        const clientId = dtAuth.ok ? dtAuth.instanceId : url.searchParams.get('clientId');
        if (!clientId) return withCors(json({ ok: false, error: 'clientId required' }, 400), request);

        const countRow = await env.TRADES_DB.prepare(`
            SELECT COUNT(*) as total FROM session_summaries WHERE client_id = ?
        `).bind(clientId).first();
        const totalSessions = countRow?.total || 0;

        if (totalSessions < 5) {
            return withCors(json({
                ok: true,
                insight: {
                    leakType: null,
                    sentence: `Trade ${totalSessions}/5 sessions to unlock PnL leak analysis.`,
                    withBehaviorAvgPnl: 0,
                    withoutBehaviorAvgPnl: 0,
                    sessionCount: totalSessions,
                    confidence: 'insufficient',
                },
                timeOfDayLeak: null,
                mcapLeak: null,
            }), request);
        }

        // Whitelist: do NOT add revengeTrades — extension does not populate it (research Pitfall 6)
        const BEHAVIOR_FIELDS = { tilt: 'tiltFrequency', fomo: 'fomoTrades', panic: 'panicSells' };
        const behaviorCorrelations = {};
        for (const [leakKey, fieldName] of Object.entries(BEHAVIOR_FIELDS)) {
            try {
                behaviorCorrelations[leakKey] = await correlateBehaviorStatic(env, clientId, fieldName);
            } catch (err) {
                console.warn(`[insights] correlate ${fieldName} failed:`, err?.message);
                behaviorCorrelations[leakKey] = { withCount: 0, withAvg: 0, withoutCount: 0, withoutAvg: 0 };
            }
        }

        const timeLeak = await aggregateHourlyLeaks(env, clientId);
        const mcapLeak = await aggregateMcapLeaks(env, clientId);
        const leak = pickLeakType(behaviorCorrelations, mcapLeak, timeLeak, totalSessions);
        const confidence = leak.leakType ? 'high' : 'low';

        return withCors(json({
            ok: true,
            insight: {
                leakType: leak.leakType,
                sentence: leak.sentence,
                withBehaviorAvgPnl: leak.withAvgPnl,
                withoutBehaviorAvgPnl: leak.withoutAvgPnl,
                sessionCount: leak.sessionCount,
                confidence,
            },
            timeOfDayLeak: timeLeak,
            mcapLeak,
        }), request);
    } catch (err) {
        console.error('[insights] error:', err);
        return withCors(json({ ok: false, error: String(err) }, 500), request);
    }
}

// ===========================================================================
// ===== handleDashboardToken — POST /dashboard/token =====
// ===========================================================================

/**
 * POST /dashboard/token
 * Body: { licenseKey: string, instanceId: string }
 *
 * Verifies the license key via existing handleVerifyMembership logic (covers
 * Whop, crypto ck_ keys, and trial). If valid Elite, issues a short-lived JWT
 * (1 hour) signed with DASHBOARD_JWT_SECRET containing { instanceId, tier }.
 *
 * The dashboard uses this JWT as the Authorization header for /sessions and
 * /sessions/:id. The JWT is the only trust boundary — clientId from query
 * params is verified against the JWT's instanceId claim.
 */
async function handleDashboardToken(request, env) {
    try {
        const body = await request.json().catch(() => null);
        if (!body?.licenseKey || !body?.instanceId) {
            return json({ ok: false, error: 'missing_fields' }, 400);
        }

        const { licenseKey, instanceId } = body;
        const secret = env.DASHBOARD_JWT_SECRET || env.WHOP_CLIENT_SECRET || '';
        if (!secret) return json({ ok: false, error: 'server_misconfigured' }, 500);

        // Reuse existing verify-membership path (handles Whop, crypto, trial)
        const verifyReq = new Request('https://api.get-zero.xyz/verify-membership', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'CF-Connecting-IP': request.headers.get('CF-Connecting-IP') || 'dashboard-token',
            },
            body: JSON.stringify({ licenseKey, instanceId }),
        });
        const verifyRes = await handleVerifyMembership(verifyReq, env);
        const verification = await verifyRes.json().catch(() => null);

        if (!verification?.ok || verification?.tier === 'free') {
            return json({ ok: false, error: 'not_elite', tier: verification?.tier ?? 'free' }, 403);
        }

        const now = Math.floor(Date.now() / 1000);
        const payload = {
            sub: instanceId,
            instanceId,
            tier: verification.tier,
            iat: now,
            exp: now + 8 * 3600, // 8 hours (matches Whop OAuth JWT lifetime)
        };

        const token = await signJwt(payload, secret);
        return json({ ok: true, token, tier: verification.tier, expiresIn: 8 * 3600 });
    } catch (err) {
        console.error('[dashboard-token] error:', err);
        return json({ ok: false, error: 'server_error' }, 500);
    }
}

/**
 * Verify a dashboard JWT from Authorization: Bearer header.
 * Returns { ok, instanceId, tier } or { ok: false, error, status }.
 */
async function verifyDashboardToken(request, env) {
    const secret = env.DASHBOARD_JWT_SECRET || env.WHOP_CLIENT_SECRET || '';
    const authHeader = request.headers.get('Authorization') || '';
    if (!authHeader.startsWith('Bearer ')) return { ok: false, error: 'missing_auth', status: 401 };
    const token = authHeader.slice(7).trim();
    if (!token) return { ok: false, error: 'missing_token', status: 401 };
    const payload = await verifyJwt(token, secret).catch(() => null);
    if (!payload?.instanceId) return { ok: false, error: 'invalid_token', status: 401 };
    if (payload.tier === 'free') return { ok: false, error: 'not_elite', status: 403 };
    return { ok: true, instanceId: payload.instanceId, tier: payload.tier };
}

// ===== handleHealthProviders — GET /health/providers =====
// OPS-01: Returns CB state for all providers + Helius daily credit usage.
// Reads rpcRouter.cb._state (populated by loadAll() before routing).
async function handleHealthProviders(request, env, rpcRouter) {
    const today = new Date().toISOString().slice(0, 10);
    const creditsKey = `helius_daily_credits:${today}`;
    const creditsRecord = env.MARKET_PULSE_KV
        ? await env.MARKET_PULSE_KV.get(creditsKey, 'json').catch(() => null)
        : null;

    const providers = {};
    for (const key of CB_KNOWN_PROVIDERS) {
        const entry = rpcRouter.cb._state.get(key);
        providers[key] = entry
            ? {
                state: entry.state,
                failureCount: entry.failureCount ?? 0,
                lastFailureReason: entry.lastFailureReason ?? null,
                openedAt: entry.openedAt ?? null,
                updatedAt: entry.updatedAt ?? null,
              }
            : {
                state: 'CLOSED',
                failureCount: 0,
                lastFailureReason: null,
                openedAt: null,
                updatedAt: null,
              };
    }

    return json({
        ok: true,
        ts: Date.now(),
        providers,
        heliusCredits: {
            used: creditsRecord?.used ?? 0,
            cap: creditsRecord?.cap ?? 100000,
            date: today,
        },
    });
}

// ===== handleSessionDetail — GET /sessions/:sessionId =====
// ===========================================================================

/**
 * GET /sessions/:sessionId?clientId=<id>
 * Returns the full session row including equity_curve_json and raw_trades_json.
 * Scoped by clientId for security. equity_curve_json and raw_trades_json are NOT
 * returned by the /sessions list endpoint (expensive) — detail endpoint only.
 */
async function handleSessionDetail(request, env) {
    try {
        const url = new URL(request.url);
        const match = url.pathname.match(/^\/sessions\/([^/]+)$/);
        const sessionId = match ? decodeURIComponent(match[1]) : null;
        const clientId = url.searchParams.get('clientId');
        if (!sessionId || !clientId) {
            return new Response(JSON.stringify({ ok: false, error: 'missing_params' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
        }

        const row = await env.TRADES_DB.prepare(`
            SELECT id, event_ts, mode, session_id, duration_min, trade_count, wins, losses, win_rate,
                   realized_pnl_sol, discipline_score, behavior_json, tier,
                   max_drawdown_sol, avg_hold_time_ms, best_trade_sol, worst_trade_sol, payoff_ratio,
                   equity_curve_json, raw_trades_json
            FROM session_summaries
            WHERE client_id = ? AND session_id = ?
            LIMIT 1
        `).bind(clientId, sessionId).first();

        if (!row) {
            return new Response(JSON.stringify({ ok: false, error: 'not_found' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
        }

        let equityCurve = [];
        let rawTrades = [];
        let behavior = {};
        try { equityCurve = JSON.parse(row.equity_curve_json || '[]'); } catch {}
        try { rawTrades = JSON.parse(row.raw_trades_json || '[]'); } catch {}
        try { behavior = JSON.parse(row.behavior_json || '{}'); } catch {}

        return new Response(JSON.stringify({
            ok: true,
            session: {
                sessionId: row.session_id,
                mode: row.mode,
                eventTs: row.event_ts,
                durationMin: row.duration_min,
                tradeCount: row.trade_count,
                wins: row.wins,
                losses: row.losses,
                winRate: row.win_rate,
                realizedPnlSol: row.realized_pnl_sol,
                disciplineScore: row.discipline_score,
                behavior,
                tier: row.tier,
                maxDrawdownSol: row.max_drawdown_sol ?? null,
                avgHoldTimeMs: row.avg_hold_time_ms ?? null,
                bestTradeSol: row.best_trade_sol ?? null,
                worstTradeSol: row.worst_trade_sol ?? null,
                payoffRatio: row.payoff_ratio ?? null,
                equityCurve,
                rawTrades,
            },
        }), {
            status: 200,
            headers: {
                'Content-Type': 'application/json',
                'Access-Control-Allow-Origin': '*',
                'Cache-Control': 'private, max-age=60',
            },
        });
    } catch (err) {
        console.error('[session-detail] error:', err);
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { 'Content-Type': 'application/json' } });
    }
}

// ===========================================================================
// ===== handleLiveStatePost/Get — POST/GET /extension/live-state =====
// ===========================================================================

/**
 * POST /extension/live-state
 * Accepts heartbeat payload from extension and writes to MARKET_PULSE_KV with 300s TTL.
 * Key: live_state:<instanceId>  TTL: 300s (browser-close idle detection via natural expiry)
 * No auth required — instanceId is the namespace key (same pattern as /trial/session).
 */
async function handleLiveStatePost(request, env) {
    if (request.method !== 'POST') {
        return withCors(json({ ok: false, error: 'method_not_allowed' }, 405), request);
    }
    let body;
    try {
        body = await request.json();
    } catch {
        return withCors(json({ ok: false, error: 'invalid_json' }, 400), request);
    }

    const instanceId = body?.instanceId;
    if (!instanceId || typeof instanceId !== 'string' || instanceId.length > 128) {
        return withCors(json({ ok: false, error: 'invalid_instanceId' }, 400), request);
    }

    const serialized = JSON.stringify(body);
    if (serialized.length > 32_000) {
        return withCors(json({ ok: false, error: 'payload_too_large' }, 413), request);
    }

    // Fire-and-forget — do not await so response is immediate
    env.MARKET_PULSE_KV
        .put('live_state:' + instanceId, serialized, { expirationTtl: 300 })
        .catch(() => {});

    return withCors(json({ ok: true }), request);
}

/**
 * GET /extension/live-state?instanceId=<id>
 * Returns the most recent live session payload, or 404 when KV entry has expired.
 */
async function handleLiveStateGet(request, env) {
    const url = new URL(request.url);
    const instanceId = url.searchParams.get('instanceId');
    if (!instanceId || instanceId.length > 128) {
        return withCors(json({ ok: false, error: 'invalid_instanceId' }, 400), request);
    }

    const raw = await env.MARKET_PULSE_KV
        .get('live_state:' + instanceId)
        .catch(() => null);

    if (!raw) {
        return withCors(json({ ok: false, error: 'not_found' }, 404), request);
    }

    let state;
    try {
        state = JSON.parse(raw);
    } catch {
        return withCors(json({ ok: false, error: 'corrupt_state' }, 500), request);
    }

    return withCors(json({ ok: true, state }), request);
}

// ===========================================================================
// ===== handleTrust — GET /trust?ca=<mint> =====
// ===========================================================================

const TRUST_BACKSTOP_TTL = 43200; // 12 hours — last-known-good score survives short-to-medium provider outages

/**
 * Handle GET /trust?ca=<mint>
 * Returns a trust score with full penalty breakdown, sourced from buildContext + RugCheck.
 * Responses are cached in MARKET_PULSE_KV under trust:<mint> with 1800s TTL (hot cache).
 * A secondary trust_backstop:<mint> key (12h TTL) is written on every successful score and
 * read on live-scoring failure — ensuring a stale-but-valid score is returned instead of 503
 * during provider outages (RugCheck, Twitter API throttle, Helius rate limit, etc.).
 *
 * @param {Request} request
 * @param {Object} env
 * @param {Object} router - RPC router passed from fetch handler
 * @returns {Promise<Response>}
 */
async function handleTrust(request, env, router, ctx) {
    const url = new URL(request.url);
    const ca = url.searchParams.get('ca');
    if (!ca || !isValidSolanaAddress(ca)) {
        return withCors(json({ ok: false, error: 'invalid ca' }, 400), request);
    }

    // Helper: schedule a KV write to survive response termination
    const kvWrite = (key, value, opts) => {
        const p = env.MARKET_PULSE_KV.put(key, value, opts).catch(() => {});
        if (ctx?.waitUntil) ctx.waitUntil(p);
    };

    // 1. Hot KV cache check (30-min TTL)
    const cached = await env.MARKET_PULSE_KV
        .get(`trust:${ca}`, 'json')
        .catch(() => null);
    if (cached) {
        return withCors(json({ ...cached, cacheHit: true }), request);
    }

    // 2. Score via shared helper (buildContext + RugCheck + _calculateScore)
    let scoring = null;
    let scoringError = null;
    try {
        scoring = await scoreTokenForFeed(ca, env, router);
    } catch (err) {
        scoringError = err?.message || String(err);
        console.warn(`[Trust] Live scoring threw for ${ca}: ${scoringError}`);
    }

    // 3a. Success path — build result, write hot cache + backstop.
    // cacheVersion: 2 — bumped for Phase 38 public scanner traffic. Clients
    // reading a previous-version payload must refetch fresh once per the project conventions
    // cache-version-invalidation pattern.
    // Hot-cache TTL of 1800s (30 min) is tuned for public traffic: same mint
    // scanned by N users in 30 min hits the cache N-1 times, dedup'ing
    // RugCheck + Helius DAS + twitter-v24 calls into a single upstream fetch.
    if (scoring && scoring.score != null) {
        const result = {
            ok: true,
            ca,
            score: scoring.score,
            confidence: scoring.confidence,
            penalties: scoring.penalties,
            breakdown: {
                availableSignals: scoring.availableSignals,
                totalSignals: scoring.totalSignals,
                multiplier: scoring.multiplier,
            },
            cachedAt: Date.now(),
            cacheHit: false,
            cacheVersion: 2,
        };

        // Hot cache (30-min TTL) — use ctx.waitUntil to survive response termination
        kvWrite(`trust:${ca}`, JSON.stringify(result), { expirationTtl: 1800 });

        // Backstop write (12-h TTL) — only on non-null score, never pollute with partial failures
        kvWrite(`trust_backstop:${ca}`, JSON.stringify({ ...result, backstopAt: Date.now() }), { expirationTtl: TRUST_BACKSTOP_TTL });

        return withCors(json(result), request);
    }

    // 3b. Failure path — try backstop before giving up
    const backstop = await env.MARKET_PULSE_KV
        .get(`trust_backstop:${ca}`, 'json')
        .catch(() => null);
    if (backstop) {
        console.log(`[Trust] Serving backstop for ${ca} (scored at ${backstop.cachedAt ?? backstop.backstopAt})`);
        return withCors(json({ ...backstop, cacheHit: true, fromBackstop: true }), request);
    }

    // 3c. Nothing available — return 503 (not 500) to signal transient unavailability
    console.warn(`[Trust] No live score and no backstop for ${ca}${scoringError ? ` — error: ${scoringError}` : ' — scoreTokenForFeed returned null score'}`);
    return withCors(json({ ok: false, error: 'scoring_unavailable', ca }, 503), request);
}


// ---------------------------------------------------------------------------
// Phase 39 — Referral code registration + lookup, click beacon, install attribution
// See internal planning notes (D-05, D-07, D-08, D-09)
// ---------------------------------------------------------------------------

async function handleReferralCodeRegister(request, env) {
    const body = await request.json().catch(() => ({}));
    const { instanceId, code: rawCode, wallet } = body || {};
    if (!instanceId || typeof instanceId !== 'string' || !instanceId.startsWith('inst_')) {
        return json({ ok: false, error: 'invalid instanceId' }, 400);
    }
    const v = validateReferralCode(rawCode);
    if (!v.ok) return json({ ok: false, error: v.error }, 400);
    if (wallet && !isValidSolanaAddress(wallet)) {
        return json({ ok: false, error: 'invalid wallet' }, 400);
    }

    // Duplicate-code check (forward view)
    const existing = await env.REFERRAL_CODES.get(`code:${v.code}`);
    if (existing) {
        let parsed = null;
        try { parsed = JSON.parse(existing); } catch (_) { parsed = null; }
        if (parsed && parsed.instanceId === instanceId) {
            // Idempotent retry from same instance
            return json({ ok: true, code: v.code, idempotent: true, cacheVersion: 1 });
        }
        return json({ ok: false, error: 'code already taken' }, 409);
    }

    // Per-instance code lock (reverse view) — codes are permanent in v1 (D-06)
    const reverse = await env.REFERRAL_CODES.get(`instance:${instanceId}`);
    if (reverse && reverse !== v.code) {
        return json({ ok: false, error: 'instance already has a code', existing: reverse }, 409);
    }

    const record = { instanceId, wallet: wallet || null, createdAt: Date.now() };
    await env.REFERRAL_CODES.put(`code:${v.code}`, JSON.stringify(record));
    await env.REFERRAL_CODES.put(`instance:${instanceId}`, v.code);
    return json({ ok: true, code: v.code, cacheVersion: 1 });
}

async function handleReferralCodeLookup(request, env) {
    const url = new URL(request.url);
    const instanceId = url.searchParams.get('instanceId');
    if (!instanceId) return json({ ok: false, error: 'missing instanceId' }, 400);
    const code = await env.REFERRAL_CODES.get(`instance:${instanceId}`);
    if (!code) return json({ ok: true, code: null, cacheVersion: 1 });
    const recRaw = await env.REFERRAL_CODES.get(`code:${code}`);
    let rec = null;
    try { rec = recRaw ? JSON.parse(recRaw) : null; } catch (_) { rec = null; }
    return json({
        ok: true,
        code,
        wallet: rec?.wallet || null,
        createdAt: rec?.createdAt || null,
        cacheVersion: 1,
    });
}

async function handleRBeacon(request, env) {
    const body = await request.json().catch(() => ({}));
    const { code, ip, ua } = body || {};
    if (!code) return json({ ok: false, error: 'missing code' }, 400);
    const v = validateReferralCode(code);
    if (!v.ok) return json({ ok: false, error: v.error }, 400);
    const exists = await env.REFERRAL_CODES.get(`code:${v.code}`);
    if (!exists) return json({ ok: false, error: 'unknown code' }, 404);

    // Prefer body-supplied ip/ua (server-side relay from /r/[code]); fall back to request headers.
    const effectiveIp = ip || extractClientIp(request);
    const effectiveUa = ua || request.headers.get('user-agent') || '';
    const salt = getAttributionSalt(env);
    const ipHash = await hashIp(effectiveIp, salt);
    const uaHash = await hashUa(effectiveUa, salt);
    const ts = Date.now();
    await env.ATTRIBUTION_LEDGER.put(
        `click:${ipHash}:${uaHash}:${ts}`,
        JSON.stringify({ code: v.code, ts }),
        { expirationTtl: 86400 }
    );
    return json({ ok: true, cacheVersion: 1 });
}

async function handleAttributionMatch(request, env) {
    const body = await request.json().catch(() => ({}));
    const { instanceId } = body || {};
    if (!instanceId || typeof instanceId !== 'string' || !instanceId.startsWith('inst_')) {
        return json({ ok: false, error: 'missing or invalid instanceId' }, 400);
    }

    // Idempotent: if we've already attempted attribution for this install, return cached result.
    // Phase 48: when the cached match triggered a trial extension, re-read TRIAL_STATE so
    // daysRemaining reflects current time (stale cached daysRemaining would mislead the client).
    const cached = await env.INSTALL_ATTRIBUTION.get(`install:${instanceId}`);
    if (cached) {
        let parsed = null;
        try { parsed = JSON.parse(cached); } catch (_) { parsed = null; }
        if (parsed) {
            const body = { ok: true, ...parsed, cached: true, cacheVersion: 1 };
            if (parsed.matched && parsed.trialExtended) {
                try {
                    const tr = await env.TRIAL_STATE.get(
                        `trial:${instanceId}`, { type: 'json' }
                    );
                    if (tr && tr.expiresAt) {
                        const msRemaining = tr.expiresAt - Date.now();
                        body.tier = 'elite';
                        body.trial = {
                            active: msRemaining > 0,
                            daysRemaining: Math.max(0, Math.ceil(msRemaining / 86400000)),
                            daysLimit: 30,
                            expiresAt: tr.expiresAt,
                            expired: msRemaining <= 0,
                        };
                    }
                } catch (_) { /* non-fatal */ }
            }
            return json(body);
        }
    }

    const rawIp = extractClientIp(request);
    const rawUa = request.headers.get('user-agent') || '';
    const salt = getAttributionSalt(env);
    const ipHash = await hashIp(rawIp, salt);
    const uaHash = await hashUa(rawUa, salt);

    // Look for any click with the same fingerprint within the 24h ledger window
    const exactList = await env.ATTRIBUTION_LEDGER.list({ prefix: `click:${ipHash}:${uaHash}:`, limit: 10 });
    let matchedCode = null;
    let matchedAt = null;
    let method = 'none';
    if (exactList.keys.length > 0) {
        // Newest entry wins (timestamp suffix sorts lexically because zero-padded ms)
        const newest = exactList.keys.slice().sort((a, b) => b.name.localeCompare(a.name))[0];
        const entryRaw = await env.ATTRIBUTION_LEDGER.get(newest.name);
        if (entryRaw) {
            try {
                const entry = JSON.parse(entryRaw);
                matchedCode = entry.code;
                matchedAt = entry.ts;
                method = 'fingerprint-exact';
            } catch (_) { /* malformed ledger entry — skip */ }
        }
    }

    if (!matchedCode) {
        const result = { matched: false, attemptedAt: Date.now() };
        await env.INSTALL_ATTRIBUTION.put(
            `install:${instanceId}`,
            JSON.stringify(result),
            { expirationTtl: 30 * 86400 }
        );
        return json({ ok: true, matched: false, cacheVersion: 1 });
    }

    // Resolve referrer instanceId from forward code map
    const referrerRaw = await env.REFERRAL_CODES.get(`code:${matchedCode}`);
    let referrer = null;
    try { referrer = referrerRaw ? JSON.parse(referrerRaw) : null; } catch (_) { referrer = null; }
    const result = {
        matched: true,
        referrer_code: matchedCode,
        referrer_instance_id: referrer?.instanceId || null,
        matched_at: matchedAt,
        method,
    };

    // Phase 48 — extend invitee's trial to 30 days when attribution matches.
    // Only extends an existing trial; if no trial yet, /promo/redeem will see
    // the INSTALL_ATTRIBUTION record below and grant 30 days at redeem time.
    // Extension is upgrade-only — never shorten.
    const REFERRAL_TRIAL_DURATION_MS = 30 * 24 * 60 * 60 * 1000;
    let trialPayload = null;
    try {
        const trialRecord = await env.TRIAL_STATE.get(
            `trial:${instanceId}`, { type: 'json' }
        );
        if (trialRecord && trialRecord.activatedAt) {
            const newExpiresAt = trialRecord.activatedAt + REFERRAL_TRIAL_DURATION_MS;
            if (newExpiresAt > (trialRecord.expiresAt || 0)) {
                trialRecord.expiresAt = newExpiresAt;
                trialRecord.expired = false;
                trialRecord.expiredAt = null;
                trialRecord.extendedViaReferral = true;
                trialRecord.extendedAt = Date.now();
                await env.TRIAL_STATE.put(
                    `trial:${instanceId}`, JSON.stringify(trialRecord)
                );
                // Telemetry: 30-day referral trial extension applied. Keyed on the
                // invitee's instanceId so it joins their PostHog person. Fire-and-forget.
                if (env.POSTHOG_API_KEY) {
                    forwardToPostHog(env.POSTHOG_API_KEY, 'trial_extended', instanceId, {
                        instance_id: instanceId,
                        days_limit: 30,
                        extended_via_referral: true,
                        referrer_code: result?.referrerCode ?? result?.code ?? null,
                        source: 'attribution_match',
                    }).catch(e => console.error('[AttributionMatch] PostHog trial_extended failed:', e?.message));
                }
            }
            const msRemaining = trialRecord.expiresAt - Date.now();
            trialPayload = {
                active: msRemaining > 0,
                daysRemaining: Math.max(0, Math.ceil(msRemaining / 86400000)),
                daysLimit: 30,
                expiresAt: trialRecord.expiresAt,
                expired: msRemaining <= 0,
            };
        }
    } catch (e) {
        console.error('[Phase48] trial extension failed:', e?.message);
    }

    // Stamp the cached payload with a trialExtended flag so cache replays can
    // recompute daysRemaining from a fresh TRIAL_STATE read (see cached branch above).
    const cachedResult = { ...result, trialExtended: !!trialPayload };
    await env.INSTALL_ATTRIBUTION.put(`install:${instanceId}`, JSON.stringify(cachedResult));

    const responseBody = { ok: true, ...result, cacheVersion: 1 };
    if (trialPayload) {
        responseBody.tier = 'elite';
        responseBody.trial = trialPayload;
    }
    return json(responseBody);
}

// ---------------------------------------------------------------------------
// Phase 39 Plan 39-05 — Manual attribution fallback + payout wallet update
// See internal planning notes
// D-09: single-use manual fallback only when no fingerprint match exists
// ---------------------------------------------------------------------------

/**
 * POST /attribution/manual — body { instanceId, code }
 * One-shot manual binding. Only succeeds if INSTALL_ATTRIBUTION has no existing match.
 */
async function handleAttributionManual(request, env) {
    const body = await request.json().catch(() => ({}));
    const { instanceId, code: rawCode } = body || {};
    if (!instanceId || typeof instanceId !== 'string' || !instanceId.startsWith('inst_')) {
        return json({ ok: false, error: 'invalid instanceId' }, 400);
    }
    const v = validateReferralCode(rawCode);
    if (!v.ok) return json({ ok: false, error: v.error }, 400);

    const existing = await env.INSTALL_ATTRIBUTION.get(`install:${instanceId}`);
    if (existing) {
        let parsed = null;
        try { parsed = JSON.parse(existing); } catch (_) { parsed = null; }
        if (parsed && parsed.matched) {
            return json({ ok: false, error: 'install already attributed', existing: { code: parsed.referrer_code } }, 409);
        }
        // attemptedAt-only stub from prior failed /attribution/match → safe to overwrite
    }

    const codeRaw = await env.REFERRAL_CODES.get(`code:${v.code}`);
    if (!codeRaw) return json({ ok: false, error: 'unknown code' }, 404);
    let codeRec = null;
    try { codeRec = JSON.parse(codeRaw); } catch (_) { codeRec = null; }
    if (!codeRec) return json({ ok: false, error: 'corrupt code record' }, 500);
    if (codeRec.instanceId === instanceId) {
        return json({ ok: false, error: 'cannot self-refer' }, 400);
    }

    const result = {
        matched: true,
        referrer_code: v.code,
        referrer_instance_id: codeRec.instanceId,
        matched_at: Date.now(),
        method: 'manual',
    };
    await env.INSTALL_ATTRIBUTION.put(`install:${instanceId}`, JSON.stringify(result));
    return json({ ok: true, ...result });
}

/**
 * PUT /referral/wallet — body { instanceId, wallet }
 * Updates payout wallet. Only the same instanceId that registered the code can update.
 */
async function handleReferralWalletUpdate(request, env) {
    const body = await request.json().catch(() => ({}));
    const { instanceId, wallet } = body || {};
    if (!instanceId || typeof instanceId !== 'string' || !instanceId.startsWith('inst_')) {
        return json({ ok: false, error: 'invalid instanceId' }, 400);
    }
    if (!wallet || !isValidSolanaAddress(wallet)) {
        return json({ ok: false, error: 'invalid wallet' }, 400);
    }
    const code = await env.REFERRAL_CODES.get(`instance:${instanceId}`);
    if (!code) return json({ ok: false, error: 'no code registered' }, 404);
    const recRaw = await env.REFERRAL_CODES.get(`code:${code}`);
    if (!recRaw) return json({ ok: false, error: 'code record missing' }, 500);
    let rec = null;
    try { rec = JSON.parse(recRaw); } catch (_) { rec = null; }
    if (!rec) return json({ ok: false, error: 'corrupt code record' }, 500);
    if (rec.instanceId !== instanceId) return json({ ok: false, error: 'instanceId mismatch' }, 403);
    rec.wallet = wallet;
    rec.walletUpdatedAt = Date.now();
    await env.REFERRAL_CODES.put(`code:${code}`, JSON.stringify(rec));
    return json({ ok: true, code, wallet });
}

export default {
    async fetch(request, env, ctx) {
        // Handle CORS preflight
        if (request.method === 'OPTIONS') {
            return new Response(null, { status: 204, headers: corsHeaders(request) });
        }

        const url = new URL(request.url);
        const path = url.pathname;

        // Initialize multi-provider RPC router for this request
        const rpcRouter = new RPCRouter(env);
        await rpcRouter.cb.loadAll();
        rpcRouter.setCtx(ctx ?? { waitUntil: (p) => { p.catch(() => {}); } }); // use real ctx if available

        // Health
        if (path === '/health' && (request.method === 'GET' || request.method === 'HEAD')) {
            return withCors(json({
                ok: true,
                version: '1.0',
                twitterV24Enabled: isTwitterV24Enabled(env),
                heliusConfigured: !!env.HELIUS_API_KEY,
            }), request);
        }

        // Health: Provider CB state + Helius credits (OPS-01, authenticated)
        if (path === '/health/providers' && request.method === 'GET') {
            const dtAuth = await verifyDashboardToken(request, env);
            if (!dtAuth.ok) return withCors(json({ ok: false, error: dtAuth.error }, dtAuth.status), request);
            return withCors(await handleHealthProviders(request, env, rpcRouter), request);
        }

        // Debug: Test Helius API connectivity via router (requires ADMIN_SECRET)
        if (path === '/debug/helius' && request.method === 'GET') {
            const secret = url.searchParams.get('secret');
            if (!env.ADMIN_SECRET || secret !== env.ADMIN_SECRET) {
                return withCors(json({ ok: false, error: 'unauthorized' }, 401), request);
            }
            try {
                const { data, provider } = await rpcRouter.call('getAsset', { id: 'So11111111111111111111111111111111111111112' }, { capability: 'das', timeout: 8000 });
                return withCors(json({
                    ok: true,
                    provider,
                    response: data
                }), request);
            } catch (e) {
                return withCors(json({ ok: false, error: e?.message }, 500), request);
            }
        }

        // Admin: RPC usage metrics (requires ADMIN_SECRET)
        // Debug: Step-by-step whale scan diagnostics
        if (path === '/admin/whale-debug' && request.method === 'GET') {
            const secret = url.searchParams.get('secret');
            if (!env.ADMIN_SECRET || secret !== env.ADMIN_SECRET) {
                return withCors(json({ ok: false, error: 'unauthorized' }, 401), request);
            }
            try {
                const debug = { steps: [] };

                // Step 1: Use whale watch tokens
                const toCheck = Object.keys(WHALE_BLUECHIP_MINTS).slice(0, 4);
                debug.steps.push({ step: '1_mints', count: toCheck.length, mints: toCheck.map(m => m.slice(0, 8)) });

                // Step 2: Get pair addresses
                const mintToPair = new Map();
                const dexRes = await fetchWithTimeout(`https://api.dexscreener.com/latest/dex/tokens/${toCheck.join(',')}`, {}, 8000);
                if (dexRes.ok) {
                    const pairs = (await dexRes.json())?.pairs || [];
                    for (const p of pairs) {
                        if (p.baseToken?.address && !mintToPair.has(p.baseToken.address)) {
                            mintToPair.set(p.baseToken.address, p.pairAddress);
                        }
                    }
                }
                debug.steps.push({ step: '2_pairs', pairsFound: mintToPair.size });

                // Step 3: Get sigs for first mint
                const testMint = toCheck[0];
                const testPair = mintToPair.get(testMint) || testMint;
                debug.steps.push({ step: '3_query', mint: testMint?.slice(0, 8), pairAddress: testPair?.slice(0, 8), usingPair: testPair !== testMint });

                const { data: sigData } = await rpcRouter.call('getSignaturesForAddress', [testPair, { limit: 50 }]);
                const sigs = sigData?.result || [];
                const errorCount = sigs.filter(s => s.err).length;
                const goodSigs = sigs.filter(s => !s.err).slice(0, 5);
                debug.steps.push({ step: '4_sigs', total: sigs.length, errors: errorCount, good: goodSigs.length, sigs: goodSigs.map(s => ({ sig: s.signature?.slice(0, 12) })) });
                const txSummaries = [];
                for (const s of goodSigs) {
                    try {
                        const { data: txData } = await rpcRouter.call('getTransaction', [s.signature, { maxSupportedTransactionVersion: 0 }], { timeout: 10000 });
                        const tx = txData?.result;
                        if (!tx || !tx.meta || tx.meta.err) continue;
                        const keys = tx.transaction?.message?.accountKeys || [];
                        const pre = tx.meta.preBalances || [];
                        const post = tx.meta.postBalances || [];
                        let maxAbsDelta = 0;
                        let maxAccount = '';
                        for (let j = 0; j < Math.min(keys.length, pre.length); j++) {
                            const delta = Math.abs((post[j] - pre[j]) / 1e9);
                            if (delta > maxAbsDelta) {
                                maxAbsDelta = delta;
                                const key = typeof keys[j] === 'string' ? keys[j] : keys[j]?.pubkey || '';
                                maxAccount = key.slice(0, 8);
                            }
                        }
                        txSummaries.push({
                            sig: s.signature?.slice(0, 12),
                            maxSolDelta: parseFloat(maxAbsDelta.toFixed(4)),
                            maxAccount,
                        });
                    } catch { /* skip */ }
                }
                debug.steps.push({
                    step: '5_txs',
                    count: txSummaries.length,
                    txs: txSummaries,
                    whaleThreshold: 10,
                    anyAboveThreshold: txSummaries.some(t => t.maxSolDelta >= 10),
                });

                return withCors(json({ ok: true, debug }), request);
            } catch (e) {
                return withCors(json({ ok: false, error: e.message }), request);
            }
        }

        if (path === '/admin/rpc-usage' && request.method === 'GET') {
            const secret = url.searchParams.get('secret');
            if (!env.ADMIN_SECRET || secret !== env.ADMIN_SECRET) {
                return withCors(json({ ok: false, error: 'unauthorized' }, 401), request);
            }
            const today = new Date().toISOString().slice(0, 10);
            const todayUsage = env.MARKET_PULSE_KV
                ? await env.MARKET_PULSE_KV.get(`rpc_usage:${today}`, 'json').catch(() => null)
                : null;
            // Also get yesterday for comparison
            const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
            const yesterdayUsage = env.MARKET_PULSE_KV
                ? await env.MARKET_PULSE_KV.get(`rpc_usage:${yesterday}`, 'json').catch(() => null)
                : null;
            return withCors(json({
                ok: true,
                today: { date: today, ...todayUsage },
                yesterday: { date: yesterday, ...yesterdayUsage },
                currentSession: {
                    router: rpcRouter.getUsageSummary(),
                },
            }), request);
        }

        // Admin: seed/replace the KOL roster (Kolscan-derived {handle,wallet}[]).
        // Body: { roster: [{handle, wallet}, ...] }  OR a bare array.
        // Reseed periodically — the Kolscan leaderboard changes slowly.
        if (path === '/admin/kol-roster' && request.method === 'POST') {
            const secret = url.searchParams.get('secret');
            if (!env.ADMIN_SECRET || secret !== env.ADMIN_SECRET) {
                return withCors(json({ ok: false, error: 'unauthorized' }, 401), request);
            }
            if (!env.MARKET_PULSE_KV) return withCors(json({ ok: false, error: 'no_kv' }, 500), request);
            let body;
            try { body = await request.json(); } catch { return withCors(json({ ok: false, error: 'invalid_json' }, 400), request); }
            const rawList = Array.isArray(body) ? body : (Array.isArray(body?.roster) ? body.roster : null);
            if (!rawList) return withCors(json({ ok: false, error: 'expected roster array' }, 400), request);
            const roster = rawList
                .map((e) => ({ handle: String(e?.handle || '').slice(0, 40), wallet: String(e?.wallet || '').trim() }))
                .filter((e) => e.handle && isValidSolanaAddress(e.wallet));
            if (roster.length === 0) return withCors(json({ ok: false, error: 'no valid {handle,wallet} entries' }, 400), request);
            await env.MARKET_PULSE_KV.put(KOL_ROSTER_KV_KEY, JSON.stringify({ roster, updatedAt: Date.now() }));
            return withCors(json({ ok: true, stored: roster.length, skipped: rawList.length - roster.length }), request);
        }

        // Admin: read the current KOL roster.
        if (path === '/admin/kol-roster' && request.method === 'GET') {
            const secret = url.searchParams.get('secret');
            if (!env.ADMIN_SECRET || secret !== env.ADMIN_SECRET) {
                return withCors(json({ ok: false, error: 'unauthorized' }, 401), request);
            }
            const doc = env.MARKET_PULSE_KV
                ? await env.MARKET_PULSE_KV.get(KOL_ROSTER_KV_KEY, 'json').catch(() => null)
                : null;
            return withCors(json({ ok: true, count: doc?.roster?.length || 0, updatedAt: doc?.updatedAt || null, roster: doc?.roster || [] }), request);
        }

        // Admin: KOL paper-hands daily preview — the sampled results ranked by
        // fumbled SOL, each with a ready-to-post (wallet-free) share-card URL.
        // ?run=1 triggers a fresh sample+scan synchronously (for testing/manual
        // refresh) instead of reading the last cron output.
        if (path === '/admin/kol-paper-hands' && request.method === 'GET') {
            const secret = url.searchParams.get('secret');
            if (!env.ADMIN_SECRET || secret !== env.ADMIN_SECRET) {
                return withCors(json({ ok: false, error: 'unauthorized' }, 401), request);
            }
            if (!env.MARKET_PULSE_KV) return withCors(json({ ok: false, error: 'no_kv' }, 500), request);
            if (url.searchParams.get('run') === '1') {
                const sample = parseInt(url.searchParams.get('sample') || '', 10) || KOL_PH_DEFAULT_SAMPLE;
                await runKolPaperHandsCron(env, rpcRouter, ctx, { sample });
            }
            const index = await env.MARKET_PULSE_KV.get(KOL_PH_INDEX_KEY, 'json').catch(() => null);
            // Read each full per-wallet payload so cards carry the real top
            // fumble (symbol, peak %, hours-to-peak, amounts), not just the
            // truncated index summary.
            const wallets = await Promise.all((index?.wallets || []).map(async (w) => {
                const full = await env.MARKET_PULSE_KV.get(`${KOL_PH_RESULT_PREFIX}${w.wallet}`, 'json').catch(() => null);
                const payload = full || w;
                const top = payload.top_fumbles?.[0] || null;
                return {
                    handle: w.handle,
                    wallet: w.wallet,
                    paper_hands_score: payload.paper_hands_score,
                    total_fumbled_sol: payload.total_fumbled_sol,
                    total_fumbled_usd: payload.total_fumbled_usd,
                    total_sells: payload.total_sells,
                    fumble_count: payload.fumble_count,
                    leak_rate_pct: payload.leak_rate_pct,
                    no_trades: !!payload.no_trades,
                    top_fumble: top ? { symbol: top.symbol, peak_pct: top.peak_pct, hours_to_peak: top.hours_to_peak, fumbled_sol: top.fumbled_sol, fumbled_usd: top.fumbled_usd } : null,
                    card_url: buildPaperHandsCardUrl(payload, env),
                };
            }));
            return withCors(json({
                ok: true,
                sampledAt: index?.sampledAt || null,
                count: wallets.length,
                sampled: index?.sampled ?? null,
                shyft_unavailable: index?.shyft_unavailable ?? null,
                shyft_reasons: index?.shyft_reasons ?? null,
                shyft_healthy: index?.shyft_healthy ?? null,
                wallets,
            }), request);
        }

        // Config (available to ALL users)
        if (path === '/config' && request.method === 'GET') {
            const response = await handleConfig(request, env);
            return withCors(response, request);
        }

        // Context
        if (path === '/context' && request.method === 'GET') {
            const response = await handleContext(request, env, rpcRouter);
            return withCors(response, request);
        }

        // Trust score
        if (path === '/trust' && request.method === 'GET') {
            return handleTrust(request, env, rpcRouter, ctx);
        }

        // Phase 38: public scanner endpoint — wraps /trust + /context with per-instanceId
        // daily quota and per-mint thundering-herd guard. Returns combined scan payload.
        if (path === '/trust-score' && request.method === 'GET') {
            const response = await handleTrustScore(request, env, rpcRouter, ctx);
            return withCors(response, request);
        }

        // Paper Hands Report — public marketing endpoint for /paper-hands page.
        // Scores how much SOL a wallet fumbled by selling before token peaks.
        // Cached per-wallet 15 min in MARKET_PULSE_KV; uses DexPaprika OHLCV (free).
        if (path === '/ath' && request.method === 'GET') {
            const response = await handleAth(request, env, rpcRouter, ctx);
            return withCors(response, request);
        }

        // Verify Membership (Whop)
        if (path === '/verify-membership' && request.method === 'POST') {
            const response = await handleVerifyMembership(request, env);
            return withCors(response, request);
        }

        // Phase 31: Payment webhooks (server-to-server, no CORS wrap)
        if (path === '/webhooks/whop' && request.method === 'POST') {
            return await handleWhopWebhook(request, env);
        }
        if (path === '/webhooks/helio' && request.method === 'POST') {
            return await handleHelioWebhook(request, env);
        }

        // Phase 30.5: Helio per-checkout pay-link creation (browser-callable, CORS wrapped)
        if (path === '/payments/helio/create-link' && request.method === 'POST') {
            return withCors(await handleHelioCreateLink(request, env), request);
        }

        if (path === '/payments/helio/create-lifetime-link' && request.method === 'POST') {
            return withCors(await handleHelioCreateLifetimeLink(request, env), request);
        }

        // Promo Code Redemption (Trial)
        if (path === '/promo/redeem' && request.method === 'POST') {
            const response = await handlePromoRedeem(request, env);
            return withCors(response, request);
        }

        // Phase 39-04b — Bounty operator endpoints (gated by ADMIN_TOKEN secret)
        if (path === '/bounty/eligible' && request.method === 'GET') {
            return withCors(await handleBountyEligibleCsv(request, env), request);
        }
        if (path === '/bounty/mark-paid' && request.method === 'POST') {
            return withCors(await handleBountyMarkPaid(request, env), request);
        }
        // Phase 39-04b — Public bounty stats (NO admin auth; soft-auth via instanceId)
        if (path === '/bounty/stats' && request.method === 'GET') {
            return withCors(await handleBountyStats(request, env), request);
        }

        // Funnel snapshot + cohort email exports (admin-only; gated by ADMIN_TOKEN)
        // Phase B1 — see internal planning notes
        if (path === '/analytics/funnel-snapshot' && request.method === 'GET') {
            return withCors(await handleFunnelSnapshot(request, env), request);
        }
        if (path === '/analytics/cohort-emails' && request.method === 'GET') {
            return withCors(await handleCohortEmails(request, env), request);
        }

        // Feedback ingest (anonymous, instance-scoped rate limit)
        // Phase B2-worker — see internal planning notes
        if (path === '/feedback/submit' && request.method === 'POST') {
            return withCors(await handleFeedbackSubmit(request, env), request);
        }
        if (path === '/feedback/submit' && request.method === 'OPTIONS') {
            return withCors(new Response(null, { status: 204 }), request);
        }

        // Quest System
        if (path === '/quests/config' && request.method === 'GET') {
            return withCors(handleQuestsConfig(), request);
        }

        if (path === '/quests/complete' && request.method === 'POST') {
            const response = await handleQuestComplete(request, env);
            return withCors(response, request);
        }

        if (path === '/quests/progress' && request.method === 'GET') {
            const response = await handleQuestsProgress(request, env);
            return withCors(response, request);
        }

        // Referral System
        if (path === '/referral/generate' && request.method === 'POST') {
            const response = await handleReferralGenerate(request, env);
            return withCors(response, request);
        }

        if (path === '/referral/stats' && request.method === 'GET') {
            const response = await handleReferralStats(request, env);
            return withCors(response, request);
        }

        // Phase 39 — vanity referral codes + attribution
        if (path === '/referral/code' && request.method === 'POST') {
            return withCors(await handleReferralCodeRegister(request, env), request);
        }
        if (path === '/referral/code' && request.method === 'GET') {
            return withCors(await handleReferralCodeLookup(request, env), request);
        }
        if (path === '/r-beacon' && request.method === 'POST') {
            return withCors(await handleRBeacon(request, env), request);
        }
        if (path === '/attribution/match' && request.method === 'POST') {
            return withCors(await handleAttributionMatch(request, env), request);
        }
        if (path === '/attribution/manual' && request.method === 'POST') {
            return withCors(await handleAttributionManual(request, env), request);
        }
        if (path === '/referral/wallet' && request.method === 'PUT') {
            return withCors(await handleReferralWalletUpdate(request, env), request);
        }

        // Trade Cards (shareable)
        if (path === '/card/create' && request.method === 'POST') {
            const response = await handleCardCreate(request, env);
            return withCors(response, request);
        }

        if (path.startsWith('/card/') && request.method === 'GET') {
            const cardId = path.split('/')[2];
            if (cardId) {
                const response = await handleCardGet(cardId, env);
                return withCors(response, request);
            }
        }

        // Email Capture
        if (path === '/email/subscribe' && request.method === 'POST') {
            const response = await handleEmailSubscribe(request, env);
            return withCors(response, request);
        }

        // Email Unsubscribe (GET for email links, POST for RFC 8058 one-click)
        if (path === '/email/unsubscribe' && (request.method === 'GET' || request.method === 'POST')) {
            const response = await handleEmailUnsubscribe(request, env);
            return request.method === 'GET' ? response : withCors(response, request);
        }

        // Email double-opt-in confirm landing (GET from confirmation email link)
        if (path === '/email/confirm' && request.method === 'GET') {
            return await handleEmailConfirm(request, env);
        }

        // Admin-gated one-time legacy re-permission sweep (POST, supports ?dryRun=true)
        if (path === '/email/admin/repermission' && request.method === 'POST') {
            const response = await handleLegacyRepermission(request, env);
            return withCors(response, request);
        }

        // Admin-gated hard delete of an email record (GDPR deletion + operator cleanup)
        if (path === '/email/admin/delete' && request.method === 'POST') {
            const response = await handleEmailDelete(request, env);
            return withCors(response, request);
        }

        // Trial Session Recording
        if (path === '/trial/session' && request.method === 'POST') {
            const response = await handleTrialSession(request, env);
            return withCors(response, request);
        }

        // Trial Status Check (no increment)
        if (path === '/trial/status' && request.method === 'POST') {
            const response = await handleTrialStatus(request, env);
            return withCors(response, request);
        }

        // Extension Session Close — captures raw trades + equity curve for extended metrics
        if (path === '/extension/session-close' && request.method === 'POST') {
            return handleSessionClose(request, env);
        }

        // Session snapshot — compact per-instance debrief snapshot for the 52-03 report cron
        if (path === '/session/snapshot' && request.method === 'POST') {
            const response = await handleSessionSnapshot(request, env);
            return withCors(response, request);
        }

        // Telegram bot webhook — /start linking (52-04). Secret-token validated inside.
        if (path === '/telegram/webhook' && request.method === 'POST') {
            return await handleTelegramWebhook(request, env);
        }

        // Extension Live State — heartbeat push (POST) and dashboard pull (GET)
        if (path === '/extension/live-state') {
            if (request.method === 'POST') return handleLiveStatePost(request, env);
            if (request.method === 'GET')  return handleLiveStateGet(request, env);
        }

        // Crypto Payment: Initiate
        if (path === '/crypto/initiate-payment' && request.method === 'POST') {
            const response = await handleCryptoInitiatePayment(request, env);
            return withCors(response, request);
        }

        // Crypto Payment: Verify on-chain transfer
        if (path === '/crypto/verify-payment' && request.method === 'POST') {
            const response = await handleCryptoVerifyPayment(request, env, rpcRouter);
            return withCors(response, request);
        }

        // Crypto Payment: Revalidate entitlement
        if (path === '/crypto/verify-entitlement' && request.method === 'POST') {
            const response = await handleCryptoVerifyEntitlement(request, env);
            return withCors(response, request);
        }

        // Crypto Payment: Poll status
        if (path === '/crypto/payment-status' && request.method === 'GET') {
            const response = await handleCryptoPaymentStatus(request, env);
            return withCors(response, request);
        }

        // Crypto Payment: Claim license key by wallet address
        if (path === '/crypto/claim-key' && request.method === 'GET') {
            const response = await handleCryptoClaimKey(request, env);
            return withCors(response, request);
        }

        // Wallet Auth: Verify signature and grant Elite tier (Helio re-auth or ZERO token holder)
        if (path === '/wallet/auth' && request.method === 'POST') {
            const response = await handleWalletAuth(request, env, rpcRouter);
            return withCors(response, request);
        }

        // Wallet Token Check: On-chain balance check for session resume (no signature required)
        if (path === '/wallet/token-check' && request.method === 'GET') {
            const response = await handleWalletTokenCheck(request, env);
            return withCors(response, request);
        }

        // Wallet Token Balance: generic balance lookup for any (wallet, mint) pair.
        // Used by Shadow Mode position reconciliation to detect missed SELLs.
        if (path === '/wallet/token-balance' && request.method === 'GET') {
            const response = await handleWalletTokenBalance(request, env);
            return withCors(response, request);
        }

        // Wallet Swap Polling (Shadow Mode)
        if (path === '/wallet/poll' && request.method === 'GET') {
            const response = await handleWalletPoll(request, env, rpcRouter);
            return withCors(response, request);
        }

        // Parse a single transaction for swap details (RPC intercept path)
        if (path === '/wallet/parse-tx' && request.method === 'GET') {
            const response = await handleParseTx(request, env, rpcRouter);
            return withCors(response, request);
        }

        // Analytics Ingest (PostHog)
        if (path === '/analytics/ingest' && request.method === 'POST') {
            const response = await handleAnalyticsIngest(request, env);
            return withCors(response, request);
        }

        // C3: Behavioral Analytics Ingest — rate limited
        if (path === '/analytics/behavioral' && request.method === 'POST') {
            const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
            if (await isRateLimited(ip, env)) {
                return withCors(json({ ok: false, error: 'rate_limited' }, 429), request);
            }
            const response = await handleBehavioralIngest(request, env);
            return withCors(response, request);
        }

        // H4: Dashboard API endpoints are intentionally public (aggregated, anonymized data only).
        // Rate limited by IP. Consider adding optional auth for future admin-only views.
        if (path.startsWith('/api/') && request.method === 'GET') {
            const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
            if (await isRateLimited(ip, env)) {
                return withCors(json({ ok: false, error: 'rate_limited' }, 429), request);
            }
        }

        // Peer Benchmarking
        if (path.startsWith('/api/benchmarks/') && request.method === 'GET') {
            const response = await handleBenchmarks(request, env);
            return withCors(response, request);
        }

        // Cohort: Behavioral
        if (path === '/api/cohorts/behavioral' && request.method === 'GET') {
            const response = await handleCohortsBehavioral(request, env);
            return withCors(response, request);
        }

        // Cohort: Coaching
        if (path === '/api/cohorts/coaching' && request.method === 'GET') {
            const response = await handleCohortsCoaching(request, env);
            return withCors(response, request);
        }

        // Metrics: Safeguards
        if (path === '/api/metrics/safeguards' && request.method === 'GET') {
            const response = await handleMetricsSafeguards(request, env);
            return withCors(response, request);
        }

        // Metrics: Engagement
        if (path === '/api/metrics/engagement' && request.method === 'GET') {
            const response = await handleMetricsEngagement(request, env);
            return withCors(response, request);
        }

        // User Data Deletion
        if (path === '/user/data' && request.method === 'DELETE') {
            const response = await handleDeleteUserData(request, env);
            return withCors(response, request);
        }

        // Top Movers — router-based discovery, KV-cached
        if (path === '/top-movers' && request.method === 'GET') {
            try {
                const movers = await fetchTopMovers(env, rpcRouter);
                return withCors(json({ ok: true, movers, source: 'router' }), request);
            } catch (e) {
                console.error('[/top-movers]', e);
                return withCors(json({ ok: false, error: e.message }, 500), request);
            }
        }

        // POST /analytics/scan — record a token scan event
        if (request.method === 'POST' && path === '/analytics/scan') {
            // Require client ID header to prevent unauthenticated writes
            const clientId = request.headers.get('X-Zero-Client-Id');
            if (!clientId || clientId.length < 8) {
                return withCors(new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), {
                    status: 401, headers: corsHeaders(request)
                }), request);
            }

            // Rate limit scan writes per IP
            const scanIp = request.headers.get('CF-Connecting-IP') || 'unknown';
            if (await isRateLimited(scanIp, env)) {
                return withCors(new Response(JSON.stringify({ ok: false, error: 'rate_limited' }), {
                    status: 429, headers: corsHeaders(request)
                }), request);
            }

            try {
                const body = await request.json();
                const { wallet, mint, symbol, trustScore, penalties, narrativeBucket, lpLocked, hasRugFlag } = body;

                if (!wallet || !mint) {
                    return withCors(new Response(JSON.stringify({ ok: false, error: 'wallet and mint required' }), {
                        status: 400, headers: corsHeaders(request)
                    }), request);
                }

                // Narrative bucket detection from symbol/name if not provided
                const bucket = narrativeBucket || detectNarrativeBucket(symbol || '');
                
                // Insert into D1 (fire and forget pattern — don't block response)
                const insertPromise = env.DB.prepare(`
                    INSERT INTO token_scans (wallet, mint, symbol, trust_score, penalties, narrative_bucket, lp_locked, has_rug_flag, scanned_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                `).bind(
                    wallet, mint, symbol || null, trustScore || null,
                    penalties ? JSON.stringify(penalties) : null,
                    bucket, lpLocked ? 1 : 0, hasRugFlag ? 1 : 0, Date.now()
                ).run();

                // Return fast, let D1 write happen async
                return withCors(new Response(JSON.stringify({ ok: true }), { status: 200, headers: corsHeaders(request) }), request);
            } catch (e) {
                console.error('[analytics/scan]', e);
                return withCors(new Response(JSON.stringify({ ok: false, error: e.message }), { status: 500, headers: corsHeaders(request) }), request);
            }
        }

        // GET /market-pulse — return aggregated market intelligence
        if (request.method === 'GET' && path === '/market-pulse') {
            try {
                // Demo override: serve static KV data if demo_market_pulse key is set
                if (env.MARKET_PULSE_KV) {
                    const demoMp = await env.MARKET_PULSE_KV.get('demo_market_pulse', 'json');
                    if (demoMp) {
                        return withCors(new Response(JSON.stringify(demoMp), {
                            status: 200,
                            headers: { ...corsHeaders(request), 'Content-Type': 'application/json', 'X-Demo': 'true' }
                        }), request);
                    }
                }
                const windowHours = parseInt(url.searchParams.get('window') || '4');
                const windowMs = windowHours * 60 * 60 * 1000;
                const since = Date.now() - windowMs;
                
                // Check cache first (cache for 10 minutes)
                const cached = await env.DB.prepare('SELECT data, updated_at FROM market_pulse_cache WHERE id = 1').first();
                if (cached && (Date.now() - cached.updated_at) < 10 * 60 * 1000) {
                    return withCors(new Response(cached.data, { 
                        status: 200, 
                        headers: { ...corsHeaders(request), 'Content-Type': 'application/json', 'X-Cache': 'HIT' }
                    }), request);
                }
                
                // Aggregate stats
                const [totals, narratives] = await Promise.all([
                    env.DB.prepare(`
                        SELECT 
                            COUNT(*) as total,
                            AVG(trust_score) as avg_trust,
                            SUM(has_rug_flag) as rug_count,
                            SUM(lp_locked) as lp_locked_count
                        FROM token_scans 
                        WHERE scanned_at > ?
                    `).bind(since).first(),
                    
                    env.DB.prepare(`
                        SELECT 
                            narrative_bucket,
                            COUNT(*) as count,
                            AVG(trust_score) as avg_trust,
                            SUM(has_rug_flag) as rug_count
                        FROM token_scans 
                        WHERE scanned_at > ? AND narrative_bucket IS NOT NULL
                        GROUP BY narrative_bucket
                        ORDER BY count DESC
                        LIMIT 6
                    `).bind(since).all()
                ]);
                
                const total = totals?.total || 0;
                const avgTrust = Math.round(totals?.avg_trust || 50);
                const rugRate = total > 0 ? (totals?.rug_count || 0) / total : 0;
                const lpRate = total > 0 ? (totals?.lp_locked_count || 0) / total : 0;
                
                // Market Quality Index (0-100, higher = better)
                const mqi = Math.round(
                    (avgTrust * 0.4) +
                    ((1 - rugRate) * 100 * 0.3) +
                    (lpRate * 100 * 0.2) +
                    (Math.min(total / 100, 1) * 100 * 0.1)
                );
                
                const riskLabel = mqi >= 70 ? 'LOW' : mqi >= 50 ? 'MEDIUM' : mqi >= 30 ? 'HIGH' : 'EXTREME';
                
                // Format narratives
                const narrativeData = (narratives?.results || []).map(n => ({
                    bucket: n.narrative_bucket,
                    count: n.count,
                    avgTrust: Math.round(n.avg_trust || 0),
                    rugRate: n.count > 0 ? Math.round((n.rug_count / n.count) * 100) : 0,
                    trend: n.count > 20 ? 'hot' : n.count > 5 ? 'active' : 'quiet'
                }));
                
                // Generate recommendation
                const recommendation = generateRecommendation(mqi, riskLabel, narrativeData, rugRate);
                
                const result = {
                    mqi,
                    riskLabel,
                    totalScanned: total,
                    avgTrustScore: avgTrust,
                    rugFlagRate: Math.round(rugRate * 100),
                    lpLockedRate: Math.round(lpRate * 100),
                    narratives: narrativeData,
                    recommendation,
                    windowHours,
                    updatedAt: Date.now()
                };
                
                // Cache the result
                await env.DB.prepare(`
                    INSERT OR REPLACE INTO market_pulse_cache (id, data, updated_at) VALUES (1, ?, ?)
                `).bind(JSON.stringify(result), Date.now()).run();
                
                return withCors(new Response(JSON.stringify(result), { 
                    status: 200, 
                    headers: { ...corsHeaders(request), 'Content-Type': 'application/json', 'X-Cache': 'MISS' }
                }), request);
            } catch (e) {
                console.error('[market-pulse]', e);
                return withCors(new Response(JSON.stringify({ ok: false, error: e.message }), { status: 500, headers: corsHeaders(request) }), request);
            }
        }

        // ============================================================
        // SHADOW TRADES ENDPOINTS — serves dashboard at get-zero.xyz
        // Supports KV demo mode: if wallet matches DEMO_KV entry, return canned data
        // ============================================================

        // GET /trades?wallet=<addr>&limit=<n>
        if (path === '/trades' && request.method === 'GET') {
            const wallet = url.searchParams.get('wallet');
            if (!wallet) return withCors(json({ ok: false, error: 'wallet required' }, 400), request);

            // Auth required — only licensed users can access trade data
            const auth = await authenticateTradeRequest(request, env).catch(() => ({ ok: false }));
            if (!auth.ok) return withCors(json({ ok: false, error: 'Unauthorized' }, 401), request);
            const { licenseKeyHash } = auth;

            // Demo mode check
            if (env.MARKET_PULSE_KV) {
                const demo = await env.MARKET_PULSE_KV.get('demo_mode', 'json');
                if (demo?.enabled && demo?.wallet === wallet) {
                    return withCors(new Response(JSON.stringify({ ok: true, trades: demo.trades || [], demo: true }), {
                        headers: { ...corsHeaders(request), 'Content-Type': 'application/json' },
                    }), request);
                }
            }

            const limit = Math.min(parseInt(url.searchParams.get('limit') || '200'), 500);

            try {
                // Step 1: Read existing trades from D1
                const rows = await env.TRADES_DB.prepare(
                    `SELECT id, mint, symbol, side, amount_sol, realized_pnl_sol, hold_time_ms, trust_score, ts
                     FROM trades WHERE wallet_address = ? ORDER BY ts DESC LIMIT ?`
                ).bind(wallet, limit).all();
                let trades = rows.results || [];
                const d1Count = trades.length;

                // Step 2: Determine if we need to sync from on-chain
                let needsSync = false;
                if (d1Count === 0) {
                    // Brand new user — full historical pull
                    needsSync = true;
                } else if (env.MARKET_PULSE_KV) {
                    // Check sync cooldown (10 min) — only fetch new trades periodically
                    const lastSync = await env.MARKET_PULSE_KV.get(`last_sync:${wallet}`).catch(() => null);
                    if (!lastSync) needsSync = true;
                }

                // Step 3: Fetch new trades from on-chain if needed
                if (needsSync) {
                    const onChainTrades = await fetchSwapsWithFailover(wallet, env, limit, rpcRouter);

                    if (onChainTrades.length > 0) {
                        // INSERT OR IGNORE — D1 keeps existing trades, adds new ones
                        const insert = env.TRADES_DB.prepare(
                            `INSERT OR IGNORE INTO trades (id, wallet_address, license_key_hash, mint, symbol, side, amount_sol, realized_pnl_sol, hold_time_ms, trust_score, ts)
                             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
                        );
                        for (const t of onChainTrades) {
                            try {
                                await insert.bind(
                                    t.id, t.wallet_address || wallet, licenseKeyHash,
                                    t.mint, t.symbol || '', t.side,
                                    t.amount_sol || 0, null, null, null,
                                    t.ts || Date.now()
                                ).run();
                            } catch (_) { /* skip duplicates */ }
                        }

                        // Re-read from D1 to get the merged set
                        const merged = await env.TRADES_DB.prepare(
                            `SELECT id, mint, symbol, side, amount_sol, realized_pnl_sol, hold_time_ms, trust_score, ts
                             FROM trades WHERE wallet_address = ? ORDER BY ts DESC LIMIT ?`
                        ).bind(wallet, limit).all();
                        trades = merged.results || [];

                        // Run FIFO enrichment on the full set — updates null PnL trades
                        enrichTradesWithPnl(trades);

                        // Persist enriched PnL back to D1 for trades that got computed
                        const update = env.TRADES_DB.prepare(
                            `UPDATE trades SET realized_pnl_sol = ?, hold_time_ms = ? WHERE id = ? AND wallet_address = ?`
                        );
                        for (const t of trades) {
                            if (t.realized_pnl_sol != null) {
                                try {
                                    await update.bind(t.realized_pnl_sol, t.hold_time_ms || null, t.id, wallet).run();
                                } catch (_) { /* non-critical */ }
                            }
                        }
                    }

                    // Set sync cooldown (10 min TTL)
                    if (env.MARKET_PULSE_KV) {
                        env.MARKET_PULSE_KV.put(`last_sync:${wallet}`, String(Date.now()), { expirationTtl: 600 }).catch(() => {});
                    }
                }

                return withCors(json({ ok: true, trades }), request);
            } catch (e) {
                console.error('[/trades]', e?.message);
                return withCors(json({ ok: false, error: 'DB error' }, 500), request);
            }
        }

        // GET /trades/stats?wallet=<addr>
        if (path === '/trades/stats' && request.method === 'GET') {
            const wallet = url.searchParams.get('wallet');
            if (!wallet) return withCors(json({ ok: false, error: 'wallet required' }, 400), request);

            // Auth required — only licensed users can access trade stats
            const auth = await authenticateTradeRequest(request, env).catch(() => ({ ok: false }));
            if (!auth.ok) return withCors(json({ ok: false, error: 'Unauthorized' }, 401), request);
            const { licenseKeyHash } = auth;

            // Demo mode check
            if (env.MARKET_PULSE_KV) {
                const demo = await env.MARKET_PULSE_KV.get('demo_mode', 'json');
                if (demo?.enabled && demo?.wallet === wallet) {
                    return withCors(new Response(JSON.stringify({ ok: true, stats: demo.stats || {}, demo: true }), {
                        headers: { ...corsHeaders(request), 'Content-Type': 'application/json' },
                    }), request);
                }
            }

            try {
                // Stats always from D1 — the /trades endpoint handles syncing new trades
                const row = await env.TRADES_DB.prepare(
                    `SELECT
                        COUNT(*) as total_trades,
                        SUM(CASE WHEN side='SELL' AND realized_pnl_sol > 0 THEN 1 ELSE 0 END) as wins,
                        SUM(CASE WHEN side='SELL' AND realized_pnl_sol <= 0 THEN 1 ELSE 0 END) as losses,
                        SUM(CASE WHEN side='SELL' THEN realized_pnl_sol ELSE 0 END) as total_pnl_sol,
                        MAX(realized_pnl_sol) as best_trade_sol,
                        AVG(CASE WHEN side='SELL' AND hold_time_ms IS NOT NULL THEN hold_time_ms END) as avg_hold_ms
                     FROM trades WHERE wallet_address = ?`
                ).bind(wallet).first();

                const stats = {
                    total_trades: row?.total_trades || 0,
                    win_count: row?.wins || 0,
                    loss_count: row?.losses || 0,
                    total_pnl_sol: row?.total_pnl_sol || 0,
                    best_trade_pnl_sol: row?.best_trade_sol || null,
                    avg_hold_time_ms: row?.avg_hold_ms || null,
                };
                return withCors(json({ ok: true, stats }), request);
            } catch (e) {
                console.error('[/trades/stats]', e?.message);
                return withCors(json({ ok: false, error: 'DB error' }, 500), request);
            }
        }

        // ============================================================
        // GET /elite/summary?wallet=X — portfolio snapshot (auth required)
        // ============================================================
        if (path === '/elite/summary' && request.method === 'GET') {
            const wallet = url.searchParams.get('wallet');
            if (!wallet) return withCors(json({ ok: false, error: 'wallet required' }, 400), request);

            const auth = await authenticateTradeRequest(request, env).catch(() => ({ ok: false }));
            if (!auth.ok) return withCors(json({ ok: false, error: 'unauthorized' }, 401), request);

            try {
                // Use cached SOL price (shared, updated by cron) — avoid per-request DexScreener call
                const solCached = env.MARKET_PULSE_KV ? await env.MARKET_PULSE_KV.get('sol_price_cache', 'json').catch(() => null) : null;
                const solPricePromise = solCached ? Promise.resolve(solCached) : fetchSolPrice(150);

                const [balanceResult, sol, statsRow] = await Promise.all([
                    rpcRouter.call('getBalance', [wallet]).catch(() => ({ data: { result: { value: 0 } } })),
                    solPricePromise,
                    env.TRADES_DB.prepare(`
                        SELECT
                            COUNT(*) as total_trades,
                            SUM(CASE WHEN side='SELL' AND realized_pnl_sol > 0 THEN 1 ELSE 0 END) as wins,
                            SUM(CASE WHEN side='SELL' AND realized_pnl_sol <= 0 THEN 1 ELSE 0 END) as losses,
                            SUM(CASE WHEN side='SELL' THEN realized_pnl_sol ELSE 0 END) as total_pnl_sol,
                            MAX(realized_pnl_sol) as best_trade_sol,
                            AVG(CASE WHEN side='SELL' AND hold_time_ms IS NOT NULL THEN hold_time_ms END) as avg_hold_ms
                        FROM trades WHERE wallet_address = ?
                    `).bind(wallet).first().catch(() => null),
                ]);

                const solBalance = ((balanceResult?.data?.result?.value || balanceResult?.result?.value || 0)) / 1e9;
                const solPriceUsd = sol.price;
                const row = statsRow || {};

                return withCors(json({
                    ok: true,
                    solBalance,
                    estimatedUsdValue: solBalance * solPriceUsd,
                    solPriceUsd,
                    openRisk: null,
                    stats: {
                        total_trades: row.total_trades || 0,
                        win_count: row.wins || 0,
                        loss_count: row.losses || 0,
                        total_pnl_sol: row.total_pnl_sol || 0,
                        best_trade_pnl_sol: row.best_trade_sol || null,
                        avg_hold_time_ms: row.avg_hold_ms || null,
                    },
                }), request);
            } catch (e) {
                console.error('[/elite/summary]', e?.message);
                return withCors(json({ ok: false, error: 'server error' }, 500), request);
            }
        }

        // ============================================================
        // GET /elite/timeline?wallet=X — trade timeline events (auth required)
        // ============================================================
        if (path === '/elite/timeline' && request.method === 'GET') {
            const wallet = url.searchParams.get('wallet');
            if (!wallet) return withCors(json({ ok: false, error: 'wallet required' }, 400), request);

            const auth = await authenticateTradeRequest(request, env).catch(() => ({ ok: false }));
            if (!auth.ok) return withCors(json({ ok: false, error: 'unauthorized' }, 401), request);

            try {
                // Use cached SOL price (shared, updated by cron)
                const solCached = env.MARKET_PULSE_KV ? await env.MARKET_PULSE_KV.get('sol_price_cache', 'json').catch(() => null) : null;
                const sol = solCached || await fetchSolPrice(150);
                const rows = await env.TRADES_DB.prepare(
                    `SELECT id, mint, symbol, side, amount_sol, realized_pnl_sol, ts
                     FROM trades WHERE wallet_address = ?
                     ORDER BY ts DESC LIMIT 50`
                ).bind(wallet).all();

                const events = (rows?.results || []).map(r => ({
                    id: r.id,
                    type: 'trade',
                    ts: r.ts,
                    symbol: r.symbol || 'UNKNOWN',
                    mint: r.mint || '',
                    side: r.side,
                    impactScore: Math.min(100, Math.abs(r.realized_pnl_sol || 0) * 20),
                    sizeUsd: (r.amount_sol || 0) * sol.price,
                    description: `${r.side} ${r.symbol || 'token'} for ${(r.amount_sol || 0).toFixed(2)} SOL`,
                }));

                return withCors(json({ ok: true, events }), request);
            } catch (e) {
                console.error('[/elite/timeline]', e?.message);
                return withCors(json({ ok: false, error: 'server error' }, 500), request);
            }
        }

        // POST /dashboard/token — exchange license key for short-lived dashboard JWT
        if (path === '/dashboard/token' && request.method === 'POST') {
            return withCors(await handleDashboardToken(request, env), request);
        }

        // GET /sessions/:sessionId — session detail with equity curve + raw trades
        // Auth: dashboard JWT preferred; falls back to license key via authenticateTradeRequest
        if (path.startsWith('/sessions/') && request.method === 'GET') {
            const dtAuth = await verifyDashboardToken(request, env);
            if (!dtAuth.ok) {
                // Fallback: accept raw license key (extension network error prevented JWT exchange)
                const legacyAuth = await authenticateTradeRequest(request, env).catch(() => ({ ok: false }));
                if (!legacyAuth.ok) return withCors(json({ ok: false, error: 'unauthorized' }, 401), request);
            }
            return withCors(await handleSessionDetail(request, env), request);
        }

        // ============================================================
        // GET /sessions?clientId=X — session history from session_summaries
        // Auth: dashboard JWT preferred; falls back to license key via authenticateTradeRequest
        // ============================================================
        if (path === '/sessions' && request.method === 'GET') {
            const dtAuth = await verifyDashboardToken(request, env);
            // Fallback: accept raw license key if JWT verification fails
            if (!dtAuth.ok) {
                const legacyAuth = await authenticateTradeRequest(request, env).catch(() => ({ ok: false }));
                if (!legacyAuth.ok) return withCors(json({ ok: false, error: 'unauthorized' }, 401), request);
            }
            // clientId: from JWT claim if available, otherwise from query param
            const clientId = dtAuth.ok ? dtAuth.instanceId : url.searchParams.get('clientId');
            const wallet = url.searchParams.get('wallet');
            if (!clientId && !wallet) return withCors(json({ ok: false, error: 'clientId or wallet required' }, 400), request);

            const limit = Math.min(parseInt(url.searchParams.get('limit') || '50', 10), 100);

            try {
                let rows;
                if (clientId) {
                    rows = await env.TRADES_DB.prepare(`
                        SELECT id, client_id, event_ts, mode, session_id, duration_min, trade_count,
                               wins, losses, win_rate, realized_pnl_sol, discipline_score,
                               behavior_json, strategy_counts_json, tier,
                               max_drawdown_sol, avg_hold_time_ms, best_trade_sol, worst_trade_sol, payoff_ratio,
                               hourly_buckets_json, mcap_buckets_json
                        FROM session_summaries
                        WHERE client_id = ?
                        ORDER BY event_ts DESC
                        LIMIT ?
                    `).bind(clientId, limit).all();
                } else {
                    // Fallback: query by license key hash (derived from auth header)
                    const auth = await authenticateTradeRequest(request, env).catch(() => ({ ok: false }));
                    if (!auth.ok) return withCors(json({ ok: false, error: 'unauthorized' }, 401), request);

                    rows = await env.TRADES_DB.prepare(`
                        SELECT id, client_id, event_ts, mode, session_id, duration_min, trade_count,
                               wins, losses, win_rate, realized_pnl_sol, discipline_score,
                               behavior_json, strategy_counts_json, tier,
                               max_drawdown_sol, avg_hold_time_ms, best_trade_sol, worst_trade_sol, payoff_ratio,
                               hourly_buckets_json, mcap_buckets_json
                        FROM session_summaries
                        WHERE client_id IN (
                            SELECT DISTINCT client_id FROM session_summaries LIMIT 1
                        )
                        ORDER BY event_ts DESC
                        LIMIT ?
                    `).bind(limit).all();
                }

                const sessions = (rows?.results || []).map(r => {
                    let behavior = null;
                    let strategyCounts = null;
                    let hourlyBuckets = null;
                    let mcapBuckets = null;
                    try { behavior = r.behavior_json ? JSON.parse(r.behavior_json) : null; } catch (_) {}
                    try { strategyCounts = r.strategy_counts_json ? JSON.parse(r.strategy_counts_json) : null; } catch (_) {}
                    try { hourlyBuckets = r.hourly_buckets_json ? JSON.parse(r.hourly_buckets_json) : null; } catch (_) {}
                    try { mcapBuckets = r.mcap_buckets_json ? JSON.parse(r.mcap_buckets_json) : null; } catch (_) {}
                    return {
                        id: r.id,
                        sessionId: r.session_id,
                        ts: r.event_ts,
                        mode: r.mode,
                        durationMin: r.duration_min,
                        tradeCount: r.trade_count,
                        wins: r.wins,
                        losses: r.losses,
                        winRate: r.win_rate != null ? Math.round(r.win_rate * 10) / 10 : null,
                        realizedPnlSol: r.realized_pnl_sol != null ? Math.round(r.realized_pnl_sol * 10000) / 10000 : null,
                        disciplineScore: r.discipline_score,
                        behavior,
                        strategyCounts,
                        tier: r.tier,
                        maxDrawdownSol: r.max_drawdown_sol ?? null,
                        avgHoldTimeMs: r.avg_hold_time_ms ?? null,
                        bestTradeSol: r.best_trade_sol ?? null,
                        worstTradeSol: r.worst_trade_sol ?? null,
                        payoffRatio: r.payoff_ratio ?? null,
                        hourlyBuckets,
                        mcapBuckets,
                    };
                });

                return withCors(json({ ok: true, sessions, count: sessions.length }), request);
            } catch (e) {
                console.error('[/sessions]', e?.message);
                return withCors(json({ ok: false, error: 'server error' }, 500), request);
            }
        }

        // GET /insights?clientId=X — cross-session PnL leak synthesis
        if (path === '/insights' && request.method === 'GET') {
            return handleInsights(request, env);
        }

        // POST /trades — batch push shadow trades from extension (backfill + per-sell)
        if (path === '/trades' && request.method === 'POST') {
            const authHeader = request.headers.get('Authorization') || '';
            const licenseKey = authHeader.replace(/^Bearer\s+/, '').trim();
            if (!licenseKey) return withCors(json({ ok: false, error: 'Unauthorized' }, 401), request);

            try {
                const body = await request.json();
                const { wallet, trades } = body;
                if (!wallet || !Array.isArray(trades) || trades.length === 0) {
                    return withCors(json({ ok: false, error: 'missing wallet or trades' }, 400), request);
                }

                let inserted = 0;
                let updated = 0;
                const insert = env.TRADES_DB.prepare(
                    `INSERT OR IGNORE INTO trades (id, wallet_address, license_key_hash, mint, symbol, side, amount_sol, realized_pnl_sol, hold_time_ms, trust_score, ts)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
                );

                for (const t of trades) {
                    const id = t.txSig || t.id || `${wallet.slice(0, 8)}-${t.mint?.slice(0, 8) || 'unknown'}-${t.side}-${t.ts || Date.now()}`;
                    try {
                        const result = await insert.bind(
                            id, wallet, licenseKey,
                            t.mint || '', t.symbol || '', t.side || 'BUY',
                            t.amountSol || 0, t.realizedPnlSol ?? null,
                            t.holdTimeMs ?? null, t.trustScore ?? null,
                            t.ts || Date.now()
                        ).run();
                        if (result.meta?.changes > 0) inserted++;
                    } catch (e) {
                        // Skip individual insert errors (e.g. duplicate)
                    }
                }

                return withCors(json({ ok: true, inserted, updated }), request);
            } catch (e) {
                console.error('[/trades POST]', e?.message);
                return withCors(json({ ok: false, error: 'DB error' }, 500), request);
            }
        }

        // POST /trades/sync — record a shadow trade from extension
        if (path === '/trades/sync' && request.method === 'POST') {
            const authHeader = request.headers.get('Authorization') || '';
            const licenseKey = authHeader.replace(/^Bearer\s+/, '').trim();
            if (!licenseKey) return withCors(json({ ok: false, error: 'Unauthorized' }, 401), request);

            try {
                const body = await request.json();
                const { id, wallet, mint, symbol, side, amountSol, realizedPnlSol, holdTimeMs, trustScore, ts } = body;
                if (!id || !wallet || !mint || !side) return withCors(json({ ok: false, error: 'missing required fields' }, 400), request);

                const { createHash: ch } = require ? { createHash: null } : { createHash: null };
                const keyHash = licenseKey; // Store key directly or hash — keeping simple

                await env.TRADES_DB.prepare(
                    `INSERT OR IGNORE INTO trades (id, wallet_address, license_key_hash, mint, symbol, side, amount_sol, realized_pnl_sol, hold_time_ms, trust_score, ts)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
                ).bind(id, wallet, licenseKey, mint, symbol || '', side, amountSol || 0, realizedPnlSol || null, holdTimeMs || null, trustScore || null, ts || Date.now()).run();

                return withCors(json({ ok: true }), request);
            } catch (e) {
                console.error('[/trades/sync]', e?.message);
                return withCors(json({ ok: false, error: 'DB error' }, 500), request);
            }
        }

        // POST /webhook/helio — receives Helio (MoonPay Commerce) payment events
        // Grants/revokes crypto entitlement based on payment status
        if (path === '/webhook/helio' && request.method === 'POST') {
            try {
                const rawBody = await request.text();

                // Verify webhook signature if secret is configured
                if (env.HELIO_WEBHOOK_SECRET) {
                    const signature = request.headers.get('helio-signature') || request.headers.get('x-helio-signature') || '';
                    if (signature) {
                        const encoder = new TextEncoder();
                        const key = await crypto.subtle.importKey(
                            'raw', encoder.encode(env.HELIO_WEBHOOK_SECRET),
                            { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
                        );
                        const expected = await crypto.subtle.sign('HMAC', key, encoder.encode(rawBody));
                        const expectedHex = [...new Uint8Array(expected)].map(b => b.toString(16).padStart(2, '0')).join('');
                        if (signature !== expectedHex) {
                            console.warn('[webhook/helio] Signature mismatch — rejecting');
                            return json({ ok: false, error: 'invalid_signature' }, 401);
                        }
                        console.log('[webhook/helio] Signature verified');
                    }
                }

                const body = JSON.parse(rawBody || '{}');
                const event = body.event || body.type || '';
                // Helio sends wallet address in transaction metadata
                const walletAddress = body.meta?.senderPK || body.meta?.senderAddress || body.customerDetails?.walletAddress || body.payer || '';
                const plan = body.meta?.plan || (body.amount >= 100 ? 'annual' : 'monthly');
                const txSignature = body.transactionSignature || body.transaction || '';

                console.log(`[webhook/helio] event=${event} wallet=${walletAddress?.slice(0, 8)} plan=${plan} tx=${txSignature?.slice(0, 16)}`);

                if (!walletAddress) {
                    console.warn('[webhook/helio] No wallet address in payload');
                    return json({ ok: false, error: 'missing_wallet' }, 400);
                }

                const kv = env.CRYPTO_PAYMENTS || env.LICENSE_CACHE;
                const walletHash = await sha256Hex(walletAddress);

                if (event === 'PAYMENT_COMPLETED' || event === 'payment_completed' || event === 'SUBSCRIPTION_RENEWED' || event === 'subscription_renewed' || event === 'completed') {
                    // Grant entitlement
                    const expiresAt = plan === 'annual'
                        ? new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString()
                        : new Date(Date.now() + CRYPTO_ENTITLEMENT_MONTHLY_MS).toISOString();

                    await kv.put(`crypto:${walletHash}`, JSON.stringify({
                        walletAddress,
                        plan,
                        activatedAt: Date.now(),
                        expiresAt,
                        txSignature,
                        paymentMethod: 'helio',
                    }));

                    // Generate crypto license key for extension activation
                    const cryptoKey = `ck_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
                    const keyHash = await sha256Hex(cryptoKey);
                    await kv.put(`crypto_key:${keyHash}`, JSON.stringify({
                        walletAddress, plan, activatedAt: Date.now(), expiresAt, txSignature,
                    }), { expirationTtl: plan === 'annual' ? 366 * 86400 : 35 * 86400 });

                    // Store by wallet for claim endpoint lookup (7-day claim window)
                    await kv.put(`crypto_claim:${walletHash}`, JSON.stringify({
                        cryptoKey, plan, expiresAt, createdAt: Date.now(),
                    }), { expirationTtl: 7 * 86400 });

                    // Prevent tx replay
                    if (txSignature) {
                        await kv.put(`tx:${txSignature}`, JSON.stringify({
                            walletAddress, plan, verifiedAt: Date.now(),
                        }), { expirationTtl: 90 * 24 * 60 * 60 }).catch(() => {});
                    }

                    console.log(`[webhook/helio] Entitlement granted: ${walletAddress.slice(0, 8)} plan=${plan} key=${cryptoKey.slice(0, 6)}... expires=${expiresAt}`);

                    // Notify Discord
                    if (env.DISCORD_WEBHOOK_URL) {
                        fetch(env.DISCORD_WEBHOOK_URL, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ content: `💰 **Crypto payment** — ${plan} via Helio\nWallet: \`${walletAddress.slice(0, 4)}...${walletAddress.slice(-4)}\`` }),
                        }).catch(() => {});
                    }
                } else if (event === 'SUBSCRIPTION_EXPIRED' || event === 'subscription_expired' || event === 'SUBSCRIPTION_CANCELLED' || event === 'subscription_cancelled') {
                    // Revoke entitlement
                    const existing = await kv.get(`crypto:${walletHash}`, { type: 'json' });
                    if (existing) {
                        await kv.put(`crypto:${walletHash}`, JSON.stringify({
                            ...existing,
                            expiresAt: new Date().toISOString(), // expire immediately
                        }));
                        console.log(`[webhook/helio] Entitlement expired: ${walletAddress.slice(0, 8)}`);
                    }
                }

                return json({ ok: true });
            } catch (e) {
                console.error('[webhook/helio]', e?.message);
                return json({ ok: false, error: e?.message }, 500);
            }
        }

        // POST /webhook/uptimerobot — receives UptimeRobot status change notifications
        // and forwards them to the Discord #incidents channel
        if (path === '/webhook/uptimerobot' && request.method === 'POST') {
            try {
                const body = await request.json().catch(() => ({}));
                const monitorFriendlyName = body.monitorFriendlyName || body.monitor_friendly_name || 'Unknown monitor';
                const alertType = body.alertType || body.alert_type || '?';
                const alertFriendlyName = body.alertFriendlyName || body.alert_friendly_name || '';
                const alertDetails = body.alertDetails || body.alert_details || '';
                const monitorURL = body.monitorURL || body.monitor_url || '';

                const isUp = String(alertType) === '2';
                const isDown = String(alertType) === '1';
                const emoji = isDown ? '🔴' : isUp ? '✅' : '⚠️';
                const status = isDown ? 'DOWN' : isUp ? 'UP' : `ALERT (type ${alertType})`;

                const discordWebhook = env.DISCORD_INCIDENTS_WEBHOOK;
                if (discordWebhook) {
                    await fetch(discordWebhook, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            content: `${emoji} **${monitorFriendlyName}** is **${status}**${alertDetails ? `\n> ${alertDetails}` : ''}${monitorURL ? `\n${monitorURL}` : ''}`,
                        }),
                    }).catch(e => console.error('[webhook/uptimerobot] Discord notify failed:', e));
                }

                console.log(`[webhook/uptimerobot] ${monitorFriendlyName} → ${status}`);
                return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            } catch (e) {
                console.error('[webhook/uptimerobot]', e?.message);
                return new Response(JSON.stringify({ ok: false }), { status: 200 }); // Always 200 to UptimeRobot
            }
        }

        // === WHOP OAUTH ROUTES ===
        const dash = 'https://www.get-zero.xyz/dashboard';

        const clientId = env.WHOP_CLIENT_ID || '';
        const clientSecret = env.WHOP_CLIENT_SECRET || '';
        const redirectUri = 'https://api.get-zero.xyz/auth/whop/callback';

        if (path === '/auth/whop' && request.method === 'GET') {
            // Generate fresh PKCE verifier + challenge
            const raw = crypto.getRandomValues(new Uint8Array(32));
            const verifier = Array.from(raw, b => b.toString(16).padStart(2,'0')).join(''); // 64-char lowercase hex
            const hashBuf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
            const hashB64 = btoa(Array.from(new Uint8Array(hashBuf), b => String.fromCharCode(b)).join(''))
                .replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
            const state = crypto.randomUUID();
            // Support redirect_to param so callers can return to a specific page after auth
            const redirectTo = new URL(request.url).searchParams.get('redirect_to') || '';
            const stateVal = JSON.stringify({ verifier, redirectTo });
            await env.LICENSE_CACHE.put(`oauth_state:${state}`, stateVal, { expirationTtl: 300 });
            console.log('[OAuth] stored state:', state.slice(0,8), 'verifier:', verifier, 'challenge:', hashB64);
            const authUrl = new URL('https://api.whop.com/oauth/authorize');
            authUrl.searchParams.set('client_id', clientId);
            authUrl.searchParams.set('redirect_uri', redirectUri);
            authUrl.searchParams.set('response_type', 'code');
            authUrl.searchParams.set('scope', 'openid profile email');
            authUrl.searchParams.set('state', state);
            authUrl.searchParams.set('code_challenge', hashB64);
            authUrl.searchParams.set('code_challenge_method', 'S256');
            authUrl.searchParams.set('prompt', 'login');
            authUrl.searchParams.set('nonce', crypto.randomUUID());
            return Response.redirect(authUrl.toString(), 302);
        }

        if (path === '/auth/whop/callback' && request.method === 'GET') {
            const urlObj = new URL(request.url);
            const error = urlObj.searchParams.get('error');
            const code = urlObj.searchParams.get('code');
            const state = urlObj.searchParams.get('state');
            if (error) return Response.redirect(`${dash}?auth_error=${encodeURIComponent(error)}`, 302);
            if (!code || !state) return Response.redirect(`${dash}?auth_error=missing_params`, 302);

            const stateRaw = await env.LICENSE_CACHE.get(`oauth_state:${state}`);
            console.log('[OAuth] callback state:', state.slice(0,8));
            if (!stateRaw) return Response.redirect(`${dash}?auth_error=state_mismatch`, 302);
            await env.LICENSE_CACHE.delete(`oauth_state:${state}`);
            let codeVerifier = stateRaw;
            let redirectTo = '';
            try {
                const parsed = JSON.parse(stateRaw);
                codeVerifier = parsed.verifier;
                redirectTo = parsed.redirectTo || '';
            } catch { /* legacy plain-string state */ }
            // Validate redirectTo — must be a relative path or known origin
            const allowedOrigins = ['https://get-zero.xyz', 'https://www.get-zero.xyz', 'http://localhost:3000', 'http://localhost:3001'];
            let finalDest = dash;
            if (redirectTo) {
                try {
                    const destUrl = redirectTo.startsWith('http') ? new URL(redirectTo) : new URL(redirectTo, 'https://get-zero.xyz');
                    if (allowedOrigins.some(o => destUrl.origin === new URL(o).origin)) {
                        finalDest = destUrl.toString();
                    }
                } catch { /* ignore invalid */ }
            }

            // Token exchange with PKCE verifier
            const tokenRes = await fetch('https://api.whop.com/oauth/token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({ grant_type:'authorization_code', code, redirect_uri:redirectUri, client_id:clientId, client_secret:clientSecret, code_verifier:codeVerifier }),
            });
            const tokenData = await tokenRes.json().catch(() => ({}));
            console.log('[OAuth] token exchange:', tokenRes.status, JSON.stringify(tokenData));
            if (!tokenRes.ok || !tokenData.access_token) {
                // invalid_grant = auth code already used (duplicate callback race) — silently drop
                if (tokenData.error === 'invalid_grant') return Response.redirect(`${finalDest}?auth_error=code_expired`, 302);
                return Response.redirect(`${finalDest}?auth_error=token_exchange_failed`, 302);
            }

            const accessToken = tokenData.access_token;

            // Get user info
            let userId, email;
            const uiRes = await fetch('https://api.whop.com/oauth/userinfo', { headers: { 'Authorization': `Bearer ${accessToken}` } });
            if (uiRes.ok) {
                const uiData = await uiRes.json().catch(() => ({}));
                console.log('[OAuth] userinfo:', uiRes.status, JSON.stringify(uiData));
                userId = uiData.sub;
                email = uiData.email;
            }
            if (!userId) {
                const meRes = await fetch('https://api.whop.com/api/v5/me', { headers: { 'Authorization': `Bearer ${accessToken}` } });
                const meData = await meRes.json().catch(() => ({}));
                console.log('[OAuth] /api/v5/me:', meRes.status, JSON.stringify(meData));
                if (!meRes.ok || !meData.id) return Response.redirect(`${finalDest}?auth_error=user_fetch_failed`, 302);
                userId = meData.id;
                email = meData.email;
            }

            // Membership check via Whop v5 company-scoped key.
            //
            // BUG HISTORY (fixed 2026-05-08):
            // 1. WHOP_COMPANY_API_KEY rotated/expired (returns 403 invalid). WHOP_API_KEY is the working
            //    successor on the same /api/v5/company surface. Discovered during Phase 39 webhook debug.
            // 2. The /api/v5/company/memberships endpoint IGNORES the `user_id` query param — it returns
            //    the full company membership list regardless of filter. The previous `.find()` only
            //    checked `product_id` + `status`, so any authenticated Whop user matched ANY member's
            //    paid membership and was granted Elite tier — a serious authentication bypass that was
            //    accidentally masked by the dead WHOP_COMPANY_API_KEY (403 → empty list → everyone got
            //    `no_membership` redirect). Fix: filter client-side on `m.user_id === userId`.
            //
            // The v1 /memberships endpoint supports proper `user_ids=` filtering but the company-scoped
            // key lacks the developer:read_membership scope on v1 (400 "not authorized"). Until that
            // scope is granted, client-side filter is the correct mitigation.
            const validProducts = [env.WHOP_PRODUCT_ID_ELITE, env.WHOP_PRODUCT_ID_LIFETIME].filter(Boolean);
            const whopAuthKey = env.WHOP_API_KEY || env.WHOP_COMPANY_API_KEY;
            const memRes = await fetch(`https://api.whop.com/api/v5/company/memberships?limit=200`, {
                headers: { 'Authorization': `Bearer ${whopAuthKey}` },
            });
            const memData = await memRes.json().catch(() => ({}));
            console.log('[OAuth] memberships fetch:', memRes.status, 'count:', (memData.data || []).length);

            const memberships = memData.data || [];
            const validMembership = memberships.find(m =>
                m.user_id === userId &&
                validProducts.includes(m.product_id) &&
                (m.status === 'active' || (m.status === 'completed' && m.valid === true))
            );
            const products = memberships.map(m => m.product_id);
            if (!validMembership) {
                console.warn('[OAuth] No valid membership. Products:', products, 'Found:', memberships.filter(m => validProducts.includes(m.product_id)).map(m => m.status));
                return Response.redirect(`${finalDest}?auth_error=no_membership`, 302);
            }

            const tier = validMembership.product_id === env.WHOP_PRODUCT_ID_LIFETIME ? 'lifetime' : 'elite';

            // Notify Discord of new login/subscription
            if (env.DISCORD_WEBHOOK_URL) {
                const tierLabel = tier === 'lifetime' ? 'Founders Pass' : 'Elite';
                fetch(env.DISCORD_WEBHOOK_URL, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ content: `👤 **New ${tierLabel} login** via Whop\nUser: \`${userId}\`${email ? ` (${email})` : ''}` }),
                }).catch(() => {});
            }

            // Issue JWT — 30 day expiry
            const iat = Math.floor(Date.now() / 1000);
            const exp = iat + 30 * 24 * 3600;
            const payload = { sub: userId, email: email || '', tier, iat, exp };
            const jwt = await signJwt(payload, clientSecret);
            return Response.redirect(`${finalDest}?whop_token=${encodeURIComponent(jwt)}`, 302);
        }

        if (path === '/auth/verify' && request.method === 'GET') {
            const token = (request.headers.get('Authorization') || '').replace('Bearer ', '');
            if (!token) return withCors(json({ ok: false, error: 'missing_token' }, 401), request);
            try {
                const payload = await verifyJwt(token, clientSecret);
                if (!payload) return withCors(json({ ok: false, error: 'invalid_token' }, 401), request);
                return withCors(json({ ok: true, payload }), request);
            } catch {
                return withCors(json({ ok: false, error: 'invalid_token' }, 401), request);
            }
        }
        // === END WHOP OAUTH ROUTES ===


        // ============================================================
        // GET /global-snapshot — market pulse, top movers, SOL regime
        // ============================================================
        if (path === '/global-snapshot' && request.method === 'GET') {
            try {
                // Serve from KV cache (pre-built by cron every 30 min)
                if (env.MARKET_PULSE_KV) {
                    const cached = await env.MARKET_PULSE_KV.get('global_snapshot_cache', 'json').catch(() => null);
                    if (cached) return withCors(json(cached), request);
                }

                // Fallback: build fresh if cache is empty (first deploy or KV miss)
                let marketPulse = {
                    mqi: 50, riskLabel: 'MEDIUM', totalScanned: 0, avgTrustScore: 50,
                    rugFlagRate: 0, lpLockedRate: 0, narratives: [],
                    recommendation: 'Gathering market data — check back shortly.',
                    windowHours: 4, updatedAt: Date.now(),
                };
                if (env.DB) {
                    const mpCached = await env.DB.prepare(
                        'SELECT data, updated_at FROM market_pulse_cache WHERE id = 1'
                    ).first().catch(() => null);
                    if (mpCached?.data) {
                        try { marketPulse = JSON.parse(mpCached.data); } catch { /* use default */ }
                    }
                }
                let topMovers = [];
                if (env.MARKET_PULSE_KV) {
                    const tmCache = await env.MARKET_PULSE_KV.get('top_movers_cache', 'json').catch(() => null);
                    if (tmCache?.movers) topMovers = tmCache.movers;
                }
                const sol = await fetchSolPrice(150);
                const riskState = sol.change1h > 2 ? 'risk-on' : sol.change1h < -2 ? 'risk-off' : 'neutral';

                const snapshot = {
                    marketPulse,
                    topMovers,
                    regime: { solPriceUsd: sol.price, solChange1h: sol.change1h, riskState },
                    cachedAt: new Date().toISOString(),
                    ttlSeconds: 600,
                };
                // Cache for next request
                if (env.MARKET_PULSE_KV) {
                    env.MARKET_PULSE_KV.put('global_snapshot_cache', JSON.stringify(snapshot), { expirationTtl: 3600 }).catch(() => {});
                    env.MARKET_PULSE_KV.put('sol_price_cache', JSON.stringify({ price: sol.price, change1h: sol.change1h, cachedAt: Date.now() }), { expirationTtl: 3600 }).catch(() => {});
                }
                return withCors(json(snapshot), request);
            } catch (e) {
                console.error('[/global-snapshot]', e?.message);
                return withCors(json({ ok: false, error: 'server error' }, 500), request);
            }
        }

        // ============================================================
        // GET /dashboard/opportunities — Signal Scanner feed
        // KV-read-only — cron pre-warms opp_cache every 10 minutes
        // ============================================================
        if (path === '/dashboard/opportunities' && request.method === 'GET') {
            try {
                if (!env.MARKET_PULSE_KV) {
                    return withCors(json({ ok: false, error: 'KV not configured' }, 503), request);
                }
                const cached = await env.MARKET_PULSE_KV.get('opp_cache', 'json').catch(() => null);
                if (cached && cached.tokens) {
                    const ageMs = Date.now() - (cached.cachedAt || 0);
                    const stale = ageMs > 35 * 60 * 1000;
                    return withCors(json({ ok: true, tokens: cached.tokens, cachedAt: cached.cachedAt, cache: stale ? 'STALE' : 'HIT', stale }), request);
                }
                return withCors(json({ ok: true, tokens: [], cachedAt: null, cache: 'MISS', stale: true }), request);
            } catch (e) {
                console.error('[/dashboard/opportunities]', e?.message);
                return withCors(json({ ok: false, error: e.message }, 500), request);
            }
        }

        // ============================================================
        // GET /dashboard/whale-alerts — Flow Monitor feed
        // KV-read-only — cron pre-warms whale_cache every 10 minutes
        // ============================================================
        if (path === '/dashboard/whale-alerts' && request.method === 'GET') {
            try {
                if (!env.MARKET_PULSE_KV) {
                    return withCors(json({ ok: false, error: 'KV not configured' }, 503), request);
                }
                const cached = await env.MARKET_PULSE_KV.get('whale_cache', 'json').catch(() => null);
                if (cached) {
                    const ageMs = Date.now() - (cached.cachedAt || 0);
                    const stale = ageMs > 35 * 60 * 1000;
                    return withCors(json({ ok: true, alerts: cached.alerts || [], cachedAt: cached.cachedAt, cache: stale ? 'STALE' : 'HIT', stale }), request);
                }
                return withCors(json({ ok: true, alerts: [], cachedAt: null, cache: 'MISS', stale: true }), request);
            } catch (e) {
                console.error('[/dashboard/whale-alerts]', e?.message);
                return withCors(json({ ok: false, error: e.message }, 500), request);
            }
        }

        // ============================================================
        // GET /dashboard/overnight-gainers — Morning briefing feed
        // KV-read-only — cron pre-warms overnight_gainers_cache every 30 minutes
        // ============================================================
        if (path === '/dashboard/overnight-gainers' && request.method === 'GET') {
            try {
                if (!env.MARKET_PULSE_KV) {
                    return withCors(json({ ok: false, error: 'KV not configured' }, 503), request);
                }
                const cached = await env.MARKET_PULSE_KV.get('overnight_gainers_cache', 'json').catch(() => null);
                if (cached && cached.tokens) {
                    return withCors(json({ ok: true, tokens: cached.tokens, cachedAt: cached.cachedAt, cache: 'HIT' }), request);
                }
                return withCors(json({ ok: false, error: 'Cache warming, retry shortly', tokens: [] }, 503), request);
            } catch (e) {
                console.error('[/dashboard/overnight-gainers]', e?.message);
                return withCors(json({ ok: false, error: e.message }, 500), request);
            }
        }

        // ============================================================
        // GET /dashboard/risk-radar?wallet=X — risk metrics (auth required)
        // ============================================================
        if (path === '/dashboard/risk-radar' && request.method === 'GET') {
            const wallet = url.searchParams.get('wallet');
            if (!wallet) return withCors(json({ ok: false, error: 'wallet required' }, 400), request);

            const auth = await authenticateTradeRequest(request, env).catch(() => ({ ok: false }));
            if (!auth.ok) return withCors(json({ ok: false, error: 'unauthorized' }, 401), request);

            try {
                // Market risk from MQI (inverted: high MQI = low risk)
                let marketRisk = 50;
                if (env.DB) {
                    const mpCached = await env.DB.prepare(
                        'SELECT data FROM market_pulse_cache WHERE id = 1'
                    ).first().catch(() => null);
                    if (mpCached?.data) {
                        try {
                            const mp = JSON.parse(mpCached.data);
                            marketRisk = Math.max(0, Math.min(100, 100 - (mp.mqi || 50)));
                        } catch { /* use default */ }
                    }
                }

                // Portfolio + behavioral risk from trade patterns
                const tradeData = env.TRADES_DB ? await env.TRADES_DB.prepare(`
                    SELECT
                        COUNT(*) as total,
                        COUNT(DISTINCT mint) as unique_tokens,
                        SUM(CASE WHEN trust_score IS NOT NULL AND trust_score < 40 THEN 1 ELSE 0 END) as low_trust_trades,
                        SUM(CASE WHEN side='SELL' AND realized_pnl_sol < 0 THEN 1 ELSE 0 END) as losses
                    FROM trades WHERE wallet_address = ?
                `).bind(wallet).first().catch(() => null) : null;

                const total = tradeData?.total || 0;
                const diversification = total > 0 ? Math.min(1, (tradeData?.unique_tokens || 0) / 10) : 0;
                const lossRate = total > 0 ? (tradeData?.losses || 0) / total : 0;
                const portfolioRisk = Math.round((1 - diversification) * 50 + lossRate * 50);

                const lowTrustRate = total > 0 ? (tradeData?.low_trust_trades || 0) / total : 0;
                const behavioralRisk = Math.round(lowTrustRate * 100);

                const warnings = [];
                if (marketRisk > 70) warnings.push({ type: 'market', severity: 'warning', description: 'Market conditions are elevated risk — tighten position sizing' });
                if (behavioralRisk > 60) warnings.push({ type: 'behavioral', severity: 'warning', description: 'Trading low-trust tokens frequently — consider discipline filters' });
                if (lossRate > 0.6) warnings.push({ type: 'portfolio', severity: 'warning', description: 'Loss rate above 60% — review entry criteria' });

                return withCors(json({
                    ok: true,
                    marketRisk,
                    portfolioRisk,
                    behavioralRisk,
                    liquidityHazard: [],
                    warnings,
                }), request);
            } catch (e) {
                console.error('[/dashboard/risk-radar]', e?.message);
                return withCors(json({ ok: false, error: 'server error' }, 500), request);
            }
        }

        // ============================================================
        // POST /webhook/whale-swaps — Helius enhanced transaction webhook
        // Receives real-time SWAP events, filters for whales, writes to KV
        // ============================================================
        if (path === '/webhook/whale-swaps' && request.method === 'POST') {
            try {
                // Verify webhook secret if configured
                if (env.HELIUS_WEBHOOK_SECRET) {
                    const authHeader = request.headers.get('Authorization') || '';
                    if (authHeader !== env.HELIUS_WEBHOOK_SECRET) {
                        return json({ ok: false, error: 'unauthorized' }, 401);
                    }
                }

                const events = await request.json();
                if (!Array.isArray(events) || events.length === 0) {
                    return json({ ok: true, processed: 0 });
                }

                const WHALE_WEBHOOK_MIN_SOL = 10;
                const WRAPPED_SOL = 'So11111111111111111111111111111111111111112';
                const newCandidates = [];

                for (const tx of events) {
                    if (tx.type !== 'SWAP') continue;
                    const feePayer = tx.feePayer || '';
                    if (!feePayer) continue;

                    // Calculate SOL delta from enhanced tx nativeTransfers
                    const nativeTransfers = Array.isArray(tx.nativeTransfers) ? tx.nativeTransfers : [];
                    let solDeltaLamports = 0;
                    for (const nt of nativeTransfers) {
                        if (nt.fromUserAccount === feePayer) solDeltaLamports -= Number(nt.amount || 0);
                        if (nt.toUserAccount === feePayer) solDeltaLamports += Number(nt.amount || 0);
                    }
                    const amountSol = Math.abs(solDeltaLamports / 1e9);
                    if (amountSol < WHALE_WEBHOOK_MIN_SOL) continue;

                    const side = solDeltaLamports < 0 ? 'BUY' : 'SELL';
                    const tokenTransfers = Array.isArray(tx.tokenTransfers) ? tx.tokenTransfers : [];
                    const tokenTransfer = tokenTransfers.find(t =>
                        t.mint && t.mint !== WRAPPED_SOL && (t.toUserAccount === feePayer || t.fromUserAccount === feePayer)
                    ) || tokenTransfers.find(t => t.mint && t.mint !== WRAPPED_SOL) || null;

                    const mint = tokenTransfer?.mint || '';
                    const symbol = (tokenTransfer?.symbol || '').toUpperCase();
                    if (!mint) continue;

                    newCandidates.push({
                        feePayer, mint, symbol, amountSol, side,
                        ts: normalizeTimestamp(tx.timestamp || tx.blockTime),
                        sig: tx.signature || '',
                    });
                }

                if (newCandidates.length === 0) {
                    return json({ ok: true, processed: 0 });
                }

                console.log(`[Webhook/whale-swaps] ${newCandidates.length} whale candidates from ${events.length} events`);

                // Portfolio verification via Birdeye (same as cron)
                const WHALE_MIN_PORTFOLIO_USD = 10_000;
                const uniqueWallets = [...new Set(newCandidates.map(c => c.feePayer))].slice(0, 5);
                const portfolioMap = new Map();

                if (env.BIRDEYE_API_KEY && !await rpcRouter.cb.isOpen('birdeye')) {
                    await Promise.allSettled(uniqueWallets.map(async (wallet) => {
                        try {
                            const pRes = await fetchWithTimeout(
                                `https://public-api.birdeye.so/v1/wallet/token_list?wallet=${wallet}`,
                                { headers: { 'X-API-KEY': env.BIRDEYE_API_KEY, 'x-chain': 'solana' } },
                                6000
                            );
                            if (!pRes.ok) return;
                            await rpcRouter.cb.recordBirdeyeCalls(1, rpcRouter._ctx);
                            const pData = await pRes.json();
                            const items = pData?.data?.items || pData?.data || [];
                            if (!Array.isArray(items)) return;

                            const verifiedHoldings = items
                                .filter(t => t.valueUsd > 0 && (t.verified === true || t.isVerified === true || t.v3Token === true))
                                .sort((a, b) => (b.valueUsd || 0) - (a.valueUsd || 0));
                            const totalVerifiedUsd = verifiedHoldings.reduce((sum, t) => sum + (t.valueUsd || 0), 0);

                            // Smart money heuristic: 3+ tokens with $100+ value each AND $10k+ total
                            const significantHoldings = items.filter(t => (t.valueUsd || 0) >= 100);
                            const isSmartMoney = trustedWallets.has(wallet) || (significantHoldings.length >= 3 && totalVerifiedUsd >= 10_000);

                            if (totalVerifiedUsd >= WHALE_MIN_PORTFOLIO_USD) {
                                portfolioMap.set(wallet, {
                                    totalVerifiedUsd,
                                    isSmartMoney,
                                    topHoldings: verifiedHoldings.slice(0, 3).map(t => ({
                                        symbol: (t.symbol || '').toUpperCase(),
                                        mint: t.address || t.mint || '',
                                        valueUsd: parseFloat((t.valueUsd || 0).toFixed(0)),
                                    })),
                                });
                            }
                        } catch (e) { console.warn(`[Birdeye] webhook portfolio fetch failed for ${wallet?.slice(0, 8)}:`, e?.message); }
                    }));
                } else if (env.BIRDEYE_API_KEY) {
                    console.warn('[Birdeye] CB open — skipping webhook portfolio verification');
                }

                // Build verified alerts
                const verified = newCandidates.filter(c => portfolioMap.has(c.feePayer));
                if (verified.length === 0) {
                    return json({ ok: true, processed: 0, filtered: newCandidates.length });
                }

                // Get SOL price for USD conversion
                let solPriceUsd = 89;
                try {
                    const solRes = await fetchWithTimeout(
                        'https://api.dexscreener.com/latest/dex/tokens/So11111111111111111111111111111111111111112',
                        {}, 5000
                    );
                    if (solRes.ok) {
                        const solData = await solRes.json();
                        const solPair = (solData?.pairs || []).find(p => p.chainId === 'solana');
                        if (solPair) solPriceUsd = parseFloat(solPair.priceUsd || solPriceUsd);
                    }
                } catch (e) { console.warn('[DexScreener] webhook SOL price fetch failed:', e?.message); }

                // Build KOL address set once for O(1) isSmartMoney lookup (promoted wallets + seed list)
                const kolWalletAddrs = await loadKolState(env).then(s => {
                    const set = new Set();
                    // Promoted wallets only — candidates do NOT count as smart money
                    for (const addr of Object.keys(s.wallets || {})) set.add(addr);
                    // also include seed wallets in case state hasn't initialized
                    for (const seed of parseKolWallets(env)) set.add(seed);
                    return set;
                }).catch(() => new Set());

                const newAlerts = verified.map(c => {
                    const sizeUsd = c.amountSol * solPriceUsd;
                    const walletShort = c.feePayer.length > 8
                        ? `${c.feePayer.slice(0, 4)}…${c.feePayer.slice(-4)}`
                        : c.feePayer;
                    return {
                        id: `${c.sig || c.feePayer}-${c.ts}`,
                        ts: c.ts,
                        mint: c.mint,
                        symbol: c.symbol,
                        side: c.side,
                        amountSol: parseFloat(c.amountSol.toFixed(2)),
                        sizeUsd: parseFloat(sizeUsd.toFixed(0)),
                        significanceFlag: c.amountSol >= 200 ? 'critical' : c.amountSol >= 50 ? 'significant' : 'normal',
                        walletAddress: walletShort,
                        walletFull: c.feePayer,
                        isSmartMoney: kolWalletAddrs.has(c.feePayer) || portfolioMap.get(c.feePayer)?.isSmartMoney || false,
                        knownHoldings: portfolioMap.get(c.feePayer)?.topHoldings || [],
                        portfolioValueUsd: portfolioMap.get(c.feePayer)?.totalVerifiedUsd || 0,
                        followThroughScore: 0,
                    };
                });

                // Merge with existing KV cache (prepend new alerts, deduplicate, cap at 50)
                if (env.MARKET_PULSE_KV && newAlerts.length > 0) {
                    const existing = await env.MARKET_PULSE_KV.get('whale_cache', 'json').catch(() => null);
                    const existingAlerts = existing?.alerts || [];
                    const seenIds = new Set(newAlerts.map(a => a.id));
                    const merged = [
                        ...newAlerts,
                        ...existingAlerts.filter(a => !seenIds.has(a.id)),
                    ].slice(0, 50);
                    await env.MARKET_PULSE_KV.put('whale_cache', JSON.stringify({
                        alerts: merged, cachedAt: Date.now(),
                    }), { expirationTtl: 3600 }).catch(() => {});
                    console.log(`[Webhook/whale-swaps] Added ${newAlerts.length} alerts, total: ${merged.length}`);
                }

                return json({ ok: true, processed: newAlerts.length });
            } catch (e) {
                console.error('[Webhook/whale-swaps]', e?.message);
                return json({ ok: false, error: e.message }, 500);
            }
        }

        return withCors(json({ ok: false, error: 'Not found' }, 404), request);
    },

    // Cron: */30 runs everything (top movers, opportunities, whale alerts, discovery)
    //       */5  runs fast-mode opportunities refresh only (cached signals, no RPC fan-out)
    async scheduled(event, env, ctx) {
        const cron = event.cron || '';

        // Phase 39-04b — 6-hourly bounty sweep: pending → eligible after 14d.
        // Runs alone on the 0 */6 cron and short-circuits the rest of the scheduled
        // pipeline so we don't spin up RPCRouter / market-pulse work for sweeps.
        if (cron === '0 */6 * * *') {
            ctx.waitUntil(sweepBounties(env).catch((e) => {
                console.error('[Bounty Sweep] failed:', e?.message);
            }));
            return;
        }

        // Phase 52 (52-03) — hourly session-report sweep (lapsed forensic + 22:00 digest).
        // Short-circuits like the bounty sweep — no market-data pipeline on this tick.
        if (cron === '0 * * * *') {
            ctx.waitUntil(sweepSessionReports(env).catch((e) => {
                console.error('[SessionReport Sweep] failed:', e?.message);
            }));
            return;
        }

        // KOL Paper-Hands daily campaign — random-sample N KOLs from the roster
        // and precompute their paper-hands scores (Shyft flat-rate, off-peak).
        // Short-circuits the market-data pipeline; spins up its own router only.
        if (cron === '0 13 * * *') {
            const kolRouter = new RPCRouter(env);
            await kolRouter.cb.loadAll();
            kolRouter.setCtx(ctx);
            ctx.waitUntil(runKolPaperHandsCron(env, kolRouter, ctx).catch((e) => {
                console.error('[kol-ph] daily cron failed:', e?.message);
            }));
            return;
        }

        const cronRouter = new RPCRouter(env);
        await cronRouter.cb.loadAll();
        cronRouter.setCtx(ctx);
        const isFullCycle = cron.includes('*/30') || cron === '';
        const isFastMode = cron.includes('*/5') && !isFullCycle;

        ctx.waitUntil(
            (async () => {
                const diag = { ts: Date.now(), cycle: isFullCycle ? 'full' : (isFastMode ? 'fast' : 'whale-only'), steps: {} };

                // 0. Pre-flight: probe OPEN providers, close any that have recovered (OPS-02)
                // Runs before any pipeline steps so routing decisions use up-to-date health state.
                // Only probes RPC-type providers — REST-only providers (dexscreener etc.) handled by step 5.
                const openProviders = CB_KNOWN_PROVIDERS.filter(k => cronRouter.cb.isOpen(k));
                if (openProviders.length > 0) {
                    const recoveries = await Promise.allSettled(
                        openProviders.map(async key => {
                            const p = cronRouter.providers.find(p => p.key === key && p.type === 'rpc');
                            if (!p) return { key, ok: false }; // REST-only provider (no type:'rpc'), skip RPC probe
                            try {
                                const res = await fetchWithTimeout(p.url, {
                                    method: 'POST',
                                    headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ jsonrpc: '2.0', id: 'preflight', method: 'getBlockHeight', params: [] }),
                                }, 5000);
                                return { key, ok: res.ok };
                            } catch {
                                return { key, ok: false };
                            }
                        })
                    );
                    let closedCount = 0;
                    for (const r of recoveries) {
                        if (r.status === 'fulfilled' && r.value.ok) {
                            cronRouter.cb.close(r.value.key, ctx);
                            closedCount++;
                        }
                    }
                    diag.steps.preflight = { ok: true, count: closedCount, openBefore: openProviders.length, closedNow: closedCount };
                    console.log(`[Preflight] ${openProviders.length} OPEN providers checked, ${closedCount} recovered`);
                } else {
                    diag.steps.preflight = { ok: true, count: 0, openBefore: 0, closedNow: 0 };
                }

                // COST-07: Check daily credit usage — if approaching cap, skip expensive scans (whale, KOL)
                let creditBudgetExhausted = false;
                if (isFullCycle && env.MARKET_PULSE_KV) {
                    try {
                        const today = new Date().toISOString().slice(0, 10);
                        const creditsRecord = await env.MARKET_PULSE_KV.get(`helius_daily_credits:${today}`, 'json').catch(() => null);
                        const cap = parseInt(env.HELIUS_DAILY_CAP_CREDITS ?? '60000', 10);
                        const used = creditsRecord?.used || 0;
                        if (used >= cap * 0.8) {
                            creditBudgetExhausted = true;
                            console.warn(`[Scheduled] Credit budget gate: ${used}/${cap} used (${Math.round(used/cap*100)}%) — skipping expensive scans`);
                        }
                    } catch { /* proceed normally */ }
                }

                // Helper: extend KV TTL on failed refresh so data never expires while system is struggling
                const CACHE_TTL = 7200; // 2 hours — survives up to 4 consecutive failed cron cycles
                async function extendCacheTTL(key) {
                    if (!env.MARKET_PULSE_KV) return;
                    try {
                        const existing = await env.MARKET_PULSE_KV.get(key, 'text');
                        if (existing) {
                            await env.MARKET_PULSE_KV.put(key, existing, { expirationTtl: CACHE_TTL });
                            console.log(`[Scheduled] Extended TTL for ${key} (data preserved)`);
                        }
                    } catch { /* best effort */ }
                }

                // 1. Top movers (full cycle only — uses router for discovery)
                if (isFullCycle) {
                    try {
                        const movers = await fetchTopMovers(env, cronRouter);
                        diag.steps.topMovers = { ok: true, count: movers.length };
                        console.log(`[Scheduled] Top movers cache refreshed (${movers.length})`);
                    } catch (e) {
                        diag.steps.topMovers = { ok: false, error: e?.message };
                        console.error('[Scheduled] fetchTopMovers failed:', e?.message);
                        await extendCacheTTL('top_movers_cache');
                    }

                    // Jitter between operations to avoid synchronized provider bursts
                    await new Promise(r => setTimeout(r, Math.random() * 2000));
                }

                // 2. Opportunities (Signal Scanner) — full cycle only
                if (isFullCycle) {
                    try {
                        // HARD-02: Check if any discovery-capable providers have OPEN CBs
                        const discoveryProviders = cronRouter.providers.filter(p => p.capabilities.includes('discovery'));
                        const openDiscoveryCount = discoveryProviders.filter(p => cronRouter.cb.isOpen(p.key)).length;
                        const oppProviderCaused = openDiscoveryCount > 0;
                        if (oppProviderCaused) {
                            console.warn(`[Scheduled] Opportunities: ${openDiscoveryCount} discovery provider(s) unavailable — selfHeal will not relax thresholds`);
                        }
                        const tokens = await buildOpportunityTokens(env, cronRouter);
                        if (env.MARKET_PULSE_KV && tokens.length > 0) {
                            await env.MARKET_PULSE_KV.put('opp_cache', JSON.stringify({ tokens, cachedAt: Date.now() }), { expirationTtl: CACHE_TTL }).catch(() => {});
                        } else if (tokens.length === 0) {
                            await extendCacheTTL('opp_cache');
                        }
                        diag.steps.opportunities = { ok: true, count: tokens.length, providerCaused: oppProviderCaused };
                        console.log(`[Scheduled] Opportunities cache refreshed (${tokens.length} tokens)`);
                        // Fire-and-forget KOL discovery — stages new candidates and promotes those passing all 3 criteria
                        // COST-06: Only run discovery every 2 hours (was every 30 min) — saves ~50 getTransaction calls/cycle
                        let kolDiscoveryDue = true;
                        if (env.MARKET_PULSE_KV) {
                            try {
                                const lastRun = await env.MARKET_PULSE_KV.get('kol_discovery_last_run', 'json');
                                if (lastRun && (Date.now() - lastRun.ts) < 7200_000) {
                                    kolDiscoveryDue = false;
                                    console.log(`[KOL] Discovery skipped — last run ${Math.round((Date.now() - lastRun.ts) / 60000)}m ago`);
                                }
                            } catch { /* run it */ }
                        }
                        if (kolDiscoveryDue && !creditBudgetExhausted) {
                            if (env.MARKET_PULSE_KV) {
                                ctx.waitUntil(env.MARKET_PULSE_KV.put('kol_discovery_last_run', JSON.stringify({ ts: Date.now() }), { expirationTtl: 14400 }).catch(() => {}));
                            }
                            ctx.waitUntil(discoverHighPerformers(env, cronRouter, tokens).catch(e => console.warn('[KOL] discovery error:', e?.message)));
                        }
                    } catch (e) {
                        diag.steps.opportunities = { ok: false, error: e?.message };
                        console.error('[Scheduled] buildOpportunityTokens failed:', e?.message);
                        await extendCacheTTL('opp_cache');
                    }
                }

                // 2b. Overnight Gainers — curated morning briefing (full cycle only)
                if (isFullCycle) {
                    try {
                        const gainers = await buildOvernightGainers(env, cronRouter);
                        if (env.MARKET_PULSE_KV) {
                            await env.MARKET_PULSE_KV.put(
                                'overnight_gainers_cache',
                                JSON.stringify({ tokens: gainers, cachedAt: Date.now() }),
                                { expirationTtl: CACHE_TTL }
                            ).catch(() => {});
                        }
                        diag.steps.overnightGainers = { ok: true, count: gainers.length };
                        console.log(`[Scheduled] Overnight gainers cached (${gainers.length} tokens)`);
                    } catch (e) {
                        diag.steps.overnightGainers = { ok: false, error: e?.message };
                        console.error('[Scheduled] buildOvernightGainers failed:', e?.message);
                        await extendCacheTTL('overnight_gainers_cache');
                    }
                }

                // 2c. Build and cache the complete global snapshot (shared across all users)
                if (isFullCycle && env.MARKET_PULSE_KV) {
                    try {
                        let marketPulse = {
                            mqi: 50, riskLabel: 'MEDIUM', totalScanned: 0, avgTrustScore: 50,
                            rugFlagRate: 0, lpLockedRate: 0, narratives: [],
                            recommendation: 'Gathering market data — check back shortly.',
                            windowHours: 4, updatedAt: Date.now(),
                        };
                        if (env.DB) {
                            const mpCached = await env.DB.prepare(
                                'SELECT data FROM market_pulse_cache WHERE id = 1'
                            ).first().catch(() => null);
                            if (mpCached?.data) try { marketPulse = JSON.parse(mpCached.data); } catch { /* use default */ }
                        }
                        let topMovers = [];
                        const tmCache = await env.MARKET_PULSE_KV.get('top_movers_cache', 'json').catch(() => null);
                        if (tmCache?.movers) topMovers = tmCache.movers;

                        const sol = await fetchSolPrice(150);
                        const riskState = sol.change1h > 2 ? 'risk-on' : sol.change1h < -2 ? 'risk-off' : 'neutral';

                        const snapshot = {
                            marketPulse,
                            topMovers,
                            regime: { solPriceUsd: sol.price, solChange1h: sol.change1h, riskState },
                            cachedAt: new Date().toISOString(),
                            ttlSeconds: 600,
                        };
                        await env.MARKET_PULSE_KV.put('global_snapshot_cache', JSON.stringify(snapshot), { expirationTtl: CACHE_TTL });
                        await env.MARKET_PULSE_KV.put('sol_price_cache', JSON.stringify({ price: sol.price, change1h: sol.change1h, cachedAt: Date.now() }), { expirationTtl: CACHE_TTL });
                        diag.steps.snapshot = { ok: true, count: topMovers.length, mqi: marketPulse.mqi, movers: topMovers.length, sol: sol.price };
                        console.log(`[Scheduled] Global snapshot cached (MQI: ${marketPulse.mqi}, SOL: $${sol.price}, movers: ${topMovers.length})`);
                    } catch (e) {
                        diag.steps.snapshot = { ok: false, error: e?.message };
                        console.error('[Scheduled] Snapshot cache failed:', e?.message);
                        await extendCacheTTL('global_snapshot_cache');
                        await extendCacheTTL('sol_price_cache');
                    }
                }

                // FAST CYCLE: opportunities refresh using cached signals only (no RPC fan-out)
                // discoverHighPerformers, topMovers, overnightGainers, snapshot, whaleAlerts are full-cycle only
                if (isFastMode) {
                    try {
                        const tokens = await buildOpportunityTokens(env, cronRouter, { fastMode: true });
                        if (env.MARKET_PULSE_KV && tokens.length > 0) {
                            await env.MARKET_PULSE_KV.put('opp_cache', JSON.stringify({ tokens, cachedAt: Date.now(), fastCycle: true }), { expirationTtl: 7200 }).catch(() => {});
                        }
                        diag.steps.opportunitiesFast = { ok: true, count: tokens.length };
                        console.log(`[Scheduled/fast] Opportunities refreshed (${tokens.length} tokens)`);
                    } catch (e) {
                        diag.steps.opportunitiesFast = { ok: false, error: e?.message };
                        console.error('[Scheduled/fast] buildOpportunityTokens failed:', e?.message);
                    }
                }

                // 3. Whale alerts (Flow Monitor) — full cycle only
                // COST-05: Only rebuild whale alerts every 2 hours — cache results between scans
                if (isFullCycle) {
                let whaleSkipped = false;
                if (env.MARKET_PULSE_KV) {
                    try {
                        const cachedWhale = await env.MARKET_PULSE_KV.get('whale_cache', 'json');
                        const cachedAlertCount = (cachedWhale?.alerts || []).length;
                        const cacheAge = cachedWhale?.cachedAt ? (Date.now() - cachedWhale.cachedAt) : Infinity;
                        // Only use cache when it has actual results — empty cache falls through
                        // to fresh scan so self-heal can detect consecutive empties and relax thresholds
                        if (cachedWhale && cachedAlertCount > 0 && (creditBudgetExhausted || cacheAge < 7200_000)) {
                            whaleSkipped = true;
                            diag.steps.whaleAlerts = { ok: true, count: cachedAlertCount, cached: true };
                            console.log(`[Scheduled] Whale alerts: using cached results (${cachedAlertCount} alerts, age ${Math.round(cacheAge / 60000)}m${creditBudgetExhausted ? ', budget gate' : ''})`);
                        } else if (cachedAlertCount === 0 && cacheAge < 7200_000) {
                            console.log(`[Scheduled] Whale alerts: cache empty — falling through to fresh scan for self-heal`);
                        }
                    } catch { /* cache miss — rebuild */ }
                }
                if (!whaleSkipped) {
                try {
                    const alerts = await buildWhaleAlerts(env, cronRouter);
                    if (env.MARKET_PULSE_KV && alerts.length > 0) {
                        await env.MARKET_PULSE_KV.put('whale_cache', JSON.stringify({ alerts, cachedAt: Date.now() }), { expirationTtl: CACHE_TTL }).catch(() => {});
                    } else if (alerts.length === 0) {
                        await extendCacheTTL('whale_cache');
                    }
                    diag.steps.whaleAlerts = { ok: true, count: alerts.length };
                    console.log(`[Scheduled] Whale alerts cache refreshed (${alerts.length} alerts)`);
                } catch (e) {
                    diag.steps.whaleAlerts = { ok: false, error: e?.message };
                    console.error('[Scheduled] buildWhaleAlerts failed:', e?.message);
                    await extendCacheTTL('whale_cache');
                }
                } // end if (!whaleSkipped)
                } // end isFullCycle whale alerts

                // 3.5 Self-heal — run BEFORE health check to avoid CPU timeout
                try {
                    await selfHealPipelines(diag, env, null);
                } catch (e) {
                    console.error('[Self-Heal] Failed:', e?.message);
                }

                // Log diagnostics summary
                const failedSteps = Object.entries(diag.steps).filter(([, v]) => !v.ok).map(([k]) => k);
                const emptySteps = Object.entries(diag.steps).filter(([, v]) => v.ok && v.count === 0).map(([k]) => k);
                console.log(`[Cron] Diagnostics: ${JSON.stringify(diag)}`);
                if ((failedSteps.length > 0 || emptySteps.length > 0) && env.DISCORD_WEBHOOK_URL) {
                    let msg = '';
                    if (failedSteps.length > 0) {
                        msg += `**[Cron] ${failedSteps.length} step(s) failed:** ${failedSteps.join(', ')}\n`;
                    }
                    if (emptySteps.length > 0) {
                        msg += `⚠️ **[Cron] Empty results:** ${emptySteps.join(', ')}\n`;
                    }
                    msg += Object.entries(diag.steps).map(([k, v]) => `• ${k}: ${v.ok ? `${v.count ?? '?'} results` : `FAIL — ${v.error}`}`).join('\n');
                    fetch(env.DISCORD_WEBHOOK_URL, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ content: msg }),
                    }).catch(() => {});
                }

                // 4. Track usage and send Discord alert if thresholds exceeded
                try {
                    const usage = cronRouter.getUsageSummary();
                    console.log(`[Scheduled] RPC usage — Helius credits: ${usage.heliusCreditEstimate}`);
                    await checkUsageAndAlert(env, usage);
                    // Record Helius credits consumed this cron cycle into daily cap counter
                    if (usage.heliusCreditEstimate > 0) {
                        ctx.waitUntil(cronRouter.cb.recordHeliusCredits(usage.heliusCreditEstimate, ctx));
                    }
                } catch (e) {
                    console.error('[Scheduled] Usage tracking failed:', e?.message);
                }

                // 5. Provider health check — verify each RPC + external API is responding
                // Uses fetchWithRetry to avoid false alarms from transient 429s
                // Skips providers currently in cooldown (already known to be rate-limited)
                try {
                    const healthResults = {};
                    const now = Date.now();
                    const checks = [
                        // RPC providers (lightweight getBlockHeight call)
                        ...(cronRouter.providers || []).filter(p => p.type === 'rpc').map(p => ({
                            name: p.name,
                            check: () => {
                                if (cronRouter.cooldowns.get(p.key) > now) return Promise.resolve('cooldown');
                                if (cronRouter.cb.isOpen(p.key)) return Promise.resolve('cb_open');
                                return fetchWithRetry(p.url, {
                                    method: 'POST',
                                    headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ jsonrpc: '2.0', id: 'health', method: 'getBlockHeight', params: [] }),
                                }, 5000, 1).then(r => r.ok ? 'ok' : `http_${r.status}`);
                            },
                        })),
                        // External REST APIs
                        {
                            name: 'dexscreener',
                            check: () => {
                                if (cronRouter.cooldowns.get('dexscreener') > now) return Promise.resolve('cooldown');
                                if (cronRouter.cb.isOpen('dexscreener')) return Promise.resolve('cb_open');
                                return fetchWithRetry('https://api.dexscreener.com/latest/dex/tokens/So11111111111111111111111111111111111111112', {}, 5000, 1)
                                    .then(r => r.ok ? 'ok' : `http_${r.status}`);
                            },
                        },
                        {
                            name: 'birdeye',
                            check: async () => {
                                if (!env.BIRDEYE_API_KEY) return Promise.resolve('no_key');
                                if (cronRouter.cooldowns.get('birdeye') > now) return Promise.resolve('cooldown');
                                if (await cronRouter.cb.isOpen('birdeye')) return Promise.resolve('cb_open');
                                const r = await fetchWithRetry('https://public-api.birdeye.so/defi/price?address=So11111111111111111111111111111111111111112', {
                                    headers: { 'X-API-KEY': env.BIRDEYE_API_KEY, 'x-chain': 'solana' },
                                }, 5000, 1);
                                if (r.ok) { await cronRouter.cb.recordBirdeyeCalls(1, ctx); }
                                return r.ok ? 'ok' : `http_${r.status}`;
                            },
                        },
                        {
                            name: 'shyft',
                            check: async () => {
                                if (!env.SHYFT_API_KEY) return Promise.resolve('no_key');
                                if (cronRouter.cooldowns.get('shyft') > now) return Promise.resolve('cooldown');
                                if (await cronRouter.cb.isOpen('shyft')) return Promise.resolve('cb_open');
                                const r = await fetchWithRetry(`https://rpc.shyft.to?api_key=${env.SHYFT_API_KEY}`, {
                                    method: 'POST',
                                    headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ jsonrpc: '2.0', id: 'health', method: 'getBlockHeight', params: [] }),
                                }, 5000, 1);
                                if (r.ok) { await cronRouter.cb.recordShyftCalls(1, ctx); }
                                return r.ok ? 'ok' : `http_${r.status}`;
                            },
                        },
                        {
                            name: 'dexpaprika',
                            check: () => {
                                if (cronRouter.cooldowns.get('dexpaprika') > now) return Promise.resolve('cooldown');
                                if (cronRouter.cb.isOpen('dexpaprika')) return Promise.resolve('cb_open');
                                return fetchWithRetry('https://api.dexpaprika.com/networks/solana/pools?limit=1', {}, 5000, 1)
                                    .then(r => r.ok ? 'ok' : `http_${r.status}`);
                            },
                        },
                    ];

                    await Promise.allSettled(checks.map(async (c) => {
                        try {
                            healthResults[c.name] = await c.check();
                        } catch (e) {
                            healthResults[c.name] = `error: ${e?.message || 'unknown'}`;
                        }
                    }));

                    // Close CB for providers that are now healthy
                    for (const [name, result] of Object.entries(healthResults)) {
                        if (result === 'ok') {
                            cronRouter.cb.close(name, ctx);
                        }
                    }

                    // Only alert on actual failures — cooldowns and CB_OPEN are expected
                    const down = Object.entries(healthResults).filter(([, v]) => v !== 'ok' && v !== 'no_key' && v !== 'cooldown' && v !== 'cb_open');
                    console.log(`[HealthCheck] ${JSON.stringify(healthResults)}`);

                    if (down.length > 0 && env.DISCORD_WEBHOOK_URL) {
                        const downList = down.map(([name, status]) => `**${name}**: ${status}`).join('\n');
                        const cooldownList = Object.entries(healthResults).filter(([, v]) => v === 'cooldown' || v === 'cb_open').map(([n]) => n);
                        const healthyList = Object.entries(healthResults).filter(([, v]) => v === 'ok').map(([n]) => n);
                        await sendDiscordAlert(env.DISCORD_WEBHOOK_URL,
                            `🔴 **Provider Health Check Failed**\n\n${downList}\n\nHealthy: ${healthyList.join(', ') || 'none'}${cooldownList.length ? `\nIn cooldown: ${cooldownList.join(', ')}` : ''}`
                        );
                    }
                } catch (e) {
                    console.error('[HealthCheck] Health check failed:', e?.message);
                }

                // (Self-heal moved to step 3.5 — runs before health check to avoid CPU timeout)
            })()
        );
    },
};


// ---------------------------------------------------------------------------
// Named exports for Phase 31 + 30.5 testability.
// The default export above is the Cloudflare Worker contract; these named
// exports let test files import individual helpers without invoking the worker.
// ---------------------------------------------------------------------------
export {
    // Phase 31
    verifyWhopSignature,
    verifyHelioSignature,
    forwardToPostHog,
    handleWhopWebhook,
    handleHelioWebhook,
    mapWhopEventType,
    mapHelioEventType,
    extractInstanceIdFromHelioDescription,
    timingSafeEqualString,
    // Phase 30.5
    handleHelioCreateLink,
    buildHelioPaylinkUrl,
    checkHelioCreateLinkRate,
    HELIO_TEMPLATES,
    // Phase 37 — Lifetime / Founders Pass
    handleHelioCreateLifetimeLink,
    HELIO_LIFETIME_TEMPLATE,
    // Phase 52 — email consent / double opt-in
    handleEmailConfirm,
    handleLegacyRepermission,
    generateConfirmTokenString,
    issueConfirmToken,
    // Phase 52 — session report (52-03)
    reportSubject,
    renderForensicReportHtml,
    renderForensicReportText,
    deliverReport,
    deliverViaEmail,
    sweepSessionReports,
    classifyReportRecord,
    reportDedupKey,
    // Phase 52 — Telegram (52-04)
    handleTelegramWebhook,
    deliverViaTelegram,
};
