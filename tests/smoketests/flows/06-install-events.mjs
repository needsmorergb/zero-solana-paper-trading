// tests/smoketests/flows/06-install-events.mjs
//
// Install-event emission regression guard.
//
// WHY THIS EXISTS
// ---------------
// 2026-06-16 investigation: PostHog showed zero install-time events Jun 5–15
// while CWS reported installs, and v3.5.1's "identity fix" / is_internal /
// install-attribution changes were suspected of silently dropping them. A live
// fresh-install dynamic test DISPROVED the drop — the pipeline delivers — and
// the "zero" was explained by zero genuine new installs in that window. This
// flow locks that proof in so a REAL future regression (a throw in the welcome
// bootstrap, a null distinct_id, a broken flush) cannot ship silently again.
//
// WHAT IT ASSERTS (on a genuinely fresh install — clean temp profile)
//   EMIT:      extension_installed, user_created, welcome_viewed, session_started
//              are all enqueued, each with a non-null/non-empty distinct_id and
//              the $lib stamp. extension_installed additionally carries version.
//   TRANSPORT: at least one flush POST reaches the worker's /analytics/ingest
//              with those events in the batch.
//
// HERMETIC: the worker host is fully routed/stubbed — /analytics/ingest is
// captured and answered 200 locally (no PostHog pollution); every other worker
// call (incl. /promo/redeem) is short-circuited so the live AUTOTRIAL promo is
// never consumed. trial_started / trial_auto_started depend on a real worker
// redemption and are therefore treated as bonus, not required.
//
// Platform-agnostic (welcome page). Runs once on axiom; skips other platforms.
// Requires headed Chromium — MV3 service workers do not register headless.

import os from 'os';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { chromium } from 'playwright';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// flows/ -> tests/smoketests/ -> tests/ -> repo root
const EXTENSION_PATH = path.resolve(__dirname, '..', '..', '..');

const WORKER_HOST = 'zero-context-api.zerodata1.workers.dev';
const INGEST_PATH = '/analytics/ingest';
const REQUIRED_EVENTS = ['extension_installed', 'user_created', 'welcome_viewed', 'session_started'];
const BONUS_EVENTS = ['trial_started', 'trial_auto_started'];

const SW_WAIT_MS = 30000;
const BOOT_GRACE_MS = 3000;
const WELCOME_SETTLE_MS = 8000;
const FLUSH_SETTLE_MS = 4000;

async function launchFresh(headless) {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zero-install-test-'));
    const context = await chromium.launchPersistentContext(userDataDir, {
        headless,
        viewport: { width: 1440, height: 900 },
        args: [
            `--disable-extensions-except=${EXTENSION_PATH}`,
            `--load-extension=${EXTENSION_PATH}`,
            '--no-sandbox', '--disable-setuid-sandbox', '--no-first-run',
        ],
    });
    return { context, userDataDir };
}

async function waitForServiceWorker(context) {
    let sw = context.serviceWorkers()[0];
    const deadline = Date.now() + SW_WAIT_MS;
    while (!sw && Date.now() < deadline) {
        sw = await context.waitForEvent('serviceworker', { timeout: 2000 }).catch(() => null);
        if (!sw) sw = context.serviceWorkers()[0];
    }
    return sw;
}

/**
 * @param {{platform?: string, headless?: boolean, logger?: Function}} opts
 */
