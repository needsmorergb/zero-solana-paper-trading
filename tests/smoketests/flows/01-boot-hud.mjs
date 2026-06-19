// Phase 41 smoketest flow — Boot + HUD render (5 platforms).
//
// Iterates PLATFORM_KEYS; for each platform:
//   Signal 1: console log markers BRIDGE_LOADED + SHADOW_INIT
//   Signal 2: DOM presence — pnl-hud root attached
//   Signal 3: screenshot diff against baseline
// Negative assertion: NEGATIVE_MARKERS.SWAP_SKIP_TXID must not fire during boot.
//
// One platform failure does NOT block others — per-platform try/catch
// accumulates failures (PATTERNS.md "accumulator" idiom).
//
// Runnable standalone: `node tests/smoketests/flows/01-boot-hud.mjs`
// Or via runner.mjs (when wired in Plan 06).

import {
    launchExtensionContext,
    attachLogCapture,
    diffScreenshot,
} from '../harness/index.mjs';
import { PLATFORMS, PLATFORM_KEYS, LOG_MARKERS, NEGATIVE_MARKERS, getPlatform } from '../harness/platforms.mjs';

const FLOW_TAG = '[smoketest:flow:01]';

// HUD selector strategy: try data-testid first (verified present in
// src/modules/ui/pnl-hud.js:55 root.setAttribute("data-testid", "pnl-hud")),
// then fall back to id form if absent.
const HUD_SELECTORS = ['[data-testid="pnl-hud"]', '#zero-pnl-hud'];

async function runOnePlatform({ platformKey, headless, updateBaselines, logger }) {
    const platform = getPlatform(platformKey);
    const log = (msg) => (logger || console.log)(`${FLOW_TAG} [${platformKey}] ${msg}`);

    let context = null;
    try {
        log(`launching context (headless=${headless})`);
        context = await launchExtensionContext({ headless });
        const page = await context.newPage();
        const logs = attachLogCapture(page);

        log(`goto ${platform.url}`);
        await page.goto(platform.url, { waitUntil: 'domcontentloaded', timeout: 45000 });

        // Signal 1 — log marker (boot proof)
        log(`waiting for log marker: ${LOG_MARKERS.BRIDGE_LOADED}`);
        await logs.waitFor(LOG_MARKERS.BRIDGE_LOADED, 30000);
        log(`waiting for log marker: ${LOG_MARKERS.SHADOW_INIT}`);
        await logs.waitFor(LOG_MARKERS.SHADOW_INIT, 30000);

        // Signal 2 — DOM presence (with selector fallback)
        let matchedSelector = null;
        for (const sel of HUD_SELECTORS) {
            try {
                await page.locator(sel).first().waitFor({ state: 'attached', timeout: 15000 });
                matchedSelector = sel;
                break;
            } catch (_err) {
                // try next
            }
        }
        if (!matchedSelector) {
            throw new Error(`HUD root not found via any selector: ${HUD_SELECTORS.join(' | ')}`);
        }
        log(`HUD root matched via selector: ${matchedSelector}`);

        // Signal 3 — screenshot diff
        const buf = await page.screenshot({ fullPage: false });
        const diff = diffScreenshot(buf, `${platformKey}-boot.png`, {
            threshold: 0.05,
            updateBaseline: updateBaselines,
        });
        if (!diff.passed) {
            throw new Error(`screenshot diff exceeded threshold for ${platformKey}-boot.png (ratio=${diff.ratio})`);
        }

        // Negative assertion — silent-failure regression guard (the project conventions
        // "Bridge Detection Silent Failures").
        logs.assertNotSeen(NEGATIVE_MARKERS.SWAP_SKIP_TXID);

        // Elite Preview badge assertion — fresh install (clean .profile) must
        // render the "ELITE PREVIEW — X trades left" badge. This catches the
        // v3.3.1 regression class where Store.isElite() gated preview chrome
        // and suppressed the very indicator that tells users they're in a
        // time-limited preview. See the project conventions "Store.isElite() includes Elite
        // Preview users". Only asserted on axiom (badge logic isn't
        // platform-specific; one assertion is enough).
        if (platformKey === 'axiom') {
            log('asserting Elite Preview badge present (v3.3.1 regression guard)');
            // Pierce shadow DOM via Playwright's deep selector. Wait up to
            // 10s for badge — banner renders after first chart load.
            const badgeText = await page.evaluate(() => {
                // OverlayManager mounts a custom <paper-trader-host> element
                // (with an attached shadow root) inside a fixed-position
                // wrapper. There can be more than one in the DOM (popover +
                // dialog fallback), so scan all hosts and return the first
                // badge text we find.
                const hosts = document.querySelectorAll('paper-trader-host');
                for (const host of hosts) {
                    const root = host.shadowRoot;
                    if (!root) continue;
                    const el = root.querySelector('[data-badge="elite-preview"]');
                    if (el) return el.textContent.trim();
                }
                return null;
            });
            if (!badgeText || !/ELITE PREVIEW/i.test(badgeText)) {
                throw new Error(
                    `Elite Preview badge missing or wrong text on fresh install — got: ${JSON.stringify(badgeText)}. ` +
                    `Likely a Store.isElite() vs isPaidElite() regression in banner.js or elite-preview-callout.js.`
                );
            }
            log(`Elite Preview badge present: ${badgeText}`);
        }

        log('PASS: boot + HUD');
        return { platform: platformKey, passed: true };
    } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        log(`FAIL: ${msg}`);
        return { platform: platformKey, passed: false, error: msg };
    } finally {
        if (context) {
            try {
                await context.close();
            } catch (_e) {
                // ignore close errors
            }
        }
    }
}

