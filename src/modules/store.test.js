/**
 * Tests for Store — Phase 42 Finding D defensive paid-Elite downgrade guard.
 *
 * Coverage: 9 scenarios covering all legitimate + illegitimate transitions
 * through Store.applyEntitlement(). The guard distinguishes:
 *   - Founders: lifetime, immutable through applyEntitlement
 *   - Paid Monthly/Annual: can transition between paid plans, blocked from
 *     silent downgrade to free
 *   - Trial Elite: license.valid=false, can legitimately expire to free
 *   - Free: can legitimately upgrade to any paid plan
 *
 * Run: node --test src/modules/store.test.js
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

// ---------- Polyfills ----------

if (typeof globalThis.chrome === 'undefined') {
    globalThis.chrome = {
        storage: {
            local: {
                _data: {},
                get: function (keys, cb) {
                    const result = {};
                    if (Array.isArray(keys)) {
                        for (const k of keys) result[k] = this._data[k];
                    } else if (typeof keys === 'string') {
                        result[keys] = this._data[keys];
                    } else if (keys === null) {
                        Object.assign(result, this._data);
                    }
                    if (cb) cb(result);
                    return Promise.resolve(result);
                },
                set: function (items, cb) {
                    Object.assign(this._data, items);
                    if (cb) cb();
                    return Promise.resolve();
                },
            },
            session: { get: () => Promise.resolve({}), set: () => Promise.resolve() },
            onChanged: { addListener: () => {} },
        },
        runtime: {
            sendMessage: () => Promise.resolve({}),
            onMessage: { addListener: () => {} },
            id: 'test',
            getManifest: () => ({ version: '3.4.2' }),
            lastError: null,
        },
    };
}
if (typeof globalThis.document === 'undefined') {
    // Stub minimal DOM so post-applyEntitlement fire-and-forget paths
    // (share-card-modal import on first-time elite activation, Phase 39)
    // don't throw 'document is not defined' as unhandled rejections.
    globalThis.document = {
        createElement: () => ({
            style: {}, dataset: {}, classList: { add() {}, remove() {} },
            addEventListener() {}, appendChild() {}, removeChild() {},
            querySelector: () => null, querySelectorAll: () => [],
            setAttribute() {}, getAttribute: () => null, remove() {},
        }),
        body: { appendChild() {}, removeChild() {} },
        head: { appendChild() {} },
        addEventListener() {}, removeEventListener() {},
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        visibilityState: 'visible',
    };
}
if (typeof globalThis.window === 'undefined') globalThis.window = {};
globalThis.window.addEventListener = () => {};
globalThis.window.removeEventListener = () => {};
globalThis.window.location = { href: 'https://test.local/' };
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });
if (typeof globalThis.navigator === 'undefined') {
    globalThis.navigator = { userAgent: 'Chrome/test' };
}
if (typeof globalThis.crypto === 'undefined') {
    globalThis.crypto = { randomUUID: () => 'test-uuid-' + Math.random().toString(36).slice(2, 10) };
}

// ---------- Imports ----------

const { Store } = await import('./store.js');

// ---------- console.warn spy ----------

const _warnCalls = [];
const _origWarn = console.warn;
console.warn = (...args) => {
    _warnCalls.push(args);
    // also forward so test output isn't silent on real warnings
    if (process.env.STORE_TEST_VERBOSE) _origWarn(...args);
};
function resetWarn() { _warnCalls.length = 0; }
function blockWarnings() {
    return _warnCalls.filter((args) => {
        const msg = String(args[0] || '');
        return msg.includes('[Store.applyEntitlement]') && msg.includes('BLOCKED');
    });
}

// ---------- State helpers ----------

function freshSettings(overrides = {}) {
    // D3 (Phase 50): state.settings.tier is no longer stored — tier is DERIVED
    // from license/trial/elitePreview facts. Fixtures must not carry it; tests
    // assert the derived value via derivedTier() below.
    return {
        license: { key: null, valid: false, lastVerified: null, expiresAt: null, status: 'none', plan: null },
        trial: { promoCode: null, activated: false, activatedAt: null, daysRemaining: 0, expiresAt: null, expired: false, expiredAt: null },
        elitePreview: { active: false, tradesUsed: 0, tradesLimit: 10 },
        entitlement: null,
        instanceId: 'inst_test_x',
        ...overrides,
    };
}

function asFounders() {
    return freshSettings({
        license: { key: 'mem_founders_test', valid: true, lastVerified: Date.now(), expiresAt: null, status: 'active', plan: 'founders' },
    });
}
function asAnnual() {
    return freshSettings({
        license: { key: 'mem_annual_test', valid: true, lastVerified: Date.now(), expiresAt: Date.now() + 365 * 86400 * 1000, status: 'active', plan: 'annual' },
    });
}
function asMonthly() {
    return freshSettings({
        license: { key: 'mem_monthly_test', valid: true, lastVerified: Date.now(), expiresAt: Date.now() + 30 * 86400 * 1000, status: 'active', plan: 'monthly' },
    });
}
function asTrialElite() {
    return freshSettings({
        license: { key: null, valid: false, lastVerified: null, expiresAt: null, status: 'none', plan: null },
        trial: { promoCode: 'AUTOTRIAL_WELCOME', activated: true, activatedAt: Date.now() - 86400 * 1000, daysRemaining: 6, expiresAt: Date.now() + 6 * 86400 * 1000, expired: false, expiredAt: null },
    });
}
function asFree() {
    return freshSettings();
}

function prepareStore(settings) {
    Store.state = {
        settings,
        session: { activeAlerts: [] },
        shadowSession: { activeAlerts: [] },
    };
    Store.save = async () => {};
    resetWarn();
}

// D3 (Phase 50): tier is derived, not stored. Tests assert this derived value
// (Store.isElite() ⇒ 'elite' when a valid license OR active trial OR active
// preview is present) instead of the removed settings.tier field.
function derivedTier() {
    return Store.isElite() ? 'elite' : 'free';
}

function snapshotState() {
    return JSON.parse(JSON.stringify({
        tier: derivedTier(),
        licensePlan: Store.state.settings.license?.plan,
        licenseValid: Store.state.settings.license?.valid,
        entitlementPlan: Store.state.settings.entitlement?.plan ?? null,
    }));
}

// ─────────────────────────────────────────────────────────────────────────────

test('1. Founders + {tier:free} → BLOCKED, state unchanged, warn fired', () => {
    prepareStore(asFounders());
    const before = snapshotState();
    Store.applyEntitlement({ tier: 'free' });
    const after = snapshotState();
    assert.deepEqual(after, before, 'state must not change');
    assert.equal(blockWarnings().length, 1, 'one block warning should fire');
});

test('2. Founders + {tier:elite, membership:{plan:monthly}} → BLOCKED', () => {
    prepareStore(asFounders());
    const before = snapshotState();
    Store.applyEntitlement({ tier: 'elite', membership: { plan: 'monthly' } });
    const after = snapshotState();
    assert.deepEqual(after, before, 'state must not change');
    assert.equal(blockWarnings().length, 1, 'one block warning should fire');
});

test('3. Founders + {tier:elite, membership:{plan:founders}} → allowed (idempotent re-confirm)', () => {
    prepareStore(asFounders());
    Store.applyEntitlement({
        tier: 'elite',
        membership: { plan: 'founders', features: { professor: true } },
    });
    assert.equal(derivedTier(), 'elite');
    assert.equal(Store.state.settings.entitlement.plan, 'founders');
    assert.equal(blockWarnings().length, 0, 'no block warning');
});

test('4. Annual + {tier:free} (paid, non-trial) → BLOCKED', () => {
    prepareStore(asAnnual());
    const before = snapshotState();
    Store.applyEntitlement({ tier: 'free' });
    const after = snapshotState();
    assert.deepEqual(after, before, 'state must not change');
    assert.equal(blockWarnings().length, 1, 'one block warning should fire');
});

test('5. Annual + {tier:elite, membership:{plan:monthly}} → allowed (self-serve downgrade)', () => {
    prepareStore(asAnnual());
    Store.applyEntitlement({
        tier: 'elite',
        membership: { plan: 'monthly', features: {} },
    });
    assert.equal(derivedTier(), 'elite');
    assert.equal(Store.state.settings.entitlement.plan, 'monthly');
    // license.plan is NOT touched by applyEntitlement (only License.verify does that)
    assert.equal(Store.state.settings.license.plan, 'annual', 'license.plan unchanged by applyEntitlement');
    assert.equal(blockWarnings().length, 0);
});

test('6. Monthly + {tier:elite, membership:{plan:annual}} → allowed (upgrade)', () => {
    prepareStore(asMonthly());
    Store.applyEntitlement({
        tier: 'elite',
        membership: { plan: 'annual', features: {} },
    });
    assert.equal(derivedTier(), 'elite');
    assert.equal(Store.state.settings.entitlement.plan, 'annual');
    assert.equal(blockWarnings().length, 0);
});

test('7. Monthly + {tier:elite, membership:{plan:founders}} → allowed (upgrade to lifetime)', () => {
    prepareStore(asMonthly());
    Store.applyEntitlement({
        tier: 'elite',
        membership: { plan: 'founders', features: {} },
    });
    assert.equal(derivedTier(), 'elite');
    assert.equal(Store.state.settings.entitlement.plan, 'founders');
    assert.equal(blockWarnings().length, 0);
});

test('8. Trial-Elite + {tier:free, trial:{expired:true}} → allowed (legitimate trial expiry)', () => {
    prepareStore(asTrialElite());
    // D3 (Phase 50): the timestamp is the fact. A real expiry response carries the
    // (now past) expiresAt — applyEntitlement merges it, and derivedTier() flips to
    // 'free' because Date.now() >= trial.expiresAt (the `expired` flag is advisory).
    Store.applyEntitlement({
        tier: 'free',
        trial: { active: false, expired: true, daysRemaining: 0, expiresAt: Date.now() - 1000 },
    });
    assert.equal(derivedTier(), 'free', 'tier derives to free once expiresAt is in the past');
    assert.equal(Store.state.settings.trial.expired, true);
    assert.equal(blockWarnings().length, 0, 'trial expiry must not be blocked');
});

test('9. Free + {tier:elite, membership:{plan:monthly}} → allowed (new subscription)', () => {
    prepareStore(asFree());
    Store.applyEntitlement({
        tier: 'elite',
        membership: { plan: 'monthly', features: { professor: true } },
    });
    // D3 (Phase 50): applyEntitlement records the entitlement block but does NOT
    // set license.valid — that's License.verify/activateLicenseKey's job. So the
    // derived tier stays 'free' here; the meaningful assertions are that the
    // entitlement was persisted and the write was NOT blocked ("allowed").
    assert.equal(Store.state.settings.entitlement.plan, 'monthly');
    assert.equal(derivedTier(), 'free', 'entitlement record alone does not grant license-tier');
    assert.equal(blockWarnings().length, 0);
});

// ─── Bonus edge cases that fell out of the design ────────────────────────────

test('10. Founders + {tier:elite, membership:{plan:null}} → BLOCKED (wouldNullPlan)', () => {
    prepareStore(asFounders());
    const before = snapshotState();
    Store.applyEntitlement({ tier: 'elite', membership: { plan: null, features: {} } });
    const after = snapshotState();
    assert.deepEqual(after, before, 'state must not change');
    assert.equal(blockWarnings().length, 1);
});

test('11. Founders + bare {tier:elite} (no membership) → allowed (tier-only confirmation)', () => {
    prepareStore(asFounders());
    Store.applyEntitlement({ tier: 'elite' });
    assert.equal(derivedTier(), 'elite');
    assert.equal(Store.state.settings.license.plan, 'founders', 'license unchanged');
    assert.equal(blockWarnings().length, 0, 'bare confirmation must not block');
});

test('12. Annual + bare {tier:elite} (no membership) → allowed', () => {
    prepareStore(asAnnual());
    Store.applyEntitlement({ tier: 'elite' });
    assert.equal(derivedTier(), 'elite');
    assert.equal(blockWarnings().length, 0);
});

test('13. Paid Monthly + response with response.license.plan (not membership.plan) for downgrade-to-founders → allowed', () => {
    // Confirms responsePlan fallback to response.license.plan works
    prepareStore(asMonthly());
    Store.applyEntitlement({
        tier: 'elite',
        license: { plan: 'founders' },
    });
    assert.equal(derivedTier(), 'elite');
    assert.equal(blockWarnings().length, 0);
});

test('14. Empty response → no-op, no warn', () => {
    prepareStore(asMonthly());
    const before = snapshotState();
    Store.applyEntitlement({});
    const after = snapshotState();
    assert.deepEqual(after, before);
    assert.equal(blockWarnings().length, 0);
});

test('15. Null response → no-op, no warn', () => {
    prepareStore(asMonthly());
    const before = snapshotState();
    Store.applyEntitlement(null);
    const after = snapshotState();
    assert.deepEqual(after, before);
    assert.equal(blockWarnings().length, 0);
});
