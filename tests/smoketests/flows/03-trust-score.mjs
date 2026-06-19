// Phase 41 smoketest flow — Trust Score lookup (5 platforms).
//
// Per platform:
//   Signal 1: console log markers BRIDGE_LOADED + SHADOW_INIT (+ trust pipeline)
//   Signal 2: DOM presence — trust score number parses 0-130 (UI denominator
//             is /100 per market-context-renderer.js, but the project conventions mentions
//             cap-at-70 / max-130 — we accept [0, 130]); DEV-tab fields render
//   Signal 3: screenshot diff against baseline
// Negative assertion: '[NarrativeTrust] Fetch failed:' must not fire.
//
// Skips (does NOT fail) platforms whose tokenPagePattern is still TODO.
// If TEST_TOKEN_MINT_A is not set in .env.smoketest, returns passed:false
// across the board with a clear message — flow cannot run without a mint.

import {
    launchExtensionContext,
    attachLogCapture,
    diffScreenshot,
    requireFixture,
    FIXTURES,
} from '../harness/index.mjs';
import { PLATFORMS, PLATFORM_KEYS, LOG_MARKERS, getPlatform } from '../harness/platforms.mjs';

const FLOW_TAG = '[smoketest:flow:03]';

// Plan-time grep-verified negative marker (narrative-trust.js:182).
const TRUST_FETCH_FAILED = '[NarrativeTrust] Fetch failed:';

// DEV-tab field labels per the project conventions "DEV Tab Signals" + verified against
// src/modules/ui/market-context-renderer.js (267-277).
const DEV_FIELD_LABELS = [
    'Mint Auth',
    'Freeze Auth',
    'Metadata',
    'Deployer',
    'Dev Holdings',
    'Dev SOL',
    'Wallet Age',
    'Dev Tokens',
    'Recent (7d)',
    'Mint Age',
];

// Trust score selector strategy. UI primary form is `.sh-trust-score .score-val`
// (market-context-renderer.js:30,56). Fall back to broader patterns.
const TRUST_SCORE_SELECTORS = [
    '[data-testid="trust-score-number"]',
    '.sh-trust-score .score-val',
    '[class*="trust-score"] .score-val',
];

// Tab activator selectors for the "Dev" tab (tab id = 'developerHistory' per
// market-context-renderer.js:75). We try a few forms in case the rendered
// markup uses [data-tab="developerHistory"] or label-based clicks.
const DEV_TAB_SELECTORS = [
    '[data-tab="developerHistory"]',
    '[data-tab="dev"]',
    '[role="tab"]:has-text("Dev")',
];

function isSkipPlatform(platform) {
    // Wave-1 plan 02 left some tokenPagePatterns as TODO with literal '${mint}'
    // — those that are wired need the placeholder present. A pattern is
    // considered unusable only when it is empty / missing. (All 5 currently
    // include '${mint}', but photon/trojan/gmgn carry walletProvider 'unknown'
    // — token-page loading still works, only wallet/trade flow is gated, so
    // we let them attempt and report SKIP-with-best-effort on failure.)
    return !platform.tokenPagePattern || !platform.tokenPagePattern.includes('${mint}');
}

async function tryReadTrustScore(page) {
    for (const sel of TRUST_SCORE_SELECTORS) {
        try {
            const loc = page.locator(sel).first();
            await loc.waitFor({ state: 'attached', timeout: 5000 });
            const text = (await loc.textContent()) || '';
            // Strip non-numeric suffixes; accept things like "  72  " or "72/100".
            const m = text.match(/(\d{1,3})/);
            if (m) {
                const n = parseInt(m[1], 10);
                if (Number.isFinite(n) && n >= 0 && n <= 130) {
                    return { value: n, selector: sel, raw: text.trim() };
                }
            }
        } catch (_e) {
            // try next
        }
    }
    // Fallback: locate any element matching /\d{1,3}\/\d{1,3}/ pattern.
    try {
        const cand = page.locator('text=/\\b\\d{1,3}\\s*\\/\\s*\\d{2,3}\\b/').first();
        await cand.waitFor({ state: 'attached', timeout: 5000 });
        const text = (await cand.textContent()) || '';
        const m = text.match(/(\d{1,3})\s*\/\s*(\d{2,3})/);
        if (m) {
            const n = parseInt(m[1], 10);
            if (Number.isFinite(n) && n >= 0 && n <= 130) {
                return { value: n, selector: 'regex-fallback', raw: text.trim() };
            }
        }
    } catch (_e) {
        // ignore
    }
    return null;
}

