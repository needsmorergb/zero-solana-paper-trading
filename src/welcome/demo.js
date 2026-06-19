/**
 * ZERØ Welcome Demo — Grammarly-pattern functional paper-trade demo.
 *
 * Two paths:
 *   1. Real Trending (preferred): pick a random Solana token from
 *      DexScreener's top-10 boosts, fetch real price + trust score, poll
 *      DexScreener every 500ms for 30s while a 1-SOL paper position
 *      runs. PnL ticks against the real-time mark price (both directions).
 *      Canvas chart is omitted on this path — just numbers in the card.
 *   2. Fallback (preserved bit-for-bit): the original fake $ZERO demo
 *      with a seeded-green random walk canvas. Used if any of:
 *          - boosts API fails / non-200 / non-JSON
 *          - no Solana tokens in the top 10
 *          - DexScreener token-detail fetch fails for the picked token
 *          - polling repeatedly fails (>= 3 consecutive errors)
 *
 * Soft email capture (Task 5 / Phase post-D5): once the demo trade
 * completes (real OR fake), an inline form is rendered below the result
 * card. Non-blocking, dismissible, never shown again once dismissed or
 * once an email is already captured.
 *
 * Reusable: Phase 37 /upgrade hero may render the same canvas + HUD pair
 * to demo Shadow Mode.
 */

import { Store } from '../modules/store.js';
import { analytics } from '../modules/analytics.js';
import { EVENTS } from '../modules/analytics-events.js';
import { renderEmailCaptureForm } from './email-capture.js';

// ---- Fallback ($ZERO) demo constants — DO NOT change without re-baselining smoketest ----
const SIM_DURATION_MS = 6000;       // fallback demo runs for 6 seconds post-click
const TICK_INTERVAL_MS = 100;       // 60 ticks total over 6s
const CHART_POINTS = 80;            // visible bars on the canvas (fixed window)
const START_PRICE = 0.0001234;      // mid-range memecoin starting price
const PREROLL_DRIFT_PCT = 12;       // gentle uptrend before BUY, so chart isn't flat
const POST_BUY_GAIN_PCT = 22;       // additional gain DURING the 6-second tick
const TICK_NOISE_PCT = 0.4;         // per-tick noise so post-BUY looks alive

// ---- Real-trending demo constants ----
const REAL_POLL_INTERVAL_MS = 500;
const REAL_SIM_DURATION_MS = 30000;          // 60 polling ticks at 500ms
const REAL_MAX_CONSECUTIVE_POLL_ERRORS = 3;
const BOOSTS_URL = 'https://api.dexscreener.com/token-boosts/latest/v1';
const TOKEN_API_BASE = 'https://api.dexscreener.com/latest/dex/tokens/';
const TRUST_API_BASE = 'https://zero-context-api.zerodata1.workers.dev/context?mint=';

let _state = null;

export async function renderDemo() {
    const root = document.getElementById('demo-root');
    if (!root) return;

    // Try the real-trending path first. Any failure → fall back to fake $ZERO.
    let realToken = null;
    try {
        realToken = await pickRealTrendingToken();
    } catch (e) {
        console.warn('[Demo] Real-trending pick failed, using fallback:', e?.message);
        realToken = null;
    }

    if (realToken) {
        renderRealTrendingDemo(root, realToken);
    } else {
        renderFakeDemo(root);
    }
}

// ===========================================================================
// REAL TRENDING PATH
// ===========================================================================

