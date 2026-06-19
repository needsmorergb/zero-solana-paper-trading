/**
 * ZERØ Share Card Modal — Phase 39 Plan 39-01 (VIRAL-01, VIRAL-03)
 *
 * Two-step flow:
 *   1. Vanity-code picker (only on first share — when settings.referralCode is null)
 *      - Code input with pre-filled 6-char base36 default
 *      - Wallet input (default-prefilled from any detected wallet)
 *      - POST /referral/code to register, persist locally on success
 *   2. Preview + share — renders 1080x1080 PNG via ReportCard.generateWithOptions
 *      and offers "Share to X" (twitter intent), "Download PNG", "Close"
 *
 * Canonical milestone-award site (W6):
 *   awardMilestone('share_pnl_to_x') is fired EXACTLY ONCE per modal instance
 *   from _shareToX. Plan 39-02 removes the recap-modal.js Phase 39 stub so
 *   the milestone never double-fires.
 *
 * Self-contained: vanilla JS, inline styles, no framework, no TS.
 */

import { Store } from '../store.js';
import { analytics } from '../analytics.js';
import { EVENTS } from '../analytics-events.js';

const API_BASE = 'https://zero-context-api.zerodata1.workers.dev';

// Reserved words — case-insensitive match (D-05).
const BLOCKLIST = ['admin', 'zero', 'support', 'system', 'official'];

const CODE_RE = /^[a-z0-9_-]+$/;

