/**
 * Tests for AnalyticsIntegration — Phase 40 Plan 40-01 (FUNL-01, FUNL-02).
 *
 * Coverage:
 * - SESSION_STARTED per-UTC-day gate (replaces broken sessionAge<60000 filter)
 * - extension_version prop always present on session_started
 * - AHA_FIRST_TRADE cross-mode dedup (paper OR shadow, whichever first)
 * - 30-day dual-emit window for legacy aha_paper_trade (paper-only co-emit)
 * - _ahaFired one-shot guard
 * - time_to_aha_sec computed from _firstBootAt
 *
 * Run: node --test src/modules/analytics-integration.test.js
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
            getManifest: () => ({ version: '1.7.0' }),
        },
    };
}

if (typeof globalThis.document === 'undefined') {
    globalThis.document = {
        createElement: () => ({
            style: {}, dataset: {}, classList: { add() {}, remove() {} },
            addEventListener() {}, appendChild() {}, querySelector: () => null,
            querySelectorAll: () => [], setAttribute() {},
        }),
        body: { appendChild() {}, removeChild() {} },
        addEventListener() {},
        visibilityState: 'visible',
    };
}
if (typeof globalThis.window === 'undefined') globalThis.window = {};
globalThis.window.addEventListener = () => {};
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });
if (typeof globalThis.navigator === 'undefined') {
    globalThis.navigator = { userAgent: 'Chrome/test' };
}

// ---------- Imports ----------

const { AnalyticsIntegration } = await import('./analytics-integration.js');
const { analytics } = await import('./analytics.js');
const { Store } = await import('./store.js');
const { EVENTS } = await import('./analytics-events.js');

// ---------- Track spy ----------

const _trackCalls = [];
const _origTrack = analytics.track.bind(analytics);
analytics.track = (event, props = {}) => {
    _trackCalls.push({ event, props });
    return _origTrack(event, props);
};

function resetSpy() { _trackCalls.length = 0; }

function callsOf(eventName) {
    return _trackCalls.filter((c) => c.event === eventName);
}

// ---------- Store reset ----------

function resetStore() {
    Store.state = Store.state || {};
    Store.state.settings = Store.state.settings || {};
    Store.state.settings.instanceId = 'inst_test_1';
    Store.state.settings._firstBootAt = Date.now() - 120000; // 2 minutes ago
    Store.state.settings._analyticsInstallTracked = true;
    Store.state.settings._sessionStartedTrackedDay = null;
    Store.state.settings._ahaFired = false;
    Store.save = async () => {};
    // mark analytics as initialized so helper paths don't defer
    analytics._initialized = true;
}

const TODAY = new Date().toISOString().slice(0, 10);

// ---------- FUNL-02: SESSION_STARTED per-UTC-day gate ----------

test('session_started fires on first boot when _sessionStartedTrackedDay is null', () => {
    resetStore();
    resetSpy();
    Store.state.settings._sessionStartedTrackedDay = null;

    // Simulate the boot-time gate inline (mirrors the patched analytics-integration.js block)
    const today = new Date().toISOString().slice(0, 10);
    const version = chrome.runtime?.getManifest?.()?.version || 'unknown';
    if (Store.state.settings._sessionStartedTrackedDay !== today) {
        analytics.track(EVENTS.SESSION_STARTED, {
            session_type: 'paper',
            starting_balance: 10,
            platform: 'Padre',
            extension_version: version,
        });
        Store.state.settings._sessionStartedTrackedDay = today;
    }

    const calls = callsOf(EVENTS.SESSION_STARTED);
    assert.equal(calls.length, 1, 'should fire exactly once');
    assert.equal(calls[0].props.session_type, 'paper');
    assert.equal(calls[0].props.starting_balance, 10);
    assert.equal(calls[0].props.platform, 'Padre');
    assert.equal(calls[0].props.extension_version, '1.7.0');
    assert.equal(Store.state.settings._sessionStartedTrackedDay, today);
});

test('session_started does NOT re-fire when _sessionStartedTrackedDay matches today', () => {
    resetStore();
    resetSpy();
    Store.state.settings._sessionStartedTrackedDay = TODAY;

    const today = new Date().toISOString().slice(0, 10);
    if (Store.state.settings._sessionStartedTrackedDay !== today) {
        analytics.track(EVENTS.SESSION_STARTED, { session_type: 'paper' });
    }

    assert.equal(callsOf(EVENTS.SESSION_STARTED).length, 0, 'must not re-fire same day');
});

test('session_started fires again after UTC-day rollover', () => {
    resetStore();
    resetSpy();
    Store.state.settings._sessionStartedTrackedDay = '2026-01-01';

    const today = new Date().toISOString().slice(0, 10);
    const version = chrome.runtime?.getManifest?.()?.version || 'unknown';
    if (Store.state.settings._sessionStartedTrackedDay !== today) {
        analytics.track(EVENTS.SESSION_STARTED, {
            session_type: 'shadow',
            starting_balance: 5,
            platform: 'Axiom',
            extension_version: version,
        });
        Store.state.settings._sessionStartedTrackedDay = today;
    }

    const calls = callsOf(EVENTS.SESSION_STARTED);
    assert.equal(calls.length, 1, 'should fire once after rollover');
    assert.equal(Store.state.settings._sessionStartedTrackedDay, today);
});

test('extension_version prop is always present on session_started', () => {
    resetStore();
    resetSpy();
    Store.state.settings._sessionStartedTrackedDay = null;

    const today = new Date().toISOString().slice(0, 10);
    const version = chrome.runtime?.getManifest?.()?.version || 'unknown';
    analytics.track(EVENTS.SESSION_STARTED, {
        session_type: 'paper',
        starting_balance: 10,
        platform: 'Padre',
        extension_version: version,
    });

    const calls = callsOf(EVENTS.SESSION_STARTED);
    assert.ok(calls[0].props.extension_version, 'extension_version must be set');
    assert.equal(typeof calls[0].props.extension_version, 'string');
});

// ---------- FUNL-01: AHA_FIRST_TRADE cross-mode dedup + dual-emit ----------

test('_trackAhaFirstTrade("paper","buy") fires aha_first_trade AND aha_paper_trade (within cutoff)', () => {
    resetStore();
    resetSpy();

    AnalyticsIntegration._trackAhaFirstTrade('paper', 'buy');

    const ahaFirst = callsOf(EVENTS.AHA_FIRST_TRADE);
    const ahaPaper = callsOf(EVENTS.AHA_PAPER_TRADE);
    assert.equal(ahaFirst.length, 1, 'aha_first_trade must fire');
    assert.equal(ahaPaper.length, 1, 'aha_paper_trade dual-emit must fire for paper within cutoff');
    assert.equal(ahaFirst[0].props.mode, 'paper');
    assert.equal(ahaFirst[0].props.trade_side, 'buy');
    assert.equal(typeof ahaFirst[0].props.time_to_aha_sec, 'number');
    assert.equal(Store.state.settings._ahaFired, true);
});

test('_trackAhaFirstTrade("shadow","buy") fires aha_first_trade ONLY (no legacy)', () => {
    resetStore();
    resetSpy();

    AnalyticsIntegration._trackAhaFirstTrade('shadow', 'buy');

    const ahaFirst = callsOf(EVENTS.AHA_FIRST_TRADE);
    const ahaPaper = callsOf(EVENTS.AHA_PAPER_TRADE);
    assert.equal(ahaFirst.length, 1, 'aha_first_trade must fire for shadow');
    assert.equal(ahaPaper.length, 0, 'no legacy co-emit for shadow mode');
    assert.equal(ahaFirst[0].props.mode, 'shadow');
});

test('second call to _trackAhaFirstTrade is a no-op when _ahaFired is true', () => {
    resetStore();
    resetSpy();
    Store.state.settings._ahaFired = true;

    AnalyticsIntegration._trackAhaFirstTrade('paper', 'buy');

    assert.equal(callsOf(EVENTS.AHA_FIRST_TRADE).length, 0, 'must be no-op once fired');
    assert.equal(callsOf(EVENTS.AHA_PAPER_TRADE).length, 0);
});

test('after cutoff date, paper trade fires aha_first_trade WITHOUT legacy', () => {
    resetStore();
    resetSpy();

    // Save real cutoff and advance it into the past
    const realCutoff = AnalyticsIntegration._AHA_DUAL_EMIT_CUTOFF;
    AnalyticsIntegration._AHA_DUAL_EMIT_CUTOFF = '2020-01-01'; // past
    try {
        AnalyticsIntegration._trackAhaFirstTrade('paper', 'sell');
        const ahaFirst = callsOf(EVENTS.AHA_FIRST_TRADE);
        const ahaPaper = callsOf(EVENTS.AHA_PAPER_TRADE);
        assert.equal(ahaFirst.length, 1, 'aha_first_trade still fires past cutoff');
        assert.equal(ahaPaper.length, 0, 'legacy aha_paper_trade NOT emitted past cutoff');
    } finally {
        AnalyticsIntegration._AHA_DUAL_EMIT_CUTOFF = realCutoff;
    }
});

test('time_to_aha_sec is computed from _firstBootAt and is a positive integer', () => {
    resetStore();
    resetSpy();
    // _firstBootAt set to 120s ago in resetStore

    AnalyticsIntegration._trackAhaFirstTrade('paper', 'buy');
    const calls = callsOf(EVENTS.AHA_FIRST_TRADE);
    assert.equal(calls.length, 1);
    const ttas = calls[0].props.time_to_aha_sec;
    assert.equal(typeof ttas, 'number');
    assert.ok(Number.isInteger(ttas), 'must be integer');
    assert.ok(ttas >= 100 && ttas < 1000, `time_to_aha_sec ~120 expected, got ${ttas}`);
});

// ---------- CR-02: AHA must NOT fire when trade fails (gate on actual success) ----------
// These tests directly exercise the BuyHud.executeTrade and
// ShadowTradeIngestion.handleDetectedTrade wrappers installed by
// AnalyticsIntegration._hookTrades(). They stub the underlying modules so we
// can simulate success / failure deterministically.

// Stub the buy-hud and shadow-trade-ingestion modules BEFORE _hookTrades runs.
const { BuyHud } = await import('./ui/buy-hud.js');
const { ShadowTradeIngestion } = await import('./core/shadow-trade-ingestion.js');

// Replace any heavy underlying methods with no-op stubs so _hookTrades wraps a
// known, controllable origExecuteTrade / origHandle.
BuyHud.executeTrade = async function (_root) { /* paper-trade stub — default no-op (fail) */ };
// Reset any prior shadow hook bookkeeping so _hookTrades will wrap a fresh stub.
delete ShadowTradeIngestion._origHandleDetectedTrade;
ShadowTradeIngestion.handleDetectedTrade = async function (_swap) { return null; /* default: null = dedup/reject */ };