async function pickRealTrendingToken() {
    const boostsResp = await fetch(BOOSTS_URL, { method: 'GET' });
    if (!boostsResp.ok) throw new Error(`boosts ${boostsResp.status}`);
    const boosts = await boostsResp.json();
    if (!Array.isArray(boosts) || boosts.length === 0) throw new Error('boosts empty');

    const solana = boosts.filter((b) => b && b.chainId === 'solana' && b.tokenAddress);
    if (solana.length === 0) throw new Error('no solana boosts');
    const top10 = solana.slice(0, 10);
    const pick = top10[Math.floor(Math.random() * top10.length)];

    // Fetch token detail
    const detailResp = await fetch(TOKEN_API_BASE + encodeURIComponent(pick.tokenAddress));
    if (!detailResp.ok) throw new Error(`token detail ${detailResp.status}`);
    const detail = await detailResp.json();
    const pairs = Array.isArray(detail?.pairs) ? detail.pairs : [];
    if (pairs.length === 0) throw new Error('no pairs');
    // Pick the highest-liquidity Solana pair
    const solanaPairs = pairs.filter((p) => p?.chainId === 'solana');
    const usePairs = solanaPairs.length > 0 ? solanaPairs : pairs;
    usePairs.sort((a, b) => (b?.liquidity?.usd || 0) - (a?.liquidity?.usd || 0));
    const pair = usePairs[0];
    const priceUsd = parseFloat(pair?.priceUsd);
    if (!Number.isFinite(priceUsd) || priceUsd <= 0) throw new Error('no priceUsd');

    const symbol = pair?.baseToken?.symbol || 'TOKEN';
    const marketCap = pair?.marketCap || pair?.fdv || null;

    // Trust score — best-effort, never blocks the demo if it fails.
    let trustScore = null;
    try {
        const trustResp = await fetch(TRUST_API_BASE + encodeURIComponent(pick.tokenAddress));
        if (trustResp.ok) {
            const trustJson = await trustResp.json();
            // Field shape verified per scanner.js: NarrativeTrust exposes data.score.
            // The /context endpoint payload may surface the score under a few names;
            // probe known variants in order.
            const candidates = [
                trustJson?.trustScore?.score,
                trustJson?.trustScore,
                trustJson?.score,
                trustJson?.narrativeTrust?.score,
                trustJson?.data?.score,
            ];
            for (const c of candidates) {
                if (typeof c === 'number' && Number.isFinite(c)) { trustScore = Math.round(c); break; }
            }
        }
    } catch (_) { /* trust is non-critical */ }

    return {
        tokenAddress: pick.tokenAddress,
        symbol,
        priceUsd,
        marketCap,
        trustScore,
    };
}

function renderRealTrendingDemo(root, token) {
    const { symbol, priceUsd, marketCap, trustScore, tokenAddress } = token;
    const trustClass = trustScore == null ? 'unknown' : (trustScore >= 70 ? 'high' : trustScore >= 40 ? 'mid' : 'low');
    const mcLabel = marketCap ? `MC ${formatMc(marketCap)} · Live` : 'Live trending';

    root.innerHTML = `
        <div class="demo-card demo-card--no-chart" data-testid="welcome-demo-card" data-demo-type="real_trending">
            <div class="demo-chart-wrap demo-chart-wrap--no-canvas">
                <div class="demo-token-header">
                    <div class="demo-token-meta">
                        <div class="demo-token-symbol">$${escapeHtml(symbol)}</div>
                        <div class="demo-token-mc">${escapeHtml(mcLabel)}</div>
                    </div>
                    <div class="demo-trust">
                        <span class="demo-trust-badge ${trustClass}">${trustScore == null ? '—' : trustScore}</span>
                        <span class="demo-trust-label">Trust</span>
                    </div>
                </div>
                <div class="demo-real-banner">
                    Real trending Solana token. Live price polling every 500ms for 30s.
                </div>
                <div class="demo-real-price-display">
                    <div class="demo-real-price-label">Live mark</div>
                    <div class="demo-real-price-value" id="demo-mark-price-big">${formatPriceUsd(priceUsd)}</div>
                    <div class="demo-real-price-delta" id="demo-mark-delta">—</div>
                </div>
            </div>
            <div class="demo-hud" data-testid="welcome-demo-hud">
                <div class="demo-hud-header">ZERØ Paper Trade</div>
                <div class="demo-hud-row">
                    <span class="demo-hud-label">Size</span>
                    <span class="demo-hud-value">1.0 SOL</span>
                </div>
                <div class="demo-hud-row">
                    <span class="demo-hud-label">Entry</span>
                    <span class="demo-hud-value" id="demo-entry-price">${formatPriceUsd(priceUsd)}</span>
                </div>
                <div class="demo-hud-row">
                    <span class="demo-hud-label">Mark</span>
                    <span class="demo-hud-value" id="demo-mark-price">${formatPriceUsd(priceUsd)}</span>
                </div>
                <div class="demo-hud-row demo-hud-pnl-row">
                    <span class="demo-hud-label">PnL</span>
                    <span class="demo-hud-value pnl" id="demo-pnl">0.0000 SOL</span>
                </div>
                <button id="demo-buy-btn" class="demo-buy-btn" type="button" data-testid="welcome-demo-buy-btn">
                    BUY 1 SOL &mdash; try it
                </button>
                <div class="demo-hud-caption" id="demo-caption">
                    Click BUY to take a paper trade against this real token. Watch your PnL move live. Zero risk.
                </div>
            </div>
        </div>
        <div id="demo-email-capture-root"></div>
    `;

    _state = {
        mode: 'real',
        tokenAddress,
        entryPriceUsd: priceUsd,
        markPriceUsd: priceUsd,
        position: null, // set on BUY click
        poller: null,
        startTime: 0,
        consecutivePollErrors: 0,
        demoCompleted: false,
    };

    const btn = document.getElementById('demo-buy-btn');
    if (btn) btn.addEventListener('click', onBuyReal);
}