export const ShareCardModal = {
    /** @type {HTMLElement|null} */
    _backdrop: null,
    _ctx: null,
    _previewDataUrl: null,
    _step: 'preview',                      // 'picker' | 'preview'
    _milestoneAwardedThisInstance: false,  // dedupe (W6)
    _registering: false,

    /**
     * Validate a vanity code (D-05). Returns { ok, error?, code? }.
     */
    _validateCode(raw) {
        const code = String(raw || '').trim().toLowerCase();
        if (code.length < 3) return { ok: false, error: 'Min 3 characters' };
        if (code.length > 20) return { ok: false, error: 'Max 20 characters' };
        if (!CODE_RE.test(code)) return { ok: false, error: 'Letters, numbers, dash, underscore only' };
        if (BLOCKLIST.includes(code)) return { ok: false, error: 'Reserved word' };
        return { ok: true, code };
    },

    /** Generate a 6-char base36 default suggestion (D-06). */
    _generateDefaultCode() {
        // Math.random base36 is uniform-ish; slice 6 chars from the fractional part.
        let s = Math.random().toString(36).slice(2);
        while (s.length < 6) s += Math.random().toString(36).slice(2);
        return s.slice(0, 6);
    },

    /**
     * Prefill a sensible default wallet — Shadow detected first, then paper session.
     */
    _detectDefaultWallet() {
        try {
            const s = Store.state || {};
            return (
                s.shadowSession?.walletAddress ||
                s.session?.walletAddress ||
                s.settings?.referralWallet ||
                ''
            );
        } catch (_) { return ''; }
    },

    /**
     * Register a code on the worker. Persists locally on 200 / 404 (worker not deployed).
     * Returns { ok: boolean, error?: string }.
     */
    async _registerCode(code, wallet) {
        const instanceId = Store.state?.settings?.instanceId || null;
        try {
            const resp = await fetch(`${API_BASE}/referral/code`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ instanceId, code, wallet }),
            });
            const data = await resp.json().catch(() => ({}));
            if (resp.ok) {
                await this._persistCode(code, wallet);
                return { ok: true };
            }
            if (resp.status === 409) {
                // Worker distinguishes "code already taken" vs "instance already has a code".
                if (data?.error === 'instance already has a code' && data?.existing) {
                    // Treat as success — adopt the server's existing code locally.
                    console.log('[ShareCardModal] instance already has code:', data.existing);
                    await this._persistCode(data.existing, wallet);
                    return { ok: true };
                }
                return { ok: false, error: 'Code already taken — try another' };
            }
            if (resp.status === 404) {
                // Worker endpoint not deployed yet — persist locally so UX still works.
                console.log('[ShareCardModal] /referral/code not deployed; persisting locally');
                await this._persistCode(code, wallet);
                return { ok: true };
            }
            // Surface the server error message instead of generic "Try again" so users
            // see "invalid wallet" / "invalid instanceId" / etc. and can self-correct.
            return { ok: false, error: data?.error ? `${data.error} — try again` : 'Try again' };
        } catch (e) {
            console.warn('[ShareCardModal] register failed:', e?.message || e);
            // Network error — persist locally as graceful degradation.
            await this._persistCode(code, wallet);
            return { ok: true };
        }
    },

    async _persistCode(code, wallet) {
        if (!Store.state?.settings) return;
        Store.state.settings.referralCode = code;
        Store.state.settings.referralWallet = wallet || null;
        try { await Store.save(); } catch (_) { /* best-effort */ }
    },

    /**
     * Open the share card modal.
     * @param {Object} opts
     * @param {string} opts.trigger     - source surface: 'profitable-sell', 'session-end', 'trial-expired', 'elite-activated'
     * @param {Object} opts.session
     * @param {Object} opts.tradesMap
     * @param {boolean} opts.isShadow
     * @param {boolean} [opts.isElite]
     * @param {number}  [opts.solUsdPrice]
     */
    async open(opts) {
        const {
            trigger = 'unknown',
            session,
            tradesMap,
            isShadow = false,
            isElite = false,
            solUsdPrice = 0,
        } = opts || {};

        this._ctx = { trigger, session, tradesMap, isShadow, isElite, solUsdPrice };
        this._previewDataUrl = null;
        this._milestoneAwardedThisInstance = false;  // reset per-modal-instance (W6)
        this._registering = false;

        const hasCode = !!(Store.state?.settings?.referralCode);
        this._step = hasCode ? 'preview' : 'picker';

        this._buildDom();
        document.body.appendChild(this._backdrop);

        // Fire share_card_rendered analytics on open. Phase 40 D-14: lean prop set
        // (trigger/mode/vanity_code only — privacy-safe; no PnL, no elite flag, no trade count).
        try {
            const vanity_code = Store.state?.settings?.referralCode || null;
            analytics.track(EVENTS.SHARE_CARD_RENDERED, {
                trigger,
                mode: isShadow ? 'shadow' : 'paper',
                vanity_code,
            });
        } catch (_) { /* non-critical */ }

        if (this._step === 'preview') {
            await this._renderPreview();
        }
    },

    close() {
        if (this._backdrop && this._backdrop.parentNode) {
            this._backdrop.parentNode.removeChild(this._backdrop);
        }
        this._backdrop = null;
        this._ctx = null;
        this._previewDataUrl = null;
    },

    _buildDom() {
        const backdrop = document.createElement('div');
        backdrop.className = 'zero-scm-backdrop';
        backdrop.style.cssText = [
            'position:fixed',
            'inset:0',
            'background:rgba(0,0,0,0.78)',
            'z-index:2147483000',
            'display:flex',
            'align-items:center',
            'justify-content:center',
            'padding:16px',
            'box-sizing:border-box',
        ].join(';');
        backdrop.addEventListener('click', () => this.close());

        const sheet = document.createElement('div');
        sheet.className = 'zero-scm-sheet';
        sheet.style.cssText = [
            'background:#0d1117',
            'border:1px solid rgba(255,255,255,0.08)',
            'border-radius:14px',
            'padding:22px',
            'width:100%',
            'max-width:560px',
            'max-height:92vh',
            'overflow-y:auto',
            'box-sizing:border-box',
            'display:flex',
            'flex-direction:column',
            'gap:14px',
        ].join(';');
        sheet.addEventListener('click', (e) => e.stopPropagation());
        // CRITICAL the project conventions rule: trap key events so platform hotkeys (Axiom/Padre "T") don't intercept input keypresses.
        sheet.addEventListener('keydown', (e) => {
            const tag = e.target?.tagName;
            if (tag === 'INPUT' || tag === 'TEXTAREA') {
                e.stopPropagation();
            }
        });

        sheet.appendChild(this._buildHeader());
        const body = document.createElement('div');
        body.id = 'zero-scm-body';
        body.style.cssText = 'display:flex;flex-direction:column;gap:14px;';
        sheet.appendChild(body);

        backdrop.appendChild(sheet);
        this._backdrop = backdrop;

        if (this._step === 'picker') this._renderPickerStep(body);
        else this._renderPreviewStep(body);
    },

    _buildHeader() {
        const header = document.createElement('div');
        header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;';

        const title = document.createElement('div');
        title.style.cssText = 'font-family:system-ui,sans-serif;font-size:16px;font-weight:700;color:#f0f4f8;';
        title.textContent = this._step === 'picker' ? 'Set up your share link' : 'Share your session';

        const closeBtn = document.createElement('button');
        closeBtn.style.cssText = 'background:none;border:none;color:#8b9ab0;font-size:20px;cursor:pointer;padding:4px 8px;line-height:1;';
        closeBtn.textContent = '×';
        closeBtn.addEventListener('click', () => this.close());

        header.appendChild(title);
        header.appendChild(closeBtn);
        return header;
    },

    _renderPickerStep(container) {
        container.innerHTML = '';

        const intro = document.createElement('div');
        intro.style.cssText = 'font-family:system-ui,sans-serif;font-size:13px;color:#8b9ab0;line-height:1.5;';
        intro.textContent = "Pick your referral code. Earn 25% of every referral's first payment, paid in SOL.";
        container.appendChild(intro);

        // Code input
        const codeLabel = document.createElement('label');
        codeLabel.style.cssText = 'font-family:system-ui,sans-serif;font-size:11px;font-weight:600;color:#8b9ab0;text-transform:uppercase;letter-spacing:0.05em;';
        codeLabel.textContent = 'Your referral code';
        container.appendChild(codeLabel);

        const codeInput = document.createElement('input');
        codeInput.type = 'text';
        codeInput.id = 'zero-scm-code';
        codeInput.value = this._generateDefaultCode();
        codeInput.maxLength = 20;
        codeInput.style.cssText = this._inputStyle();
        // Defensive: stop propagation here too in case sheet handler doesn't catch fast events.
        codeInput.addEventListener('keydown', (e) => e.stopPropagation());
        container.appendChild(codeInput);

        // Wallet input
        const walletLabel = document.createElement('label');
        walletLabel.style.cssText = codeLabel.style.cssText;
        walletLabel.textContent = 'Wallet to receive bounties (~$10 per friend who upgrades to Elite)';
        container.appendChild(walletLabel);

        const walletInput = document.createElement('input');
        walletInput.type = 'text';
        walletInput.id = 'zero-scm-wallet';
        walletInput.value = this._detectDefaultWallet();
        walletInput.placeholder = 'Solana wallet address';
        walletInput.style.cssText = this._inputStyle();
        walletInput.addEventListener('keydown', (e) => e.stopPropagation());
        container.appendChild(walletInput);

        // Error line
        const err = document.createElement('div');
        err.id = 'zero-scm-err';
        err.style.cssText = 'min-height:18px;font-family:system-ui,sans-serif;font-size:12px;color:#ef4444;';
        container.appendChild(err);

        // Continue button
        const cont = document.createElement('button');
        cont.id = 'zero-scm-continue';
        cont.textContent = 'Continue';
        cont.style.cssText = this._primaryButtonStyle();
        cont.addEventListener('click', () => this._handlePickerContinue());
        container.appendChild(cont);
    },

    async _handlePickerContinue() {
        if (this._registering) return;
        const codeEl = this._backdrop.querySelector('#zero-scm-code');
        const walletEl = this._backdrop.querySelector('#zero-scm-wallet');
        const errEl = this._backdrop.querySelector('#zero-scm-err');
        const btn = this._backdrop.querySelector('#zero-scm-continue');

        const v = this._validateCode(codeEl?.value);
        if (!v.ok) {
            if (errEl) errEl.textContent = v.error;
            return;
        }
        if (errEl) errEl.textContent = '';

        this._registering = true;
        if (btn) { btn.textContent = 'Saving…'; btn.disabled = true; }

        const wallet = (walletEl?.value || '').trim();
        const result = await this._registerCode(v.code, wallet);

        if (!result.ok) {
            if (errEl) errEl.textContent = result.error || 'Try again';
            if (btn) { btn.textContent = 'Continue'; btn.disabled = false; }
            this._registering = false;
            return;
        }

        // Move to preview step
        this._registering = false;
        this._step = 'preview';
        const body = this._backdrop.querySelector('#zero-scm-body');
        // Update header title
        const headerTitle = this._backdrop.querySelector('div > div > div');
        if (headerTitle && headerTitle.textContent === 'Set up your share link') {
            headerTitle.textContent = 'Share your session';
        }
        if (body) {
            this._renderPreviewStep(body);
            await this._renderPreview();
        }
    },

    _renderPreviewStep(container) {
        container.innerHTML = '';

        const previewWrap = document.createElement('div');
        previewWrap.style.cssText = 'background:#141b23;border-radius:10px;overflow:hidden;min-height:120px;display:flex;align-items:center;justify-content:center;padding:8px;';

        const shimmer = document.createElement('div');
        shimmer.id = 'zero-scm-shimmer';
        shimmer.style.cssText = 'color:#475569;font-size:13px;font-family:system-ui,sans-serif;padding:48px;';
        shimmer.textContent = 'Rendering card…';
        previewWrap.appendChild(shimmer);

        const img = document.createElement('img');
        img.id = 'zero-scm-preview';
        img.alt = '1080x1080 share card preview';
        img.style.cssText = 'width:100%;max-width:480px;display:none;border-radius:8px;aspect-ratio:1/1;';
        previewWrap.appendChild(img);
        container.appendChild(previewWrap);

        const actions = document.createElement('div');
        actions.style.cssText = 'display:flex;gap:10px;flex-wrap:wrap;';

        const shareBtn = document.createElement('button');
        shareBtn.id = 'zero-scm-share';
        shareBtn.textContent = 'Share to X';
        shareBtn.style.cssText = this._primaryButtonStyle();
        shareBtn.addEventListener('click', () => this._shareToX());

        const downloadBtn = document.createElement('button');
        downloadBtn.id = 'zero-scm-download';
        downloadBtn.textContent = 'Download PNG';
        downloadBtn.style.cssText = this._secondaryButtonStyle();
        downloadBtn.addEventListener('click', () => this._downloadPng());

        const closeBtn = document.createElement('button');
        closeBtn.id = 'zero-scm-close';
        closeBtn.textContent = 'Close';
        closeBtn.style.cssText = this._tertiaryButtonStyle();
        closeBtn.addEventListener('click', () => this.close());

        actions.appendChild(shareBtn);
        actions.appendChild(downloadBtn);
        actions.appendChild(closeBtn);
        container.appendChild(actions);
    },

    async _renderPreview() {
        if (!this._ctx || !this._backdrop) return;
        const shimmer = this._backdrop.querySelector('#zero-scm-shimmer');
        const img = this._backdrop.querySelector('#zero-scm-preview');

        try {
            const { ReportCard } = await import('./report-card.js');
            const dataUrl = await ReportCard.generateWithOptions({
                format: 'square-1080',
                session: this._ctx.session,
                tradesMap: this._ctx.tradesMap,
                isShadow: this._ctx.isShadow,
                isElite: this._ctx.isElite,
                solUsdPrice: this._ctx.solUsdPrice,
                referralCode: Store.state?.settings?.referralCode || null,
            });
            if (!dataUrl) throw new Error('generate returned null');
            this._previewDataUrl = dataUrl;
            if (img) {
                img.src = dataUrl;
                img.style.display = '';
            }
            if (shimmer) shimmer.style.display = 'none';
        } catch (e) {
            console.warn('[ShareCardModal] preview render failed:', e?.message || e);
            if (shimmer) shimmer.textContent = 'Render failed — close and try again.';
        }
    },

    /**
     * Build twitter-intent URL per D-13 and open it.
     * Award milestone EXACTLY ONCE per modal instance (W6).
     */
    async _shareToX() {
        const isShadow = !!this._ctx?.isShadow;
        const session = this._ctx?.session || {};
        const tradesMap = this._ctx?.tradesMap || {};
        const solUsdPrice = this._ctx?.solUsdPrice || 0;

        // Phase 40 D-14: emit SHARE_CARD_CLICKED with lean props BEFORE the milestone
        // award path, so funnel ordering is share_card_clicked -> awardMilestone.
        try {
            const vanity_code = Store.state?.settings?.referralCode || null;
            analytics.track(EVENTS.SHARE_CARD_CLICKED, {
                trigger: this._ctx?.trigger || 'unknown',
                mode: isShadow ? 'shadow' : 'paper',
                vanity_code,
            });
        } catch (_) { /* non-critical */ }

        const pnlSol = session.realized || 0;
        const pnlUsd = solUsdPrice ? pnlSol * solUsdPrice : null;
        const startSol = session.startingBalance || session.startSol || 0;
        const pct = startSol > 0 ? (pnlSol / startSol) * 100 : 0;

        const dollarsStr = pnlUsd != null
            ? (pnlUsd >= 0 ? `+$${pnlUsd.toFixed(2)}` : `-$${Math.abs(pnlUsd).toFixed(2)}`)
            : (pnlSol >= 0 ? `+${pnlSol.toFixed(3)} SOL` : `${pnlSol.toFixed(3)} SOL`);
        const pctStr = pct >= 0 ? `+${pct.toFixed(1)}%` : `${pct.toFixed(1)}%`;

        // Top trade ticker for the tweet copy
        let ticker = 'memecoins';
        const sells = Object.values(tradesMap).filter(t => t.side === 'SELL');
        let topTrade = null;
        for (const t of sells) {
            if (!topTrade || (t.realizedPnlSol || 0) > (topTrade.realizedPnlSol || 0)) topTrade = t;
        }
        if (topTrade?.symbol) ticker = topTrade.symbol;

        const tradeWord = isShadow ? 'trading' : 'paper trading';
        const code = Store.state?.settings?.referralCode || '';
        const refUrl = code ? `get-zero.xyz/r/${code}` : 'get-zero.xyz';
        const text = `Just hit ${dollarsStr} (${pctStr}) on $${ticker} ${tradeWord} with @get_zero_xyz\n\nNo risk, just edge. Try free → ${refUrl}`;
        const url = `https://twitter.com/intent/tweet?text=${encodeURIComponent(text)}`;

        // Award milestone — exactly once per modal instance (W6).
        // Test-hook seam: globalThis.__zeroAwardMilestoneSpy — tests inject a spy
        // here to assert call count without mocking dynamic ESM imports.
        try {
            if (!this._milestoneAwardedThisInstance) {
                const spy = (typeof globalThis !== 'undefined') ? globalThis.__zeroAwardMilestoneSpy : null;
                if (typeof spy === 'function') {
                    spy('share_pnl_to_x');
                } else {
                    const mod = await import('../core/elite-preview.js');
                    if (mod && typeof mod.awardMilestone === 'function') {
                        mod.awardMilestone('share_pnl_to_x');
                    }
                }
                this._milestoneAwardedThisInstance = true;
            }
        } catch (_) { /* best-effort */ }

        try {
            window.open(url, '_blank', 'noopener');
        } catch (e) {
            console.warn('[ShareCardModal] window.open failed:', e?.message || e);
        }
    },

    _downloadPng() {
        const dataUrl = this._previewDataUrl;
        if (!dataUrl) return;
        try {
            const a = document.createElement('a');
            a.href = dataUrl;
            a.download = `zero-pnl-${Date.now()}.png`;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
        } catch (e) {
            console.warn('[ShareCardModal] download failed:', e?.message || e);
        }
    },

    // ------- styles -------
    _inputStyle() {
        return [
            'width:100%',
            'box-sizing:border-box',
            'padding:10px 12px',
            'background:rgba(255,255,255,0.04)',
            'border:1px solid rgba(255,255,255,0.12)',
            'border-radius:8px',
            'color:#f0f4f8',
            'font-size:14px',
            'font-family:system-ui,sans-serif',
            'outline:none',
        ].join(';');
    },
    _primaryButtonStyle() {
        return [
            'flex:1',
            'min-width:140px',
            'padding:11px 18px',
            'border-radius:8px',
            'background:rgba(0,212,170,0.18)',
            'color:#00d4aa',
            'border:1px solid rgba(0,212,170,0.4)',
            'font-size:13px',
            'font-weight:700',
            'cursor:pointer',
            'font-family:system-ui,sans-serif',
        ].join(';');
    },
    _secondaryButtonStyle() {
        return [
            'flex:1',
            'min-width:140px',
            'padding:11px 18px',
            'border-radius:8px',
            'background:rgba(124,92,252,0.15)',
            'color:#a78bfa',
            'border:1px solid rgba(124,92,252,0.3)',
            'font-size:13px',
            'font-weight:700',
            'cursor:pointer',
            'font-family:system-ui,sans-serif',
        ].join(';');
    },
    _tertiaryButtonStyle() {
        return [
            'padding:11px 18px',
            'border-radius:8px',
            'background:rgba(255,255,255,0.05)',
            'color:#8b9ab0',
            'border:1px solid rgba(255,255,255,0.1)',
            'font-size:13px',
            'font-weight:600',
            'cursor:pointer',
            'font-family:system-ui,sans-serif',
        ].join(';');
    },
};
