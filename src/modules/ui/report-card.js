/**
 * ZER\u00D8 Trader Report Card
 * Canvas-based branded image card matching the website dashboard BehavioralScorecard design.
 * Design language: #0d1117 bg, #141b23 card, #00d4aa teal, #7c5cfc purple, #ff4d4d red.
 */

import { Store } from '../store.js';
import { Analytics } from '../core/analytics.js';
import { DiagnosticsStore } from '../diagnostics-store.js';
import { EventType } from '../schemas.js';
import { FeatureManager } from '../featureManager.js';

const W = 600;
const H = 540;
const W_SQ = 1080;
const H_SQ = 1080;
const FONT = 'system-ui, -apple-system, sans-serif';

/** Pure dimension resolver — exported for tests. */
export function getCardDims(format) {
    if (format === 'square-1080') return { w: W_SQ, h: H_SQ };
    return { w: W, h: H };
}

// Website dashboard color palette
const C = {
    bg:       '#0d1117',
    card:     '#141b23',
    border:   'rgba(255,255,255,0.1)',
    teal:     '#00d4aa',
    purple:   '#7c5cfc',
    blue:     '#5B8DFF',
    red:      '#ff4d4d',
    amber:    '#f59e0b',
    text:     '#f0f4f8',
    muted:    '#8b9ab0',
    dim:      '#475569',
};

// Preset theme table — exported so modal can list keys
export const THEMES = {
    'zero-dark':    { bg: '#0d1117', accent: 'radial-teal' },
    'zero-purple':  { bg: '#0d0a1f', accent: 'radial-purple' },
    'zero-midnight':{ bg: '#000814', accent: 'radial-blue' },
    'zero-crimson': { bg: '#1a0a0d', accent: 'radial-red' },
};

export const ReportCardThemes = THEMES;

