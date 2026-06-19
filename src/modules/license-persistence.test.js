/**
 * License persistence guard — BUILD-GATED (npm run test:license-guard → prebuild).
 *
 * Regression coverage for the 2026-05 "paid Elite license reverts to Free on
 * refresh" incident. A paying user activated Elite, it persisted as
 * {valid:true, plan:"lifetime"}, but on the next content-script Store.load() the
 * license was rebuilt from DEFAULTS to {status:"none"} and the user was stranded
 * on Free — because load() mis-classified a settings-bearing state that lacked a
 * `schemaVersion` (written by background.js activateLicenseKey) as legacy-v1 and
 * ran migrateV1toV2 (which never copied `license`).
 *
 * This file is SELF-CONTAINED and asserts the real Store.load() round trip
 * against an in-memory chrome.storage mock. It is intentionally separate from
 * store.test.js (which has pre-existing settings.tier assertions from the
 * pre-Phase-50 model) so the build gate stays green and meaningful.
 *
 * Run: node --test src/modules/license-persistence.test.js
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

// ---- in-memory chrome.storage.local mock (callback + promise styles) ----
function installChromeMock(initial = {}) {
    const _d = { ...initial };
    globalThis.chrome = {
        storage: {
            local: {
                _d,
                get(keys, cb) {
                    const r = {};
                    if (Array.isArray(keys)) for (const k of keys) r[k] = _d[k];
                    else if (typeof keys === 'string') r[keys] = _d[keys];
                    else Object.assign(r, _d);
                    if (cb) cb(r);
                    return Promise.resolve(r);
                },
                set(items, cb) { Object.assign(_d, items); if (cb) cb(); return Promise.resolve(); },
                remove(keys, cb) { (Array.isArray(keys) ? keys : [keys]).forEach(k => delete _d[k]); if (cb) cb(); return Promise.resolve(); },
            },
            session: { get: () => Promise.resolve({}), set: () => Promise.resolve() },
            onChanged: { addListener: () => {} },
        },
        runtime: { id: 't', lastError: null, getManifest: () => ({ version: '3.5.1' }), sendMessage: () => Promise.resolve({}), onMessage: { addListener: () => {} } },
    };
    return _d;
}
if (typeof globalThis.window === 'undefined') globalThis.window = {};
globalThis.window.addEventListener = () => {};
globalThis.window.removeEventListener = () => {};
globalThis.window.location = { href: 'https://test.local/' };
// navigator is a read-only getter in Node 24 — only define it if truly absent.
if (typeof globalThis.navigator === 'undefined') {
    try { globalThis.navigator = { userAgent: 'Chrome/test' }; } catch (_) { /* read-only — Node already provides one */ }
}
if (typeof globalThis.document === 'undefined') {
    globalThis.document = {
        createElement: () => ({ style: {}, dataset: {}, classList: { add() {}, remove() {} }, addEventListener() {}, appendChild() {}, setAttribute() {}, getAttribute: () => null, remove() {}, querySelector: () => null, querySelectorAll: () => [] }),
        body: { appendChild() {} }, head: { appendChild() {} },
        addEventListener() {}, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], visibilityState: 'visible',
    };
}
if (typeof globalThis.fetch === 'undefined') globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });
// crypto is a read-only getter in Node 24 and already present — only polyfill if absent.
if (typeof globalThis.crypto === 'undefined') {
    try { globalThis.crypto = { randomUUID: () => 'u' + Math.random().toString(36).slice(2), getRandomValues: (a) => a }; } catch (_) { /* read-only — Node provides it */ }
}

const { Store } = await import('./store.js');

const FRESH = () => Date.now() - 60_000; // within 24h grace

async function loadFromStorage(storedState) {
    installChromeMock({ [Store.EXT_KEY || 'sol_paper_trader_v1']: storedState });
    Store.state = null;
    await Store.load();
    return Store.state.settings.license;
}

// ---------------------------------------------------------------------------

test('GUARD: background-shaped paid license (settings present, NO schemaVersion, plaintext key) survives load', async () => {
    const lic = await loadFromStorage({
        // schemaVersion intentionally ABSENT — the exact production trigger
        settings: { license: { key: 'mem_persist01', valid: true, plan: 'lifetime', status: 'completed', lastVerified: FRESH(), expiresAt: null } },
    });
    assert.equal(lic.valid, true, 'license.valid must survive (was wiped to false)');
    assert.equal(lic.plan, 'lifetime', 'plan must survive (was wiped to null)');
    assert.notEqual(lic.status, 'none', 'status must NOT reset to DEFAULTS "none"');
    assert.equal(lic.key, 'mem_persist01', 'plaintext key must NOT be nulled by a failed decrypt');
    assert.equal(Store.isElite(), true, 'derived tier must be elite');
});

test('GUARD: settings-bearing state with schemaVersion undefined keeps instanceId + elite', async () => {
    await loadFromStorage({
        schemaVersion: undefined,
        settings: {
            license: { key: 'mem_keep02', valid: true, plan: 'monthly', status: 'active', lastVerified: FRESH() },
            instanceId: 'inst_keepme_123',
        },
    });
    assert.equal(Store.isElite(), true, 'elite preserved despite missing schemaVersion');
    assert.equal(Store.state.settings.instanceId, 'inst_keepme_123', 'instanceId must not be wiped');
});

