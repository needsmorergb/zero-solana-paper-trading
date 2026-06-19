// tests/smoketests/flows/02-shadow-trade.mjs
//
// Phase 41 Plan 04 — Shadow Mode trade detection flow (D-06 #2) across all 5
// DEX surfaces (D-05). This is the highest-stakes flow per the project conventions
// "Shadow Mode Smoke Test" — the v3.0.8→v3.2.1 regression went undetected for
// 11 days because no automated test caught a real Padre trade. The harness
// here is the regression net.
//
// =========================================================================
// RUNS REAL ON-CHAIN TRADES. ~0.001 SOL fee per BUY + per SELL × N platforms.
// Requires .env.smoketest:
//   - TEST_WALLET_SEED  (≥0.05 SOL funded — funds both BUY and SELL legs)
//   - TEST_WHOP_LICENSE_KEY (optional — Shadow Mode allowed for Free per
//     mode-manager, but tests typically run Elite to mirror real users)
//   - TEST_TOKEN_MINT_A (e.g. BONK)
//   - TEST_TOKEN_MINT_B (e.g. JUP — used for cross-token contamination check)
//
// Pre-unlock Phantom + import the test seed into the persistent profile at
// tests/smoketests/.profile/ before first run (see 41-RESEARCH.md Pitfall 1).
//
// If automated buy-button click fails for a platform, set
// ZERO_SMOKETEST_TRADE_MODE=manual and execute the buy/sell yourself when
// prompted (Padre's Privy iframe is the most likely manual fallback per
// the project conventions "Embedded Wallet Providers").
// =========================================================================
//
// Phases per platform:
//   A. Boot + switch ZERO into Shadow Mode + wallet capture
//   B. Trigger 0.001 SOL BUY of TOKEN_A; assert SHADOW_BUY log within 60s;
//      assert chrome.storage.local shadowPositions[A].qtyTokens > 0;
//      assert pnl-hud [data-mint=A] row visible
//   C. Cross-token: navigate to TOKEN_B; assert PAPER_CLEAR_MARKERS fires;
//      assert TOKEN_A totalCostUsd unchanged (the project conventions "PnL Cross-Token
//      Contamination"); assert no TOKEN_A chart-markers leak under TOKEN_B
//      (the project conventions "Chart Markers Per-Token")
//   D. Navigate back to TOKEN_A; trigger 100% SELL; assert SHADOW_SELL log
//      within 60s; assert position cleared (qtyTokens === 0 or absent)
//   E. Negative-assert SWAP_SKIP_TXID / SWAP_SKIP_MINTS (the project conventions "Bridge
//      Detection Silent Failures"); screenshot diff
//   F. context.close() cleanup
//
// SKIP-state platforms (photon, trojan, gmgn) record a SKIP without failing
// the overall run — same convention as flow 04. Determined by sentinel:
// `walletProvider === 'unknown'`.
//
// Three-signal D-10 assertions: console (log markers + assertNotSeen), DOM
// (pnl-hud [data-mint=A] + marker-leak filter), screenshot
// (`${key}-shadow-postsell.png`).
//
// Runnable standalone: `node tests/smoketests/flows/02-shadow-trade.mjs`
// Or via runner.mjs (when wired in Plan 06).

import readline from 'node:readline';
import {
    launchExtensionContext,
    attachLogCapture,
    diffScreenshot,
    readChromeStorage,
    requireFixture,
} from '../harness/index.mjs';
import { waitForWalletCaptured } from '../harness/wallet.mjs';
import {
    PLATFORMS,
    PLATFORM_KEYS,
    LOG_MARKERS,
    NEGATIVE_MARKERS,
    getPlatform,
} from '../harness/platforms.mjs';

const FLOW_TAG = '[smoketest:flow:02]';
const STORE_KEY = 'sol_paper_trader_v1';
const NAV_TIMEOUT_MS = 45000;
const SHADOW_BUY_TIMEOUT_MS = 60000;
const SHADOW_SELL_TIMEOUT_MS = 60000;
const CLEAR_MARKERS_TIMEOUT_MS = 10000;
const BUY_SOL_AMOUNT = 0.001;

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/**
 * Resolve manual-trade mode. CLI/env override > opts > default.
 *   'auto'   — try DOM click only; fail if selectors missing or button absent
 *   'manual' — always prompt the operator (stdin)
 *   'mixed'  — try auto; on failure, fall back to manual prompt
 */