function onBuyReal() {
    if (!_state || _state.mode !== 'real' || _state.position) return;
    const entryPrice = _state.markPriceUsd;
    _state.position = {
        entryPrice,
        size: 1.0,
    };
    _state.startTime = Date.now();
    // Phase 50 D3: fire AHA at BUY click (the actual aha moment), not at
    // end-of-demo. End-of-demo is now tracked separately as demo_completed.
    fireAhaDemo('real_trending');
    const btn = document.getElementById('demo-buy-btn');
    if (btn) {
        btn.disabled = true;
        btn.textContent = 'Position open — watching PnL';
        btn.classList.add('active');
    }
    const caption = document.getElementById('demo-caption');
    if (caption) caption.textContent = 'This is what every paper trade looks like inside ZERØ. Open a DEX to do it for real.';

    // Begin live polling
    if (_state.poller) clearInterval(_state.poller);
    _state.poller = setInterval(pollReal, REAL_POLL_INTERVAL_MS);
    // Hard end timer in case polling stalls without erroring fast
    setTimeout(endRealDemo, REAL_SIM_DURATION_MS + 500);
}

async function pollReal() {
    if (!_state || _state.mode !== 'real' || _state.demoCompleted) return;
    const elapsed = Date.now() - _state.startTime;
    if (elapsed >= REAL_SIM_DURATION_MS) {
        endRealDemo();
        return;
    }
    try {
        const resp = await fetch(TOKEN_API_BASE + encodeURIComponent(_state.tokenAddress));
        if (!resp.ok) throw new Error(`status ${resp.status}`);
        const json = await resp.json();
        const pairs = Array.isArray(json?.pairs) ? json.pairs : [];
        const solanaPairs = pairs.filter((p) => p?.chainId === 'solana');
        const usePairs = solanaPairs.length > 0 ? solanaPairs : pairs;
        usePairs.sort((a, b) => (b?.liquidity?.usd || 0) - (a?.liquidity?.usd || 0));
        const top = usePairs[0];
        const price = parseFloat(top?.priceUsd);
        if (!Number.isFinite(price) || price <= 0) throw new Error('bad price');
        _state.markPriceUsd = price;
        _state.consecutivePollErrors = 0;
        updateRealHud();
    } catch (e) {
        _state.consecutivePollErrors += 1;
        if (_state.consecutivePollErrors >= REAL_MAX_CONSECUTIVE_POLL_ERRORS) {
            console.warn('[Demo] poll failed repeatedly, ending demo:', e?.message);
            endRealDemo();
        }
    }
}

function updateRealHud() {
    const markEl = document.getElementById('demo-mark-price');
    const markBig = document.getElementById('demo-mark-price-big');
    const deltaEl = document.getElementById('demo-mark-delta');
    const pnlEl = document.getElementById('demo-pnl');
    const price = _state.markPriceUsd;
    if (markEl) markEl.textContent = formatPriceUsd(price);
    if (markBig) markBig.textContent = formatPriceUsd(price);
    if (deltaEl) {
        const pctChange = ((price - _state.entryPriceUsd) / _state.entryPriceUsd) * 100;
        const sign = pctChange >= 0 ? '+' : '';
        deltaEl.textContent = `${sign}${pctChange.toFixed(2)}% since entry`;
        deltaEl.classList.toggle('positive', pctChange > 0);
        deltaEl.classList.toggle('negative', pctChange < 0);
    }
    if (pnlEl && _state.position) {
        const pnlSol = (price - _state.position.entryPrice) / _state.position.entryPrice * _state.position.size;
        const sign = pnlSol >= 0 ? '+' : '';
        pnlEl.textContent = `${sign}${pnlSol.toFixed(4)} SOL`;
        pnlEl.classList.toggle('positive', pnlSol > 0);
        pnlEl.classList.toggle('negative', pnlSol < 0);
    }
}

