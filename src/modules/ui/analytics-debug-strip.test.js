/**
 * Tests for AnalyticsDebugStrip — Phase 40 Plan 04 (FUNL-06).
 *
 * Coverage:
 * - init() respects settings.analyticsDebugOverlay flag (off → no mount, on → mount)
 * - mount() monkey-patches analytics.track and analytics.flush, storing originals (_origTrack / _origFlush)
 * - Observer is PASSIVE — _record never recurses into analytics.track (recursion guard, D-21)
 * - Ring buffer caps at RING_BUFFER_MAX (50)
 * - Counters aggregate per event-name
 * - unmount() restores original analytics.track and analytics.flush references
 * - unmount() clears the flush probe interval
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

// ---------- Polyfills ----------

if (typeof globalThis.chrome === 'undefined') {
    globalThis.chrome = {
        storage: {
            local: { get: () => Promise.resolve({}), set: () => Promise.resolve() },
            session: { get: () => Promise.resolve({}), set: () => Promise.resolve() },
            onChanged: { addListener: () => {} },
        },
        runtime: {
            sendMessage: () => {},
            onMessage: { addListener: () => {} },
            id: 'test',
            getManifest: () => ({ version: '3.3.0' }),
        },
    };
}

function makeFakeContainer() {
    const children = [];
    return {
        appendChild: (el) => { children.push(el); el.parentNode = { removeChild: (c) => { const i = children.indexOf(c); if (i >= 0) children.splice(i, 1); } }; return el; },
        removeChild: (el) => { const i = children.indexOf(el); if (i >= 0) children.splice(i, 1); },
        querySelector: () => null,
        _children: children,
    };
}

function makeFakeElement() {
    const kids = {};
    const self = {
        style: {},
        dataset: {},
        setAttribute() {},
        appendChild(c) { c.parentNode = self; return c; },
        removeChild() {},
        querySelector(sel) {
            if (!kids[sel]) {
                kids[sel] = { textContent: '', innerHTML: '', style: {} };
            }
            return kids[sel];
        },
        querySelectorAll: () => [],
        get innerHTML() { return self._innerHTML || ''; },
        set innerHTML(v) { self._innerHTML = v; },
    };
    return self;
}

if (typeof globalThis.document === 'undefined') {
    globalThis.document = {
        createElement: () => makeFakeElement(),
        body: { appendChild() {}, removeChild() {} },
    };
}

if (typeof globalThis.window === 'undefined') globalThis.window = {};

// Spy on clearInterval / setInterval
const _intervalHandles = [];
const _clearedHandles = [];
globalThis.setInterval = (fn, ms) => {
    const h = { fn, ms, id: _intervalHandles.length + 1 };
    _intervalHandles.push(h);
    return h;
};
globalThis.clearInterval = (h) => { _clearedHandles.push(h); };

// ---------- Imports ----------

const { Store } = await import('../store.js');
const { analytics } = await import('../analytics.js');
const stripModule = await import('./analytics-debug-strip.js');
const { AnalyticsDebugStrip, RING_BUFFER_MAX } = stripModule;
const { OverlayManager } = await import('./overlay.js');

// ---------- Helpers ----------

function setupStore({ overlayOn = false } = {}) {
    Store.state = Store.state || {};
    Store.state.settings = Store.state.settings || {};
    Store.state.settings.analyticsDebugOverlay = overlayOn;
    Store.state.settings.tier = 'free';
}

function stubOverlayContainer() {
    const container = makeFakeContainer();
    OverlayManager.getContainer = () => container;
    return container;
}

function resetStrip() {
    // Hard reset module state between tests
    if (AnalyticsDebugStrip._mounted) {
        try { AnalyticsDebugStrip.unmount(); } catch (_) {}
    }
    AnalyticsDebugStrip._ring = [];
    AnalyticsDebugStrip._counters = {};
    AnalyticsDebugStrip._flushStatus = { last: null, queueSize: 0, lastResult: 'idle' };
}

function ensureAnalyticsReady() {
    if (!analytics._initialized) {
        analytics._initialized = true;
        analytics._distinctId = 'test_distinct';
    }
}

// ---------- Tests ----------

test('init() does nothing when settings.analyticsDebugOverlay is false', () => {
    resetStrip();
    setupStore({ overlayOn: false });
    stubOverlayContainer();
    AnalyticsDebugStrip.init();
    assert.equal(AnalyticsDebugStrip._mounted, false);
    assert.equal(AnalyticsDebugStrip._origTrack, null);
});

test('init() calls mount() when settings.analyticsDebugOverlay is true', () => {
    resetStrip();
    setupStore({ overlayOn: true });
    stubOverlayContainer();
    AnalyticsDebugStrip.init();
    assert.equal(AnalyticsDebugStrip._mounted, true);
    resetStrip();
});

test('mount() monkey-patches analytics.track and analytics.flush, storing originals (_origTrack/_origFlush)', () => {
    resetStrip();
    setupStore({ overlayOn: true });
    stubOverlayContainer();
    const originalTrack = analytics.track;
    const originalFlush = analytics.flush;
    AnalyticsDebugStrip.mount();
    assert.notEqual(AnalyticsDebugStrip._origTrack, null);
    assert.notEqual(AnalyticsDebugStrip._origFlush, null);
    assert.notEqual(analytics.track, originalTrack);
    assert.notEqual(analytics.flush, originalFlush);
    resetStrip();
});

test('Observer is PASSIVE — emitting one event does not recurse into analytics.track', () => {
    resetStrip();
    setupStore({ overlayOn: true });
    stubOverlayContainer();
    ensureAnalyticsReady();

    // Instrument: count how many times the underlying _enqueue runs
    let enqueueCount = 0;
    const origEnqueue = analytics._enqueue.bind(analytics);
    analytics._enqueue = (evt) => { enqueueCount++; return origEnqueue(evt); };

    AnalyticsDebugStrip.mount();
    analytics.track('test_event_passive', { foo: 'bar' });

    // Restore _enqueue before assertion (so we never poison other tests)
    analytics._enqueue = origEnqueue;

    assert.equal(enqueueCount, 1, 'Observer must not cause a second track/enqueue (recursion)');
    resetStrip();
});

test('Ring buffer caps at RING_BUFFER_MAX (50)', () => {
    resetStrip();
    setupStore({ overlayOn: true });
    stubOverlayContainer();
    ensureAnalyticsReady();
    AnalyticsDebugStrip.mount();
    for (let i = 0; i < 75; i++) analytics.track('evt_' + i, {});
    assert.equal(RING_BUFFER_MAX, 50);
    assert.equal(AnalyticsDebugStrip._ring.length, 50);
    resetStrip();
});

test('Counters increment per event-name', () => {
    resetStrip();
    setupStore({ overlayOn: true });
    stubOverlayContainer();
    ensureAnalyticsReady();
    AnalyticsDebugStrip.mount();
    analytics.track('a', {});
    analytics.track('a', {});
    analytics.track('a', {});
    analytics.track('b', {});
    analytics.track('b', {});
    assert.equal(AnalyticsDebugStrip._counters.a, 3);
    assert.equal(AnalyticsDebugStrip._counters.b, 2);
    resetStrip();
});

test('unmount() restores original analytics.track and analytics.flush', () => {
    resetStrip();
    setupStore({ overlayOn: true });
    stubOverlayContainer();
    const originalTrack = analytics.track;
    const originalFlush = analytics.flush;
    AnalyticsDebugStrip.mount();
    AnalyticsDebugStrip.unmount();
    assert.equal(analytics.track, originalTrack);
    assert.equal(analytics.flush, originalFlush);
    assert.equal(AnalyticsDebugStrip._origTrack, null);
    assert.equal(AnalyticsDebugStrip._origFlush, null);
});

test('unmount() clears the flush probe interval', () => {
    resetStrip();
    setupStore({ overlayOn: true });
    stubOverlayContainer();
    const beforeCleared = _clearedHandles.length;
    AnalyticsDebugStrip.mount();
    const timerHandle = AnalyticsDebugStrip._flushTimer;
    assert.notEqual(timerHandle, null);
    AnalyticsDebugStrip.unmount();
    assert.ok(_clearedHandles.length > beforeCleared, 'clearInterval should have been called');
    assert.ok(_clearedHandles.includes(timerHandle), 'clearInterval was called with the flush-probe handle');
});

test('_record never calls analytics.track (recursion guard, D-21)', () => {
    resetStrip();
    setupStore({ overlayOn: true });
    stubOverlayContainer();
    ensureAnalyticsReady();
    AnalyticsDebugStrip.mount();

    // Replace analytics.track with a fail-on-call stub while invoking _record directly.
    const patched = analytics.track;
    let invokedDuringRecord = 0;
    analytics.track = () => { invokedDuringRecord++; };
    try {
        AnalyticsDebugStrip._record('passive_event', { ok: true });
    } finally {
        analytics.track = patched;
    }
    assert.equal(invokedDuringRecord, 0, '_record must never CALL analytics.track');
    resetStrip();
});

// ---------- CR-03: reference-equality guarded unmount (Phase 40 Plan 07) ----------

test('unmount leaves chain intact when a third-party wrapper was installed after mount', () => {
    resetStrip();
    setupStore({ overlayOn: true });
    stubOverlayContainer();
    ensureAnalyticsReady();

    AnalyticsDebugStrip.mount();

    // After mount, a third party wraps analytics.track (e.g. session-replay capture).
    const thirdPartyOrig = analytics.track;
    let thirdPartyCalled = 0;
    analytics.track = function (n, p) { thirdPartyCalled++; return thirdPartyOrig.call(analytics, n, p); };
    const thirdPartyWrapper = analytics.track;

    // Capture console.warn output.
    const origWarn = console.warn;
    const warns = [];
    console.warn = (...args) => warns.push(args.join(' '));

    try {
        AnalyticsDebugStrip.unmount();
        // Chain must be left intact — third-party wrapper still outermost.
        assert.equal(analytics.track, thirdPartyWrapper, 'analytics.track must NOT be clobbered by unmount');
        // A warn must have been emitted explaining we left the chain intact.
        const hit = warns.some((w) => w.includes('leaves chain intact'));
        assert.ok(hit, `expected a console.warn containing "leaves chain intact", got: ${JSON.stringify(warns)}`);
        // _origTrack is cleared either way (we're done with our hold on it).
        assert.equal(AnalyticsDebugStrip._origTrack, null);
    } finally {
        console.warn = origWarn;
        // Restore raw analytics.track for downstream tests by walking past the third-party wrapper.
        analytics.track = thirdPartyOrig;
        resetStrip();
    }
});

test('unmount leaves flush chain intact when a third-party wrapper was installed after mount', async () => {
    resetStrip();
    setupStore({ overlayOn: true });
    stubOverlayContainer();
    ensureAnalyticsReady();

    AnalyticsDebugStrip.mount();

    const thirdPartyFlushOrig = analytics.flush;
    let thirdPartyFlushCalled = 0;
    analytics.flush = async function () { thirdPartyFlushCalled++; return thirdPartyFlushOrig.call(analytics); };
    const thirdPartyFlushWrapper = analytics.flush;

    const origWarn = console.warn;
    const warns = [];
    console.warn = (...args) => warns.push(args.join(' '));

    try {
        AnalyticsDebugStrip.unmount();
        assert.equal(analytics.flush, thirdPartyFlushWrapper, 'analytics.flush must NOT be clobbered by unmount');
        const hit = warns.some((w) => w.includes('leaves chain intact'));
        assert.ok(hit, `expected a console.warn containing "leaves chain intact", got: ${JSON.stringify(warns)}`);
        assert.equal(AnalyticsDebugStrip._origFlush, null);
    } finally {
        console.warn = origWarn;
        analytics.flush = thirdPartyFlushOrig;
        resetStrip();
    }
});