function resolveTradeMode(opts) {
    const fromEnv = process.env.ZERO_SMOKETEST_TRADE_MODE;
    const mode = (fromEnv || opts.manualTradeMode || 'mixed').toLowerCase();
    if (!['auto', 'manual', 'mixed'].includes(mode)) {
        throw new Error(`${FLOW_TAG} unknown manualTradeMode: ${mode}`);
    }
    return mode;
}

/**
 * Prompt the operator on stdin and wait for ENTER. Resolves when input arrives.
 */
function promptOperator(message) {
    return new Promise((resolve) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        rl.question(`${message}\n[press ENTER to continue] `, () => {
            rl.close();
            resolve();
        });
    });
}

/**
 * Get the background service worker, retrying up to 5s for MV3 idle eviction.
 * Mirrors the helper in flow 04 (kept local to avoid harness churn).
 */
async function getBackgroundSW(context, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const sw = context.serviceWorkers().find((w) => w.url().includes('background.js'));
        if (sw) return sw;
        await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`${FLOW_TAG} background SW not available after ${timeoutMs}ms`);
}

/**
 * Switch ZERO into Shadow Mode via SW Store mutation + persist so the content
 * script picks it up via chrome.storage.onChanged.
 */
async function switchToShadowMode(sw) {
    await sw.evaluate(async () => {
        // eslint-disable-next-line no-undef
        const Store = self.Store || globalThis.Store;
        if (!Store || !Store.state || !Store.state.settings) {
            throw new Error('Store unavailable in background SW');
        }
        Store.state.settings.tradingMode = 'shadow';
        await new Promise((resolve) => {
            // eslint-disable-next-line no-undef
            chrome.storage.local.set({ sol_paper_trader_v1: Store.state }, resolve);
        });
    });
}

/**
 * Trigger a real BUY on the DEX surface. Returns the path used.
 *
 *  - 'auto'   : DOM click via platform.buyButtonSelectors; throws if null or
 *               selector never visible.
 *  - 'manual' : prompt the operator to execute the buy by hand.
 *  - 'mixed'  : try auto, fall back to manual on any failure.
 */
async function triggerShadowBuy({ mode, page, platform, mint, log }) {
    const promptMsg =
        `${FLOW_TAG} [${platform.key}] MANUAL: please execute a ${BUY_SOL_AMOUNT} SOL BUY ` +
        `of mint ${mint} on ${platform.url} via the open browser, then return here.`;

    if (mode === 'manual') {
        log(`manual trade mode: prompting operator for BUY`);
        await promptOperator(promptMsg);
        return 'manual:operator';
    }

    const tryAuto = async () => {
        if (!Array.isArray(platform.buyButtonSelectors) || platform.buyButtonSelectors.length === 0) {
            throw new Error(`platform.buyButtonSelectors is null/empty (Wave 0 spike required for ${platform.key})`);
        }
        for (const sel of platform.buyButtonSelectors) {
            const loc = page.locator(sel).first();
            const visible = await loc.isVisible().catch(() => false);
            if (visible) {
                // Optionally pre-fill a buy-amount input if the platform exposes one.
                const input = page.locator(
                    '[data-testid="buy-amount-input"], [data-testid="paper-buy-input"], input[name="buyAmount"]',
                ).first();
                if (await input.count() > 0) {
                    await input.fill(String(BUY_SOL_AMOUNT)).catch(() => {});
                }
                await loc.click({ timeout: 5000 });
                return `auto:dom:${sel}`;
            }
        }
        throw new Error(`no buyButtonSelectors visible on ${platform.key}`);
    };

    try {
        const path = await tryAuto();
        log(`auto BUY trigger path: ${path}`);
        return path;
    } catch (err) {
        if (mode === 'auto') throw err;
        log(`auto BUY failed (${err.message}); falling back to manual prompt`);
        await promptOperator(promptMsg);
        return 'mixed:operator-fallback';
    }
}

/**
 * Trigger a 100% SELL on the DEX surface. Same mode contract as triggerShadowBuy.
 */
