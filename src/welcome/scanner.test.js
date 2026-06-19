/**
 * Tests for src/welcome/scanner.js — Phase 40 Plan 40-02 (FUNL-04).
 *
 * Coverage:
 * - SCANNER_LOOKUP_PERFORMED fires after a valid mint scan resolves with mint/trust_score/source
 * - Invalid mint (fails SOLANA_MINT_REGEX) NEVER fires SCANNER_LOOKUP_PERFORMED (ASVS V5 mitigation)
 * - source='clipboard_paste' when paste event fired before scan
 * - source='url_param' when ?ca= present in location.search at init
 * - SCANNER_TOKEN_CLICKED fires on Trust-panel click after a successful scan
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
        runtime: { sendMessage: () => {}, onMessage: { addListener: () => {} }, id: 'test', getManifest: () => ({ version: '0.0.0-test' }) },
    };
}

// Minimal but functional DOM polyfill — supports event listeners, querySelector, hidden, innerHTML.
function makeStubElement(tag = 'div') {
    const el = {
        tagName: String(tag).toUpperCase(),
        children: [],
        _listeners: {},
        innerHTML: '',
        textContent: '',
        value: '',
        hidden: false,
        style: {},
        dataset: {},
        attributes: {},
        classList: { add() {}, remove() {} },
        addEventListener(type, handler /*, opts */) {
            (this._listeners[type] = this._listeners[type] || []).push(handler);
        },
        removeEventListener(type, handler) {
            const arr = this._listeners[type];
            if (!arr) return;
            const i = arr.indexOf(handler);
            if (i >= 0) arr.splice(i, 1);
        },
        dispatchEvent(ev) {
            const arr = this._listeners[ev.type] || [];
            for (const h of arr.slice()) {
                try { h.call(this, ev); } catch (_) {}
            }
            return true;
        },
        querySelector(sel) {
            // Naive: support '.market-context-container' lookup against children list.
            for (const c of this.children) {
                if (c._matchesSelector && c._matchesSelector(sel)) return c;
                if (c.querySelector) {
                    const found = c.querySelector(sel);
                    if (found) return found;
                }
            }
            return null;
        },
        querySelectorAll() { return []; },
        appendChild(c) { this.children.push(c); return c; },
        setAttribute(k, v) { this.attributes[k] = v; },
        getAttribute(k) { return this.attributes[k]; },
        click() {},
    };
    return el;
}

const _elementsById = {};

if (typeof globalThis.document === 'undefined') {
    globalThis.document = {
        createElement: (tag) => makeStubElement(tag),
        getElementById: (id) => _elementsById[id] || null,
        body: { appendChild() {}, removeChild() {} },
    };
}

if (typeof globalThis.window === 'undefined') globalThis.window = {};

// location stub — tests will overwrite location.search before re-importing
if (typeof globalThis.location === 'undefined') {
    globalThis.location = { search: '' };
}

globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });

// ---------- Test helpers ----------

function setupDom({ urlSearch = '' } = {}) {
    // Reset element registry
    for (const k of Object.keys(_elementsById)) delete _elementsById[k];
    globalThis.location.search = urlSearch;

    const root = makeStubElement('div');
    const input = makeStubElement('input');
    input.id = 'scanner-input';
    const btn = makeStubElement('button');
    btn.id = 'scan-btn';
    const invalidMsg = makeStubElement('div');
    invalidMsg.id = 'scanner-invalid-msg';
    invalidMsg.hidden = true;
    const result = makeStubElement('div');
    result.id = 'scan-result';

    // After initScanner() sets root.innerHTML, the real DOM would parse children. Our
    // polyfill doesn't parse innerHTML — so we register the children directly so
    // getElementById finds them after init.
    _elementsById['scanner-root'] = root;
    _elementsById['scanner-input'] = input;
    _elementsById['scan-btn'] = btn;
    _elementsById['scanner-invalid-msg'] = invalidMsg;
    _elementsById['scan-result'] = result;

    return { root, input, btn, invalidMsg, result };
}

// Spy that captures analytics.track calls.
const _trackCalls = [];
function resetSpy() { _trackCalls.length = 0; }

// ---------- Module imports + stubs ----------

// Import the canonical analytics singleton and replace its track method with a spy.
const { analytics } = await import('../modules/analytics.js');
const _origTrack = analytics.track.bind(analytics);
analytics.track = (eventName, props = {}) => {
    _trackCalls.push({ event: eventName, props });
};

// Stub NarrativeTrust before importing scanner so the import-time module reference resolves.
const ntModule = await import('../modules/core/narrative-trust.js');
const { NarrativeTrust } = ntModule;

