/**
 * Tests for ReportCard.generateWithOptions — Phase 39 Plan 39-01.
 * Covers: square-1080 dimensions, card-600 backward compat, default format,
 * required text content (PnL dollars, percent, top trade, mode label, watermark, deeplink),
 * and referralCode fallback.
 *
 * Strategy: stub global `document` to produce a fake canvas with a recording 2D ctx.
 * Stub `chrome` (no-op) so Store top-level imports don't blow up.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

// ---------- Global polyfills (must run before importing report-card.js) ----------

// Minimal chrome shim — Store imports check typeof chrome but don't call APIs at import time.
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

function makeFakeCtx() {
    const calls = { fillText: [], fillRect: [], strokeRect: [], gradients: [] };
    const ctx = {
        _calls: calls,
        canvas: null,
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
        font: '',
        fillText(text, x, y) { calls.fillText.push({ text: String(text), x, y }); },
        fillRect(x, y, w, h) { calls.fillRect.push({ x, y, w, h }); },
        strokeRect() {},
        beginPath() {},
        closePath() {},
        moveTo() {},
        lineTo() {},
        stroke() {},
        fill() {},
        arc() {},
        quadraticCurveTo() {},
        roundRect() {},
        drawImage() {},
        measureText(text) { return { width: String(text).length * 8 }; },
        createLinearGradient() {
            const g = { addColorStop: () => {} };
            calls.gradients.push(g);
            return g;
        },
        createRadialGradient() {
            const g = { addColorStop: () => {} };
            calls.gradients.push(g);
            return g;
        },
    };
    return ctx;
}

function makeFakeCanvas() {
    const ctx = makeFakeCtx();
    const canvas = {
        width: 0,
        height: 0,
        getContext() { return ctx; },
        toDataURL() { return `data:image/png;base64,FAKE_${this.width}x${this.height}`; },
    };
    ctx.canvas = canvas;
    return canvas;
}

// Track the most recent canvas created so tests can inspect dims + recorded calls.
let _lastCanvas = null;
const fakeDocument = {
    createElement(tag) {
        if (tag === 'canvas') {
            _lastCanvas = makeFakeCanvas();
            return _lastCanvas;
        }
        // Minimal element stub for any other use.
        return { tagName: tag, appendChild() {}, removeChild() {}, click() {} };
    },
    body: { appendChild() {}, removeChild() {} },
};
if (typeof globalThis.document === 'undefined') globalThis.document = fakeDocument;

// Now import the module under test.
const { ReportCard, getCardDims } = await import('./report-card.js');

// Helper: collect all rendered text from the most recent canvas.
function getRenderedText() {
    if (!_lastCanvas) return '';
    const ctx = _lastCanvas.getContext();
    return ctx._calls.fillText.map(c => c.text).join('\n');
}

// ---------- Fixtures ----------

const baseSession = {
    realized: 0.5,                  // SOL profit
    startingBalance: 10,            // 10 SOL start → 5% return
    startTime: Date.now() - 600000, // 10 min ago
    disciplineScore: 85,
    equityHistory: [],
};

const baseTrades = {
    t1: { side: 'BUY', mint: 'AAA', symbol: 'WIF', ts: 1, qty: 100 },
    t2: { side: 'SELL', mint: 'AAA', symbol: 'WIF', ts: 2, realizedPnlSol: 0.4, costBasisSol: 1.0 },
    t3: { side: 'BUY', mint: 'BBB', symbol: 'BONK', ts: 3, qty: 50 },
    t4: { side: 'SELL', mint: 'BBB', symbol: 'BONK', ts: 4, realizedPnlSol: 0.1, costBasisSol: 0.5 },
};

// ---------- Tests ----------

test('getCardDims: square-1080 returns 1080x1080', () => {
    const dims = getCardDims('square-1080');
    assert.equal(dims.w, 1080);
    assert.equal(dims.h, 1080);
});

test('getCardDims: card-600 returns 600x540', () => {
    const dims = getCardDims('card-600');
    assert.equal(dims.w, 600);
    assert.equal(dims.h, 540);
});

test('getCardDims: undefined defaults to card-600 (600x540)', () => {
    const dims = getCardDims(undefined);
    assert.equal(dims.w, 600);
    assert.equal(dims.h, 540);
});

test('generateWithOptions square-1080 returns 1080x1080 PNG data URL', async () => {
    const url = await ReportCard.generateWithOptions({
        format: 'square-1080',
        session: baseSession,
        tradesMap: baseTrades,
        isShadow: false,
        isElite: false,
        solUsdPrice: 200,
        referralCode: 'k3f9q2',
    });
    assert.ok(url, 'data URL returned');
    assert.match(url, /^data:image\/png/);
    assert.equal(_lastCanvas.width, 1080);
    assert.equal(_lastCanvas.height, 1080);
});

test('generateWithOptions card-600 returns 600x540 PNG (backward-compat)', async () => {
    const url = await ReportCard.generateWithOptions({
        format: 'card-600',
        session: baseSession,
        tradesMap: baseTrades,
        isShadow: false,
        isElite: false,
        solUsdPrice: 200,
    });
    assert.ok(url);
    assert.equal(_lastCanvas.width, 600);
    assert.equal(_lastCanvas.height, 540);
});

test('generateWithOptions with no format defaults to card-600 (backward-compat)', async () => {
    const url = await ReportCard.generateWithOptions({
        session: baseSession,
        tradesMap: baseTrades,
        isShadow: false,
        isElite: false,
        solUsdPrice: 200,
    });
    assert.ok(url);
    assert.equal(_lastCanvas.width, 600);
    assert.equal(_lastCanvas.height, 540);
});

test('square-1080 renders dollar PnL with leading + and $ sign', async () => {
    await ReportCard.generateWithOptions({
        format: 'square-1080',
        session: baseSession,         // realized 0.5 SOL × $200 = +$100.00
        tradesMap: baseTrades,
        isShadow: false,
        isElite: false,
        solUsdPrice: 200,
        referralCode: 'k3f9q2',
    });
    const txt = getRenderedText();
    assert.match(txt, /\+\$100\.00/, 'positive dollar PnL with sign');
});

test('square-1080 renders percent PnL with sign and one decimal', async () => {
    await ReportCard.generateWithOptions({
        format: 'square-1080',
        session: baseSession,         // 0.5 / 10 = 5.0%
        tradesMap: baseTrades,
        isShadow: false,
        isElite: false,
        solUsdPrice: 200,
    });
    const txt = getRenderedText();
    assert.match(txt, /\+5\.0%/, 'percent return rendered');
});

test('square-1080 renders top trade ticker line', async () => {
    await ReportCard.generateWithOptions({
        format: 'square-1080',
        session: baseSession,
        tradesMap: baseTrades,
        isShadow: false,
        isElite: false,
        solUsdPrice: 200,
    });
    const txt = getRenderedText();
    assert.match(txt, /Top: \$WIF/, 'top trade ticker rendered');
});

test('square-1080 renders mode label "Paper Trade" for paper mode', async () => {
    await ReportCard.generateWithOptions({
        format: 'square-1080',
        session: baseSession,
        tradesMap: baseTrades,
        isShadow: false,
        isElite: false,
        solUsdPrice: 200,
    });
    const txt = getRenderedText();
    assert.match(txt, /Paper Trade/);
});

test('square-1080 renders mode label "Shadow Mode" when isShadow=true', async () => {
    await ReportCard.generateWithOptions({
        format: 'square-1080',
        session: baseSession,
        tradesMap: baseTrades,
        isShadow: true,
        isElite: false,
        solUsdPrice: 200,
    });
    const txt = getRenderedText();
    assert.match(txt, /Shadow Mode/);
});

test('square-1080 renders watermark "Tracked with ZERØ"', async () => {
    await ReportCard.generateWithOptions({
        format: 'square-1080',
        session: baseSession,
        tradesMap: baseTrades,
        isShadow: false,
        isElite: false,
        solUsdPrice: 200,
    });
    const txt = getRenderedText();
    assert.match(txt, /Tracked with ZERØ/);
});

test('square-1080 renders deeplink with referral code', async () => {
    await ReportCard.generateWithOptions({
        format: 'square-1080',
        session: baseSession,
        tradesMap: baseTrades,
        isShadow: false,
        isElite: false,
        solUsdPrice: 200,
        referralCode: 'k3f9q2',
    });
    const txt = getRenderedText();
    assert.match(txt, /get-zero\.xyz\/r\/k3f9q2/);
});

test('square-1080 falls back to bare get-zero.xyz when no referralCode', async () => {
    await ReportCard.generateWithOptions({
        format: 'square-1080',
        session: baseSession,
        tradesMap: baseTrades,
        isShadow: false,
        isElite: false,
        solUsdPrice: 200,
        // no referralCode
    });
    const txt = getRenderedText();
    assert.match(txt, /get-zero\.xyz/);
    // Must NOT contain a /r/ suffix when no code
    assert.doesNotMatch(txt, /get-zero\.xyz\/r\//);
});

test('_computeShareCardData returns expected shape with referral code', () => {
    const data = ReportCard._computeShareCardData({
        session: baseSession,
        tradesMap: baseTrades,
        isShadow: true,
        solUsdPrice: 200,
        referralCode: 'Alice_2026',
    });
    assert.equal(data.modeLabel, 'Shadow Mode');
    assert.equal(data.deeplink, 'get-zero.xyz/r/Alice_2026');
    assert.equal(data.tradeCount, 4);
    assert.equal(data.sellCount, 2);
    // Win rate 100% (both sells positive)
    assert.equal(Math.round(data.winRate), 100);
    // Top trade is WIF (+0.4 SOL)
    assert.equal(data.topTrade?.symbol, 'WIF');
    assert.equal(data.isProfit, true);
});