async function triggerShadowSell({ mode, page, platform, mint, log }) {
    const promptMsg =
        `${FLOW_TAG} [${platform.key}] MANUAL: please execute a 100% SELL of mint ${mint} ` +
        `on ${platform.url} via the open browser, then return here.`;

    if (mode === 'manual') {
        log(`manual trade mode: prompting operator for SELL`);
        await promptOperator(promptMsg);
        return 'manual:operator';
    }

    const tryAuto = async () => {
        // Prefer the ZERO quick-sell button (pnl-hud injects it scoped by mint)
        // before falling back to the platform's native sell selectors.
        const qsel = `[data-testid="position-sell-100pct"][data-mint="${mint}"], ` +
                     `[data-testid="position-sell-25pct"][data-mint="${mint}"]`;
        const qLoc = page.locator(qsel).first();
        if (await qLoc.count() > 0 && await qLoc.isVisible().catch(() => false)) {
            await qLoc.click({ timeout: 5000 });
            return `auto:dom:${qsel}`;
        }
        if (!Array.isArray(platform.sellButtonSelectors) || platform.sellButtonSelectors.length === 0) {
            throw new Error(`platform.sellButtonSelectors is null/empty (Wave 0 spike required for ${platform.key})`);
        }
        for (const sel of platform.sellButtonSelectors) {
            const loc = page.locator(sel).first();
            const visible = await loc.isVisible().catch(() => false);
            if (visible) {
                await loc.click({ timeout: 5000 });
                return `auto:dom:${sel}`;
            }
        }
        throw new Error(`no sellButtonSelectors visible on ${platform.key}`);
    };

    try {
        const path = await tryAuto();
        log(`auto SELL trigger path: ${path}`);
        return path;
    } catch (err) {
        if (mode === 'auto') throw err;
        log(`auto SELL failed (${err.message}); falling back to manual prompt`);
        await promptOperator(promptMsg);
        return 'mixed:operator-fallback';
    }
}

/**
 * Read shadowPositions[mint] from chrome.storage.local.
 */
async function readShadowPosition(context, mint) {
    const state = await readChromeStorage(context, STORE_KEY);
    return state?.shadowPositions?.[mint] ?? null;
}

// ---------------------------------------------------------------------------
// per-platform runner
// ---------------------------------------------------------------------------