test('GUARD: lk_-prefixed plaintext key is not nulled on load', async () => {
    const lic = await loadFromStorage({
        schemaVersion: 14,
        settings: { license: { key: 'lk_legacyplain99', valid: true, plan: 'monthly', status: 'active', lastVerified: FRESH() } },
    });
    assert.equal(lic.key, 'lk_legacyplain99', 'lk_ plaintext key preserved');
    assert.equal(Store.isElite(), true);
});

test('GUARD: encrypted-key round trip (save → fresh load) keeps elite + recovers key', async () => {
    installChromeMock({});
    Store.state = null;
    await Store.load(); // fresh DEFAULTS
    Store.state.settings.license = { key: 'mem_roundtrip03', valid: true, plan: 'annual', status: 'active', lastVerified: FRESH() };
    await Store.save(); // encrypts license.key into the mock storage
    Store.state = null;
    await Store.load(); // decrypt path
    assert.equal(Store.isElite(), true, 'elite survives encrypt→decrypt round trip');
    assert.equal(Store.state.settings.license.key, 'mem_roundtrip03', 'key decrypts back to plaintext');
});

test('GUARD: true legacy v1 (flat, NO settings) migration preserves a license fact', async () => {
    const lic = await loadFromStorage({
        enabled: true, cashSol: 10,
        license: { key: 'mem_v1carry04', valid: true, plan: 'lifetime', status: 'completed', lastVerified: FRESH() },
    });
    assert.equal(lic.valid, true, 'v1 migration must preserve license.valid');
    assert.equal(lic.plan, 'lifetime', 'v1 migration must preserve plan');
    assert.equal(Store.isElite(), true, 'elite preserved through v1 migration');
});

test('GUARD (negative): no license → free (fixes must NOT over-grant elite)', async () => {
    await loadFromStorage({
        schemaVersion: 14,
        settings: { license: { key: null, valid: false, plan: null, status: 'none', lastVerified: null } },
    });
    assert.equal(Store.isElite(), false, 'no license must derive free');
});

test('GUARD (negative): expired-grace license (lastVerified > 24h) → free', async () => {
    await loadFromStorage({
        schemaVersion: 14,
        settings: { license: { key: 'mem_stale05', valid: true, plan: 'monthly', status: 'active', lastVerified: Date.now() - 48 * 3600 * 1000 } },
    });
    assert.equal(Store.isElite(), false, 'license beyond 24h grace must derive free');
});

// ── write-race guards (the v3.5.x popup-activation incident) ─────────────────
// save() is a full-key overwrite. A content-script Store instance holding STALE
// facts (loaded before a popup→background activation) could clobber the fresher
// license/trial another context wrote. These prove save() now preserves the
// newer background-authoritative fact. They FAIL against the pre-fix blind save.

test('GUARD (write-race): a stale content-script save() must NOT clobber a fresher stored valid license', async () => {
    const store = installChromeMock({});
    Store.state = null;
    await Store.load(); // Store.state = DEFAULTS (free)
    // Simulate background writing a FRESH valid license to storage out-of-band:
    store['sol_paper_trader_v1'] = {
        schemaVersion: 14,
        settings: { license: { key: 'mem_fresh_bg', valid: true, plan: 'lifetime', status: 'active', lastVerified: Date.now() } },
    };
    // content-script in-memory license is STALE (pre-activation wiped shape):
    Store.state.settings.license = { key: null, valid: false, plan: null, status: 'none', lastVerified: null };
    await Store.save(); // incidental save (market tick / mode switch) must NOT downgrade
    const stored = store['sol_paper_trader_v1'].settings.license;
    assert.equal(stored.valid, true, 'stored valid license must survive a stale content-script save');
    assert.equal(stored.plan, 'lifetime', 'plan must survive');
    assert.equal(stored.key, 'mem_fresh_bg', 'fresher stored key kept');
});

test('GUARD (write-race): a stale save() must NOT clobber an active stored trial', async () => {
    const store = installChromeMock({});
    Store.state = null;
    await Store.load();
    const future = Date.now() + 7 * 86400000;
    store['sol_paper_trader_v1'] = { schemaVersion: 14, settings: { trial: { activated: true, expiresAt: future, daysLimit: 7 } } };
    Store.state.settings.trial = { activated: false, expiresAt: null }; // stale: no trial
    await Store.save();
    const stored = store['sol_paper_trader_v1'].settings.trial;
    assert.equal(stored.activated, true, 'active stored trial must survive a stale save');
    assert.equal(stored.expiresAt, future, 'trial expiry preserved');
});

test('GUARD (write-race): deactivate tombstone (fresher) DOES override a stored valid license — logout not resurrected', async () => {
    const store = installChromeMock({});
    Store.state = null;
    await Store.load();
    const t0 = Date.now();
    store['sol_paper_trader_v1'] = { schemaVersion: 14, settings: { license: { key: 'mem_old', valid: true, plan: 'lifetime', status: 'active', lastVerified: t0 - 5000 } } };
    // In-memory simulates License.deactivate(): tombstone lastVerified = now (fresher than stored):
    Store.state.settings.license = { key: null, valid: false, plan: null, status: 'none', lastVerified: t0 };
    await Store.save();
    const stored = store['sol_paper_trader_v1'].settings.license;
    assert.equal(stored.valid, false, 'intentional logout (fresher tombstone) must win the merge');
    assert.equal(stored.key, null, 'cleared key must persist (not resurrected)');
    assert.equal(Store.isElite(), false, 'logged-out user derives free');
});
