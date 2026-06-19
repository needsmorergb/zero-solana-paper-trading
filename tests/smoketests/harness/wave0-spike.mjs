/**
 * tests/smoketests/harness/wave0-spike.mjs
 *
 * Wave 0 manual spike: probes a single DEX surface to determine its wallet
 * provider and capture bridge log markers, so the developer can fill in the
 * `walletProvider: 'unknown'` slots in platforms.mjs.
 *
 * Per RESEARCH.md Open Question #3 — Photon, Trojan, GMGN wallet patterns
 * are not documented in the project conventions. This script is the path to resolve them
 * before flow 02 attempts to run against those surfaces.
 *
 * Usage (manual, headed, NOT part of `npm run smoketest`):
 *   node tests/smoketests/harness/wave0-spike.mjs <platform>
 *
 * Where <platform> is one of: axiom, padre, photon, trojan, gmgn.
 *
 * Output:
 *   - Lists wallet-related window globals (window.solana, phantom, etc.)
 *   - Reports presence of a Privy iframe
 *   - Captures [ZERØ] / [ShadowIngestion] console logs for 60 seconds
 *   - Suggests a walletProvider value for platforms.mjs
 *
 * The developer reads this output and manually edits platforms.mjs
 * walletProvider slot from 'unknown' to the resolved value.
 *
 * License flow: this spike does NOT activate a Whop Elite license. It probes
 * provider info only; license-aware flows live in 04-paywall-paper-trade.mjs.
 */

import { PLATFORMS, PLATFORM_KEYS } from './platforms.mjs';
import { launchExtensionContext } from './browser.mjs';

function printUsage() {
    console.log('Usage: node tests/smoketests/harness/wave0-spike.mjs <platform>');
    console.log('  <platform>: one of ' + PLATFORM_KEYS.join(', '));
    console.log('');
    console.log('Headed-only manual spike. Prints wallet-provider probe + log capture.');
    console.log('Use to resolve `walletProvider: "unknown"` slots in platforms.mjs.');
}

async function main() {
    const args = process.argv.slice(2);
    if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
        printUsage();
        process.exit(1);
    }

    const key = args[0];
    if (!PLATFORM_KEYS.includes(key)) {
        console.error(`[smoketest:spike] unknown platform: ${key}`);
        printUsage();
        process.exit(1);
    }

    const platform = PLATFORMS[key];
    console.log(`[smoketest:spike] Probing ${platform.key} at ${platform.url}`);
    console.log(`[smoketest:spike] Current walletProvider in platforms.mjs: ${platform.walletProvider}`);

    const context = await launchExtensionContext({ headless: false });
    const page = await context.newPage();

    /** @type {string[]} */
    const capturedLogs = [];
    page.on('console', (msg) => {
        const text = msg.text();
        if (text.includes('[ZERØ]') || text.includes('[ShadowIngestion]') || text.includes('[ZERØ Bridge]')) {
            capturedLogs.push(text);
        }
    });

    try {
        await page.goto(platform.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    } catch (err) {
        console.error(`[smoketest:spike] navigation failed: ${err.message}`);
    }

    // Probe wallet-related window globals.
    console.log('[smoketest:spike] Probe wallet objects:');
    let walletGlobals = [];
    try {
        walletGlobals = await page.evaluate(() => {
            return Object.keys(window).filter((k) =>
                /wallet|solana|phantom|privy|trust|backpack/i.test(k)
            );
        });
    } catch (err) {
        console.error(`[smoketest:spike] evaluate(wallet globals) failed: ${err.message}`);
    }
    console.log('  wallet-related window globals:', walletGlobals);

    // Probe for embedded Privy iframe.
    let privyIframePresent = false;
    try {
        privyIframePresent = await page.evaluate(() => {
            // Use querySelectorAll to count any matching frames (Privy ships
            // both 'iframe[src*="privy"]' and dialog-style overlays).
            const all = document.querySelectorAll('iframe[src*="privy"], iframe[id*="privy"]');
            return all.length > 0;
        });
    } catch (err) {
        console.error(`[smoketest:spike] evaluate(privy iframe) failed: ${err.message}`);
    }
    console.log(`  privy iframe present: ${privyIframePresent}`);

    // Probe for any other extension-injected wallet selectors.
    let connectButtonCount = 0;
    try {
        connectButtonCount = await page.evaluate(() => {
            const sels = document.querySelectorAll(
                '[data-action="connect-wallet"], button:not([disabled])'
            );
            return sels.length;
        });
    } catch (err) {
        console.error(`[smoketest:spike] evaluate(connect buttons) failed: ${err.message}`);
    }
    console.log(`  approximate connect/button count on page: ${connectButtonCount}`);

    // License revalidation note: the bridge will auto-fire License.revalidate()
    // at boot if needed (the project conventions "License Revalidation at Boot"). We do not
    // call License directly from the spike — we just observe whatever the
    // extension emits during the 60-second capture window.
    console.log('[smoketest:spike] License/revalidation traffic (if any) will appear in log capture below.');

    // Capture console output for 60 seconds.
    const CAPTURE_MS = 60000;
    console.log(`[smoketest:spike] Capturing [ZERØ] / [ShadowIngestion] logs for ${CAPTURE_MS / 1000}s...`);
    await new Promise((r) => setTimeout(r, CAPTURE_MS));

    console.log('[smoketest:spike] Captured log lines:');
    if (capturedLogs.length === 0) {
        console.log('  (none — extension did not log; check it is loaded)');
    } else {
        for (const line of capturedLogs) {
            console.log('  ' + line);
        }
    }

    // Suggest a walletProvider value.
    let suggestion = 'other (manual review needed)';
    if (privyIframePresent) {
        suggestion = 'privy-iframe';
    } else if (walletGlobals.some((g) => /phantom|solana/i.test(g))) {
        suggestion = 'phantom';
    }
    console.log('');
    console.log(`[smoketest:spike] SUMMARY for ${platform.key}:`);
    console.log(`  Suggested walletProvider: ${suggestion}`);
    console.log(`  Update tests/smoketests/harness/platforms.mjs ${platform.key}.walletProvider accordingly.`);

    await context.close();
    process.exit(0);
}

main().catch((err) => {
    console.error('[smoketest:spike] fatal:', err);
    process.exit(1);
});
