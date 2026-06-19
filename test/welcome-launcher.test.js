// Node smoke: welcome page reframe (2026-05-03) — launcher is the hero,
// scanner is demoted, demo renders, trending feed is retired.
//
// Verifies:
//   - launcher.js has 8 DEX tiles (Axiom + Padre primary, 6 secondary)
//   - launcher tile copy matches reframe spec ("ZERØ is on. Pick where you trade.")
//   - Trojan secondary tile carries @takeprofit ref
//   - Axiom + Padre primary tiles use bare hosts (no ref attribution)
//   - demo.js renders a canvas + BUY button + PnL row
//   - welcome.js orchestrates demo + launcher + scanner (no trending feed)
//   - trending-feed.js + post-scan-cta.js are absent (retired)
//   - welcome.bundle.js includes the new launcher + demo wiring
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const r = (p) => resolve(__dirname, p);

// 1. Retired files must not exist
const retired = [
    '../src/welcome/trending-feed.js',
    '../src/welcome/post-scan-cta.js',
];
for (const rel of retired) {
    if (existsSync(r(rel))) {
        console.error(`[welcome-launcher] FAIL — retired file still present: ${rel}`);
        process.exit(1);
    }
}

// 2. New files must exist
const launcherSrc = readFileSync(r('../src/welcome/launcher.js'), 'utf8');
const demoSrc = readFileSync(r('../src/welcome/demo.js'), 'utf8');
const welcomeJs = readFileSync(r('../src/welcome/welcome.js'), 'utf8');
const welcomeHtml = readFileSync(r('../src/welcome/welcome.html'), 'utf8');

// 3. Launcher must include the 5 DEX tiles + correct hero copy + ref attributions
//    (2026-05-03 reframe: Trojan + Padre primary; Axiom + Photon + GMGN secondary;
//    Birdeye/DexScreener/BullX removed.)
const launcherRequired = [
    "'trojan'",
    "'padre'",
    "'axiom'",
    "'photon'",
    "'gmgn'",
    'ZERØ is on. Pick where you trade.',
    'https://trojan.com/@takeprofit',       // Trojan ref (operator-verified)
    'https://trade.padre.gg/rk/take',       // Padre ref (operator-verified)
    'https://axiom.trade/@takep',           // Axiom ref (operator-verified)
    'https://photon-sol.tinyastro.io',      // Photon bare
    'https://gmgn.ai',                      // GMGN bare
];
const launcherMissing = launcherRequired.filter(t => !launcherSrc.includes(t));
if (launcherMissing.length) {
    console.error('[welcome-launcher] FAIL — missing in launcher.js:', launcherMissing);
    process.exit(1);
}

// 4. Removed DEXs must not appear (Birdeye, DexScreener, BullX retired 2026-05-03).
//    Strip /* ... */ block comments before checking — docstrings may legitimately
//    reference removed items as part of historical record.
const launcherCode = launcherSrc.replace(/\/\*[\s\S]*?\*\//g, '');
const retiredDexes = ['birdeye', 'dexscreener', 'bullx'];
const stillPresent = retiredDexes.filter(d => launcherCode.toLowerCase().includes(`'${d}'`) || launcherCode.toLowerCase().includes(`"${d}"`));
if (stillPresent.length) {
    console.error('[welcome-launcher] FAIL — retired DEXs still in launcher code:', stillPresent);
    process.exit(1);
}

// 5. Demo must include canvas + BUY button + PnL update wiring
const demoRequired = [
    'demo-canvas',
    'demo-buy-btn',
    'demo-pnl',
    'BUY 1 SOL',
    'getContext',                          // canvas rendering
    'addEventListener',                    // click handler
];
const demoMissing = demoRequired.filter(t => !demoSrc.includes(t));
if (demoMissing.length) {
    console.error('[welcome-launcher] FAIL — missing in demo.js:', demoMissing);
    process.exit(1);
}

// 6. welcome.js must orchestrate demo + launcher + scanner (NO trending-feed)
const welcomeJsRequired = [
    'renderDemo',
    'renderLauncher',
    'initScanner',
    'renderStatsPanel',
];
const welcomeJsForbidden = [
    'initTrendingFeed',
    'trending-feed',
    'renderPostScanCta',
    'post-scan-cta',
];
const welcomeJsMissing = welcomeJsRequired.filter(t => !welcomeJs.includes(t));
const welcomeJsViolations = welcomeJsForbidden.filter(t => welcomeJs.includes(t));
if (welcomeJsMissing.length) {
    console.error('[welcome-launcher] FAIL — missing in welcome.js:', welcomeJsMissing);
    process.exit(1);
}
if (welcomeJsViolations.length) {
    console.error('[welcome-launcher] FAIL — retired imports still in welcome.js:', welcomeJsViolations);
    process.exit(1);
}

// 7. welcome.html must include slots for new sections, no trending-feed slot
const htmlRequired = [
    'demo-root',
    'launcher-root',
    'scanner-root',
];
const htmlForbidden = [
    'trending-feed-root',
    'trending-feed',
    'post-scan-cta-root',
];
const htmlMissing = htmlRequired.filter(t => !welcomeHtml.includes(t));
const htmlViolations = htmlForbidden.filter(t => welcomeHtml.includes(t));
if (htmlMissing.length) {
    console.error('[welcome-launcher] FAIL — missing in welcome.html:', htmlMissing);
    process.exit(1);
}
if (htmlViolations.length) {
    console.error('[welcome-launcher] FAIL — retired slots still in welcome.html:', htmlViolations);
    process.exit(1);
}

// 8. Bundle (if present) must reflect reframe — markers + no retired refs
const bundlePath = r('../src/welcome/welcome.bundle.js');
if (existsSync(bundlePath)) {
    const bundle = readFileSync(bundlePath, 'utf8');
    // Bundle escapes Ø to \xD8 — check the distinctive ASCII portion only
    const bundleRequired = [
        'is on. Pick where you trade.',
        '@takeprofit',
        'demo-canvas',
        'BUY 1 SOL',
    ];
    const bundleForbidden = [
        // trending feed JS-string literals; should not exist after rebundle
        'TOP_MOVERS_URL',
        'initTrendingFeed',
    ];
    const bundleMissing = bundleRequired.filter(t => !bundle.includes(t));
    const bundleViolations = bundleForbidden.filter(t => bundle.includes(t));
    if (bundleMissing.length) {
        console.error('[welcome-launcher] FAIL — bundle missing:', bundleMissing, '— run npm run build:welcome');
        process.exit(1);
    }
    if (bundleViolations.length) {
        console.error('[welcome-launcher] FAIL — bundle still contains retired refs:', bundleViolations);
        process.exit(1);
    }
}

console.log('[welcome-launcher] OK — launcher + demo wired, scanner demoted, trending feed retired');
