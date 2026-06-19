/**
 * Tests for ShareCardModal — Phase 39 Plan 39-01 (VIRAL-01, VIRAL-03).
 *
 * Coverage:
 * - _validateCode happy paths and rejections (length, charset, blocklist)
 * - _generateDefaultCode produces 6-char base36 strings
 * - _shareToX builds correct twitter intent URL with referral deeplink + @get_zero_xyz
 * - _shareToX awards milestone EXACTLY ONCE per modal instance (W6 — canonical site)
 * - awardMilestone reset across separate open() calls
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
        runtime: { sendMessage: () => {}, onMessage: { addListener: () => {} }, id: 'test' },
    };
}

// Minimal document/window stubs (modal builds DOM but tests don't open it).
if (typeof globalThis.document === 'undefined') {
    globalThis.document = {
        createElement: () => ({
            style: {}, dataset: {}, classList: { add() {}, remove() {} },
            addEventListener() {}, appendChild() {}, querySelector: () => null,
            querySelectorAll: () => [], setAttribute() {}, getContext: () => ({}),
            click() {},
        }),
        body: { appendChild() {}, removeChild() {} },
    };
}

// window.open spy
const _openCalls = [];
if (typeof globalThis.window === 'undefined') globalThis.window = {};
globalThis.window.open = (url, target, features) => {
    _openCalls.push({ url, target, features });
    return null;
};

// fetch stub — return 200 OK by default
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });

// ---------- Imports ----------

const { ShareCardModal } = await import('./share-card-modal.js');
const { Store } = await import('../store.js');

// ---------- Helpers ----------

function resetStore() {
    Store.state = Store.state || {};
    Store.state.settings = Store.state.settings || {};
    Store.state.settings.instanceId = 'inst_test_123';  // canonical location (Store.state.settings.instanceId)
    Store.state.settings.referralCode = null;
    Store.state.settings.referralWallet = null;
    Store.state.shadowSession = null;
    Store.state.session = null;
    // Stub Store.save to a no-op promise
    Store.save = async () => {};
}

function freshSession() {
    return {
        realized: 0.5,
        startingBalance: 10,
        startTime: Date.now() - 60000,
    };
}

function freshTrades() {
    return {
        t1: { side: 'BUY', mint: 'AAA', symbol: 'WIF', ts: 1 },
        t2: { side: 'SELL', mint: 'AAA', symbol: 'WIF', ts: 2, realizedPnlSol: 0.5, costBasisSol: 1.0 },
    };
}

// ---------- _validateCode ----------

test('validator accepts simple base36', () => {
    const r = ShareCardModal._validateCode('k3f9q2');
    assert.equal(r.ok, true);
    assert.equal(r.code, 'k3f9q2');
});

test('validator accepts mixed case (lowercased)', () => {
    const r = ShareCardModal._validateCode('Alice_2026');
    assert.equal(r.ok, true);
    assert.equal(r.code, 'alice_2026');
});

test('validator accepts dash and underscore', () => {
    assert.equal(ShareCardModal._validateCode('crypto-king').ok, true);
    assert.equal(ShareCardModal._validateCode('crypto_king').ok, true);
});

test('validator rejects empty', () => {
    const r = ShareCardModal._validateCode('');
    assert.equal(r.ok, false);
    assert.match(r.error, /Min 3/);
});

test('validator rejects under 3 chars', () => {
    const r = ShareCardModal._validateCode('ab');
    assert.equal(r.ok, false);
    assert.match(r.error, /Min 3/);
});

test('validator rejects over 20 chars', () => {
    const r = ShareCardModal._validateCode('a'.repeat(21));
    assert.equal(r.ok, false);
    assert.match(r.error, /Max 20/);
});

test('validator rejects non-allowed punctuation', () => {
    const r = ShareCardModal._validateCode('hi!there');
    assert.equal(r.ok, false);
    assert.match(r.error, /Letters, numbers, dash, underscore/);
});

test('validator rejects blocklist entries (case-insensitive)', () => {
    for (const w of ['admin', 'ZERO', 'Support', 'system', 'OFFICIAL']) {
        const r = ShareCardModal._validateCode(w);
        assert.equal(r.ok, false, `expected reject for "${w}"`);
        assert.match(r.error, /Reserved/);
    }
});

// ---------- _generateDefaultCode ----------

test('_generateDefaultCode returns 6-char base36 string', () => {
    for (let i = 0; i < 30; i++) {
        const c = ShareCardModal._generateDefaultCode();
        assert.equal(c.length, 6);
        assert.match(c, /^[a-z0-9]{6}$/);
    }
});

// ---------- _shareToX: tweet intent ----------

test('_shareToX opens twitter intent with deeplink and @get_zero_xyz', async () => {
    resetStore();
    Store.state.settings.referralCode = 'k3f9q2';
    _openCalls.length = 0;
    globalThis.__zeroAwardMilestoneSpy = () => {};  // suppress real awardMilestone

    ShareCardModal._ctx = {
        trigger: 'profitable-sell',
        session: freshSession(),
        tradesMap: freshTrades(),
        isShadow: false,
        isElite: false,
        solUsdPrice: 200,
    };
    ShareCardModal._milestoneAwardedThisInstance = false;

    await ShareCardModal._shareToX();

    assert.equal(_openCalls.length, 1, 'window.open called once');
    const url = _openCalls[0].url;
    assert.match(url, /^https:\/\/twitter\.com\/intent\/tweet\?text=/);
    const decoded = decodeURIComponent(url.split('?text=')[1]);
    assert.match(decoded, /get-zero\.xyz\/r\/k3f9q2/, 'deeplink with code present');
    assert.match(decoded, /@get_zero_xyz/);
    assert.match(decoded, /paper trading/, 'mode-aware copy (paper)');
    assert.equal(_openCalls[0].features, 'noopener');

    delete globalThis.__zeroAwardMilestoneSpy;
});

test('_shareToX uses "trading" copy for shadow mode', async () => {
    resetStore();
    Store.state.settings.referralCode = 'shadowy';
    _openCalls.length = 0;
    globalThis.__zeroAwardMilestoneSpy = () => {};

    ShareCardModal._ctx = {
        trigger: 'session-end',
        session: freshSession(),
        tradesMap: freshTrades(),
        isShadow: true,
        isElite: true,
        solUsdPrice: 200,
    };
    ShareCardModal._milestoneAwardedThisInstance = false;

    await ShareCardModal._shareToX();
    const decoded = decodeURIComponent(_openCalls[0].url.split('?text=')[1]);
    assert.match(decoded, / trading /);
    assert.doesNotMatch(decoded, /paper trading/);

    delete globalThis.__zeroAwardMilestoneSpy;
});

test('_shareToX uses bare get-zero.xyz when no referral code set', async () => {
    resetStore();
    Store.state.settings.referralCode = null;
    _openCalls.length = 0;
    globalThis.__zeroAwardMilestoneSpy = () => {};

    ShareCardModal._ctx = {
        trigger: 'unknown',
        session: freshSession(),
        tradesMap: freshTrades(),
        isShadow: false,
        isElite: false,
        solUsdPrice: 0,
    };
    ShareCardModal._milestoneAwardedThisInstance = false;

    await ShareCardModal._shareToX();
    const decoded = decodeURIComponent(_openCalls[0].url.split('?text=')[1]);
    assert.match(decoded, /get-zero\.xyz/);
    assert.doesNotMatch(decoded, /get-zero\.xyz\/r\//);

    delete globalThis.__zeroAwardMilestoneSpy;
});

// ---------- W6: awardMilestone called EXACTLY ONCE per modal instance ----------

test('W6: awardMilestone called exactly once across two _shareToX invocations on same instance', async () => {
    resetStore();
    Store.state.settings.referralCode = 'oncey';
    _openCalls.length = 0;

    let calls = [];
    globalThis.__zeroAwardMilestoneSpy = (id) => { calls.push(id); };

    ShareCardModal._ctx = {
        trigger: 'profitable-sell',
        session: freshSession(),
        tradesMap: freshTrades(),
        isShadow: false,
        isElite: false,
        solUsdPrice: 200,
    };
    // Reset per-instance flag (simulates open() call)
    ShareCardModal._milestoneAwardedThisInstance = false;

    // Two rapid clicks
    await ShareCardModal._shareToX();
    await ShareCardModal._shareToX();

    assert.equal(calls.length, 1, 'awardMilestone fired exactly once per modal instance');
    assert.equal(calls[0], 'share_pnl_to_x', 'milestone id is share_pnl_to_x');
    assert.equal(_openCalls.length, 2, 'twitter intent still opens on every click');

    delete globalThis.__zeroAwardMilestoneSpy;
});

test('W6: milestone flag resets per modal-instance — new open() rearms the award', async () => {
    resetStore();
    Store.state.settings.referralCode = 'inst2';
    _openCalls.length = 0;

    let calls = [];
    globalThis.__zeroAwardMilestoneSpy = (id) => { calls.push(id); };

    ShareCardModal._ctx = {
        trigger: 'profitable-sell',
        session: freshSession(),
        tradesMap: freshTrades(),
        isShadow: false,
        isElite: false,
        solUsdPrice: 200,
    };

    // First "modal instance"
    ShareCardModal._milestoneAwardedThisInstance = false;
    await ShareCardModal._shareToX();
    await ShareCardModal._shareToX();

    // Second "modal instance" (open() resets the flag — we simulate that here)
    ShareCardModal._milestoneAwardedThisInstance = false;
    await ShareCardModal._shareToX();

    assert.equal(calls.length, 2, 'one award per modal instance, two instances → two awards');

    delete globalThis.__zeroAwardMilestoneSpy;
});

// ---------- Phase 40 Plan 03 (FUNL-05): namespace fix + lean props + SHARE_CARD_CLICKED ----------

const { analytics } = await import('../analytics.js');
const { EVENTS } = await import('../analytics-events.js');

const _trackCalls = [];
const _origTrack = analytics.track.bind(analytics);
analytics.track = (eventName, props = {}) => {
    _trackCalls.push({ event: eventName, props, ts: Date.now(), seq: _trackCalls.length });
};
function resetTrackSpy() { _trackCalls.length = 0; }

test('FUNL-05: share_card_rendered emits via analytics.track with lean props only', async () => {
    resetStore();
    Store.state.settings.referralCode = 'vanity1';
    resetTrackSpy();
    globalThis.__zeroAwardMilestoneSpy = () => {};

    await ShareCardModal.open({
        trigger: 'profitable_sell',
        session: freshSession(),
        tradesMap: freshTrades(),
        isShadow: false,
        isElite: true,
        solUsdPrice: 200,
    });

    const hits = _trackCalls.filter(c => c.event === EVENTS.SHARE_CARD_RENDERED);
    assert.equal(hits.length, 1, 'exactly one share_card_rendered emit');
    assert.deepEqual(hits[0].props, {
        trigger: 'profitable_sell',
        mode: 'paper',
        vanity_code: 'vanity1',
    });

    delete globalThis.__zeroAwardMilestoneSpy;
});

test('FUNL-05: share_card_rendered does NOT include forbidden privacy props', async () => {
    resetStore();
    Store.state.settings.referralCode = null;
    resetTrackSpy();
    globalThis.__zeroAwardMilestoneSpy = () => {};

    await ShareCardModal.open({
        trigger: 'end_of_session',
        session: freshSession(),
        tradesMap: freshTrades(),
        isShadow: true,
        isElite: true,
        solUsdPrice: 200,
    });

    const hits = _trackCalls.filter(c => c.event === EVENTS.SHARE_CARD_RENDERED);
    assert.equal(hits.length, 1);
    const props = hits[0].props;
    assert.equal(props.is_elite, undefined, 'is_elite must NOT be present (V8)');
    assert.equal(props.session_pnl_usd, undefined, 'session_pnl_usd must NOT be present (V8)');
    assert.equal(props.trade_count, undefined, 'trade_count must NOT be present (V8)');
    assert.equal(props.realized_pnl_usd, undefined, 'realized_pnl_usd must NOT be present (V8)');
    assert.equal(props.mode, 'shadow');
    assert.equal(props.vanity_code, null);

    delete globalThis.__zeroAwardMilestoneSpy;
});

test('FUNL-05: share_card_clicked fires when _shareToX is called with lean props', async () => {
    resetStore();
    Store.state.settings.referralCode = 'clicker';
    resetTrackSpy();
    globalThis.__zeroAwardMilestoneSpy = () => {};

    ShareCardModal._ctx = {
        trigger: 'elite_activated',
        session: freshSession(),
        tradesMap: freshTrades(),
        isShadow: false,
        isElite: true,
        solUsdPrice: 200,
    };
    ShareCardModal._milestoneAwardedThisInstance = false;

    await ShareCardModal._shareToX();

    const hits = _trackCalls.filter(c => c.event === EVENTS.SHARE_CARD_CLICKED);
    assert.equal(hits.length, 1);
    assert.deepEqual(hits[0].props, {
        trigger: 'elite_activated',
        mode: 'paper',
        vanity_code: 'clicker',
    });

    delete globalThis.__zeroAwardMilestoneSpy;
});

test('FUNL-05: share_card_clicked fires BEFORE awardMilestone (VIRAL-06 ordering preserved)', async () => {
    resetStore();
    Store.state.settings.referralCode = 'order1';
    resetTrackSpy();

    const order = [];
    globalThis.__zeroAwardMilestoneSpy = (id) => { order.push({ kind: 'milestone', id, seq: _trackCalls.length }); };

    ShareCardModal._ctx = {
        trigger: 'profitable_sell',
        session: freshSession(),
        tradesMap: freshTrades(),
        isShadow: false,
        isElite: false,
        solUsdPrice: 200,
    };
    ShareCardModal._milestoneAwardedThisInstance = false;

    await ShareCardModal._shareToX();

    const clickedIdx = _trackCalls.findIndex(c => c.event === EVENTS.SHARE_CARD_CLICKED);
    assert.notEqual(clickedIdx, -1, 'SHARE_CARD_CLICKED was emitted');
    assert.equal(order.length, 1, 'awardMilestone fired once');
    // The track call index of share_card_clicked must be < the seq snapshot taken when milestone fired.
    assert.ok(clickedIdx < order[0].seq, 'share_card_clicked emitted BEFORE awardMilestone');

    delete globalThis.__zeroAwardMilestoneSpy;
});