function endRealDemo() {
    if (!_state || _state.demoCompleted) return;
    _state.demoCompleted = true;
    if (_state.poller) { clearInterval(_state.poller); _state.poller = null; }
    const caption = document.getElementById('demo-caption');
    if (caption) caption.innerHTML = '<strong>That was a demo.</strong> Open a real DEX below to do it for real.';
    fireDemoCompleted('real_trending');
    mountEmailCaptureAfterDemo();
}

// ===========================================================================
// FALLBACK ($ZERO) PATH — preserved bit-for-bit from prior implementation
// ===========================================================================

function renderFakeDemo(root) {
    // Pre-seed the chart with a gentle uptrend BEFORE the user clicks BUY.
    // We want: pre-BUY chart shows mild momentum. After BUY, the chart
    // CONTINUES upward an additional POST_BUY_GAIN_PCT so the user sees
    // PnL go positive (not negative or flat) during the 6-second sim.
    const points = generateChart(CHART_POINTS, START_PRICE, PREROLL_DRIFT_PCT);

    root.innerHTML = `
        <div class="demo-card" data-testid="welcome-demo-card" data-demo-type="fake_zero">
            <div class="demo-chart-wrap">
                <div class="demo-token-header">
                    <div class="demo-token-meta">
                        <div class="demo-token-symbol">$ZERO</div>
                        <div class="demo-token-mc">MC $1.2M &middot; Live demo</div>
                    </div>
                    <div class="demo-trust">
                        <span class="demo-trust-badge high">87</span>
                        <span class="demo-trust-label">Trust</span>
                    </div>
                </div>
                <canvas id="demo-canvas" class="demo-canvas" width="640" height="180" data-testid="welcome-demo-canvas"></canvas>
            </div>
            <div class="demo-hud" data-testid="welcome-demo-hud">
                <div class="demo-hud-header">ZERØ Paper Trade</div>
                <div class="demo-hud-row">
                    <span class="demo-hud-label">Size</span>
                    <span class="demo-hud-value">1.0 SOL</span>
                </div>
                <div class="demo-hud-row">
                    <span class="demo-hud-label">Entry</span>
                    <span class="demo-hud-value" id="demo-entry-price">${formatPrice(START_PRICE)}</span>
                </div>
                <div class="demo-hud-row">
                    <span class="demo-hud-label">Mark</span>
                    <span class="demo-hud-value" id="demo-mark-price">${formatPrice(START_PRICE)}</span>
                </div>
                <div class="demo-hud-row demo-hud-pnl-row">
                    <span class="demo-hud-label">PnL</span>
                    <span class="demo-hud-value pnl" id="demo-pnl">0.0000 SOL</span>
                </div>
                <button id="demo-buy-btn" class="demo-buy-btn" type="button" data-testid="welcome-demo-buy-btn">
                    BUY 1 SOL &mdash; try it
                </button>
                <div class="demo-hud-caption" id="demo-caption">
                    Click BUY to take a paper trade. Watch your PnL tick. Zero risk.
                </div>
            </div>
        </div>
        <div id="demo-email-capture-root"></div>
    `;

    _state = {
        mode: 'fake',
        points,
        position: null,    // { entryPrice, size }
        markPrice: START_PRICE,
        priceIdx: CHART_POINTS - 1,
        ticker: null,
        startTime: 0,
        canvas: document.getElementById('demo-canvas'),
        ctx: null,
        demoCompleted: false,
    };
    _state.ctx = _state.canvas.getContext('2d');
    drawChart();

    const btn = document.getElementById('demo-buy-btn');
    if (btn) btn.addEventListener('click', onBuy);
}

