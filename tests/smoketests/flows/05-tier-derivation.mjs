// tests/smoketests/flows/05-tier-derivation.mjs
//
// Phase 50 Plan 03 — D3 tier-derivation smoketest.
//
// Seeds chrome.storage.local with synthetic fact configurations (license,
// trial, elitePreview) at schema v14, reloads a content-scripted page, and
// asserts that the derived tier — surfaced via window.__ZERO__.isElite /
// window.__ZERO__.isPaidElite — matches the expected derivation per
// _derivedTier(state) in src/modules/store.js.
//
// Cases (5 required + 1 bonus = 6 total):
//   1. license-stale      — lastVerified > 72h grace, valid=true        → isElite=false, isPaidElite=false
//   2. trial-expired      — trial.expiresAt = Date.now()-1, no license  → isElite=false, isPaidElite=false
//   3. preview-exhausted  — tradesUsed >= tradesLimit, active=true       → isElite=false, isPaidElite=false
//   4. valid-license      — license.valid=true, lastVerified=now         → isElite=true,  isPaidElite=true
//   5. valid-trial        — trial.activated, expiresAt in future         → isElite=true,  isPaidElite=false
//   6. invariant-violation — cached settings.tier='elite' while facts negative
//                             → boot assert strips field; isElite=false
//
// This test is platform-agnostic — derivation is pure JS over Store.state.
// We host on axiom because flow 04 already does. No wallet/license env keys
// needed.

import { launchExtensionContext } from '../harness/browser.mjs';
import { getPlatform } from '../harness/platforms.mjs';

const STORE_KEY = 'sol_paper_trader_v1';
const NAV_TIMEOUT_MS = 30000;
const READY_TIMEOUT_MS = 15000;

/**
 * Seed chrome.storage.local with the given state via page.evaluate,
 * reload the page, wait for window.__ZERO__ to be ready, and read the
 * derived isElite / isPaidElite values.
 */
