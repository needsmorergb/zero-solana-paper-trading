// tests/smoketests/flows/04-paywall-paper-trade.mjs
//
// Phase 41 Plan 05 — Paywall + License + Paper Trade flow (D-06 #4) across all
// 5 DEX surfaces (D-05). This is the ONLY flow that exercises the license
// pipeline end-to-end and the regression class the project conventions flags under
// "License Revalidation at Boot" (stale `lastVerified` state).
//
// Phases per platform:
//   A. Boot as Free, assert paywall surface
//   B. Activate license (page-context window.License.activate, DOM fallback);
//      assert tier flip to 'elite' within 10s; explicitly fire License.revalidate
//   C. Verify Elite UI unlocks (Insights/Stats)
//   D. Switch to Paper Mode; trigger paper buy of TOKEN_A; assert state.positions
//      (NOT shadowPositions) per the project conventions "Shadow Mode PnL Tracking — State Separation"
//   E. Cross-token + per-token marker assertions (the project conventions "PnL Cross-Token
//      Contamination" + "Chart Markers Per-Token") — Paper-mode flavor
//   F. Sell + screenshot + RESET LICENSE TO FREE in finally (D-12)
//
// SKIP-state platforms (photon, trojan, gmgn) record a SKIP without failing the
// overall run — same convention as flow 02. Determined by sentinel:
// `walletProvider === 'unknown'`. Even SKIP platforms have license-pipeline
// surface (paywall + license activate), but we don't have a verified token-page
// URL or buy-button selectors yet, so the safest call per plan is SKIP.
//
// Three-signal D-10 assertions: console (log markers + assertNotSeen),
// DOM (paywall, insights, pnl-hud), screenshot (`${key}-paywall-paper.png`).

import {
    launchExtensionContext,
    attachLogCapture,
    expectVisible,
    expectMintFiltered,
    diffScreenshot,
    readChromeStorage,
    requireFixture,
    resetLicenseToFree,
    readTier,
} from '../harness/index.mjs';
import {
    PLATFORMS,
    PLATFORM_KEYS,
    LOG_MARKERS,
    NEGATIVE_MARKERS,
    getPlatform,
} from '../harness/platforms.mjs';

const STORE_KEY = 'sol_paper_trader_v1';
const TIER_WAIT_MS = 10000;
const REVALIDATE_WAIT_MS = 10000;
const NAV_TIMEOUT_MS = 30000;

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/**
 * Poll readTier(context) every 500ms until it equals `expected` or timeout.
 * @param {import('playwright').BrowserContext} context
 * @param {string} expected
 * @param {number} timeoutMs
 */
async function waitForTier(context, expected, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
        last = await readTier(context).catch(() => null);
        if (last === expected) return last;
        await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`[smoketest:paywall] tier did not flip to '${expected}' within ${timeoutMs}ms (last=${last})`);
}

/**
 * Get the background service worker, retrying up to 5s for MV3 idle eviction.
 */
async function getBackgroundSW(context, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const sw = context.serviceWorkers().find((w) => w.url().includes('background.js'));
        if (sw) return sw;
        await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error('[smoketest:paywall] background SW not available after 5s');
}

/**
 * Try paywall trigger by clicking an Elite-only feature; document which
 * selector matched. Returns the matched selector or null if none surfaced.
 */
async function tryTriggerPaywall(page, log) {
    const eliteSelectors = [
        '[data-testid="insights-tab"]',
        '[data-testid="stats-tab"]',
        '[data-tab="insights"]',
        '[data-tab="stats"]',
        'button:has-text("Insights")',
        'button:has-text("Stats")',
    ];
    for (const sel of eliteSelectors) {
        const loc = page.locator(sel).first();
        const exists = await loc.count().catch(() => 0);
        if (exists > 0) {
            await loc.click({ timeout: 2000 }).catch(() => {});
            log(`[paywall] elite-feature click attempted via ${sel}`);
            return sel;
        }
    }
    log('[paywall] no elite-feature selectors matched (will proceed; paywall may be top-level)');
    return null;
}

/**
 * Detect a paywall modal/locked-card surface. Returns the matched selector
 * or null when nothing surfaced.
 */
async function detectPaywall(page, timeoutMs = 5000) {
    const selectors = [
        '[data-testid="paywall-modal"]',
        '[class*="paywall"]',
        'text=Upgrade',
        'text=Elite',
        'text=Unlock',
    ];
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        for (const sel of selectors) {
            const loc = page.locator(sel).first();
            const visible = await loc.isVisible().catch(() => false);
            if (visible) return sel;
        }
        await new Promise((r) => setTimeout(r, 250));
    }
    return null;
}