async function tryActivateDevTab(page, log) {
    for (const sel of DEV_TAB_SELECTORS) {
        try {
            const loc = page.locator(sel).first();
            if ((await loc.count()) > 0) {
                await loc.click({ timeout: 2500 });
                log(`activated DEV tab via ${sel}`);
                return true;
            }
        } catch (_e) {
            // try next
        }
    }
    log('DEV tab activation skipped (no tab element found — may be inline-rendered)');
    return false;
}

async function countDevFields(page) {
    const present = [];
    for (const label of DEV_FIELD_LABELS) {
        try {
            const n = await page.locator(`text=/${label.replace(/[()]/g, '\\$&')}/i`).count();
            if (n > 0) present.push(label);
        } catch (_e) {
            // ignore individual field lookup failures
        }
    }
    return present;
}

async function checkAuthorityValue(page, label) {
    // Find the label, then look in nearby elements for "Revoked" or "Active".
    try {
        const labelLoc = page.locator(`text=/${label}/i`).first();
        if ((await labelLoc.count()) === 0) return null;
        // The renderer places value in a sibling div within the same field row.
        // Searching parent ancestor's text covers the row content reliably.
        const rowText =
            (await labelLoc.locator('xpath=ancestor::*[self::div or self::li or self::tr][1]').textContent()) || '';
        if (/Revoked/i.test(rowText)) return 'Revoked';
        if (/Active/i.test(rowText)) return 'Active';
        return null;
    } catch (_e) {
        return null;
    }
}