async function seedAndRead(page, state, log) {
    await page.evaluate(([key, st]) => new Promise((resolve) => {
        // eslint-disable-next-line no-undef
        chrome.storage.local.set({ [key]: st }, () => resolve());
    }), [STORE_KEY, state]);
    await page.reload({ waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
    await page.waitForFunction(
        () => window.__ZERO__ && typeof window.__ZERO__.isElite === 'boolean',
        { timeout: READY_TIMEOUT_MS },
    );
    const result = await page.evaluate(() => ({
        isElite: window.__ZERO__.isElite,
        isPaidElite: window.__ZERO__.isPaidElite,
    }));
    log(`  → isElite=${result.isElite} isPaidElite=${result.isPaidElite}`);
    return result;
}

async function assertCase(page, label, state, expectElite, expectPaidElite, log) {
    log(`[tier] CASE ${label} — seeding`);
    const { isElite, isPaidElite } = await seedAndRead(page, state, log);
    if (isElite !== expectElite || isPaidElite !== expectPaidElite) {
        throw new Error(
            `[tier] ${label}: expected isElite=${expectElite} isPaidElite=${expectPaidElite}, ` +
            `got isElite=${isElite} isPaidElite=${isPaidElite}`,
        );
    }
    log(`[tier] ✓ ${label} — isElite=${isElite} isPaidElite=${isPaidElite}`);
}

function baseSettings(overrides = {}) {
    return {
        schemaVersion: 14,
        settings: {
            enabled: true,
            tradingMode: 'paper',
            license: { key: null, valid: false, lastVerified: null, plan: null, status: 'none', expiresAt: null },
            trial: { activated: false, activatedAt: null, expiresAt: null, expired: false, daysLimit: 7, daysRemaining: 0, extendedViaReferral: false, promoCode: null, expiredAt: null },
            elitePreview: { active: false, tradesUsed: 0, tradesLimit: 10 },
            ...overrides,
        },
    };
}

/**
 * Single-platform flow entry. The runner expands NN-tier-derivation.mjs into
 * one entry per PLATFORM_KEY; we run identical assertions regardless of which
 * platform was selected (derivation is platform-agnostic). We host on axiom
 * because its bundle is most reliable; SKIP all other platforms with a clear
 * log line so the suite stays deterministic.
 *
 * @param {{platform?: string, headless?: boolean, logger?: Function}} opts
 */
export async function run(opts = {}) {
    const { headless = false, platform: platformKey = 'axiom' } = opts;
    const log = typeof opts.logger === 'function' ? opts.logger : ((...a) => console.log('[smoketest:tier]', ...a));

    if (platformKey !== 'axiom') {
        log(`SKIP ${platformKey}: tier-derivation runs once on axiom (platform-agnostic)`);
        return { key: platformKey, status: 'skipped', reason: 'platform-agnostic, axiom hosts' };
    }

    const platform = getPlatform('axiom');
    // Synthetic mint — never fetched on-chain by the test. The content bundle
    // injects window.__ZERO__ on any matched URL pattern.
    const SYNTH_MINT = 'TIERDERIV1111111111111111111111111111111111';
    const hostUrl = platform.tokenPagePattern.replace('${mint}', SYNTH_MINT);

    let context;
    let page;
    try {
        context = await launchExtensionContext({ headless });
        page = await context.newPage();
        page.setDefaultTimeout(NAV_TIMEOUT_MS);

        log(`navigating to host page: ${hostUrl}`);
        await page.goto(hostUrl, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
        await page.waitForFunction(
            () => window.__ZERO__ && typeof window.__ZERO__.isElite === 'boolean',
            { timeout: READY_TIMEOUT_MS },
        );
        log('content script ready; window.__ZERO__ exposed');

        const now = Date.now();

        // CASE 1 — license stale (>72h grace, License.isValid GRACE_MS=72h)
        await assertCase(page, 'license-stale',
            baseSettings({
                license: { key: 'test', valid: true, lastVerified: now - 73 * 60 * 60 * 1000, plan: 'monthly', status: 'active', expiresAt: null },
            }),
            false, false, log,
        );

        // CASE 2 — trial expired
        await assertCase(page, 'trial-expired',
            baseSettings({
                trial: { activated: true, activatedAt: now - 10 * 24 * 60 * 60 * 1000, expiresAt: now - 1, expired: false, daysLimit: 7, daysRemaining: 0, extendedViaReferral: false, promoCode: 'TEST', expiredAt: null },
            }),
            false, false, log,
        );

        // CASE 3 — preview exhausted (tradesUsed >= tradesLimit)
        await assertCase(page, 'preview-exhausted',
            baseSettings({
                elitePreview: { active: true, tradesUsed: 10, tradesLimit: 10 },
            }),
            false, false, log,
        );

        // CASE 4 — valid license (fresh, within grace)
        await assertCase(page, 'valid-license',
            baseSettings({
                license: { key: 'test', valid: true, lastVerified: now - 60 * 1000, plan: 'monthly', status: 'active', expiresAt: null },
            }),
            true, true, log,
        );

        // CASE 5 — valid trial (license absent, preview inactive)
        await assertCase(page, 'valid-trial',
            baseSettings({
                trial: { activated: true, activatedAt: now - 60 * 1000, expiresAt: now + 24 * 60 * 60 * 1000, expired: false, daysLimit: 7, daysRemaining: 1, extendedViaReferral: false, promoCode: 'TEST', expiredAt: null },
            }),
            true, false, log,
        );

        // CASE 6 — invariant violation: cached settings.tier='elite' while all facts negative.
        // The boot assert in Store.load() should strip the field and isElite should be false.
        log('[tier] CASE invariant-violation — seeding stale tier="elite" cache');
        const violationState = baseSettings();
        violationState.settings.tier = 'elite'; // illegal post-v14 field
        await page.evaluate(([key, st]) => new Promise((resolve) => {
            // eslint-disable-next-line no-undef
            chrome.storage.local.set({ [key]: st }, () => resolve());
        }), [STORE_KEY, violationState]);
        await page.reload({ waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
        await page.waitForFunction(
            () => window.__ZERO__ && typeof window.__ZERO__.isElite === 'boolean',
            { timeout: READY_TIMEOUT_MS },
        );
        // Allow the async this.save() inside the boot assert a moment to flush.
        await new Promise((r) => setTimeout(r, 500));
        const stored = await page.evaluate(([key]) => new Promise((resolve) => {
            // eslint-disable-next-line no-undef
            chrome.storage.local.get(key, (out) => resolve(out?.[key]));
        }), [STORE_KEY]);
        if (stored?.settings && Object.prototype.hasOwnProperty.call(stored.settings, 'tier')) {
            throw new Error(
                `[tier] invariant-violation: settings.tier still present after boot assert (= ${stored.settings.tier})`,
            );
        }
        const { isElite } = await page.evaluate(() => ({ isElite: window.__ZERO__.isElite }));
        if (isElite !== false) {
            throw new Error('[tier] invariant-violation: derivation returned Elite despite all facts negative');
        }
        log('[tier] ✓ invariant-violation — settings.tier stripped, isElite=false');

        log('[tier] PASS — 6/6 cases');
        return { key: platformKey, status: 'pass' };
    } catch (err) {
        const msg = err && err.stack ? err.stack : String(err);
        log(`[tier] FAIL ${msg.split('\n')[0]}`);
        throw err;
    } finally {
        if (page) await page.close().catch(() => {});
        if (context) await context.close().catch(() => {});
    }
}

export default run;
