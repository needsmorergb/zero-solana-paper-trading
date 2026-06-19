/**
 * Tests for src/welcome/launcher.js — Phase 40 Plan 40-02 (FUNL-04).
 *
 * Coverage:
 * - SCANNER_TO_DEX_HANDOFF fires on launcher tile click with dex_platform from data-dex
 * - Each canonical dex_platform value emits correctly (axiom/padre/photon/trojan/gmgn etc.)
 * - Tile lacking data-dex does not crash and does not emit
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

function makeTile(dexId) {
    const el = {
        _listeners: {},
        attributes: { 'data-dex': dexId },
        addEventListener(type, handler) {
            (this._listeners[type] = this._listeners[type] || []).push(handler);
        },
        dispatchEvent(ev) {
            const arr = this._listeners[ev.type] || [];
            for (const h of arr.slice()) {
                try { h.call(this, ev); } catch (_) {}
            }
        },
        getAttribute(k) { return this.attributes[k]; },
        setAttribute(k, v) { this.attributes[k] = v; },
    };
    return el;
}

let _registeredTiles = [];
const _root = {
    innerHTML: '',
    querySelectorAll(sel) {
        // Treat .launcher-tile[data-dex] as "all tiles with data-dex set"
        if (sel === '.launcher-tile[data-dex]') {
            return _registeredTiles.filter(t => t.getAttribute('data-dex'));
        }
        return [];
    },
};

if (typeof globalThis.document === 'undefined') {
    globalThis.document = {
        createElement: () => ({ style: {}, addEventListener() {} }),
        getElementById: (id) => (id === 'launcher-root' ? _root : null),
        body: { appendChild() {}, removeChild() {} },
    };
} else {
    // override getElementById for this test
    globalThis.document.getElementById = (id) => (id === 'launcher-root' ? _root : null);
}

if (typeof globalThis.window === 'undefined') globalThis.window = {};
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });

// ---------- Spy + imports ----------

const _trackCalls = [];
function resetSpy() { _trackCalls.length = 0; }

const { analytics } = await import('../modules/analytics.js');
const _origTrack = analytics.track.bind(analytics);
analytics.track = (eventName, props = {}) => {
    _trackCalls.push({ event: eventName, props });
};

const { renderLauncher } = await import('./launcher.js');
const { EVENTS } = await import('../modules/analytics-events.js');

// ---------- Helpers ----------

function setupTiles(dexIds) {
    _registeredTiles = dexIds.map(makeTile);
}

// ---------- Tests ----------

test("scanner_to_dex_handoff fires on launcher tile click with dex_platform attribute value", () => {
    resetSpy();
    setupTiles(['padre']);
    renderLauncher();
    _registeredTiles[0].dispatchEvent({ type: 'click' });
    const hits = _trackCalls.filter(c => c.event === EVENTS.SCANNER_TO_DEX_HANDOFF);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].props.dex_platform, 'padre');
});

test("every canonical dex_platform value fires correctly", () => {
    const dexIds = ['axiom', 'padre', 'photon', 'trojan', 'gmgn', 'dexscreener', 'birdeye', 'bullx'];
    resetSpy();
    setupTiles(dexIds);
    renderLauncher();
    for (let i = 0; i < dexIds.length; i++) {
        _registeredTiles[i].dispatchEvent({ type: 'click' });
    }
    const hits = _trackCalls.filter(c => c.event === EVENTS.SCANNER_TO_DEX_HANDOFF);
    assert.equal(hits.length, dexIds.length);
    for (let i = 0; i < dexIds.length; i++) {
        assert.equal(hits[i].props.dex_platform, dexIds[i]);
    }
});

test("tile without data-dex attribute does not crash and does not emit", () => {
    resetSpy();
    // Create a tile lacking data-dex by setting it to empty after construction
    setupTiles(['padre']);
    _registeredTiles[0].attributes = {}; // strip data-dex
    renderLauncher();
    // After renderLauncher's querySelectorAll('.launcher-tile[data-dex]') filters,
    // the tile without data-dex won't be in the listener-bound list at all.
    _registeredTiles[0].dispatchEvent({ type: 'click' });
    const hits = _trackCalls.filter(c => c.event === EVENTS.SCANNER_TO_DEX_HANDOFF);
    assert.equal(hits.length, 0);
});

test('cleanup: restore analytics.track', () => {
    analytics.track = _origTrack;
    assert.ok(true);
});