async function runOnePlatform({ platformKey, mint, headless, updateBaselines, logger }) {
    const platform = getPlatform(platformKey);
    const log = (msg) => (logger || console.log)(`${FLOW_TAG} [${platformKey}] ${msg}`);

    if (isSkipPlatform(platform)) {
        log(`SKIP: ${platformKey} tokenPagePattern not resolved (run wave0-spike)`);
        return { platform: platformKey, passed: true, skipped: true, reason: 'tokenPagePattern TODO' };
    }

    let context = null;
    try {
        context = await launchExtensionContext({ headless });
        const page = await context.newPage();
        const logs = attachLogCapture(page);

        const url = platform.tokenPagePattern.replace('${mint}', mint);
        log(`goto ${url}`);
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });

        // Signal 1 — bridge + shadow init
        await logs.waitFor(LOG_MARKERS.BRIDGE_LOADED, 30000);
        await logs.waitFor(LOG_MARKERS.SHADOW_INIT, 30000);
        log('bridge + shadow init log markers seen');

        // Best-effort trust-pipeline log marker. Match any [ZERØ] log containing
        // 'trust', 'narrative', or 'enrich'. Don't fail if absent — Signal 2
        // (DOM) covers pipeline-completed.
        const pipelineSubstrings = ['trust', 'narrative', 'enrich'];
        let pipelineSeen = false;
        const pipelineDeadline = Date.now() + 30000;
        while (Date.now() < pipelineDeadline && !pipelineSeen) {
            for (const entry of logs.buffer) {
                const t = String(entry.text || '').toLowerCase();
                if (pipelineSubstrings.some((s) => t.includes(s))) {
                    pipelineSeen = true;
                    break;
                }
            }
            if (!pipelineSeen) {
                await new Promise((r) => setTimeout(r, 500));
            }
        }
        log(`trust pipeline log markers ${pipelineSeen ? 'observed' : 'not observed (DOM fallback)'}`);

        // Activate DEV tab (best-effort).
        await tryActivateDevTab(page, log);

        // Signal 2 — trust score number
        const score = await tryReadTrustScore(page);
        if (!score) {
            throw new Error('trust score number not found via any selector');
        }
        log(`trust score: ${score.value} (raw="${score.raw}" via ${score.selector})`);

        // DEV-tab fields — require >= 5 of 10 labels present
        const presentLabels = await countDevFields(page);
        log(`DEV-tab labels present: ${presentLabels.length}/10 — ${presentLabels.join(', ')}`);
        if (presentLabels.length < 5) {
            throw new Error(`only ${presentLabels.length} of 10 DEV-tab fields present (need >= 5)`);
        }

        // Mint/Freeze Auth must show Revoked or Active
        const mintAuth = await checkAuthorityValue(page, 'Mint Auth');
        const freezeAuth = await checkAuthorityValue(page, 'Freeze Auth');
        if (!mintAuth) {
            throw new Error('Mint Auth value did not read as "Revoked" or "Active"');
        }
        if (!freezeAuth) {
            throw new Error('Freeze Auth value did not read as "Revoked" or "Active"');
        }
        log(`authority values: mint=${mintAuth} freeze=${freezeAuth}`);

        // Signal 3 — screenshot diff
        const buf = await page.screenshot({ fullPage: false });
        const diff = diffScreenshot(buf, `${platformKey}-trust-score.png`, {
            threshold: 0.05,
            updateBaseline: updateBaselines,
        });
        if (!diff.passed) {
            throw new Error(`screenshot diff exceeded threshold for ${platformKey}-trust-score.png (ratio=${diff.ratio})`);
        }

        // Negative assertion — trust pipeline must not silently degrade.
        logs.assertNotSeen(TRUST_FETCH_FAILED);

        log(`PASS: trust score (${score.value})`);
        return { platform: platformKey, passed: true, score: score.value };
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
 * Run the trust-score flow across all platforms (or a single platform via opts.platform).
 *
 * @param {{platform?: string, headless?: boolean, updateBaselines?: boolean, logger?: Function}} opts
 * @returns {Promise<{passed: boolean, failures: string[], details: Array, skipped?: boolean}>}
 */
export async function run(opts = {}) {
    const { platform, headless = false, updateBaselines = false, logger } = opts;
    const log = (msg) => (logger || console.log)(`${FLOW_TAG} ${msg}`);

    if (!FIXTURES.TEST_TOKEN_MINT_A) {
        const msg = 'SKIP all: TEST_TOKEN_MINT_A not configured';
        log(msg);
        return {
            passed: false,
            failures: [msg],
            details: [],
            skipped: true,
        };
    }

    // requireFixture throws on miss — safe to call now after the explicit check
    // above (gives a clearer error path in CI logs vs. the FIXTURES dotted-access).
    const mint = requireFixture('TEST_TOKEN_MINT_A');

    const keys = platform ? [platform] : PLATFORM_KEYS.slice();
    const details = [];
    const failures = [];

    for (const key of keys) {
        if (!PLATFORMS[key]) {
            const msg = `unknown platform key: ${key}`;
            log(msg);
            failures.push(msg);
            details.push({ platform: key, passed: false, error: msg });
            continue;
        }
        const result = await runOnePlatform({
            platformKey: key,
            mint,
            headless,
            updateBaselines,
            logger,
        });
        details.push(result);
        if (!result.passed) failures.push(`${key}: ${result.error}`);
    }

    const passedCount = details.filter((d) => d.passed).length;
    log(`summary: ${passedCount}/${details.length} platforms passed`);
    return { passed: failures.length === 0, failures, details };
}

// CLI entry point
const isDirectCli = (() => {
    try {
        const argv1 = process.argv[1] ? process.argv[1].replace(/\\/g, '/') : '';
        return argv1.endsWith('03-trust-score.mjs');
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
