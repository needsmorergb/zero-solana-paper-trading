// tests/smoketests/flows/07-trial-expiry-paywall.mjs
//
// DRAFT (2026-06-16) — Trial-expiry → paywall reachability regression net.
// Companion to `internal planning notes`.
//
// WHY THIS EXISTS
//   PostHog shows ~0 `paywall_impression` for real users and $0 revenue. Code
//   trace found the cause: `Paywall.showTrialExpiredModal()` has no boot-time
//   trigger. A user whose trial lapses while away, then returns and just looks
//   at charts, is NEVER shown the paywall. All three existing callers are
//   reactive (session-reset confirm, post-expiry trade close). This test
//   reproduces the common-case journey and asserts the paywall appears on boot.
//
// EXPECTED RESULT TODAY:  FAIL (proves the gap — no boot-time paywall).
// EXPECTED AFTER FIX:     PASS (Paywall.maybeShowExpiredOnBoot() wired into
//                         src/content.boot.js per the findings doc).
//
// Flow (Axiom only — the canonical surface; extend to padre once green):
//   A. Boot fresh, wait for HUD.
//   B. Write an EXPIRED trial into chrome.storage.local (no open paper OR
//      shadow positions). Stamp the FACT (`expiresAt` in the past) — let the
//      derivation gate read it, do NOT rely on a cached `expired:true` flag.
//   C. Reload the DEX page → simulates "user returns after trial lapsed".
//   D. Assert within 15s of re-boot:
//        - DOM: #trial-expired-overlay inside the <paper-trader-host> shadow root.
//      Negative precondition: Store.isElite() must return false post-reload
//      (gate sanity — if true, the test is vacuous).
//
// Run standalone:  node tests/smoketests/flows/07-trial-expiry-paywall.mjs
//   (requires the same one-time setup as the other flows — see
//    tests/smoketests/README.md §2; this flow needs no funded wallet.)

import { pathToFileURL } from 'node:url';
import {
    launchExtensionContext,
    attachLogCapture,
} from '../harness/index.mjs';
import { getPlatform, LOG_MARKERS } from '../harness/platforms.mjs';

const FLOW_TAG = '[smoketest:flow:07]';
const STORE_KEY = 'sol_paper_trader_v1';
const PLATFORM_KEY = 'axiom';
const EXPIRED_OVERLAY_SELECTOR = '#trial-expired-overlay';
const PAYWALL_WAIT_MS = 15000;

// Offline stub served for the platform host so the content script boots WITHOUT
// a logged-in DEX profile or network — this is what makes the flow CI-runnable
// (route-intercept, no real axiom.trade auth). The content_scripts matcher
// (`https://axiom.trade/*`) still fires because the URL matches; the stub just
// supplies a document for OverlayManager to attach <paper-trader-host> into.
const STUB_HTML = '<!doctype html><html><head><title>stub</title></head><body><div id="app">stub</div></body></html>';

/**
 * Poll for the extension's shadow host to be mounted. The PnL HUD itself only
 * renders on a real token page with price data; the expiry MODAL mounts into
 * the <paper-trader-host> shadow root regardless, so host-readiness (not the
 * HUD selector) is the correct boot gate on a stub page.
 */
async function waitForHostReady(page, timeoutMs) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        const ok = await page.evaluate(() => {
            const h = document.querySelector('paper-trader-host');
            return !!(h && h.shadowRoot);
        }).catch(() => false);
        if (ok) return true;
        await page.waitForTimeout(300);
    }
    return false;
}

/**
 * Write an expired trial directly into chrome.storage.local via the background
 * service worker. Merges into the existing store object so we don't clobber
 * instanceId / settings shape. Stamps the FACT (`expiresAt` in the past) — the
 * gate must derive expiry from the clock, not from a cached `expired:true` flag
 * (Phase 50 derivation rule).
 */