function onBuy() {
    if (!_state || _state.mode !== 'fake' || _state.position) return;
    const entryPrice = _state.markPrice;
    _state.position = {
        entryPrice,
        size: 1.0,
        // Lock the post-BUY target NOW (entry * (1 + POST_BUY_GAIN_PCT/100))
        // so tick() interpolates toward a real winning price, not toward
        // entry itself (the original bug — chart looked flat / "rugged").
        targetPrice: entryPrice * (1 + POST_BUY_GAIN_PCT / 100),
    };
    _state.startTime = Date.now();
    // Phase 50 D3: fire AHA at BUY click. Demo end → demo_completed.
    fireAhaDemo('fake_zero');
    const btn = document.getElementById('demo-buy-btn');
    if (btn) {
        btn.disabled = true;
        btn.textContent = 'Position open — watching PnL';
        btn.classList.add('active');
    }
    const caption = document.getElementById('demo-caption');
    if (caption) caption.textContent = 'This is what every paper trade looks like inside ZERØ. Open a DEX to do it for real.';
    if (_state.ticker) clearInterval(_state.ticker);
    _state.ticker = setInterval(tick, TICK_INTERVAL_MS);
}

function tick() {
    if (!_state || _state.mode !== 'fake' || !_state.position) return;
    const elapsed = Date.now() - _state.startTime;
    const progress = Math.min(elapsed / SIM_DURATION_MS, 1);
    const { entryPrice, targetPrice } = _state.position;
    // Eased interpolation entry → target so the curve feels organic
    const baseline = entryPrice + (targetPrice - entryPrice) * easeOutQuad(progress);
    // Per-tick noise so the line wiggles like a real chart instead of
    // a smooth math curve. Noise scales with progress (early ticks
    // tighter, late ticks looser) so the rise feels accelerating.
    const noiseAmplitude = baseline * (TICK_NOISE_PCT / 100) * (0.4 + progress);
    const noise = (Math.random() - 0.5) * 2 * noiseAmplitude;
    const newPrice = Math.max(baseline + noise, entryPrice * 0.98); // never crash below 2% under entry
    _state.markPrice = newPrice;
    // Append the new mark and slide the visible window so the entry
    // marker stays visible (don't compress the historical view).
    _state.points.push(newPrice);
    if (_state.points.length > CHART_POINTS) _state.points.shift();
    drawChart();
    updateHud();
    if (progress >= 1) {
        clearInterval(_state.ticker);
        _state.ticker = null;
        const caption = document.getElementById('demo-caption');
        if (caption) caption.innerHTML = '<strong>That was a demo.</strong> Open a real DEX below to do it for real.';
        if (!_state.demoCompleted) {
            _state.demoCompleted = true;
            fireDemoCompleted('fake_zero');
            mountEmailCaptureAfterDemo();
        }
    }
}

function updateHud() {
    if (!_state || !_state.position) return;
    const markEl = document.getElementById('demo-mark-price');
    const pnlEl = document.getElementById('demo-pnl');
    if (markEl) markEl.textContent = formatPrice(_state.markPrice);
    if (pnlEl) {
        const pnlSol = (_state.markPrice - _state.position.entryPrice) / _state.position.entryPrice * _state.position.size;
        const sign = pnlSol >= 0 ? '+' : '';
        pnlEl.textContent = `${sign}${pnlSol.toFixed(4)} SOL`;
        pnlEl.classList.toggle('positive', pnlSol > 0);
        pnlEl.classList.toggle('negative', pnlSol < 0);
    }
}

