/**
 * tests/smoketests/harness/platforms.mjs
 *
 * Per-platform parameterization for Phase 41 smoketests.
 * Single source of truth for URLs, bundle paths, wallet providers,
 * DOM-trigger selectors, and log markers across all 5 DEX surfaces.
 *
 * --------------------------------------------------------------------------
 * IDENTIFIER NOTE — "padre" vs "terminal"
 * --------------------------------------------------------------------------
 * D-05 (CONTEXT.md) flagged that Padre rebranded to "Terminal" mid-discussion.
 * RESEARCH.md (Phase 41) verified the rename has NOT propagated through the
 * codebase: manifest.json, package.json build scripts, src/platforms/padre/,
 * and bundle filenames all still use `padre` / `trade.padre.gg`.
 *
 * Treat "Terminal" as user-facing branding only. The platform key in this
 * file (and every downstream consumer) remains `padre`. Do NOT rename to
 * `terminal` anywhere in this file or downstream consumers until the
 * codebase rename actually propagates.
 * --------------------------------------------------------------------------
 *
 * Sources:
 * - URLs:           manifest.json:62-203 content_scripts.matches
 * - Bundle names:   manifest.json same range + package.json:10-38 build:* scripts
 * - Wallet provider notes: the project conventions "Embedded Wallet Providers" section
 * - Log markers:    41-PATTERNS.md "Critical log substrings" table
 */

/**
 * @typedef {Object} Platform
 * @property {string} key
 *   One of: 'axiom' | 'padre' | 'photon' | 'trojan' | 'gmgn'.
 * @property {string} url
 *   Base URL ending in '/'.
 * @property {string[]} hostMatches
 *   All manifest host patterns for this platform (Trojan has two).
 * @property {string} contentBundle
 *   Relative path to content bundle (e.g. 'src/content.bundle.axiom.js').
 * @property {string} bridgeBundle
 *   Relative path to bridge bundle (page-context script).
 * @property {('phantom'|'privy-iframe'|'unknown')} walletProvider
 *   Wallet provider tag. 'unknown' → run wave0-spike.mjs to resolve.
 * @property {(string|null)} walletConnectSelector
 *   Optional fallback DOM selector for the connect-wallet click.
 * @property {string} tokenPagePattern
 *   URL pattern with `${mint}` placeholder for navigating to a token page.
 * @property {Object} logMarkers
 *   Per-platform overrides for log strings; consumers fall back to
 *   top-level LOG_MARKERS when an override is absent.
 * @property {Object} bridge
 *   Bridge-specific quirks (URL response field names, snackbar regex, etc.).
 * @property {(string[]|null)} buyButtonSelectors
 *   TOP-LEVEL field. Array of DOM selectors for triggering a BUY in 'auto'
 *   trade mode (consumed by flow 02). `null` = unknown, populated by
 *   Wave 0 spike. Read as `platform.buyButtonSelectors`, NOT
 *   `platform.bridge.buyButtonSelectors`.
 * @property {(string[]|null)} sellButtonSelectors
 *   TOP-LEVEL field. Same as `buyButtonSelectors` but for SELL trigger.
 *   Read as `platform.sellButtonSelectors`.
 */

/**
 * Canonical log substrings smoketests assert against.
 * Sourced from 41-PATTERNS.md "Critical log substrings" table and verified
 * against src/modules/core/shadow-trade-ingestion.js and
 * src/platforms/shared/bridge-utils.js.
 *
 * Match these via `.includes()` — never anchor with `^` (the project conventions
 * "Snackbar Regex Anchors" rule).
 */
export const LOG_MARKERS = Object.freeze({
    BRIDGE_LOADED:       '[ZERØ Bridge]',                              // bridge-utils.js:8 (version-tolerant — match prefix only)
    SHADOW_MODE:         '[ShadowIngestion] Mode: SHADOW',             // shadow-trade-ingestion.js:41
    SHADOW_INIT:         '[ShadowIngestion] Initialized',              // shadow-trade-ingestion.js:80
    SHADOW_BUY:          '[ShadowIngestion] BUY recorded:',            // shadow-trade-ingestion.js:927
    SHADOW_SELL:         '[ShadowIngestion] SELL recorded:',           // shadow-trade-ingestion.js:1058
    WALLET_CAPTURED:     '[ZERØ] Wallet extracted from network:',      // bridge-utils.js:316
    WALLET_PRIVY:        '[ZERØ] WalletCapture: checking Privy',       // bridge-utils.js:409
    PAPER_CLEAR_MARKERS: '[ZERØ] PAPER_CLEAR_MARKERS received',        // bridge-utils.js:1015
    DRAW_MARKER:         '[ZERØ] drawMarker() called for',             // bridge-utils.js:611
    PAYWALL_IMPRESSION:  '[ZERØ] paywall_impression',                  // analytics-integration.js maybeFirePaywallImpression (D-10 second signal)
});

/**
 * Markers that must NOT appear in a passing run (per the project conventions
 * "Bridge Detection Silent Failures"). Used for negative assertions.
 */
export const NEGATIVE_MARKERS = Object.freeze({
    SWAP_SKIP_TXID:  '[ZERØ] swap detection skip: missing valid txid', // bridge-utils.js:185
    SWAP_SKIP_MINTS: '[ZERØ] swap detection skip: txid=',              // bridge-utils.js:199 (substring tolerant)
});

