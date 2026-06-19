/**
 * Shared DEX host list + display labels.
 *
 * Used by:
 *   - src/welcome/launcher.js (welcome page launcher tiles via DEX_DISPLAY)
 *   - src/popup/popup.js (popup walkthrough off-DEX fallback)
 *
 * DEX_HOSTS is the wider hostname list used for "is the user currently on
 * a supported DEX?" detection. The extension's content scripts inject on
 * ALL of these hosts (manifest.json) and Shadow Mode trade detection
 * works on all of them — they remain supported platforms.
 *
 * DEX_DISPLAY is the narrower launcher-tile list (5 entries). 2026-05-03
 * reframe trimmed the welcome-page-visible DEXs to Trojan + Padre +
 * Axiom + Photon + GMGN per operator direction. Birdeye, DexScreener,
 * BullX still receive the in-DEX overlay (DEX_HOSTS preserves them) but
 * are no longer surfaced on the welcome launcher.
 *
 * Referral URLs (verified by operator 2026-05-03):
 *   - Trojan: @takeprofit
 *   - Padre:  rk/take
 *   - Axiom:  @takep
 *   - Photon, GMGN: bare hosts (no referral)
 */

export const DEX_HOSTS = [
    "axiom.trade",
    "trade.padre.gg",
    "trojan.com",
    "trojanonsolana.com",
    "dexscreener.com",
    "photon-sol.tinyastro.io",
    "bullx.io",
    "neo.bullx.io",
    "gmgn.ai",
    "birdeye.so",
];

export const DEX_DISPLAY = [
    { label: "Trojan", url: "https://trojan.com/@takeprofit" },
    { label: "Padre",  url: "https://trade.padre.gg/rk/take" },
    { label: "Axiom",  url: "https://axiom.trade/@takep" },
    { label: "Photon", url: "https://photon-sol.tinyastro.io" },
    { label: "GMGN",   url: "https://gmgn.ai" },
];