function drawChart() {
    if (!_state || !_state.ctx) return;
    const ctx = _state.ctx;
    const w = _state.canvas.width;
    const h = _state.canvas.height;
    ctx.clearRect(0, 0, w, h);

    const visible = _state.points.slice(-CHART_POINTS);
    const min = Math.min(...visible);
    const max = Math.max(...visible);
    const range = max - min || 1;

    // Grid
    ctx.strokeStyle = 'rgba(255,255,255,0.04)';
    ctx.lineWidth = 1;
    for (let i = 1; i < 4; i++) {
        const y = (h / 4) * i;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
    }

    // Line
    ctx.strokeStyle = '#10b981';
    ctx.lineWidth = 2;
    ctx.beginPath();
    visible.forEach((p, i) => {
        const x = (i / (visible.length - 1)) * w;
        const y = h - ((p - min) / range) * (h * 0.85) - h * 0.075;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
    });
    ctx.stroke();

    // Fill
    const gradient = ctx.createLinearGradient(0, 0, 0, h);
    gradient.addColorStop(0, 'rgba(16,185,129,0.18)');
    gradient.addColorStop(1, 'rgba(16,185,129,0)');
    ctx.fillStyle = gradient;
    ctx.lineTo(w, h);
    ctx.lineTo(0, h);
    ctx.closePath();
    ctx.fill();

    // Entry marker (if position open)
    if (_state.position) {
        const entryY = h - ((_state.position.entryPrice - min) / range) * (h * 0.85) - h * 0.075;
        ctx.strokeStyle = 'rgba(96,165,250,0.5)';
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(0, entryY);
        ctx.lineTo(w, entryY);
        ctx.stroke();
        ctx.setLineDash([]);
        // BUY label
        ctx.fillStyle = '#60a5fa';
        ctx.font = '11px ui-sans-serif, system-ui, sans-serif';
        ctx.fillText('BUY', 8, entryY - 4);
    }
}

function generateChart(n, startPrice, targetGainPct) {
    // Random walk that biases toward a target end price (target = start * (1 + targetGainPct/100))
    const out = [];
    let p = startPrice;
    const target = startPrice * (1 + targetGainPct / 100);
    for (let i = 0; i < n; i++) {
        const drift = (target - p) / (n - i) * 0.5;
        const noise = (Math.random() - 0.5) * p * 0.025;
        p = Math.max(p * 0.5, p + drift + noise);
        out.push(p);
    }
    return out;
}

function easeOutQuad(t) {
    return 1 - (1 - t) * (1 - t);
}

// ===========================================================================
// SHARED HELPERS
// ===========================================================================

function fireAhaDemo(demoType) {
    try {
        analytics.track(EVENTS.AHA_FIRST_TRADE, {
            mode: 'demo',
            trade_side: 'buy',
            demo_type: demoType,
        });
    } catch (e) {
        console.warn('[Demo] aha_first_trade track failed:', e?.message);
    }

    // Phase 50 B2: 5s after AHA, ask how the user would describe ZERO
    // to a friend. Survey is optional UI — never block the demo flow.
    setTimeout(async () => {
        try {
            const { MicroSurvey } = await import('../modules/ui/micro-survey.js');
            MicroSurvey.show({
                id: 'aha_recommend',
                question: "How would you describe ZERO to a friend in one sentence?",
                options: [],
                allowOther: true,
                trigger: 'aha_post_buy',
                context: { demo_type: demoType },
            });
        } catch (_) { /* non-critical */ }
    }, 5000);
}

function fireDemoCompleted(demoType) {
    try {
        analytics.track(EVENTS.DEMO_COMPLETED, {
            demo_type: demoType,
        });
    } catch (e) {
        console.warn('[Demo] demo_completed track failed:', e?.message);
    }
}

function mountEmailCaptureAfterDemo() {
    const mount = document.getElementById('demo-email-capture-root');
    if (!mount) return;
    try {
        renderEmailCaptureForm(mount, {
            source: 'demo_stats',
            title: 'Get your paper trading stats emailed to you',
        });
    } catch (e) {
        console.warn('[Demo] email-capture mount failed:', e?.message);
    }
}

function formatPrice(p) {
    if (p >= 1) return `$${p.toFixed(4)}`;
    if (p >= 0.01) return `$${p.toFixed(5)}`;
    if (p >= 0.0001) return `$${p.toFixed(7)}`;
    return `$${p.toExponential(3)}`;
}

function formatPriceUsd(p) {
    if (!Number.isFinite(p)) return '—';
    if (p >= 1) return `$${p.toFixed(4)}`;
    if (p >= 0.01) return `$${p.toFixed(5)}`;
    if (p >= 0.0001) return `$${p.toFixed(7)}`;
    return `$${p.toExponential(3)}`;
}

function formatMc(mc) {
    if (!Number.isFinite(mc)) return '—';
    if (mc >= 1e9) return `$${(mc / 1e9).toFixed(2)}B`;
    if (mc >= 1e6) return `$${(mc / 1e6).toFixed(2)}M`;
    if (mc >= 1e3) return `$${(mc / 1e3).toFixed(1)}K`;
    return `$${mc.toFixed(0)}`;
}

function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
}