/**
 * Frozen platform parameter table — 5 entries.
 *
 * Platforms with `walletProvider: 'unknown'` and `null` button selectors are
 * SKIP-state until the developer runs `wave0-spike.mjs` to resolve them.
 * Flow 02 must check for these sentinels and SKIP the platform with a clear
 * log line, not fail.
 */
export const PLATFORMS = Object.freeze({
    axiom: Object.freeze({
        key:           'axiom',
        url:           'https://axiom.trade/',
        hostMatches:   Object.freeze(['https://axiom.trade/*']),
        contentBundle: 'src/content.bundle.axiom.js',
        bridgeBundle:  'src/bridge.bundle.axiom.js',
        walletProvider: 'phantom',
        walletConnectSelector: null, // fallback to default '[data-action="connect-wallet"]'
        // TODO[wave0-spike]: confirm token-page URL pattern; axiom commonly uses /meme/<mint>
        tokenPagePattern: 'https://axiom.trade/meme/${mint}',
        logMarkers: Object.freeze({}),
        bridge: Object.freeze({}),
        buyButtonSelectors:  null, // TODO[wave0-spike]: populate concrete buy-trigger selectors
        sellButtonSelectors: null, // TODO[wave0-spike]: populate concrete sell-trigger selectors
    }),

    // NOTE: codebase identifier remains 'padre' — see header banner. Do NOT
    // rename this key to 'terminal' without first propagating the rename
    // through manifest.json, bundle filenames, src/platforms/padre/, etc.
    padre: Object.freeze({
        key:           'padre',
        url:           'https://trade.padre.gg/',
        hostMatches:   Object.freeze(['https://trade.padre.gg/*']),
        contentBundle: 'src/content.bundle.padre.js',
        bridgeBundle:  'src/bridge.bundle.padre.js',
        walletProvider: 'privy-iframe',
        walletConnectSelector: null,
        // TODO[wave0-spike]: confirm exact Padre token-page URL pattern
        tokenPagePattern: 'https://trade.padre.gg/?token=${mint}',
        logMarkers: Object.freeze({}),
        bridge: Object.freeze({
            // Padre uses Privy iframe; wallet capture proof falls back to
            // LOG_MARKERS.WALLET_PRIVY when standard window.solana is absent.
            walletCaptureViaPrivy: true,
        }),
        buyButtonSelectors:  null, // TODO[wave0-spike]: Padre Privy iframe selectors
        sellButtonSelectors: null,
    }),

    photon: Object.freeze({
        key:           'photon',
        url:           'https://photon-sol.tinyastro.io/',
        hostMatches:   Object.freeze(['https://photon-sol.tinyastro.io/*']),
        contentBundle: 'src/content.bundle.photon.js',
        bridgeBundle:  'src/bridge.bundle.photon.js',
        // Wave 0 spike: tests/smoketests/harness/wave0-spike.mjs
        walletProvider: 'unknown',
        walletConnectSelector: null,
        // TODO[wave0-spike]: photon commonly uses /en/lp/<mint>; confirm
        tokenPagePattern: 'https://photon-sol.tinyastro.io/en/lp/${mint}',
        logMarkers: Object.freeze({}),
        bridge: Object.freeze({}),
        buyButtonSelectors:  null, // TODO[wave0-spike]
        sellButtonSelectors: null, // TODO[wave0-spike]
    }),

    trojan: Object.freeze({
        key:           'trojan',
        url:           'https://trojan.com/',
        hostMatches:   Object.freeze(['https://trojan.com/*', 'https://trojanonsolana.com/*']),
        contentBundle: 'src/content.bundle.trojan.js',
        bridgeBundle:  'src/bridge.bundle.trojan.js',
        // Wave 0 spike: tests/smoketests/harness/wave0-spike.mjs
        walletProvider: 'unknown',
        walletConnectSelector: null,
        // TODO[wave0-spike]: confirm Trojan token-page URL pattern
        tokenPagePattern: 'https://trojan.com/token/${mint}',
        logMarkers: Object.freeze({}),
        bridge: Object.freeze({}),
        buyButtonSelectors:  null, // TODO[wave0-spike]
        sellButtonSelectors: null, // TODO[wave0-spike]
    }),

    gmgn: Object.freeze({
        key:           'gmgn',
        url:           'https://gmgn.ai/',
        hostMatches:   Object.freeze(['https://gmgn.ai/*']),
        contentBundle: 'src/content.bundle.gmgn.js',
        bridgeBundle:  'src/bridge.bundle.gmgn.js',
        // Wave 0 spike: tests/smoketests/harness/wave0-spike.mjs
        walletProvider: 'unknown',
        walletConnectSelector: null,
        // TODO[wave0-spike]: confirm GMGN token-page URL pattern
        tokenPagePattern: 'https://gmgn.ai/sol/token/${mint}',
        logMarkers: Object.freeze({}),
        bridge: Object.freeze({}),
        buyButtonSelectors:  null, // TODO[wave0-spike]
        sellButtonSelectors: null, // TODO[wave0-spike]
    }),
});

/**
 * Frozen list of platform keys for iteration in flow files.
 * Wave 2 flow plans iterate this rather than copy-pasting URLs.
 */
export const PLATFORM_KEYS = Object.freeze(['axiom', 'padre', 'photon', 'trojan', 'gmgn']);

/**
 * Look up a platform by key. Throws on miss with a smoketest-prefixed error
 * for grep-ability in CI logs.
 *
 * @param {string} key
 * @returns {Platform}
 */
export function getPlatform(key) {
    const p = PLATFORMS[key];
    if (!p) {
        throw new Error(`[smoketest:platforms] unknown platform: ${key}`);
    }
    return p;
}