export const ReportCard = {
    /**
     * Generate a report card PNG data URL from explicit parameters.
     * Does NOT read from Store — all data must be passed in.
     *
     * @param {Object} opts
     * @param {Object} opts.session      - session object (realized, trades, disciplineScore, etc.)
     * @param {Object} opts.tradesMap    - object keyed by trade id
     * @param {boolean} opts.isShadow    - true for shadow mode session
     * @param {boolean} opts.isElite     - true for elite tier
     * @param {number}  opts.solUsdPrice - SOL price in USD; 0/null → fallback to SOL display
     * @param {string}  [opts.theme]     - preset theme key (default: 'zero-dark')
     * @param {string}  [opts.bgDataUrl] - optional data URL for custom background image
     * @param {string}  [opts.format]    - 'card-600' (default, 600x540) or 'square-1080' (1080x1080 share card)
     * @param {string}  [opts.referralCode] - vanity referral code; appended to deeplink on square-1080
     * @returns {Promise<string|null>}   PNG data URL
     */
    async generateWithOptions(opts) {
        const {
            session,
            tradesMap,
            isShadow,
            isElite,
            solUsdPrice,
            theme = 'zero-dark',
            bgDataUrl = null,
            format = 'card-600',
            referralCode = null,
        } = opts || {};

        try {
            const dims = getCardDims(format);
            const canvas = document.createElement('canvas');
            canvas.width = dims.w;
            canvas.height = dims.h;
            const ctx = canvas.getContext('2d');
            if (!ctx) return null;

            // ==================== SQUARE-1080 SHARE CARD (Phase 39 / D-10, D-11) ====================
            if (format === 'square-1080') {
                const themeBg = THEMES[theme]?.bg || C.bg;
                ctx.fillStyle = themeBg;
                ctx.fillRect(0, 0, dims.w, dims.h);
                this._drawSquare1080(ctx, { session, tradesMap, isShadow, isElite, solUsdPrice, referralCode });

                try {
                    DiagnosticsStore.logEvent(EventType.SHARE_GENERATED, {
                        type: 'report_card_1080',
                        mode: isShadow ? 'shadow' : 'paper',
                        tier: isElite ? 'elite' : 'free',
                        tradeCount: Object.values(tradesMap || {}).length,
                        theme,
                        has_referral_code: !!referralCode,
                    });
                } catch (_) { /* non-critical */ }

                return canvas.toDataURL('image/png');
            }

            // ==================== BACKGROUND ====================
            if (bgDataUrl) {
                // Custom background image: cover-crop to canvas
                const img = new Image();
                img.crossOrigin = 'anonymous';
                await new Promise((resolve) => {
                    img.onload = resolve;
                    img.onerror = resolve; // fallback silently
                    img.src = bgDataUrl;
                });
                if (img.naturalWidth > 0) {
                    // object-fit: cover math
                    const scale = Math.max(W / img.naturalWidth, H / img.naturalHeight);
                    const sw = img.naturalWidth * scale;
                    const sh = img.naturalHeight * scale;
                    const sx = (W - sw) / 2;
                    const sy = (H - sh) / 2;
                    ctx.drawImage(img, sx, sy, sw, sh);
                } else {
                    // Image failed to load — use dark fallback
                    ctx.fillStyle = THEMES['zero-dark'].bg;
                    ctx.fillRect(0, 0, W, H);
                }
            } else {
                // Preset theme background
                const themeBg = THEMES[theme]?.bg || C.bg;
                ctx.fillStyle = themeBg;
                ctx.fillRect(0, 0, W, H);

                // Subtle gradient overlay (matches website card bg-gradient)
                const bgGrad = ctx.createRadialGradient(W * 0.7, 0, 0, W * 0.7, 0, W * 0.6);
                bgGrad.addColorStop(0, 'rgba(0, 212, 170, 0.03)');
                bgGrad.addColorStop(1, 'transparent');
                ctx.fillStyle = bgGrad;
                ctx.fillRect(0, 0, W, H);
            }

            // Semi-transparent overlay so text is readable regardless of background
            ctx.fillStyle = 'rgba(0,0,0,0.45)';
            ctx.fillRect(0, 0, W, H);

            // Draw all card content (headers, stats, trades, footer)
            this._drawCardContent(ctx, { session, tradesMap, isShadow, isElite, solUsdPrice });

            // Log event
            try {
                DiagnosticsStore.logEvent(EventType.SHARE_GENERATED, {
                    type: 'report_card',
                    mode: isShadow ? 'shadow' : 'paper',
                    tier: isElite ? 'elite' : 'free',
                    tradeCount: Object.values(tradesMap || {}).length,
                    theme,
                    custom_bg: !!bgDataUrl,
                });
            } catch (_) { /* non-critical */ }

            return canvas.toDataURL('image/png');
        } catch (e) {
            console.error('[ReportCard] Generation failed:', e);
            return null;
        }
    },

    /**
     * Draw all card content (everything except the background fill/image and dark overlay).
     *
     * @param {CanvasRenderingContext2D} ctx
     * @param {Object} opts
     */
    _drawCardContent(ctx, { session, tradesMap, isShadow, isElite, solUsdPrice }) {
        const trades = Object.values(tradesMap || {}).sort((a, b) => a.ts - b.ts);
        const sellTrades = trades.filter(t => t.side === 'SELL');
        const wins = sellTrades.filter(t => (t.realizedPnlSol || 0) > 0).length;
        const losses = sellTrades.filter(t => (t.realizedPnlSol || 0) < 0).length;
        const winRate = sellTrades.length > 0 ? ((wins / sellTrades.length) * 100) : 0;
        const totalPnl = session.realized || 0;
        const disciplineScore = session.disciplineScore ?? 100;
        const equityHistory = session.equityHistory || [];

        // Best / worst trades
        let bestTrade = null, worstTrade = null;
        for (const t of sellTrades) {
            const pnl = t.realizedPnlSol || 0;
            if (!bestTrade || pnl > (bestTrade.realizedPnlSol || 0)) bestTrade = t;
            if (!worstTrade || pnl < (worstTrade.realizedPnlSol || 0)) worstTrade = t;
        }

        // ==================== EQUITY CURVE (background) ====================
        if (equityHistory.length >= 3) {
            this._drawEquityCurve(ctx, equityHistory, totalPnl >= 0);
        }

        // ==================== TOP GLOW LINE (website signature) ====================
        const glowGrad = ctx.createLinearGradient(0, 0, W, 0);
        glowGrad.addColorStop(0, 'transparent');
        glowGrad.addColorStop(0.3, C.teal);
        glowGrad.addColorStop(0.7, C.purple);
        glowGrad.addColorStop(1, 'transparent');
        ctx.strokeStyle = glowGrad;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(0, 1);
        ctx.lineTo(W, 1);
        ctx.stroke();

        // ==================== BORDER ====================
        ctx.strokeStyle = C.border;
        ctx.lineWidth = 1;
        this._roundRect(ctx, 0, 0, W, H, 16);
        ctx.stroke();

        // ==================== ZER\u00D8 HEADER ====================
        // Gradient text effect (simulated with teal → purple)
        const logoGrad = ctx.createLinearGradient(24, 0, 130, 0);
        logoGrad.addColorStop(0, C.purple);
        logoGrad.addColorStop(0.5, C.blue);
        logoGrad.addColorStop(1, C.teal);
        ctx.fillStyle = logoGrad;
        ctx.font = `900 36px ${FONT}`;
        ctx.fillText('ZER\u00D8', 24, 48);

        // Subtitle
        ctx.fillStyle = C.muted;
        ctx.font = `600 11px ${FONT}`;
        ctx.fillText('YOUR BEHAVIORAL EDGE', 24, 66);

        // Mode badge (right side) — PAPER SESSION / SHADOW SESSION
        const badgeText = isShadow ? 'SHADOW SESSION' : 'PAPER SESSION';
        const badgeColor = isShadow ? C.purple : C.teal;
        ctx.font = `bold 9px ${FONT}`;
        const badgeW = ctx.measureText(badgeText).width + 16;
        const badgeX = W - badgeW - 20;
        ctx.fillStyle = badgeColor + '18'; // 10% opacity
        this._roundRect(ctx, badgeX, 30, badgeW, 22, 11);
        ctx.fill();
        ctx.strokeStyle = badgeColor + '60'; // 40% opacity
        ctx.lineWidth = 1;
        this._roundRect(ctx, badgeX, 30, badgeW, 22, 11);
        ctx.stroke();
        ctx.fillStyle = badgeColor;
        ctx.fillText(badgeText, badgeX + 8, 44);

        // ==================== P&L HERO ====================
        const pnlSol = totalPnl;
        const pnlUsd = solUsdPrice ? pnlSol * solUsdPrice : null;
        const pnlColor = pnlSol >= 0 ? C.teal : C.red;
        ctx.fillStyle = pnlColor;
        ctx.font = `bold 52px ${FONT}`;

        let pnlText;
        let pnlLabel;
        if (pnlUsd != null) {
            pnlText = (pnlUsd >= 0 ? '+$' : '-$') + Math.abs(pnlUsd).toFixed(2);
            pnlLabel = 'Session P&L (USD)';
        } else {
            pnlText = (pnlSol >= 0 ? '+' : '') + pnlSol.toFixed(3) + ' SOL';
            pnlLabel = 'Session P&L (SOL)';
        }
        ctx.fillText(pnlText, 24, 128);

        // SOL price unavailable subline
        if (pnlUsd == null) {
            ctx.fillStyle = C.muted;
            ctx.font = `500 10px ${FONT}`;
            ctx.fillText('SOL price unavailable', 24, 145);
        }

        // Session info line
        ctx.fillStyle = C.muted;
        ctx.font = `500 12px ${FONT}`;
        const durationMin = session.startTime ? Math.floor((Date.now() - session.startTime) / 60000) : 0;
        const durText = durationMin >= 60 ? `${Math.floor(durationMin / 60)}h ${durationMin % 60}m` : `${durationMin}m`;
        const infoY = pnlUsd == null ? 162 : 150;
        ctx.fillText(`${trades.length} trades  \u00B7  ${durText} session  \u00B7  ${pnlLabel}`, 24, infoY);

        // ==================== STATS CARDS ROW ====================
        const cardsY = 172;
        const cardH = 70;
        const gap = 10;
        const cardW = (W - 48 - gap * 3) / 4;

        const statCards = [
            { label: 'WIN RATE', value: winRate.toFixed(0) + '%', color: winRate >= 50 ? C.teal : C.red },
            { label: 'RECORD', value: `${wins}W / ${losses}L`, color: C.text },
            { label: 'DISCIPLINE', value: '' + disciplineScore, color: disciplineScore >= 70 ? C.teal : disciplineScore >= 50 ? C.amber : C.red },
            { label: 'STREAK', value: (session.winStreak || 0) > 0 ? `${session.winStreak}W` : (session.lossStreak || 0) > 0 ? `${session.lossStreak}L` : '0', color: C.text },
        ];

        statCards.forEach((s, i) => {
            const x = 24 + i * (cardW + gap);

            // Card background
            ctx.fillStyle = C.card;
            this._roundRect(ctx, x, cardsY, cardW, cardH, 10);
            ctx.fill();
            ctx.strokeStyle = 'rgba(255,255,255,0.06)';
            ctx.lineWidth = 1;
            this._roundRect(ctx, x, cardsY, cardW, cardH, 10);
            ctx.stroke();

            // Value
            ctx.fillStyle = s.color;
            ctx.font = `bold 22px ${FONT}`;
            ctx.fillText(s.value, x + 12, cardsY + 32);

            // Label
            ctx.fillStyle = C.muted;
            ctx.font = `bold 8px ${FONT}`;
            ctx.fillText(s.label, x + 12, cardsY + 50);
        });

        // ==================== BEST / WORST TRADE CARDS ====================
        const tradeY = cardsY + cardH + 14;
        const halfW = (W - 48 - gap) / 2;

        // Best trade
        this._drawTradeCard(ctx, 24, tradeY, halfW, 68, 'BEST TRADE', bestTrade, true);

        // Worst trade
        this._drawTradeCard(ctx, 24 + halfW + gap, tradeY, halfW, 68, 'WORST TRADE', worstTrade, false);

        // ==================== ELITE SECTION ====================
        if (isElite && trades.length >= 5) {
            const eliteY = tradeY + 82;
            const state = Store.state;
            if (state) {
                const profile = Analytics.generateTraderProfile(state);
                if (profile.ready) {
                    // Style pill
                    const styleText = profile.tradingStyle?.style || 'N/A';
                    ctx.font = `bold 11px ${FONT}`;
                    const styleW = ctx.measureText(styleText).width + 20;

                    ctx.fillStyle = C.purple + '18';
                    this._roundRect(ctx, 24, eliteY, styleW, 26, 13);
                    ctx.fill();
                    ctx.strokeStyle = C.purple + '50';
                    ctx.lineWidth = 1;
                    this._roundRect(ctx, 24, eliteY, styleW, 26, 13);
                    ctx.stroke();
                    ctx.fillStyle = C.purple;
                    ctx.font = `bold 11px ${FONT}`;
                    ctx.fillText(styleText, 34, eliteY + 17);

                    // Best strategy + risk
                    let nextX = 24 + styleW + 14;
                    ctx.fillStyle = C.muted;
                    ctx.font = `500 11px ${FONT}`;
                    if (profile.bestStrategies?.top?.[0]) {
                        const best = profile.bestStrategies.top[0];
                        ctx.fillText(`Best: ${best.name} (${best.winRate}% WR)`, nextX, eliteY + 17);
                        nextX += ctx.measureText(`Best: ${best.name} (${best.winRate}% WR)`).width + 16;
                    }
                    ctx.fillStyle = C.dim;
                    ctx.fillText(`Risk: ${profile.riskProfile?.profile || 'N/A'}`, nextX, eliteY + 17);
                }
            }
        }

        // ==================== EQUITY LABEL ====================
        if (equityHistory.length >= 3) {
            ctx.fillStyle = 'rgba(255,255,255,0.15)';
            ctx.font = `500 8px ${FONT}`;
            ctx.fillText('EQUITY CURVE', W - 100, H - 52);
        }

        // ==================== FOOTER ====================
        // Bottom glow line
        const footGlow = ctx.createLinearGradient(0, 0, W, 0);
        footGlow.addColorStop(0, 'transparent');
        footGlow.addColorStop(0.5, C.teal + '40');
        footGlow.addColorStop(1, 'transparent');
        ctx.strokeStyle = footGlow;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(24, H - 36);
        ctx.lineTo(W - 24, H - 36);
        ctx.stroke();

        // ZER\u00D8 branding
        ctx.fillStyle = C.dim;
        ctx.font = `bold 12px ${FONT}`;
        ctx.fillText('ZER\u00D8', 24, H - 14);

        ctx.fillStyle = 'rgba(255,255,255,0.15)';
        ctx.font = `500 10px ${FONT}`;
        ctx.fillText('\u00B7  get-zero.xyz', 62, H - 14);

        // Date
        const date = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
        ctx.fillStyle = 'rgba(255,255,255,0.15)';
        ctx.font = `500 10px ${FONT}`;
        const dateW = ctx.measureText(date).width;
        ctx.fillText(date, W - dateW - 24, H - 14);
    },

    /**
     * Compute pure share-card data from session + trades. Pure; no DOM.
     * Returns { pnlUsd, pnlSol, pctReturn, tradeCount, winRate, topTrade, modeLabel, deeplink, isProfit }.
     */
    _computeShareCardData({ session, tradesMap, isShadow, solUsdPrice, referralCode }) {
        const trades = Object.values(tradesMap || {});
        const sells = trades.filter(t => t.side === 'SELL');
        const wins = sells.filter(t => (t.realizedPnlSol || 0) > 0).length;
        const winRate = sells.length > 0 ? (wins / sells.length) * 100 : 0;

        const pnlSol = (session && session.realized) || 0;
        const pnlUsd = solUsdPrice ? pnlSol * solUsdPrice : null;

        // Percent return relative to starting balance
        const startSol = (session && (session.startingBalance || session.startSol)) || 0;
        const pctReturn = startSol > 0 ? (pnlSol / startSol) * 100 : 0;

        // Top realized trade
        let topTrade = null;
        for (const t of sells) {
            const pnl = t.realizedPnlSol || 0;
            if (!topTrade || pnl > (topTrade.realizedPnlSol || 0)) topTrade = t;
        }

        const isProfit = pnlSol >= 0;
        const modeLabel = isShadow ? 'Shadow Mode' : 'Paper Trade';
        const code = (referralCode || '').toString().trim();
        const deeplink = code ? `get-zero.xyz/r/${code}` : 'get-zero.xyz';

        return {
            pnlSol,
            pnlUsd,
            pctReturn,
            tradeCount: trades.length,
            sellCount: sells.length,
            winRate,
            topTrade,
            isProfit,
            modeLabel,
            deeplink,
        };
    },

    /**
     * Format a topTrade object into a display string: "$WIF +$420 (+34%)" or fallback.
     * Pure; no DOM.
     */
    _formatTopTradeLine(topTrade, solUsdPrice) {
        if (!topTrade) return 'Top: —';
        const symbol = (topTrade.symbol || (topTrade.mint ? topTrade.mint.slice(0, 6) : '???')).toString().slice(0, 12);
        const pnlSol = topTrade.realizedPnlSol || 0;
        const pnlUsd = solUsdPrice ? pnlSol * solUsdPrice : null;
        const sign = pnlSol >= 0 ? '+' : '-';
        let pnlStr;
        if (pnlUsd != null) {
            pnlStr = sign + '$' + Math.abs(pnlUsd).toFixed(2);
        } else {
            pnlStr = sign + Math.abs(pnlSol).toFixed(3) + ' SOL';
        }
        // Optional pct using cost basis if present
        let pctStr = '';
        const cost = topTrade.costBasisSol || topTrade.entryCostSol;
        if (cost && cost > 0) {
            const pct = (pnlSol / cost) * 100;
            const pctSign = pct >= 0 ? '+' : '';
            pctStr = ` (${pctSign}${pct.toFixed(1)}%)`;
        }
        return `Top: $${symbol} ${pnlStr}${pctStr}`;
    },

    /**
     * Draw the 1080×1080 viral share card per D-11.
     * MUST render: dollar PnL, percent PnL, top trade, mode label, watermark "Tracked with ZERØ", deeplink text.
     */
    _drawSquare1080(ctx, opts) {
        const data = this._computeShareCardData(opts);
        const { pnlSol, pnlUsd, pctReturn, tradeCount, winRate, topTrade, isProfit, modeLabel, deeplink } = data;
        const w = W_SQ;
        const h = H_SQ;

        // Subtle gradient overlay
        const bgGrad = ctx.createLinearGradient(0, 0, 0, h);
        bgGrad.addColorStop(0, 'rgba(0, 212, 170, 0.05)');
        bgGrad.addColorStop(1, 'rgba(124, 92, 252, 0.05)');
        ctx.fillStyle = bgGrad;
        ctx.fillRect(0, 0, w, h);

        // Top glow line
        const glowGrad = ctx.createLinearGradient(0, 0, w, 0);
        glowGrad.addColorStop(0, 'transparent');
        glowGrad.addColorStop(0.3, C.teal);
        glowGrad.addColorStop(0.7, C.purple);
        glowGrad.addColorStop(1, 'transparent');
        ctx.strokeStyle = glowGrad;
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(0, 2);
        ctx.lineTo(w, 2);
        ctx.stroke();

        // ===== TOP BAND =====
        // ZERØ wordmark (left)
        const logoGrad = ctx.createLinearGradient(60, 0, 280, 0);
        logoGrad.addColorStop(0, C.purple);
        logoGrad.addColorStop(0.5, C.blue);
        logoGrad.addColorStop(1, C.teal);
        ctx.fillStyle = logoGrad;
        ctx.font = `900 72px ${FONT}`;
        ctx.fillText('ZERØ', 60, 110);

        // Mode label (right)
        const modeColor = opts.isShadow ? C.purple : C.teal;
        ctx.font = `bold 36px ${FONT}`;
        const modeW = ctx.measureText(modeLabel).width;
        const modeX = w - modeW - 60;
        ctx.fillStyle = modeColor + '22';
        this._roundRect(ctx, modeX - 20, 60, modeW + 40, 60, 30);
        ctx.fill();
        ctx.strokeStyle = modeColor + '88';
        ctx.lineWidth = 2;
        this._roundRect(ctx, modeX - 20, 60, modeW + 40, 60, 30);
        ctx.stroke();
        ctx.fillStyle = modeColor;
        ctx.fillText(modeLabel, modeX, 102);

        // ===== HERO BLOCK (centered) =====
        const pnlColor = isProfit ? '#22c55e' : '#ef4444';
        ctx.fillStyle = pnlColor;
        ctx.font = `900 160px ${FONT}`;

        let dollarText;
        if (pnlUsd != null) {
            const sign = pnlUsd >= 0 ? '+' : '-';
            dollarText = `${sign}$${Math.abs(pnlUsd).toFixed(2)}`;
        } else {
            const sign = pnlSol >= 0 ? '+' : '-';
            dollarText = `${sign}${Math.abs(pnlSol).toFixed(3)} SOL`;
        }
        const dollarW = ctx.measureText(dollarText).width;
        ctx.fillText(dollarText, (w - dollarW) / 2, 380);

        // Subtitle: percent PnL
        const pctSign = pctReturn >= 0 ? '+' : '';
        const pctText = `${pctSign}${pctReturn.toFixed(1)}%`;
        ctx.font = `bold 72px ${FONT}`;
        const pctW = ctx.measureText(pctText).width;
        ctx.fillText(pctText, (w - pctW) / 2, 470);

        // ===== STATS ROW =====
        ctx.fillStyle = C.muted;
        ctx.font = `600 32px ${FONT}`;
        const statsLine = `Trades: ${tradeCount} · Win rate: ${winRate.toFixed(0)}%`;
        const statsW = ctx.measureText(statsLine).width;
        ctx.fillText(statsLine, (w - statsW) / 2, 560);

        // ===== TOP TRADE LINE =====
        ctx.fillStyle = C.text;
        ctx.font = `bold 40px ${FONT}`;
        const topLine = this._formatTopTradeLine(topTrade, opts.solUsdPrice);
        const topW = ctx.measureText(topLine).width;
        ctx.fillText(topLine, (w - topW) / 2, 660);

        // ===== TIME PERIOD LABEL =====
        ctx.fillStyle = C.dim;
        ctx.font = `500 26px ${FONT}`;
        const periodText = "Today's session";
        const periodW = ctx.measureText(periodText).width;
        ctx.fillText(periodText, (w - periodW) / 2, 720);

        // ===== FOOTER BAND =====
        // Footer divider glow
        const footGlow = ctx.createLinearGradient(0, 0, w, 0);
        footGlow.addColorStop(0, 'transparent');
        footGlow.addColorStop(0.5, C.teal + '55');
        footGlow.addColorStop(1, 'transparent');
        ctx.strokeStyle = footGlow;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(60, h - 130);
        ctx.lineTo(w - 60, h - 130);
        ctx.stroke();

        // Watermark "Tracked with ZERØ" (left)
        ctx.fillStyle = C.text;
        ctx.font = `bold 32px ${FONT}`;
        ctx.fillText('Tracked with ZERØ', 60, h - 60);

        // Deeplink (right)
        ctx.fillStyle = C.teal;
        ctx.font = `bold 32px ${FONT}`;
        const deepW = ctx.measureText(deeplink).width;
        ctx.fillText(deeplink, w - deepW - 60, h - 60);
    },

    /**
     * Backward-compatible wrapper: reads from Store and calls generateWithOptions.
     * Returns a Promise<string|null>.
     */
    async generate() {
        const state = Store.state;
        if (!state) return null;
        const session = Store.getActiveSession();
        const tradesMap = Store.getActiveTrades();
        const isShadow = Store.isShadowMode();
        // Elite styling/data is only valid when the user is actually in an
        // elite mode (paper-elite or shadow). Bare tier check leaks elite
        // chrome into Paper Free / Analysis report cards. the project conventions
        // regression audit 2026-05-24.
        const isElite = FeatureManager.isEliteModeActive(state);
        const { PnlCalculator } = await import('../core/pnl-calculator.js');
        const solUsdPrice = PnlCalculator.getSolPrice();
        return this.generateWithOptions({ session, tradesMap, isShadow, isElite, solUsdPrice });
    },

    /**
     * Download the report card as a PNG file.
     * Now async because generate() returns a Promise.
     */
    async download() {
        const dataUrl = await this.generate();
        if (!dataUrl) return;

        const blob = await (await fetch(dataUrl)).blob();
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.download = `zero_report_${new Date().toISOString().slice(0, 10)}.png`;
        link.href = url;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    },

    /** Draw a best/worst trade card. */
    _drawTradeCard(ctx, x, y, w, h, label, trade, isBest) {
        const accent = isBest ? C.teal : C.red;
        const hasData = trade && ((isBest && (trade.realizedPnlSol || 0) > 0) || (!isBest && (trade.realizedPnlSol || 0) < 0));

        // Card bg
        ctx.fillStyle = C.card;
        this._roundRect(ctx, x, y, w, h, 10);
        ctx.fill();

        // Accent border
        ctx.strokeStyle = hasData ? accent + '30' : 'rgba(255,255,255,0.04)';
        ctx.lineWidth = 1;
        this._roundRect(ctx, x, y, w, h, 10);
        ctx.stroke();

        // Left accent bar
        if (hasData) {
            ctx.fillStyle = accent;
            this._roundRect(ctx, x, y, 3, h, 2);
            ctx.fill();
        }

        if (hasData) {
            // Label
            ctx.fillStyle = C.muted;
            ctx.font = `bold 8px ${FONT}`;
            ctx.fillText(label, x + 14, y + 16);

            // Token symbol
            const symbol = (trade.symbol || trade.mint?.slice(0, 6) || '???').slice(0, 10);
            ctx.fillStyle = C.text;
            ctx.font = `bold 16px ${FONT}`;
            ctx.fillText(symbol, x + 14, y + 38);

            // PnL amount
            const pnl = trade.realizedPnlSol || 0;
            ctx.fillStyle = accent;
            ctx.font = `bold 16px ${FONT}`;
            const pnlStr = (pnl >= 0 ? '+' : '') + pnl.toFixed(3) + ' SOL';
            ctx.fillText(pnlStr, x + 14, y + 58);
        } else {
            ctx.fillStyle = C.dim;
            ctx.font = `500 11px ${FONT}`;
            const msg = isBest ? 'No winning trades yet' : 'No losing trades';
            ctx.fillText(msg, x + 14, y + h / 2 + 4);
        }
    },

    /** Draw equity curve as subtle background element. */
    _drawEquityCurve(ctx, equityHistory, isProfit) {
        const pad = { left: 24, right: 24, top: 360, bottom: 50 };
        const gW = W - pad.left - pad.right;
        const gH = H - pad.top - pad.bottom;

        const vals = equityHistory.map(e => e.equity);
        const mn = Math.min(...vals);
        const mx = Math.max(...vals);
        const range = mx - mn || 1;

        const gx = (i) => pad.left + (i / (vals.length - 1)) * gW;
        const gy = (v) => pad.top + gH - ((v - mn) / range) * gH;

        // Fill
        ctx.beginPath();
        ctx.moveTo(gx(0), pad.top + gH);
        for (let i = 0; i < vals.length; i++) ctx.lineTo(gx(i), gy(vals[i]));
        ctx.lineTo(gx(vals.length - 1), pad.top + gH);
        ctx.closePath();

        const fg = ctx.createLinearGradient(0, pad.top, 0, pad.top + gH);
        const accent = isProfit ? C.teal : C.red;
        fg.addColorStop(0, accent + '14'); // ~8%
        fg.addColorStop(1, accent + '00');
        ctx.fillStyle = fg;
        ctx.fill();

        // Line
        ctx.beginPath();
        for (let i = 0; i < vals.length; i++) {
            if (i === 0) ctx.moveTo(gx(i), gy(vals[i]));
            else ctx.lineTo(gx(i), gy(vals[i]));
        }
        ctx.strokeStyle = accent + '50'; // ~30%
        ctx.lineWidth = 1.5;
        ctx.stroke();

        // End dot with glow
        const lx = gx(vals.length - 1), ly = gy(vals[vals.length - 1]);
        ctx.beginPath();
        ctx.arc(lx, ly, 6, 0, Math.PI * 2);
        ctx.fillStyle = accent + '20';
        ctx.fill();
        ctx.beginPath();
        ctx.arc(lx, ly, 3, 0, Math.PI * 2);
        ctx.fillStyle = accent;
        ctx.fill();
    },

    /** Rounded rectangle helper with quadratic bezier fallback. */
    _roundRect(ctx, x, y, w, h, r) {
        ctx.beginPath();
        if (typeof ctx.roundRect === 'function') {
            ctx.roundRect(x, y, w, h, r);
        } else {
            ctx.moveTo(x + r, y);
            ctx.lineTo(x + w - r, y);
            ctx.quadraticCurveTo(x + w, y, x + w, y + r);
            ctx.lineTo(x + w, y + h - r);
            ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
            ctx.lineTo(x + r, y + h);
            ctx.quadraticCurveTo(x, y + h, x, y + h - r);
            ctx.lineTo(x, y + r);
            ctx.quadraticCurveTo(x, y, x + r, y);
            ctx.closePath();
        }
    },
};