let _ntData = null;
let _ntSubscriber = null;
NarrativeTrust.fetchForMint = async (mint) => {
    _ntData = { mint, score: 75 };
};
NarrativeTrust.getData = () => _ntData;
NarrativeTrust.subscribe = (cb) => { _ntSubscriber = cb; };

// Stub MarketContextRenderer (used inside renderScanResult) — return harmless strings.
const mcrMod = await import('../modules/ui/market-context-renderer.js');
const { MarketContextRenderer } = mcrMod;
MarketContextRenderer.renderTrustSummary = () => '';
MarketContextRenderer.renderSignals = () => '';
MarketContextRenderer.renderTabs = () => '';
MarketContextRenderer.renderTabContent = () => '';
MarketContextRenderer.bindSignalTooltips = () => {};

const { initScanner, scanMint } = await import('./scanner.js');
const { EVENTS } = await import('../modules/analytics-events.js');

// ---------- Tests ----------

test('scanner_lookup_performed fires after a valid mint scan resolves with trust_score+source typed', async () => {
    setupDom();
    resetSpy();
    initScanner();
    _ntData = null;
    await scanMint('So11111111111111111111111111111111111111112');
    const hits = _trackCalls.filter(c => c.event === EVENTS.SCANNER_LOOKUP_PERFORMED);
    assert.equal(hits.length, 1, 'expected exactly one SCANNER_LOOKUP_PERFORMED');
    assert.equal(hits[0].props.mint, 'So11111111111111111111111111111111111111112');
    assert.equal(hits[0].props.trust_score, 75);
    assert.equal(hits[0].props.source, 'typed');
    assert.equal(hits[0].props.throttled, null);
    assert.equal(hits[0].props.remaining_lookups, null);
});

test('mint that fails SOLANA_MINT_REGEX never fires scanner_lookup_performed (ASVS V5)', async () => {
    setupDom();
    resetSpy();
    initScanner();
    await scanMint('not_a_mint');
    const hits = _trackCalls.filter(c => c.event === EVENTS.SCANNER_LOOKUP_PERFORMED);
    assert.equal(hits.length, 0, 'invalid mint must not emit SCANNER_LOOKUP_PERFORMED');
});

test("scanner_lookup_performed source='clipboard_paste' when paste event fires before scan", async () => {
    const dom = setupDom();
    resetSpy();
    initScanner();
    // Simulate paste event on the input
    dom.input.dispatchEvent({ type: 'paste' });
    await scanMint('So11111111111111111111111111111111111111112');
    const hit = _trackCalls.find(c => c.event === EVENTS.SCANNER_LOOKUP_PERFORMED);
    assert.ok(hit, 'expected SCANNER_LOOKUP_PERFORMED');
    assert.equal(hit.props.source, 'clipboard_paste');
});

test("scanner_lookup_performed source='url_param' when ?ca= present at initScanner", async () => {
    setupDom({ urlSearch: '?ca=So11111111111111111111111111111111111111112' });
    resetSpy();
    initScanner();
    await scanMint('So11111111111111111111111111111111111111112');
    const hit = _trackCalls.find(c => c.event === EVENTS.SCANNER_LOOKUP_PERFORMED);
    assert.ok(hit, 'expected SCANNER_LOOKUP_PERFORMED');
    assert.equal(hit.props.source, 'url_param');
});

test('scanner_token_clicked fires on Trust-panel click after a successful scan', async () => {
    const dom = setupDom();
    resetSpy();
    initScanner();

    // Pre-register a stub panel inside #scan-result so container.querySelector finds it
    // when renderScanResult runs. Real DOM would parse innerHTML; our polyfill doesn't.
    const panel = makeStubElement('div');
    panel._matchesSelector = (sel) => sel === '.market-context-container';
    dom.result.children.push(panel);

    await scanMint('So11111111111111111111111111111111111111112');

    // Drive renderScanResult by invoking the captured subscriber callback (NarrativeTrust.subscribe
    // was stubbed to capture it; production calls notify() which fires the same callback).
    assert.ok(_ntSubscriber, 'scanner.js should subscribe to NarrativeTrust');
    _ntSubscriber();

    panel.dispatchEvent({ type: 'click' });

    const hits = _trackCalls.filter(c => c.event === EVENTS.SCANNER_TOKEN_CLICKED);
    assert.equal(hits.length, 1, 'expected one SCANNER_TOKEN_CLICKED on panel click');
    assert.equal(hits[0].props.mint, 'So11111111111111111111111111111111111111112');
});

// Restore the original analytics.track when this test module finishes.
test('cleanup: restore analytics.track', () => {
    analytics.track = _origTrack;
    assert.ok(true);
});