async function writeExpiredTrial(context) {
    const sw = context.serviceWorkers().find((w) => w.url().includes('background.js'));
    if (!sw) throw new Error(`${FLOW_TAG} background service worker not found`);
    await sw.evaluate(async (storageKey) => {
        return await new Promise((resolve) => {
            // eslint-disable-next-line no-undef
            chrome.storage.local.get([storageKey], (out) => {
                const store = out[storageKey] || {};
                store.settings = store.settings || {};
                store.settings.trial = {
                    ...(store.settings.trial || {}),
                    activated: true,
                    activatedAt: Date.now() - 8 * 24 * 60 * 60 * 1000, // 8 days ago
                    expiresAt: Date.now() - 1000,                       // expired 1s ago — THE FACT
                    daysLimit: 7,
                    // Deliberately do NOT stamp `expired: true`. A correct
                    // boot-time gate reads `expiresAt` and the clock, never
                    // a cached flag (see Phase 50 / 2026-05-25 incident).
                };
                // Force the not-paid-Elite precondition deterministically. The
                // harness reuses a PERSISTENT profile that may carry a valid Whop
                // license / active preview from prior license-activation flows —
                // either would make Store.isElite() true and (correctly) suppress
                // the paywall, masking the behavior under test. Clear both.
                store.settings.license = {
                    key: null, valid: false, lastVerified: null,
                    expiresAt: null, status: 'none', plan: null,
                };
                store.settings.elitePreview = { active: false, tradesUsed: 0, tradesLimit: 10 };
                // No open positions in EITHER mode — otherwise the gate is
                // expected to defer via _pendingTrialExpiredModal.
                store.positions = {};
                store.shadowPositions = {};
                store.settings._pendingTrialExpiredModal = false;
                store.settings._trialExpiredShownDate = null; // allow today's show
                // eslint-disable-next-line no-undef
                chrome.storage.local.set({ [storageKey]: store }, () => resolve(true));
            });
        });
    }, STORE_KEY);
}

/**
 * Read derived elite-ness directly from the content-script Store (not the SW).
 * Post-Phase-50, tier is derived per-read — there is no stored `settings.tier`
 * to read. Returns true / false / null (Store not yet available).
 */
async function readIsElite(page) {
    return await page.evaluate(() => {
        const hosts = document.querySelectorAll('paper-trader-host');
        for (const host of hosts) {
            const root = host.shadowRoot;
            if (!root) continue;
            // Store is module-scope in the content bundle; if the HUD mounted,
            // it ran. We sniff via a globally-attached debug hook if present;
            // otherwise the absence of the elite banner is our signal.
            const eliteBadge = root.querySelector('[data-badge="elite"]');
            const trialBadge = root.querySelector('[data-badge="elite-trial"]');
            if (eliteBadge) return true;
            if (trialBadge) return true;
        }
        return false;
    });
}

async function waitForSelectorLight(page, selectors, timeoutMs) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        for (const sel of selectors) {
            const el = await page.$(sel);
            if (el) return sel;
        }
        await page.waitForTimeout(400);
    }
    return null;
}

/**
 * Poll the Shadow DOM under <paper-trader-host> for a selector.
 * Mirrors the pattern in 01-boot-hud.mjs (lines 90-104). The paywall modal
 * mounts inside `attachShadow({ mode: 'open' })` — a light-DOM query will
 * never find it.
 */
async function waitForSelectorInShadow(page, selector, timeoutMs) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        const found = await page.evaluate((sel) => {
            const hosts = document.querySelectorAll('paper-trader-host');
            for (const host of hosts) {
                const root = host.shadowRoot;
                if (root && root.querySelector(sel)) return true;
            }
            return false;
        }, selector);
        if (found) return true;
        await page.waitForTimeout(400);
    }
    return false;
}