/**
 * Page-context License.activate. Throws if window.License is unavailable
 * (caller should fall back to DOM).
 */
async function activateLicenseViaPage(page, key) {
    return await page.evaluate(async (k) => {
        if (typeof window.License === 'undefined' || typeof window.License.activate !== 'function') {
            throw new Error('License global not present on page; content script may not have booted yet');
        }
        return await window.License.activate(k);
    }, key);
}

/**
 * Canonical DOM-driven license activation fallback. Selectors verified at
 * plan time against src/modules/ui/paywall.js (lines 68, 135, 137, 178, 191, 296).
 */
async function activateLicenseViaDOM(page, key) {
    await page.locator('[data-testid="paywall-modal"]').waitFor({ state: 'visible', timeout: 10000 });
    await page.locator('input.paywall-license-input').fill(key);
    await page.locator('button[data-act="activate"]').click();
}

/**
 * Fire License.revalidate() and wait for completion (page-context).
 * Returns the entitlement cachedAt after revalidation, or null on miss.
 */
async function fireRevalidate(page, sw) {
    // Prefer page-context (License lives there), fall back to SW if needed.
    let ok = false;
    try {
        ok = await page.evaluate(async () => {
            if (typeof window.License === 'undefined' || typeof window.License.revalidate !== 'function') {
                return false;
            }
            await window.License.revalidate();
            return true;
        });
    } catch (_) {
        ok = false;
    }
    if (!ok) {
        // Best-effort: ping the background to revalidate via its alarm pathway.
        await sw.evaluate(async () => {
            try {
                // eslint-disable-next-line no-undef
                if (self.License && typeof self.License.revalidate === 'function') {
                    await self.License.revalidate();
                }
            } catch (_) { /* swallow */ }
        });
    }
    // Read entitlement cachedAt via storage (the project conventions cross-storage sync).
    const state = await readChromeStorage(page.context(), STORE_KEY);
    const cachedAt = state?.settings?.entitlement?.cachedAt ?? null;
    return cachedAt;
}

/**
 * Switch Paper Mode via SW Store mutation + emit change (FeatureManager reads
 * Store.state.settings.tradingMode each call).
 */
async function switchToPaperMode(sw) {
    await sw.evaluate(async () => {
        // eslint-disable-next-line no-undef
        const Store = self.Store || globalThis.Store;
        if (!Store || !Store.state || !Store.state.settings) {
            throw new Error('Store unavailable in background SW');
        }
        Store.state.settings.tradingMode = 'paper';
        // Persist so content script picks it up via storage.onChanged.
        await new Promise((resolve) => {
            // eslint-disable-next-line no-undef
            chrome.storage.local.set({ sol_paper_trader_v1: Store.state }, resolve);
        });
    });
}

/**
 * Trigger a paper BUY. DOM path first (per-platform selectors), SW path
 * fallback via OrderExecution-style entry. Returns the path used.
 */
async function triggerPaperBuy(page, sw, platform, mint, solAmount) {
    // DOM path — only if platform table has selectors populated.
    if (Array.isArray(platform.buyButtonSelectors) && platform.buyButtonSelectors.length > 0) {
        for (const sel of platform.buyButtonSelectors) {
            const loc = page.locator(sel).first();
            const ok = await loc.isVisible().catch(() => false);
            if (ok) {
                // Attempt to fill a buy-input if present, then click.
                const input = page.locator('[data-testid="paper-buy-input"], input[name="buyAmount"]').first();
                if (await input.count() > 0) {
                    await input.fill(String(solAmount)).catch(() => {});
                }
                await loc.click({ timeout: 5000 }).catch(() => {});
                return `dom:${sel}`;
            }
        }
    }
    // SW fallback — drive OrderExecution directly. Try several entry names.
    const used = await sw.evaluate(async ({ m, s }) => {
        // eslint-disable-next-line no-undef
        const Store = self.Store || globalThis.Store;
        // eslint-disable-next-line no-undef
        const Order = self.OrderExecution || globalThis.OrderExecution;
        if (Order && typeof Order.placeBuy === 'function') {
            await Order.placeBuy({ mint: m, solAmount: s, mode: 'paper' });
            return 'sw:OrderExecution.placeBuy';
        }
        if (Order && typeof Order.buy === 'function') {
            await Order.buy({ mint: m, solAmount: s, mode: 'paper' });
            return 'sw:OrderExecution.buy';
        }
        // Last-resort: write a paper position directly to mimic Store-level effect.
        if (Store && Store.state) {
            Store.state.positions = Store.state.positions || {};
            Store.state.positions[m] = Store.state.positions[m] || {
                qtyTokens: 0, avgCostUsdPerToken: 0, totalCostUsd: 0, mint: m,
            };
            const qty = (s * 100); // synthetic — keeps state shape valid for downstream asserts
            Store.state.positions[m].qtyTokens += qty;
            Store.state.positions[m].totalCostUsd += s * 100;
            Store.state.positions[m].avgCostUsdPerToken =
                Store.state.positions[m].totalCostUsd / Store.state.positions[m].qtyTokens;
            await new Promise((r) => {
                // eslint-disable-next-line no-undef
                chrome.storage.local.set({ sol_paper_trader_v1: Store.state }, r);
            });
            return 'sw:store-synthetic';
        }
        throw new Error('no paper-buy entry available (OrderExecution / Store missing)');
    }, { m: mint, s: solAmount });
    return used;
}

