// Plan 37-05 — Recap Modal
// Trial-end behavioral recap. The single conversion surface that all of
// Phase 37's triggers funnel into.
//
// Sprint 1 scope: 2 cohort copy variants ship — 'flagged-loss' (37-03 trigger)
// and 'trial-exhausted' (37-01 safety-net). The remaining 4 cohorts are
// reserved as TODO placeholders for Sprint 3 backfill. Unknown cohort keys
// fall back to 'trial-exhausted' copy per D-16 fallback rule, which means
// 37-03's dispatcher can fire any of the 6 cohort keys today and the 4
// deferred ones will safely render trial-exhausted copy until Sprint 3.
//
// Public API:
//   RecapModal.open({ cohort, variant?, trade?, position?, ...ctx })
//   RecapModal.showRecapModal(args) — alias for 37-03 Task 4 dispatcher
//   RecapModal.close()

import { Store } from '../store.js';
import { CheckoutModal } from '../ui/checkout-modal.js';
import { RECAP_MODAL_STYLES } from '../ui/recap-modal-styles.js';
import { computeDebriefModel } from './debrief-model.js';
// Note: awardMilestone import removed — Phase 39 moved milestone-award ownership to ShareCardModal (W6).

// Cohort-aware copy variants per D-16. Sprint 1 ships 2; the other 4 are
// TODO placeholders that fall back to 'trial-exhausted' via the unknown-key
// fallback in open().
const COPY = {
    // Cohort G — existing real-trader, lost on a Trust-Score-flagged token (37-03 Task 3)
    'flagged-loss': {
        headline: 'That one stung.',
        body: (ctx) => `You bought ${ctx?.symbol || 'a token'} with a Trust Score of ${ctx?.score ?? '—'}. ZERØ flagged it. Elite would have showed you the same warning before the buy — and tracked the recovery for you.`,
        primary: 'Upgrade to Elite — $14.99/mo',
    },
    // Any cohort — trial ran out (37-01 Task 5 + Task 3 in this plan)
    'trial-exhausted': {
        headline: 'Your preview is up. Here is what we saw.',
        body: (ctx) => `${ctx?.trade_count ?? 0} trades · ${ctx?.sign}${ctx?.realized_sol ?? 0} SOL · Discipline score ${ctx?.discipline ?? '—'}. Elite keeps tracking — adds AI Debrief, Shadow Mode, and the trust scanner.`,
        primary: 'Upgrade to Elite — $14.99/mo',
    },
    // Phase 52 — post-session debrief (Surface 4). Hook-adaptive headline/body;
    // primary CTA differs by tier (free → unlock, elite → share).
    'session-debrief': {
        headline: (ctx) => _debriefHeadline(ctx),
        body: (ctx) => _debriefBody(ctx),
        primary: (ctx) => (ctx?.isFreeUser ? 'Unlock Full Breakdown' : 'Share to X'),
    },
    // TODO(Sprint 3): paper-session3 — Cohort D self-aware degen, end of session 3 (D-16)
    //   Identity framing — "we have data about you that you don't have"
    // TODO(Sprint 3): paper-week2 — Cohort C strategy-tester, end of week 2 (D-16)
    //   Strategy-expectancy framing — show them their own math
    // TODO(Sprint 3): graduating — Cohort B+E first real swap (D-17 phase transition)
    //   Bridge framing — paper discipline meets real money
    // TODO(Sprint 3): shadow-debrief — Cohort G post-debrief (D-10 lifetime gate)
    //   Post-first-Shadow-session debrief; flips lifetime CTA visibility
};

let _stylesInjected = false;
let _modalRoot = null;

function injectStyles() {
    if (_stylesInjected) return;
    try {
        const style = document.createElement('style');
        style.id = 'zeroRecapModalStyles';
        style.textContent = RECAP_MODAL_STYLES;
        document.head.appendChild(style);
        _stylesInjected = true;
    } catch (_) {}
}