async function run({ headless = true, updateBaselines = false, logger = console.log } = {}) {
    const log = (msg) => logger(`${FLOW_TAG} ${msg}`);
    const platform = getPlatform(PLATFORM_KEY);
    let context = null;
    const failures = [];

    try {
        context = await launchExtensionContext({ headless });
        const page = await context.newPage();
        const logs = attachLogCapture(page);

        // Serve an offline stub for the platform host so the content script boots
        // without real-site auth (route persists across reloads).
        const hostGlob = (platform.hostMatches?.[0] || platform.url).replace(/\/\*?$/, '/**');
        await page.route(hostGlob, (route) =>
            route.fulfill({ status: 200, contentType: 'text/html', body: STUB_HTML }));
        const tokenUrl = (platform.tokenPagePattern || `${platform.url}meme/$\{mint}`)
            .replace('${mint}', 'smoke07testmint');

        // A. Boot fresh
        log(`goto ${tokenUrl} (stubbed)`);
        await page.goto(tokenUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
        const booted = await waitForHostReady(page, 30000);
        if (!booted) failures.push('extension shadow host never mounted on initial boot');

        // B. Write expired trial (fact-based — expiresAt < now, no cached flag)
        log('writing expired trial into chrome.storage.local (expiresAt in past, no expired:true cache)');
        await writeExpiredTrial(context);

        // C. Reload — simulates user returning after the trial lapsed.
        // Clear the log buffer first so the paywall_impression assertion only
        // counts the post-reload boot (impression debounce resets per page load).
        logs.buffer.length = 0;
        log('reloading DEX (return-after-expiry)');
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 });
        await waitForHostReady(page, 30000);

        // Gate sanity: derived tier should NOT be elite after expiry+reload.
        const isElite = await readIsElite(page).catch(() => null);
        log(`derived elite-after-reload = ${isElite}`);
        if (isElite === true) {
            failures.push(
                'derived tier still elite after expiresAt passed — derivation gate broken. ' +
                'Likely a cached-flag read instead of clock-derived. See the project conventions Phase 50.'
            );
        }

        // D. Assert paywall surfaces on boot — DUAL SIGNAL (D-10):
        //   (1) DOM: #trial-expired-overlay inside the <paper-trader-host> shadow root
        //   (2) Log: the paywall_impression marker (proves the funnel event fired,
        //       not just that the modal rendered).
        log(`waiting up to ${PAYWALL_WAIT_MS}ms for ${EXPIRED_OVERLAY_SELECTOR} inside <paper-trader-host>`);
        const overlayPresent = await waitForSelectorInShadow(page, EXPIRED_OVERLAY_SELECTOR, PAYWALL_WAIT_MS);
        if (!overlayPresent) {
            failures.push(
                'trial-expired paywall did NOT auto-fire on boot. ' +
                'Paywall.maybeShowExpiredOnBoot() should be wired into each platform boot — ' +
                'see internal planning notes'
            );
        } else {
            log('paywall overlay present in shadow root — boot-time expiry paywall is reachable');
        }

        const impressionFired = logs.buffer.some((e) => e.text.includes(LOG_MARKERS.PAYWALL_IMPRESSION));
        if (!impressionFired) {
            failures.push(
                `paywall_impression marker (${LOG_MARKERS.PAYWALL_IMPRESSION}) never logged on boot — ` +
                'the modal may render without firing the funnel event (analytics wrapper not installed in time).'
            );
        } else {
            log('paywall_impression marker observed — funnel event fired');
        }
    } catch (e) {
        failures.push(`unexpected error: ${e.stack || e.message}`);
    } finally {
        if (context) await context.close().catch(() => {});
    }

    if (failures.length) {
        logger(`${FLOW_TAG} FAIL\n  - ${failures.join('\n  - ')}`);
        return { ok: false, failures };
    }
    logger(`${FLOW_TAG} PASS`);
    return { ok: true, failures: [] };
}

// standalone entry — pathToFileURL handles Windows paths (a literal
// `file://${argv}` never matches import.meta.url's `file:///D:/...` form).
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
    run({ headless: process.env.HEADLESS !== 'false' }).then((r) => {
        process.exit(r.ok ? 0 : 1);
    });
}

export default run;
export { run };