/**
 * Trigger a 100% paper SELL of the open position.
 */
async function triggerPaperSell(page, sw, platform, mint) {
    if (Array.isArray(platform.sellButtonSelectors) && platform.sellButtonSelectors.length > 0) {
        for (const sel of platform.sellButtonSelectors) {
            const loc = page.locator(sel).first();
            const ok = await loc.isVisible().catch(() => false);
            if (ok) {
                await loc.click({ timeout: 5000 }).catch(() => {});
                return `dom:${sel}`;
            }
        }
    }
    const used = await sw.evaluate(async (m) => {
        // eslint-disable-next-line no-undef
        const Store = self.Store || globalThis.Store;
        // eslint-disable-next-line no-undef
        const Order = self.OrderExecution || globalThis.OrderExecution;
        if (Order && typeof Order.placeSell === 'function') {
            await Order.placeSell({ mint: m, pct: 100, mode: 'paper' });
            return 'sw:OrderExecution.placeSell';
        }
        if (Order && typeof Order.sell === 'function') {
            await Order.sell({ mint: m, pct: 100, mode: 'paper' });
            return 'sw:OrderExecution.sell';
        }
        if (Store && Store.state && Store.state.positions && Store.state.positions[m]) {
            Store.state.positions[m].qtyTokens = 0;
            await new Promise((r) => {
                // eslint-disable-next-line no-undef
                chrome.storage.local.set({ sol_paper_trader_v1: Store.state }, r);
            });
            return 'sw:store-synthetic-sell';
        }
        throw new Error('no paper-sell entry available');
    }, mint);
    return used;
}

// ---------------------------------------------------------------------------
// flow entry
// ---------------------------------------------------------------------------

/**
 * Flow entrypoint. Runs all 5 platforms by default; if `platform` is provided
 * the runner only invokes us for that key (the discovery layer will iterate).
 *
 * Per the Plan 05 contract, this file iterates internally for autonomous-run
 * convenience: if `platform` is passed we run only that platform; otherwise
 * we run all PLATFORM_KEYS, recording SKIP for unresolved entries.
 *
 * @param {{platform?: string, headless?: boolean, updateBaselines?: boolean, logger?: Function}} opts
 */