/**
 * Run the boot+HUD flow across all platforms (or a single platform via opts.platform).
 *
 * Compatible signatures:
 *   run()                                 -> all platforms, defaults
 *   run({headless, updateBaselines})     -> all platforms with opts
 *   run({platform: 'axiom', ...})         -> single-platform run (runner.mjs style)
 *
 * @param {{platform?: string, headless?: boolean, updateBaselines?: boolean, logger?: Function}} opts
 * @returns {Promise<{passed: boolean, failures: string[], details: Array}>}
 */
export async function run(opts = {}) {
    const { platform, headless = false, updateBaselines = false, logger } = opts;
    const keys = platform ? [platform] : PLATFORM_KEYS.slice();
    const details = [];
    const failures = [];

    for (const key of keys) {
        if (!PLATFORMS[key]) {
            const msg = `unknown platform key: ${key}`;
            (logger || console.error)(`${FLOW_TAG} ${msg}`);
            failures.push(msg);
            details.push({ platform: key, passed: false, error: msg });
            continue;
        }
        const result = await runOnePlatform({ platformKey: key, headless, updateBaselines, logger });
        details.push(result);
        if (!result.passed) failures.push(`${key}: ${result.error}`);
    }

    const passed = failures.length === 0;
    (logger || console.log)(
        `${FLOW_TAG} summary: ${details.filter((d) => d.passed).length}/${details.length} platforms passed`,
    );
    return { passed, failures, details };
}

// CLI entry point: `node tests/smoketests/flows/01-boot-hud.mjs [--headless] [--update-baselines]`
const isDirectCli = (() => {
    try {
        const argv1 = process.argv[1] ? process.argv[1].replace(/\\/g, '/') : '';
        return argv1.endsWith('01-boot-hud.mjs');
    } catch (_e) {
        return false;
    }
})();
if (isDirectCli) {
    const argv = process.argv.slice(2);
    const headless = argv.includes('--headless') || process.env.ZERO_SMOKETEST_HEADLESS === '1';
    const updateBaselines = argv.includes('--update-baselines');
    run({ headless, updateBaselines })
        .then((res) => {
            process.exit(res.passed ? 0 : 1);
        })
        .catch((err) => {
            console.error(`${FLOW_TAG} runner crashed:`, err && err.stack ? err.stack : err);
            process.exit(2);
        });
}