async function runOnePlatform({ platformKey, headless, updateBaselines, tradeMode, tokenA, tokenB, logger }) {
    const platform = getPlatform(platformKey);
    const log = (msg) => (logger || console.log)(`${FLOW_TAG} [${platformKey}] ${msg}`);

    // SKIP gate — unresolved Wave 0 spike platforms have no verified token-page
    // pattern, wallet capture path, or buy/sell selectors. Recording SKIP keeps
    // axiom + padre coverage signal clean (matches flow 04 convention).
    if (platform.walletProvider === 'unknown') {
        log(`SKIP: walletProvider=unknown (run wave0-spike.mjs ${platformKey} to resolve)`);
        return { platform: platformKey, status: 'skipped', reason: 'walletProvider=unknown' };
    }

    let context = null;
    let page = null;
    let logs = null;

    try {
        log(`launching context (headless=${headless}, tradeMode=${tradeMode})`);
        context = await launchExtensionContext({ headless });
        page = await context.newPage();
        page.setDefaultTimeout(NAV_TIMEOUT_MS);
        logs = attachLogCapture(page);

        // ---- Phase A: boot + Shadow Mode + wallet capture ----
        log(`Phase A — switching ZERO to Shadow Mode`);
        const sw = await getBackgroundSW(context);
        await switchToShadowMode(sw);
        log(`ZERO mode set: shadow`);

        const tokenAUrl = platform.tokenPagePattern.replace('${mint}', tokenA);
        log(`goto ${tokenAUrl}`);
        await page.goto(tokenAUrl, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });

        await logs.waitFor(LOG_MARKERS.BRIDGE_LOADED, 30000);
        // Proves shadow mode is actually live (not paper).
        await logs.waitFor(LOG_MARKERS.SHADOW_INIT, 30000);
        await logs.waitFor(LOG_MARKERS.SHADOW_MODE, 30000);

        log(`waiting for wallet capture`);
        await waitForWalletCaptured(logs, 30000);

        // ---- Phase B: BUY assertion (TOKEN_A) ----
        log(`Phase B — triggering ${BUY_SOL_AMOUNT} SOL BUY of TOKEN_A=${tokenA}`);
        const buyPath = await triggerShadowBuy({ mode: tradeMode, page, platform, mint: tokenA, log });
        log(`BUY submission path: ${buyPath}`);

        log(`waiting for SHADOW_BUY log marker (timeout=${SHADOW_BUY_TIMEOUT_MS}ms)`);
        await logs.waitFor(LOG_MARKERS.SHADOW_BUY, SHADOW_BUY_TIMEOUT_MS);

        // Brief settle so storage write propagates before we read.
        await new Promise((r) => setTimeout(r, 1000));

        const shadowPosA = await readShadowPosition(context, tokenA);
        if (!shadowPosA || !(shadowPosA.qtyTokens > 0)) {
            throw new Error(
                `Phase B: shadowPositions[${tokenA}] not recorded (got ${JSON.stringify(shadowPosA)})`,
            );
        }
        log(`shadow position recorded: qty=${shadowPosA.qtyTokens} totalCostUsd=${shadowPosA.totalCostUsd}`);

        // DOM signal — pnl-hud row scoped by mint.
        const hudRow = `[data-testid="pnl-hud"] [data-mint="${tokenA}"]`;
        await page.locator(hudRow).first().waitFor({ state: 'visible', timeout: 10000 });
        log(`pnl-hud renders position via ${hudRow}`);

        // ---- Phase C: cross-token contamination + marker filter ----
        const totalCostBefore = shadowPosA.totalCostUsd;
        log(`Phase C — capturing TOKEN_A totalCostUsd=${totalCostBefore} before TOKEN_B nav`);

        const tokenBUrl = platform.tokenPagePattern.replace('${mint}', tokenB);
        log(`goto TOKEN_B ${tokenBUrl}`);
        await page.goto(tokenBUrl, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
        await logs.waitFor(LOG_MARKERS.BRIDGE_LOADED, 15000);

        // PAPER_CLEAR_MARKERS proves the per-token marker hook fired (it's also
        // emitted in Shadow Mode — bridge-utils.js fires this message
        // regardless of mode).
        await logs.waitFor(LOG_MARKERS.PAPER_CLEAR_MARKERS, CLEAR_MARKERS_TIMEOUT_MS);
        log(`PAPER_CLEAR_MARKERS observed`);

        const shadowPosAOnB = await readShadowPosition(context, tokenA);
        const totalCostAfter = shadowPosAOnB?.totalCostUsd;
        if (totalCostAfter !== totalCostBefore) {
            throw new Error(
                `Phase C: TOKEN_A cost basis contaminated by TOKEN_B nav ` +
                `(before=${totalCostBefore}, after=${totalCostAfter}) — ` +
                `the project conventions "PnL Cross-Token Contamination"`,
            );
        }
        log(`cross-token cost-basis preserved (totalCostUsd=${totalCostAfter})`);

        // Per-token marker filter — must exclude pnl-hud rows (which legitimately
        // carry data-mint=A on every page) and qSellBtn buttons.
        const leakedChartMarkers = await page.locator(
            `[data-mint="${tokenA}"]:not([data-testid*="pnl-hud"]):not(.qSellBtn)`,
        ).count();
        if (leakedChartMarkers > 0) {
            throw new Error(
                `Phase C: marker leak — ${leakedChartMarkers} TOKEN_A chart markers visible under TOKEN_B ` +
                `(the project conventions "Chart Markers Per-Token")`,
            );
        }
        log(`no TOKEN_A chart-markers leaked under TOKEN_B`);

        // ---- Phase D: SELL on TOKEN_A ----
        log(`Phase D — navigating back to TOKEN_A for SELL`);
        await page.goto(tokenAUrl, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
        await logs.waitFor(LOG_MARKERS.BRIDGE_LOADED, 15000);

        const sellPath = await triggerShadowSell({ mode: tradeMode, page, platform, mint: tokenA, log });
        log(`SELL submission path: ${sellPath}`);

        log(`waiting for SHADOW_SELL log marker (timeout=${SHADOW_SELL_TIMEOUT_MS}ms)`);
        const sellLogEntry = await logs.waitFor(LOG_MARKERS.SHADOW_SELL, SHADOW_SELL_TIMEOUT_MS);
        // PnL line includes "PnL:" by shadow-trade-ingestion.js:1058 format.
        if (sellLogEntry && sellLogEntry.text && !sellLogEntry.text.includes('PnL:')) {
            log(`WARN SHADOW_SELL log missing "PnL:" substring: ${sellLogEntry.text}`);
        }

        await new Promise((r) => setTimeout(r, 1000));

        const shadowPosAClosed = await readShadowPosition(context, tokenA);
        const qtyAfterSell = shadowPosAClosed?.qtyTokens ?? 0;
        if (qtyAfterSell > 0) {
            throw new Error(
                `Phase D: position not cleared after SELL (qtyTokens=${qtyAfterSell})`,
            );
        }
        log(`position cleared (qtyTokens=${qtyAfterSell})`);

        // ---- Phase E: negative assertions + screenshot ----
        log(`Phase E — asserting silent-failure markers did not fire`);
        logs.assertNotSeen(NEGATIVE_MARKERS.SWAP_SKIP_TXID);
        logs.assertNotSeen(NEGATIVE_MARKERS.SWAP_SKIP_MINTS);
        // Belt-and-braces: bare prefix also flagged in the project conventions.
        logs.assertNotSeen('[ZERØ] swap detection skip:');

        const screenshot = await page.screenshot({ fullPage: false });
        const diff = diffScreenshot(screenshot, `${platformKey}-shadow-postsell.png`, {
            threshold: 0.05,
            updateBaseline: updateBaselines,
        });
        if (diff && diff.passed === false) {
            throw new Error(
                `Phase E: screenshot diff exceeded threshold for ${platformKey}-shadow-postsell.png ` +
                `(ratio=${diff.ratio})`,
            );
        }
        log(`screenshot diff OK (${platformKey}-shadow-postsell.png)`);

        log(`PASS: shadow trade lifecycle`);
        return { platform: platformKey, status: 'pass' };
    } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        log(`FAIL: ${msg}`);
        return { platform: platformKey, status: 'fail', error: msg };
    } finally {
        // ---- Phase F: cleanup ----
        try {
            if (logs && typeof logs.detach === 'function') logs.detach();
        } catch (_) { /* swallow */ }
        try {
            if (page) await page.close();
        } catch (_) { /* swallow */ }
        if (context) {
            try {
                await context.close();
            } catch (_) { /* ignore close errors */ }
        }
    }
}