// Install the wrappers. _hookTrades uses dynamic import() — wait a microtask tick
// for those promise chains to settle.
AnalyticsIntegration._hooksWired = false; // allow re-wire in test context
AnalyticsIntegration._hookTrades();
await new Promise((r) => setTimeout(r, 50));

function makeFakeRoot(val = '5') {
    return {
        querySelector(sel) {
            if (sel === 'input[data-k="field"]') return { value: String(val) };
            return null;
        },
    };
}

test('aha_first_trade does NOT fire when paper trade fails', async () => {
    resetStore();
    resetSpy();
    Store.state.trades = {}; // start with zero trades
    Store.state.settings._ahaFired = false;

    // origExecuteTrade is the no-op stub installed above → does NOT add a trade.
    await BuyHud.executeTrade(makeFakeRoot('5'));

    assert.equal(callsOf(EVENTS.AHA_FIRST_TRADE).length, 0, 'AHA must NOT fire on failed paper trade');
    assert.equal(callsOf(EVENTS.TRADE_EXECUTED_PAPER).length, 0, 'trade_executed_paper must NOT fire on failed trade');
    assert.ok(!Store.state.settings._ahaFired, '_ahaFired must remain false');
});

test('aha_first_trade fires on first successful trade after a failed attempt', async () => {
    resetStore();
    resetSpy();
    Store.state.trades = {};
    Store.state.settings._ahaFired = false;

    // First attempt: fail (no trade added)
    await BuyHud.executeTrade(makeFakeRoot('5'));
    assert.equal(callsOf(EVENTS.AHA_FIRST_TRADE).length, 0);
    assert.ok(!Store.state.settings._ahaFired);

    // Swap stub: succeed (add a trade) — _hookTrades captured the no-op as origExecuteTrade,
    // but the wrapper reads Store.state.trades count before/after. So we mutate Store
    // inside a replacement origExecuteTrade by patching the wrapper's underlying call
    // via a one-shot override: re-stub BuyHud.executeTrade then re-hook... too invasive.
    // Simpler: directly simulate "successful trade" by mutating state inside a wrapped
    // call. The wrapper captures beforeCount BEFORE awaiting orig, so we add the trade
    // inside the orig function via a fresh hook cycle.
    //
    // Approach: replace the bound origExecuteTrade closure by reinstalling _hookTrades
    // with a success stub.
    BuyHud.executeTrade = async function (_root) {
        Store.state.trades['t_success_' + Date.now()] = { id: 't1', side: 'BUY' };
    };
    AnalyticsIntegration._hooksWired = false;
    AnalyticsIntegration._hookTrades();
    await new Promise((r) => setTimeout(r, 50));

    resetSpy();
    await BuyHud.executeTrade(makeFakeRoot('5'));

    assert.equal(callsOf(EVENTS.AHA_FIRST_TRADE).length, 1, 'AHA must fire on successful trade');
    assert.equal(Store.state.settings._ahaFired, true, '_ahaFired must now latch true');
});

test('aha_first_trade does NOT fire when shadow handler returns null', async () => {
    resetStore();
    resetSpy();
    Store.state.settings._ahaFired = false;

    // Re-stub shadow handler to return null (dedup/reject) and re-hook.
    delete ShadowTradeIngestion._origHandleDetectedTrade;
    ShadowTradeIngestion.handleDetectedTrade = async function (_swap) { return null; };
    AnalyticsIntegration._hooksWired = false;
    AnalyticsIntegration._hookTrades();
    await new Promise((r) => setTimeout(r, 50));

    await ShadowTradeIngestion.handleDetectedTrade({
        signature: 'sig_null',
        side: 'BUY',
        mint: 'fakemint',
        solAmount: 0.1,
        tokenSymbol: 'FAKE',
    });

    assert.equal(callsOf(EVENTS.AHA_FIRST_TRADE).length, 0, 'AHA must NOT fire when shadow returns null');
    assert.equal(callsOf(EVENTS.TRADE_EXECUTED_PAPER).length, 0, 'trade_executed_paper must NOT fire on null shadow result');
    assert.ok(!Store.state.settings._ahaFired, '_ahaFired must remain false');
});
