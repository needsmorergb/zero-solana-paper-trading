// Node smoke: ENTRY-09 — zero-ready toast helper + per-platform wiring.
// Phase 36-04. No runtime; pure source-string + path assertions.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ──── 1. Module exists with required exports + storage key ────
const file = path.resolve(__dirname, '../src/modules/ui/zero-ready-toast.js');
if (!fs.existsSync(file)) {
    console.error('[zero-ready-toast] Module missing at src/modules/ui/zero-ready-toast.js');
    process.exit(1);
}
const src = fs.readFileSync(file, 'utf8');
const required = [
    'export async function maybeShowZeroReadyToast',
    'chrome.storage.session',
    'ZERØ ready',
    'click any token to begin',
    'zeroReadyShownDexes',
    'window.location.hostname',
    'paper-shadow-container',
    'MutationObserver',           // mount-timing fix per planner Warning 5
    '_waitForShadowRootAndShow',  // helper proves render-gating
    'data-testid',                // test hook for Playwright
];
const missing = required.filter(s => !src.includes(s));
if (missing.length) {
    console.error('[zero-ready-toast] Missing in module:', missing);
    process.exit(1);
}

// ──── 2. All 8 platforms wire it in (import + call) ────
const platforms = ['axiom', 'padre', 'trojan', 'dexscreener', 'photon', 'bullx', 'gmgn', 'birdeye'];
for (const p of platforms) {
    const bootFile = path.resolve(__dirname, `../src/platforms/${p}/boot.${p}.js`);
    if (!fs.existsSync(bootFile)) {
        console.error(`[zero-ready-toast] Missing boot file for ${p}`);
        process.exit(1);
    }
    const boot = fs.readFileSync(bootFile, 'utf8');
    if (!boot.match(/from\s+['"][^'"]*zero-ready-toast/)) {
        console.error(`[zero-ready-toast] Platform ${p} boot file missing import`);
        process.exit(1);
    }
    if (!boot.includes('maybeShowZeroReadyToast()')) {
        console.error(`[zero-ready-toast] Platform ${p} boot file missing fire-and-forget call`);
        process.exit(1);
    }
}

// ──── 3. All 8 bundles include the toast helper after build (if bundles exist) ────
for (const p of platforms) {
    const bundleFile = path.resolve(__dirname, `../src/content.bundle.${p}.js`);
    if (fs.existsSync(bundleFile)) {
        const bundle = fs.readFileSync(bundleFile, 'utf8');
        if (!bundle.includes('zeroReadyShownDexes')) {
            console.error(`[zero-ready-toast] Bundle for ${p} missing toast — run npm run build`);
            process.exit(1);
        }
    }
}

console.log('[zero-ready-toast] OK');