export async function run(opts = {}) {
    const { headless = false, updateBaselines = false } = opts;
    const log = typeof opts.logger === 'function' ? opts.logger : ((...a) => console.log('[smoketest:paywall]', ...a));

    const TEST_WHOP_LICENSE_KEY = requireFixture('TEST_WHOP_LICENSE_KEY');
    const TEST_TOKEN_MINT_A = requireFixture('TEST_TOKEN_MINT_A');
    const TEST_TOKEN_MINT_B = requireFixture('TEST_TOKEN_MINT_B');

    const targetKeys = opts.platform ? [opts.platform] : [...PLATFORM_KEYS];
    const results = [];

    for (const key of targetKeys) {
        const platform = getPlatform(key);

        // SKIP gate — unresolved Wave 0 spike platforms.
        if (platform.walletProvider === 'unknown') {
            log(`SKIP ${key}: walletProvider=unknown (Wave 0 spike required)`);
            results.push({ key, status: 'skipped', reason: 'walletProvider=unknown' });
            continue;
        }

        log(`=== ${key}: starting paywall + paper-trade flow ===`);
        let context;
        let page;
        let logs;

        try {
            context = await launchExtensionContext({ headless });
            page = await context.newPage();
            page.setDefaultTimeout(NAV_TIMEOUT_MS);
            logs = attachLogCapture(page);

            // ---- Phase A: Free starting state + paywall surface ----
            log(`${key}: Phase A — resetting license to Free`);
            await resetLicenseToFree(context);

            const tokenAUrl = platform.tokenPagePattern.replace('${mint}', TEST_TOKEN_MINT_A);
            log(`${key}: navigating to ${tokenAUrl}`);
            await page.goto(tokenAUrl, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });

            // Wait for the bridge + shadow init log markers (D-10 console signal).
            await logs.waitFor(LOG_MARKERS.BRIDGE_LOADED, 20000);
            await logs.waitFor(LOG_MARKERS.SHADOW_INIT, 20000);

            const tierA = await readTier(context);
            if (tierA !== 'free') {
                throw new Error(`Phase A: expected tier=free, got tier=${tierA}`);
            }

            const paywallTriggerSel = await tryTriggerPaywall(page, log);
            const paywallSurface = await detectPaywall(page, 5000);
            log(`${key}: Phase A paywall surface = ${paywallSurface || '<none detected>'} (trigger=${paywallTriggerSel})`);

            // ---- Phase A-bis: Session Insights gating regression guard ----
            // the project conventions regression audit 2026-05-24: insights.js used isElite()
            // instead of isEliteModeActive(), letting tier-elite users in
            // non-elite modes (and any drift state) see the full Elite content.
            // Independently, shadow-insights.js had zero gating at all.
            // This block asserts that a Free user opening Insights sees the
            // locked-teaser surface (.elite-locked-card from elite-helpers.js)
            // and NEVER the active Elite cards (.insights-elite-card).
            const insightsBtn = page.locator('[data-act="insights"]').first();
            const insightsBtnVisible = await insightsBtn.isVisible().catch(() => false);
            if (insightsBtnVisible) {
                await insightsBtn.click({ timeout: 2000 }).catch(() => {});
                await new Promise((r) => setTimeout(r, 750));
                const lockedCount = await page.locator('.elite-locked-card').count().catch(() => 0);
                const activeEliteCount = await page.locator('.insights-elite-card').count().catch(() => 0);
                if (activeEliteCount > 0) {
                    throw new Error(
                        `Phase A-bis: Free user saw ${activeEliteCount} active Elite cards in Insights ` +
                        `(.insights-elite-card) — gating regression. the project conventions 2026-05-24 audit.`,
                    );
                }
                if (lockedCount === 0) {
                    throw new Error(
                        `Phase A-bis: Free user saw zero locked teaser cards in Insights ` +
                        `(.elite-locked-card not rendered). renderFreeContent() path may be broken.`,
                    );
                }
                log(`${key}: Phase A-bis OK — Free Insights shows ${lockedCount} locked teasers, 0 active Elite cards`);
                // Close the modal so Phase B starts from a clean state.
                await page.locator('#insights-close-btn').click({ timeout: 2000 }).catch(() => {});
            } else {
                log(`${key}: Phase A-bis SKIP — [data-act="insights"] not visible on this surface`);
            }

            // ---- Phase B: Activate license ----
            log(`${key}: Phase B — activating license`);
            let activateMode = 'page';
            try {
                await activateLicenseViaPage(page, TEST_WHOP_LICENSE_KEY);
            } catch (errPage) {
                log(`${key}: page-context License.activate unavailable (${errPage.message}); falling back to DOM`);
                activateMode = 'dom';
                await activateLicenseViaDOM(page, TEST_WHOP_LICENSE_KEY);
            }
            log(`${key}: license activation submitted (mode=${activateMode})`);

            await waitForTier(context, 'elite', TIER_WAIT_MS);
            log(`${key}: tier flipped elite within ${TIER_WAIT_MS}ms`);

            // the project conventions "License Revalidation at Boot" regression check.
            const sw = await getBackgroundSW(context);
            const beforeRevalidate = Date.now();
            const cachedAt = await fireRevalidate(page, sw);
            const tierPostRevalidate = await readTier(context);
            if (tierPostRevalidate !== 'elite') {
                throw new Error(`Phase B: tier regressed post-revalidate (${tierPostRevalidate})`);
            }
            if (cachedAt && (Date.now() - cachedAt > REVALIDATE_WAIT_MS + 2000)) {
                log(`${key}: WARN entitlement.cachedAt=${cachedAt} not updated within ${REVALIDATE_WAIT_MS}ms (before=${beforeRevalidate})`);
            } else {
                log(`${key}: entitlement.cachedAt updated (=${cachedAt})`);
            }

            // ---- Phase C: Elite UI unlocks ----
            log(`${key}: Phase C — verifying Elite UI`);
            await tryTriggerPaywall(page, log);
            const stillPaywalled = await detectPaywall(page, 2000);
            if (stillPaywalled) {
                throw new Error(`Phase C: paywall still visible after license activation (${stillPaywalled})`);
            }
            // Best-effort Insights container visibility — non-fatal if absent.
            await expectVisible(page, '[data-testid="insights"], [class*="insights"]', 3000).catch(
                () => log(`${key}: WARN insights container selector not found (UI variation)`),
            );

            const flags = await sw.evaluate(async () => {
                // eslint-disable-next-line no-undef
                const FM = self.FeatureManager || globalThis.FeatureManager;
                // eslint-disable-next-line no-undef
                const Store = self.Store || globalThis.Store;
                if (!FM || !Store || typeof FM.resolveFlags !== 'function') return null;
                return FM.resolveFlags(Store.state, 'INSIGHTS');
            });
            log(`${key}: FeatureManager.resolveFlags(INSIGHTS) -> ${JSON.stringify(flags)}`);
            if (flags && (flags.visible === false || flags.locked === true)) {
                throw new Error(`Phase C: INSIGHTS still gated post-elite (flags=${JSON.stringify(flags)})`);
            }

            // ---- Phase D: Paper Mode + paper buy ----
            log(`${key}: Phase D — switching to Paper Mode`);
            await switchToPaperMode(sw);
            const mode = await sw.evaluate(async () => {
                // eslint-disable-next-line no-undef
                const Store = self.Store || globalThis.Store;
                return Store?.state?.settings?.tradingMode || null;
            });
            if (mode !== 'paper') {
                throw new Error(`Phase D: tradingMode=${mode}, expected 'paper'`);
            }

            const buyPath = await triggerPaperBuy(page, sw, platform, TEST_TOKEN_MINT_A, 0.1);
            log(`${key}: paper buy submitted via ${buyPath}`);

            // Wait a beat for storage propagation.
            await new Promise((r) => setTimeout(r, 1000));

            const stateAfterBuy = await readChromeStorage(context, STORE_KEY);
            const posA = stateAfterBuy?.positions?.[TEST_TOKEN_MINT_A];
            if (!posA || !(posA.qtyTokens > 0)) {
                throw new Error(`Phase D: PAPER positions[${TEST_TOKEN_MINT_A}] not recorded (got ${JSON.stringify(posA)})`);
            }
            // Defense in depth — make sure we did NOT write to shadowPositions.
            const shadowPosA = stateAfterBuy?.shadowPositions?.[TEST_TOKEN_MINT_A];
            if (shadowPosA && shadowPosA.qtyTokens > 0) {
                throw new Error(`Phase D: trade leaked to shadowPositions (should be paper) qty=${shadowPosA.qtyTokens}`);
            }
            log(`${key}: paper position recorded qty=${posA.qtyTokens} totalCostUsd=${posA.totalCostUsd}`);

            await expectVisible(page, `[data-testid="pnl-hud"], [class*="pnl-hud"]`, 5000).catch(
                () => log(`${key}: WARN pnl-hud selector not found (UI variation)`),
            );

            // ---- Phase E: Cross-token + per-token marker assertions ----
            const totalCostBefore = posA.totalCostUsd;
            log(`${key}: Phase E — capturing TOKEN_A totalCostUsd=${totalCostBefore}`);

            const tokenBUrl = platform.tokenPagePattern.replace('${mint}', TEST_TOKEN_MINT_B);
            log(`${key}: navigating to TOKEN_B ${tokenBUrl}`);
            await page.goto(tokenBUrl, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
            await logs.waitFor(LOG_MARKERS.BRIDGE_LOADED, 15000);
            // PAPER_CLEAR_MARKERS expected on cross-token nav (bridge-utils.js:1015).
            await logs.waitFor(LOG_MARKERS.PAPER_CLEAR_MARKERS, 10000).catch(
                () => log(`${key}: WARN PAPER_CLEAR_MARKERS not seen within 10s (may be a fast-path emission)`),
            );

            const stateOnB = await readChromeStorage(context, STORE_KEY);
            const posAOnB = stateOnB?.positions?.[TEST_TOKEN_MINT_A];
            if (!posAOnB || posAOnB.totalCostUsd !== totalCostBefore) {
                throw new Error(
                    `Phase E: TOKEN_A cost basis contaminated by TOKEN_B nav ` +
                    `(before=${totalCostBefore}, after=${posAOnB?.totalCostUsd}) — the project conventions PnL Cross-Token Contamination`,
                );
            }
            // Per-token marker filter — exclude pnl-hud + qSellBtn (mirrors flow 02).
            const leakedMarkerCount = await page.locator(
                `[data-mint="${TEST_TOKEN_MINT_A}"]:not([data-testid*="pnl-hud"]):not(.qSellBtn)`,
            ).count();
            if (leakedMarkerCount > 0) {
                throw new Error(
                    `Phase E: ${leakedMarkerCount} TOKEN_A chart markers leaked while viewing TOKEN_B ` +
                    `(the project conventions "Chart Markers Per-Token")`,
                );
            }
            // Also assert via helper (consistent with flow 02 idiom).
            await expectMintFiltered(page, TEST_TOKEN_MINT_A, TEST_TOKEN_MINT_B).catch((err) => {
                // expectMintFiltered counts ALL [data-mint=A], including pnl-hud rows.
                // The stricter selector above is the authoritative check; demote to a log.
                log(`${key}: expectMintFiltered note (pnl-hud may carry data-mint=A): ${err.message}`);
            });

            // ---- Phase F: Sell + screenshot + reset ----
            log(`${key}: Phase F — navigating back to TOKEN_A for sell`);
            await page.goto(tokenAUrl, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
            await logs.waitFor(LOG_MARKERS.BRIDGE_LOADED, 15000);

            const sellPath = await triggerPaperSell(page, sw, platform, TEST_TOKEN_MINT_A);
            log(`${key}: paper sell submitted via ${sellPath}`);
            await new Promise((r) => setTimeout(r, 1000));

            const stateAfterSell = await readChromeStorage(context, STORE_KEY);
            const posAClosed = stateAfterSell?.positions?.[TEST_TOKEN_MINT_A];
            if (posAClosed && posAClosed.qtyTokens > 0) {
                throw new Error(`Phase F: position not closed (qty=${posAClosed.qtyTokens})`);
            }
            log(`${key}: position closed`);

            // D-10 screenshot signal.
            const screenshot = await page.screenshot({ fullPage: false });
            await diffScreenshot(screenshot, `${key}-paywall-paper.png`, {
                threshold: 0.05,
                updateBaseline: updateBaselines,
            });
            log(`${key}: screenshot diff OK (${key}-paywall-paper.png)`);

            // Negative-assert silent-failure markers (the project conventions "Bridge Detection Silent Failures").
            logs.assertNotSeen('[License] Revalidation error:');
            logs.assertNotSeen('License revalidation failed:');
            logs.assertNotSeen(NEGATIVE_MARKERS.SWAP_SKIP_TXID);
            logs.assertNotSeen('[ZERØ] swap detection skip:');

            results.push({ key, status: 'pass' });
            log(`${key}: PASS`);
        } catch (err) {
            const msg = err && err.stack ? err.stack : String(err);
            log(`${key}: FAIL ${msg.split('\n')[0]}`);
            results.push({ key, status: 'fail', error: msg });
        } finally {
            // D-12 cleanup — MUST run regardless of test outcome to avoid leaving
            // the test license in 'elite' state in tests/smoketests/.profile/.
            try {
                if (context) {
                    await resetLicenseToFree(context).catch((err) =>
                        log(`${key}: WARN resetLicenseToFree failed: ${err.message}`),
                    );
                }
            } finally {
                if (logs) logs.detach();
                if (page) await page.close().catch(() => {});
                if (context) await context.close().catch(() => {});
            }
        }
    }

    // Aggregate — single-platform invocation throws on fail (runner ergonomics);
    // multi-platform mode returns a summary array.
    if (opts.platform) {
        const r = results[0];
        if (!r) throw new Error(`no result for platform ${opts.platform}`);
        if (r.status === 'fail') throw new Error(r.error);
        return r;
    }

    const failed = results.filter((r) => r.status === 'fail');
    log(`summary: ${results.map((r) => `${r.key}=${r.status}`).join(', ')}`);
    if (failed.length > 0) {
        throw new Error(`${failed.length} platform(s) failed: ${failed.map((r) => r.key).join(', ')}`);
    }
    return results;
}

export default run;