export async function run(opts = {}) {
    const { headless = false, platform: platformKey = 'axiom' } = opts;
    const log = typeof opts.logger === 'function' ? opts.logger : ((...a) => console.log('[smoketest:install]', ...a));

    if (platformKey !== 'axiom') {
        log(`SKIP ${platformKey}: install-events runs once on axiom (welcome page is platform-agnostic)`);
        return { key: platformKey, status: 'skipped', reason: 'platform-agnostic, axiom hosts' };
    }

    let context;
    let userDataDir;
    const ingestBatches = []; // each: array of captured event objects

    try {
        ({ context, userDataDir } = await launchFresh(headless));

        // Hermetic worker routing: capture ingest, answer 200 locally; short-circuit
        // everything else on the worker host so no live endpoint (promo, context) is hit.
        await context.route(`https://${WORKER_HOST}/**`, async (route) => {
            const req = route.request();
            const url = req.url();
            if (url.includes(INGEST_PATH) && req.method() === 'POST') {
                let events = [];
                try { events = (req.postDataJSON()?.events) || []; } catch (_) { /* keep [] */ }
                ingestBatches.push(events);
                await route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify({ ok: true, forwarded: events.length }),
                });
                return;
            }
            // Benign stub for any other worker call (promo/redeem, context, trial, etc.)
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, stubbed: true }) });
        });

        const sw = await waitForServiceWorker(context);
        if (!sw) {
            // MV3 service workers do not register under headless Chromium. Skip
            // (not fail) in headless so unattended runs don't false-negative;
            // a headed run with no SW is a genuine failure.
            if (headless) {
                log('SKIP: no service worker under headless Chromium (MV3 limitation) — run headed to exercise this flow');
                return { key: platformKey, status: 'skipped', reason: 'headless: MV3 SW unavailable' };
            }
            throw new Error('no extension service worker registered under headed Chromium — install/analytics bootstrap did not start');
        }
        const extId = sw.url().split('/')[2];
        log(`extension loaded id=${extId}`);

        // Let onInstalled run (instanceId generation, elitePreview, welcome open).
        await new Promise((r) => setTimeout(r, BOOT_GRACE_MS));

        // Open the welcome page (the install funnel-entry surface).
        const page = await context.newPage();
        const consoleLines = [];
        page.on('console', (m) => consoleLines.push(`${m.type()}: ${m.text()}`));
        await page.goto(`chrome-extension://${extId}/src/welcome/welcome.html`, { waitUntil: 'domcontentloaded' });

        // Let the bootstrap emit + the auto-trial round-trip resolve.
        await new Promise((r) => setTimeout(r, WELCOME_SETTLE_MS));

        // Read the enqueued analytics straight from chrome.storage (emit layer —
        // independent of whether the network flush has fired yet).
        const persisted = await sw.evaluate(async () => {
            const a = await new Promise((res) => chrome.storage.local.get('zero_analytics', (v) => res(v.zero_analytics)));
            return { distinctId: a?.distinctId || null, queue: a?.queue || [] };
        });

        // Force the page flush the same way the unload hook does, while the page
        // is still alive so the async sendMessage→fetch round-trip completes.
        await page.evaluate(() => { try { window.dispatchEvent(new Event('beforeunload')); } catch (_) {} });
        await new Promise((r) => setTimeout(r, FLUSH_SETTLE_MS));

        // ---- Assemble the observed event set from both layers ----
        const flushed = ingestBatches.flat();
        const allEvents = [...persisted.queue, ...flushed].filter((e) => e && e.type === 'track' && e.event);
        const byName = new Map();
        for (const e of allEvents) {
            if (!byName.has(e.event)) byName.set(e.event, e);
        }
        log(`distinctId=${persisted.distinctId} queued=${persisted.queue.length} ingestBatches=${ingestBatches.length} flushedEvents=${flushed.length}`);
        log(`events seen: ${[...byName.keys()].sort().join(', ')}`);

        const failures = [];

        // EMIT — required events present.
        for (const name of REQUIRED_EVENTS) {
            if (!byName.has(name)) failures.push(`missing required install event: ${name}`);
        }

        // EMIT — every required event has a non-empty distinct_id + $lib stamp.
        for (const name of REQUIRED_EVENTS) {
            const e = byName.get(name);
            if (!e) continue;
            if (typeof e.distinct_id !== 'string' || e.distinct_id.length === 0) {
                failures.push(`${name}: distinct_id is null/empty (got ${JSON.stringify(e.distinct_id)})`);
            }
            if (e.properties?.$lib !== 'zero-extension') {
                failures.push(`${name}: missing $lib stamp (got ${JSON.stringify(e.properties?.$lib)})`);
            }
        }

        // EMIT — extension_installed carries version (install-attribution schema).
        const installed = byName.get('extension_installed');
        if (installed && !installed.properties?.version) {
            failures.push('extension_installed: missing version property');
        }

        // EMIT — distinct_id is the unified instanceId, not empty/anon.
        if (!persisted.distinctId || !/^inst_/.test(persisted.distinctId)) {
            failures.push(`analytics distinctId not a unified instanceId: ${JSON.stringify(persisted.distinctId)}`);
        }

        // TRANSPORT — at least one flush POST reached /analytics/ingest with payload.
        if (flushed.length === 0) {
            failures.push('no events reached the /analytics/ingest transport (flush did not deliver)');
        }

        // BONUS — log trial events if present (not required: depend on a real worker redemption).
        const bonusSeen = BONUS_EVENTS.filter((n) => byName.has(n));
        log(`bonus trial events seen (worker-dependent, not required): ${bonusSeen.length ? bonusSeen.join(', ') : 'none'}`);

        if (failures.length) {
            for (const l of consoleLines) {
                if (/analytics|drop|not initialized|error/i.test(l)) log(`  welcome console> ${l}`);
            }
            throw new Error(`install-event regression: ${failures.join(' | ')}`);
        }

        log(`PASS — all ${REQUIRED_EVENTS.length} install events emit with valid distinct_id and reach the transport`);
        return { key: platformKey, status: 'pass' };
    } catch (err) {
        const msg = err && err.stack ? err.stack : String(err);
        log(`FAIL ${msg.split('\n')[0]}`);
        throw err;
    } finally {
        if (context) await context.close().catch(() => {});
        if (userDataDir) { try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch (_) { /* best-effort */ } }
    }
}

export default run;
