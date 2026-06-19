/**
 * Tests for AttributionBeacon — Phase 39 Plan 03b (VIRAL-03, W10).
 *
 * Coverage:
 *   - W10: idempotency — runOnce called twice fires fetch exactly once.
 *   - On successful match, referrerCode + referrerInstanceId are persisted.
 *   - On fetch reject (network error), function returns reason without throwing
 *     and the attempted-flag remains true (set BEFORE fetch).
 *   - When instanceId is missing or malformed, returns no-instanceId without
 *     flipping the flag.
 *
 * Run: node --test --test-reporter=tap src/modules/core/attribution-beacon.test.js
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

// ---------- Polyfills ----------

if (typeof globalThis.chrome === 'undefined') {
    globalThis.chrome = {
        storage: {
            local: { get: () => Promise.resolve({}), set: () => Promise.resolve() },
            session: { get: () => Promise.resolve({}), set: () => Promise.resolve() },
            onChanged: { addListener: () => { } },
        },
        runtime: { sendMessage: () => { }, onMessage: { addListener: () => { } }, id: 'test' },
    };
}

// ---------- Imports ----------

const { AttributionBeacon } = await import('./attribution-beacon.js');
const { Store } = await import('../store.js');

// ---------- Helpers ----------

let _fetchCalls = [];
let _fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, matched: false }) });

globalThis.fetch = async (...args) => {
    _fetchCalls.push(args);
    return _fetchImpl(...args);
};

function resetStore(opts = {}) {
    const instanceId = 'instanceId' in opts ? opts.instanceId : 'inst_abc_12345678';
    const attempted = opts.attempted === true;
    Store.state = Store.state || {};
    Store.state.settings = Store.state.settings || {};
    Store.state.settings.instanceId = instanceId;
    Store.state.settings.attributionMatchAttempted = attempted;
    Store.state.settings.referrerInstanceId = null;
    Store.state.settings.referrerCode = null;
    Store.state.settings.attributionMatchedAt = null;
    // Stub Store.save to a no-op promise (don't touch chrome.storage in tests).
    Store.save = async () => { };
    _fetchCalls = [];
}

// ---------- Tests ----------

test('W10: runOnce twice → fetch fires exactly once (idempotency)', async () => {
    resetStore();
    _fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, matched: false }) });

    // First call: flag was false → fetch fires
    const first = await AttributionBeacon.runOnce();
    assert.equal(first.skipped, false, 'first call should not skip');
    assert.equal(_fetchCalls.length, 1, 'first call fires fetch exactly once');
    assert.equal(Store.state.settings.attributionMatchAttempted, true, 'flag set after first call');

    // Second call: flag is now true → no fetch
    const second = await AttributionBeacon.runOnce();
    assert.equal(second.skipped, true, 'second call skipped');
    assert.equal(second.reason, 'already-attempted');
    assert.equal(_fetchCalls.length, 1, 'still only one fetch total — second call short-circuits');
});

test('On successful match, referrerCode + referrerInstanceId persisted', async () => {
    resetStore();
    _fetchImpl = async () => ({
        ok: true,
        status: 200,
        json: async () => ({
            ok: true,
            matched: true,
            referrer_code: 'alice',
            referrer_instance_id: 'inst_xyz',
            method: 'fingerprint-exact',
        }),
    });

    const result = await AttributionBeacon.runOnce();
    assert.equal(result.matched, true);
    assert.equal(Store.state.settings.referrerCode, 'alice');
    assert.equal(Store.state.settings.referrerInstanceId, 'inst_xyz');
    assert.equal(typeof Store.state.settings.attributionMatchedAt, 'number');
});

test('On fetch reject (network error), no throw, flag stays true (set before fetch)', async () => {
    resetStore();
    _fetchImpl = async () => { throw new Error('network down'); };

    const result = await AttributionBeacon.runOnce();
    assert.equal(result.skipped, false);
    assert.equal(result.matched, false);
    assert.equal(result.reason, 'fetch-failed-or-non-200');
    assert.equal(Store.state.settings.attributionMatchAttempted, true,
        'flag was set BEFORE fetch — must remain true after fetch fails');

    // Subsequent run also short-circuits (no infinite retry on every boot).
    _fetchCalls = [];
    const second = await AttributionBeacon.runOnce();
    assert.equal(second.skipped, true);
    assert.equal(_fetchCalls.length, 0);
});

test('On non-200 response, returns fetch-failed reason without throwing', async () => {
    resetStore();
    _fetchImpl = async () => ({ ok: false, status: 500, json: async () => ({}) });

    const result = await AttributionBeacon.runOnce();
    assert.equal(result.skipped, false);
    assert.equal(result.matched, false);
    assert.equal(result.reason, 'fetch-failed-or-non-200');
});

test('Missing instanceId → skipped no-instanceId, flag NOT flipped', async () => {
    resetStore({ instanceId: undefined });

    const result = await AttributionBeacon.runOnce();
    assert.equal(result.skipped, true);
    assert.equal(result.reason, 'no-instanceId');
    assert.equal(Store.state.settings.attributionMatchAttempted, false,
        'flag must not be flipped when instanceId is missing — beacon will retry on next boot once instanceId exists');
    assert.equal(_fetchCalls.length, 0, 'no fetch fires without instanceId');
});

test('Malformed instanceId (no inst_ prefix) → skipped no-instanceId', async () => {
    resetStore({ instanceId: 'something-else' });

    const result = await AttributionBeacon.runOnce();
    assert.equal(result.skipped, true);
    assert.equal(result.reason, 'no-instanceId');
    assert.equal(Store.state.settings.attributionMatchAttempted, false);
});

test('Already-attempted on entry → no fetch, returns already-attempted', async () => {
    resetStore({ attempted: true });

    const result = await AttributionBeacon.runOnce();
    assert.equal(result.skipped, true);
    assert.equal(result.reason, 'already-attempted');
    assert.equal(_fetchCalls.length, 0);
});

// ---------- Phase 48 — referral-extended trial ----------

test('Phase 48: response with trial sub-object → Store.applyEntitlement called', async () => {
    resetStore();
    let entitlementResponses = [];
    Store.applyEntitlement = (resp) => { entitlementResponses.push(resp); };
    _fetchImpl = async () => ({
        ok: true,
        status: 200,
        json: async () => ({
            ok: true,
            matched: true,
            referrer_code: 'alice',
            referrer_instance_id: 'inst_xyz',
            method: 'fingerprint-exact',
            tier: 'elite',
            trial: { active: true, daysRemaining: 30, daysLimit: 30, expiresAt: Date.now() + 30 * 86400000, expired: false },
        }),
    });

    const result = await AttributionBeacon.runOnce();
    assert.equal(result.matched, true);
    assert.equal(entitlementResponses.length, 1, 'applyEntitlement called exactly once');
    assert.equal(entitlementResponses[0].trial.daysLimit, 30);
});

test('Phase 48: response WITHOUT trial sub-object → applyEntitlement NOT called', async () => {
    resetStore();
    let entitlementCalls = 0;
    Store.applyEntitlement = () => { entitlementCalls += 1; };
    _fetchImpl = async () => ({
        ok: true,
        status: 200,
        json: async () => ({
            ok: true,
            matched: true,
            referrer_code: 'bob',
            referrer_instance_id: 'inst_q',
            method: 'fingerprint-exact',
            // no trial — invitee's trial didn't exist yet at match time
        }),
    });

    const result = await AttributionBeacon.runOnce();
    assert.equal(result.matched, true);
    assert.equal(entitlementCalls, 0, 'applyEntitlement skipped when worker returns no trial');
});