// ---------------------------------------------------------------------------
// flow entry
// ---------------------------------------------------------------------------

/**
 * Run the Shadow Mode trade flow across all platforms (or a single platform).
 *
 * Compatible signatures:
 *   run()                                       -> all platforms, defaults
 *   run({headless, updateBaselines})           -> all platforms with opts
 *   run({platform: 'axiom', ...})               -> single-platform run
 *   run({manualTradeMode: 'manual', ...})       -> always prompt operator
 *
 * @param {{
 *   platform?: string,
 *   headless?: boolean,
 *   updateBaselines?: boolean,
 *   manualTradeMode?: 'auto'|'manual'|'mixed',
 *   logger?: Function,
 * }} opts
 * @returns {Promise<{passed: boolean, failures: string[], details: Array}>}
 */
export async function run(opts = {}) {
    const { platform, headless = false, updateBaselines = false, logger } = opts;
    const tradeMode = resolveTradeMode(opts);

    // Fail-fast on missing fixtures BEFORE launching browsers (saves time +
    // operator confusion on Phase E manual prompts).
    const tokenA = requireFixture('TEST_TOKEN_MINT_A');
    const tokenB = requireFixture('TEST_TOKEN_MINT_B');

    const keys = platform ? [platform] : PLATFORM_KEYS.slice();
    const details = [];
    const failures = [];

    for (const key of keys) {
        if (!PLATFORMS[key]) {
            const msg = `unknown platform key: ${key}`;
            (logger || console.error)(`${FLOW_TAG} ${msg}`);
            failures.push(msg);
            details.push({ platform: key, status: 'fail', error: msg });
            continue;
        }
        const result = await runOnePlatform({
            platformKey: key,
            headless,
            updateBaselines,
            tradeMode,
            tokenA,
            tokenB,
            logger,
        });
        details.push(result);
        if (result.status === 'fail') failures.push(`${key}: ${result.error}`);
    }

    const passed = failures.length === 0;
    const passes = details.filter((d) => d.status === 'pass').length;
    const skips = details.filter((d) => d.status === 'skipped').length;
    (logger || console.log)(
        `${FLOW_TAG} summary: ${passes} pass, ${skips} skipped, ${failures.length} fail (of ${details.length})`,
    );
    return { passed, failures, details };
}

export default run;

// CLI entry point: `node tests/smoketests/flows/02-shadow-trade.mjs [--headless] [--update-baselines] [--platform=axiom] [--manual]`
const isDirectCli = (() => {
    try {
        const argv1 = process.argv[1] ? process.argv[1].replace(/\\/g, '/') : '';
        return argv1.endsWith('02-shadow-trade.mjs');
    } catch (_e) {
        return false;
    }
})();
if (isDirectCli) {
    const argv = process.argv.slice(2);
    const headless = argv.includes('--headless') || process.env.ZERO_SMOKETEST_HEADLESS === '1';
    const updateBaselines = argv.includes('--update-baselines');
    const manualFlag = argv.includes('--manual');
    const autoFlag = argv.includes('--auto');
    const platformArg = (argv.find((a) => a.startsWith('--platform=')) || '').split('=')[1] || undefined;
    const manualTradeMode = manualFlag ? 'manual' : autoFlag ? 'auto' : undefined;

    run({ headless, updateBaselines, platform: platformArg, manualTradeMode })
        .then((res) => {
            process.exit(res.passed ? 0 : 1);
        })
        .catch((err) => {
            console.error(`${FLOW_TAG} runner crashed:`, err && err.stack ? err.stack : err);
            process.exit(2);
        });
}