function escapeHtml(s) {
    if (s == null) return '';
    return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// ── Session-debrief render helpers (Surface 4) ────────────────────────────
// Hook-adaptive headline (D-12). ctx carries the computeDebriefModel output.
function _debriefHeadline(ctx) {
    const hook = ctx?.hookType;
    if (hook === 'giveback') return `You were up ${(ctx.peakGainSol || 0).toFixed(2)} SOL. Here's where it turned.`;
    if (hook === 'best_win') return `Best trade: +${(ctx.bestWinSol || 0).toFixed(2)} SOL.`;
    return `Discipline: ${ctx.disciplineScore ?? '—'}/100 this session.`;
}

function _debriefScorecardHtml(ctx) {
    const pnl = Number(ctx.realizedSol || 0);
    const pnlColor = pnl >= 0 ? '#e6edf3' : '#ef4444';
    const pnlStr = `${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)} SOL`;
    const cell = (val, color, label) =>
        `<div style="min-width:80px"><div style="font-size:18px;font-weight:700;color:${color}">${escapeHtml(val)}</div><div style="font-size:12px;font-weight:400;color:#6e7681;text-transform:uppercase;letter-spacing:0.7px">${escapeHtml(label)}</div></div>`;
    return `<div style="display:flex;flex-wrap:wrap;gap:12px 20px;background:rgba(255,255,255,0.04);border-radius:8px;padding:16px;margin:12px 0 16px">${cell(pnlStr, pnlColor, 'Realized PnL')}${cell(`${ctx.disciplineScore ?? '—'}/100`, '#e6edf3', 'Discipline')}${cell(String(ctx.tradeCount ?? 0), '#e6edf3', 'Trades')}</div>`;
}

// Free-tier gated tease: blurred curve placeholder + upsell line (D-13).
function _debriefFreeTeaseHtml() {
    return `<div style="height:60px;background:linear-gradient(90deg,rgba(0,255,136,0.05),rgba(20,184,166,0.08));border-radius:6px;filter:blur(3px);pointer-events:none;margin:8px 0"></div><div style="font-size:12px;color:#6e7681;text-align:center;margin:8px 0 16px">Full timeline + 3 key moments → Elite</div>`;
}

// Elite: the three key moments (peak ◆ / give-back ▼ / close ●).
function _debriefMomentsHtml(ctx) {
    const moments = [];
    if ((ctx.peakGainSol || 0) > 0) moments.push(['◆', '#00ff88', `Peak equity — +${(ctx.peakGainSol).toFixed(2)} SOL above start`]);
    if ((ctx.givebackSol || 0) > 0) moments.push(['▼', '#ef4444', `Gave back ${(ctx.givebackSol).toFixed(2)} SOL from the peak (${Math.round(ctx.givebackPct || 0)}%)`]);
    const realized = Number(ctx.realizedSol || 0);
    moments.push(['●', '#f59e0b', `Closed at ${realized >= 0 ? '+' : ''}${realized.toFixed(2)} SOL over ${ctx.tradeCount ?? 0} trades`]);
    return moments.map(([dot, color, text]) =>
        `<div style="display:flex;gap:8px;align-items:flex-start;margin:8px 0"><span style="color:${color}">${dot}</span><span style="font-size:13px;color:#b1bac4">${escapeHtml(text)}</span></div>`,
    ).join('');
}

function _debriefBody(ctx) {
    const detail = ctx?.isFreeUser ? _debriefFreeTeaseHtml() : _debriefMomentsHtml(ctx);
    return `${_debriefScorecardHtml(ctx)}${detail}`;
}

export const RecapModal = {
    _open: false,

    // Accept BOTH `cohort` (preferred, from 37-03 Task 4 dispatcher) and `variant` (legacy alias).
    // Falls back to 'trial-exhausted' for unknown values per D-16 fallback rule.
    open({ cohort, variant, trade, position, ...ctx } = {}) {
        if (this._open) return;
        this._open = true;

        const key = cohort || variant || 'trial-exhausted';
        const copy = COPY[key] || COPY['trial-exhausted'];

        // Per the project conventions "Store Accessor Null Safety" — tolerate empty fallback.
        const settings = (Store && Store.state && Store.state.settings) || {};
        const debriefsDone = settings.shadowDebriefsCompleted ?? 0;
        const showLifetime = debriefsDone >= 1;

        const derived = this._derive(trade, position);
        const mergedCtx = { ...derived, ...ctx };

        this._render({ cohort: key, copy, ctx: mergedCtx, showLifetime });

        // Bump debrief count when cohort === 'shadow-debrief' so subsequent opens
        // unlock the Lifetime CTA per D-10. (Cohort is reserved for Sprint 3 but
        // the gate logic ships now so Sprint 3 only needs to add COPY.)
        if (key === 'shadow-debrief') {
            try {
                Store.state.settings.shadowDebriefsCompleted = debriefsDone + 1;
                Store.save();
            } catch (e) {
                console.warn('[RecapModal] failed to bump shadowDebriefsCompleted:', e?.message || e);
            }
        }
    },

    // Convenience alias used by 37-03 Task 4 — semantically identical to open().
    showRecapModal(args) { return this.open(args); },

    close() {
        this._open = false;
        try {
            if (_modalRoot && _modalRoot.parentNode) {
                _modalRoot.parentNode.removeChild(_modalRoot);
            }
        } catch (_) {}
        _modalRoot = null;
    },

    _derive(trade, position) {
        // Pull symbol, realized_sol, trade_count, win_rate, discipline from active session.
        const session = (Store && typeof Store.getActiveSession === 'function' ? Store.getActiveSession() : null) || {};
        const trades = (Store && typeof Store.getActiveTrades === 'function' ? Store.getActiveTrades() : null) || {};
        const behavior = (Store && typeof Store.getActiveBehavior === 'function' ? Store.getActiveBehavior() : null) || {};
        const realized = Number(session.realized || 0);
        const tradeIds = Array.isArray(session.trades) ? session.trades : [];

        // Debrief model (Surface 4 / 52-02). Pure; safe to compute on every open.
        let debrief = {};
        try { debrief = computeDebriefModel(session, trades, behavior); } catch (_) { debrief = {}; }
        // Conversion-target detail gate — isPaidElite (NOT isElite) per the project conventions ESLint rule.
        const isFreeUser = !(Store && typeof Store.isPaidElite === 'function' && Store.isPaidElite());

        return {
            symbol: position?.symbol || trade?.symbol || null,
            score: position?.trustScoreAtBuy ?? null,
            realized_sol: realized.toFixed(3),
            trade_count: tradeIds.length,
            discipline: session.disciplineScore ?? null,
            win_rate: this._winRate(session),
            sign: realized >= 0 ? '+' : '',
            ...debrief,
            isFreeUser,
        };
    },

    _winRate(session) {
        try {
            const tradesMap = (Store && Store.state && Store.state.trades) || {};
            const ids = Array.isArray(session?.trades) ? session.trades : [];
            if (!ids.length) return null;
            let wins = 0;
            let closed = 0;
            for (const id of ids) {
                const t = tradesMap[id];
                if (!t) continue;
                if (t.side === 'SELL' && typeof t.realizedPnl === 'number') {
                    closed += 1;
                    if (t.realizedPnl > 0) wins += 1;
                }
            }
            if (!closed) return null;
            return Math.round((wins / closed) * 100);
        } catch (_) {
            return null;
        }
    },

    _render({ cohort, copy, ctx, showLifetime }) {
        injectStyles();

        // Tear down any stale root just in case.
        try {
            const stale = document.getElementById('zeroRecapModal');
            if (stale && stale.parentNode) stale.parentNode.removeChild(stale);
        } catch (_) {}

        const root = document.createElement('div');
        root.id = 'zeroRecapModal';
        root.setAttribute('role', 'dialog');
        root.setAttribute('aria-modal', 'true');
        root.dataset.cohort = cohort;

        const isDebrief = cohort === 'session-debrief';
        const rawHeadline = typeof copy.headline === 'function' ? copy.headline(ctx) : copy.headline;
        const headline = escapeHtml(rawHeadline);
        const rawBody = typeof copy.body === 'function' ? copy.body(ctx) : copy.body;
        // Debrief body is trusted HTML assembled from escaped fields; other cohorts are plain text.
        const bodyHtml = isDebrief
            ? `<div class="recapBody">${rawBody}</div>`
            : `<p class="recapBody">${escapeHtml(rawBody)}</p>`;
        const rawPrimary = typeof copy.primary === 'function' ? copy.primary(ctx) : copy.primary;
        const primary = escapeHtml(rawPrimary || 'Upgrade to Elite');

        const settings = (Store && Store.state && Store.state.settings) || {};

        let secondaryHtml;
        let tertiaryHtml;
        let telegramUpsellHtml = '';
        let primaryAction = 'primary';

        if (isDebrief) {
            // Elite → primary shares; Free → primary opens the paywall.
            primaryAction = ctx.isFreeUser ? 'paywall' : 'share';
            secondaryHtml = `<button type="button" class="recapSecondary" data-action="close">Next Session</button>`;
            tertiaryHtml = ctx.isFreeUser
                ? `<button type="button" class="recapTertiary" data-action="paywall">Unlock full breakdown →</button>`
                : '';
            // Telegram upsell (Surface 5) — single configurable bot username (remote-config + fallback).
            // 52-04 can change the username server-side with NO extension rebuild (B4).
            const TELEGRAM_BOT_USERNAME = (settings.remoteConfig && settings.remoteConfig.telegramBotUsername) || 'ZERO_SupportBot';
            const showTelegramUpsell = Boolean(settings.email) && settings.telegramLinked !== true;
            const instanceId = settings.instanceId || '';
            telegramUpsellHtml = showTelegramUpsell
                ? `<div style="display:flex;align-items:center;gap:8px;padding:8px 12px;background:rgba(0,136,204,0.08);border:1px solid rgba(0,136,204,0.20);border-radius:8px;margin:8px 0"><span style="font-size:16px">✈</span><span style="font-size:12px;color:#b1bac4">Get reports on <a href="https://t.me/${encodeURIComponent(TELEGRAM_BOT_USERNAME)}?start=${encodeURIComponent(instanceId)}" target="_blank" rel="noopener" data-action="telegram" style="color:#0088cc;font-weight:700;text-decoration:none">Telegram</a> instead.</span></div>`
                : '';
        } else {
            secondaryHtml = `<button type="button" class="recapSecondary" data-action="share">Share my session</button>`;
            tertiaryHtml = showLifetime
                ? `<button type="button" class="recapTertiary" data-action="lifetime">View Founders Pass →</button>`
                : '';
        }

        root.innerHTML = `
          <div class="recapCard">
            <button type="button" class="recapClose" aria-label="Close" data-action="close">×</button>
            <h2 class="recapHeadline">${headline}</h2>
            ${bodyHtml}
            <button type="button" class="recapPrimary" data-action="${primaryAction}">${primary}</button>
            ${secondaryHtml}
            ${telegramUpsellHtml}
            ${tertiaryHtml}
          </div>
        `;

        // Click delegation
        root.addEventListener('click', (e) => {
            const target = e.target;
            // Backdrop click closes (only if user clicked the root itself, not the card).
            if (target === root) {
                this.close();
                return;
            }
            const action = target && target.getAttribute && target.getAttribute('data-action');
            if (!action) return;
            e.stopPropagation();
            if (action === 'close') {
                this.close();
            } else if (action === 'primary') {
                try { CheckoutModal.open({ tier: 'monthly' }); } catch (err) {
                    console.warn('[RecapModal] CheckoutModal.open(monthly) failed:', err?.message || err);
                }
                this.close();
            } else if (action === 'share') {
                // Phase 39 (VIRAL-02 S1): open ShareCardModal — milestone awarded by ShareCardModal (W6 canonical site).
                // The previous awardMilestone('share_pnl_to_x') call was REMOVED here per 39-01 SUMMARY:
                // ShareCardModal owns the milestone now to prevent double-fires.
                const cohortKey = cohort || 'unknown';
                import('../ui/share-card-modal.js').then(({ ShareCardModal }) => {
                    ShareCardModal.open({
                        trigger: 'end_of_session',
                        session: Store.getActiveSession(),
                        tradesMap: Store.getActiveTrades(),
                        isShadow: Store.isShadowMode(),
                        // eslint-disable-next-line no-restricted-syntax -- preview-ok: analytics tag — "user has Elite features unlocked" includes preview
                        isElite: Store.isElite ? Store.isElite() : false,
                        solUsdPrice: Store.state?.solUsdPrice || 0,
                    });
                }).catch((err) => console.warn('[RecapModal] ShareCardModal load failed:', err?.message || err));
                this.close();
            } else if (action === 'lifetime') {
                try { CheckoutModal.open({ tier: 'lifetime' }); } catch (err) {
                    console.warn('[RecapModal] CheckoutModal.open(lifetime) failed:', err?.message || err);
                }
                this.close();
            } else if (action === 'paywall') {
                // Free-tier debrief "Unlock full breakdown" → monthly checkout.
                try { CheckoutModal.open({ tier: 'monthly' }); } catch (err) {
                    console.warn('[RecapModal] CheckoutModal.open(monthly) failed:', err?.message || err);
                }
                this.close();
            } else if (action === 'telegram') {
                // Let the <a> navigate to the deep-link (do NOT preventDefault). Best-effort analytics.
                try {
                    if (Store && typeof Store.trackEvent === 'function') Store.trackEvent('telegramLinkClicked', { surface: 'recap_debrief' });
                } catch (_) { /* analytics best-effort */ }
                // Optimistic set (52-04 MVP): the client cannot observe server-side /start
                // completion synchronously, so hide the upsell on tap. A user who taps but
                // never completes /start simply stops seeing the nudge — acceptable for MVP.
                try {
                    if (Store && Store.state && Store.state.settings) {
                        Store.state.settings.telegramLinked = true;
                        if (typeof Store.save === 'function') Store.save();
                    }
                } catch (_) { /* best-effort */ }
            }
        });

        // Stop platform hotkeys from intercepting (per the project conventions hotkey rule).
        root.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Escape') this.close();
        });

        try {
            document.body.appendChild(root);
            _modalRoot = root;
            // Focus the primary button for keyboard users.
            const primaryBtn = root.querySelector('.recapPrimary');
            if (primaryBtn && typeof primaryBtn.focus === 'function') primaryBtn.focus();
        } catch (e) {
            console.warn('[RecapModal] failed to mount:', e?.message || e);
            this._open = false;
        }
    },
};
