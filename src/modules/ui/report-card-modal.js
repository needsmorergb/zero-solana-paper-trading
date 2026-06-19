/**
 * ZERØ Report Card Modal
 * Preview modal that lets Elite users pick a theme, upload a custom background,
 * and export via Copy to Clipboard or Download PNG.
 *
 * Self-contained: uses inline styles, no common-styles.js dependency.
 * Dynamically imports ReportCard and PnlCalculator to avoid heavy load upfront.
 */

import { Store } from '../store.js';
import { DiagnosticsStore } from '../diagnostics-store.js';
import { EventType } from '../schemas.js';
import { FeatureManager } from '../featureManager.js';

// Theme display labels mapped to THEMES keys from report-card.js
const THEME_LABELS = [
    { key: 'zero-dark',    label: 'Dark' },
    { key: 'zero-purple',  label: 'Purple' },
    { key: 'zero-midnight',label: 'Midnight' },
    { key: 'zero-crimson', label: 'Crimson' },
];

const MAX_BG_SIZE_BYTES = 8 * 1024 * 1024; // 8 MB

export const ReportCardModal = {
    /** @type {HTMLElement|null} */
    _backdrop: null,
    /** @type {Object|null} */
    _ctx: null,
    _theme: 'zero-dark',
    _bgDataUrl: null,
    _isElite: false,
    _solUsdPrice: 0,
    _previewDataUrl: null,
    _renderId: 0,

    /**
     * Open the report card preview modal.
     * @param {Object} opts
     * @param {Object}  opts.session   - session object
     * @param {Object}  opts.tradesMap - trades keyed by id
     * @param {boolean} opts.isShadow  - true for shadow mode
     */
    async open({ session, tradesMap, isShadow }) {
        // Store context
        this._ctx = { session, tradesMap, isShadow };
        this._theme = 'zero-dark';
        this._bgDataUrl = null;
        this._previewDataUrl = null;
        this._renderId = 0;

        // Mode-aware elite gate (paper-elite or shadow only). Bare tier check
        // would leak elite chrome into Paper Free / Analysis. the project conventions
        // regression audit 2026-05-24.
        this._isElite = FeatureManager.isEliteModeActive(Store.state);

        // Fetch SOL price via PnlCalculator
        try {
            const { PnlCalculator } = await import('../core/pnl-calculator.js');
            this._solUsdPrice = PnlCalculator.getSolPrice() || 0;
        } catch (_) {
            this._solUsdPrice = 0;
        }

        // Build or reuse DOM
        if (!this._backdrop) {
            this._buildDom();
        }
        document.body.appendChild(this._backdrop);

        // Populate theme buttons active state
        this._updateThemeButtons();

        // Start first render
        this._rerender();
    },

    /** Close the modal and clean up. */
    close() {
        if (this._backdrop && this._backdrop.parentNode) {
            this._backdrop.parentNode.removeChild(this._backdrop);
        }
        this._backdrop = null;
        this._ctx = null;
        this._bgDataUrl = null;
        this._previewDataUrl = null;
        this._theme = 'zero-dark';
        this._renderId = 0;
    },

    /** Build the backdrop + sheet DOM (called once). */
    _buildDom() {
        // --- Backdrop ---
        const backdrop = document.createElement('div');
        backdrop.className = 'zero-rcm-backdrop';
        backdrop.style.cssText = [
            'position:fixed',
            'inset:0',
            'background:rgba(0,0,0,0.75)',
            'z-index:2147483000',
            'display:flex',
            'align-items:center',
            'justify-content:center',
            'padding:16px',
            'box-sizing:border-box',
        ].join(';');
        backdrop.addEventListener('click', () => this.close());

        // --- Sheet ---
        const sheet = document.createElement('div');
        sheet.className = 'zero-rcm-sheet';
        sheet.style.cssText = [
            'background:#0d1117',
            'border:1px solid rgba(255,255,255,0.08)',
            'border-radius:14px',
            'padding:20px',
            'width:100%',
            'max-width:680px',
            'max-height:90vh',
            'overflow-y:auto',
            'box-sizing:border-box',
            'display:flex',
            'flex-direction:column',
            'gap:14px',
        ].join(';');
        // Prevent backdrop click-to-close when clicking sheet
        sheet.addEventListener('click', (e) => e.stopPropagation());
        // CRITICAL: trap all key events — prevents Axiom/Padre platform hotkeys (e.g. "T")
        sheet.addEventListener('keydown', (e) => e.stopPropagation());

        // --- Header ---
        const header = document.createElement('div');
        header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;';

        const title = document.createElement('div');
        title.style.cssText = 'font-family:system-ui,sans-serif;font-size:16px;font-weight:700;color:#f0f4f8;';
        title.textContent = 'Share Session Card';

        const closeBtn = document.createElement('button');
        closeBtn.style.cssText = [
            'background:none',
            'border:none',
            'color:#8b9ab0',
            'font-size:18px',
            'cursor:pointer',
            'padding:4px 8px',
            'line-height:1',
        ].join(';');
        closeBtn.textContent = '\u00D7';
        closeBtn.addEventListener('click', () => this.close());

        header.appendChild(title);
        header.appendChild(closeBtn);

        // --- Preview image ---
        const previewWrap = document.createElement('div');
        previewWrap.style.cssText = [
            'background:#141b23',
            'border-radius:10px',
            'overflow:hidden',
            'min-height:80px',
            'display:flex',
            'align-items:center',
            'justify-content:center',
        ].join(';');

        const shimmer = document.createElement('div');
        shimmer.id = 'zero-rcm-shimmer';
        shimmer.style.cssText = 'color:#475569;font-size:13px;font-family:system-ui,sans-serif;padding:24px;';
        shimmer.textContent = 'Rendering card\u2026';
        previewWrap.appendChild(shimmer);

        const img = document.createElement('img');
        img.id = 'zero-rcm-preview';
        img.alt = 'Report card preview';
        img.style.cssText = 'width:100%;max-width:600px;display:none;border-radius:8px;';
        previewWrap.appendChild(img);

        // --- Theme picker ---
        const pickerLabel = document.createElement('div');
        pickerLabel.style.cssText = 'font-family:system-ui,sans-serif;font-size:11px;font-weight:600;color:#8b9ab0;text-transform:uppercase;letter-spacing:0.05em;';
        pickerLabel.textContent = 'Theme';

        const picker = document.createElement('div');
        picker.id = 'zero-rcm-themes';
        picker.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;';

        THEME_LABELS.forEach(({ key, label }) => {
            const btn = document.createElement('button');
            btn.dataset.themeKey = key;
            btn.textContent = label;
            btn.style.cssText = this._themeButtonStyle(false);
            btn.addEventListener('click', () => {
                this._theme = key;
                this._bgDataUrl = null;
                this._updateThemeButtons();
                this._clearCustomActive();
                this._rerender();
            });
            picker.appendChild(btn);
        });

        // Custom upload button
        const customBtn = document.createElement('button');
        customBtn.id = 'zero-rcm-custom-btn';
        customBtn.textContent = 'Custom';
        customBtn.style.cssText = this._themeButtonStyle(false);

        const fileInput = document.createElement('input');
        fileInput.type = 'file';
        fileInput.accept = 'image/png,image/jpeg,image/webp';
        fileInput.style.cssText = 'display:none;';
        fileInput.addEventListener('change', (e) => this._handleFileUpload(e));

        customBtn.addEventListener('click', () => fileInput.click());
        picker.appendChild(customBtn);
        picker.appendChild(fileInput);

        // --- Action row ---
        const actions = document.createElement('div');
        actions.style.cssText = 'display:flex;gap:10px;';

        const copyBtn = document.createElement('button');
        copyBtn.id = 'zero-rcm-copy-btn';
        copyBtn.textContent = 'Copy to Clipboard';
        copyBtn.style.cssText = [
            'flex:1',
            'padding:10px 16px',
            'border:none',
            'border-radius:8px',
            'background:rgba(124,92,252,0.15)',
            'color:#a78bfa',
            'border:1px solid rgba(124,92,252,0.3)',
            'font-size:13px',
            'font-weight:700',
            'cursor:pointer',
            'font-family:system-ui,sans-serif',
        ].join(';');
        copyBtn.addEventListener('click', () => this._handleCopy());

        const downloadBtn = document.createElement('button');
        downloadBtn.id = 'zero-rcm-download-btn';
        downloadBtn.textContent = 'Download PNG';
        downloadBtn.style.cssText = [
            'flex:1',
            'padding:10px 16px',
            'border:none',
            'border-radius:8px',
            'background:rgba(0,212,170,0.15)',
            'color:#00d4aa',
            'border:1px solid rgba(0,212,170,0.3)',
            'font-size:13px',
            'font-weight:700',
            'cursor:pointer',
            'font-family:system-ui,sans-serif',
        ].join(';');
        downloadBtn.addEventListener('click', () => this._handleDownload());

        actions.appendChild(copyBtn);
        actions.appendChild(downloadBtn);

        // --- Status line ---
        const status = document.createElement('div');
        status.id = 'zero-rcm-status';
        status.style.cssText = [
            'font-family:system-ui,sans-serif',
            'font-size:12px',
            'color:#8b9ab0',
            'text-align:center',
            'min-height:18px',
        ].join(';');

        // Assemble sheet
        sheet.appendChild(header);
        sheet.appendChild(previewWrap);
        sheet.appendChild(pickerLabel);
        sheet.appendChild(picker);
        sheet.appendChild(actions);
        sheet.appendChild(status);

        backdrop.appendChild(sheet);
        this._backdrop = backdrop;
    },

    /** Re-render the card with current options. */
    async _rerender() {
        if (!this._ctx || !this._backdrop) return;

        const renderId = ++this._renderId;

        // Show shimmer, hide image
        const shimmer = this._backdrop.querySelector('#zero-rcm-shimmer');
        const img = this._backdrop.querySelector('#zero-rcm-preview');
        if (shimmer) shimmer.style.display = '';
        if (img) img.style.display = 'none';

        try {
            const { ReportCard } = await import('./report-card.js');
            const dataUrl = await ReportCard.generateWithOptions({
                session: this._ctx.session,
                tradesMap: this._ctx.tradesMap,
                isShadow: this._ctx.isShadow,
                isElite: this._isElite,
                solUsdPrice: this._solUsdPrice,
                theme: this._theme,
                bgDataUrl: this._bgDataUrl,
            });

            // Guard against stale render
            if (renderId !== this._renderId) return;

            if (dataUrl && img && shimmer) {
                this._previewDataUrl = dataUrl;
                img.src = dataUrl;
                img.style.display = '';
                shimmer.style.display = 'none';
            }
        } catch (e) {
            console.warn('[ReportCardModal] Render failed:', e);
            if (shimmer && renderId === this._renderId) {
                shimmer.textContent = 'Render failed — try again.';
            }
        }
    },

    /** Handle file upload for custom background. */
    async _handleFileUpload(e) {
        const file = e.target.files?.[0];
        if (!file) return;

        if (file.size > MAX_BG_SIZE_BYTES) {
            this._setStatus('Image too large \u2014 max 8 MB');
            return;
        }

        const reader = new FileReader();
        reader.onload = (ev) => {
            const dataUrl = ev.target.result;
            if (!dataUrl) return;
            this._theme = 'custom';
            this._bgDataUrl = dataUrl;
            this._updateThemeButtons();
            this._setCustomActive();
            this._rerender();
        };
        reader.onerror = () => {
            this._setStatus('Failed to read image file.');
        };
        reader.readAsDataURL(file);
    },

    /** Handle copy to clipboard. */
    async _handleCopy() {
        const dataUrl = this._previewDataUrl;
        if (!dataUrl) {
            this._setStatus('Card not ready yet \u2014 please wait.');
            return;
        }
        try {
            const blob = await (await fetch(dataUrl)).blob();
            await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
            this._setStatus('Copied! Paste into X or Telegram.');
            this._logShareEvent('copy');
        } catch (e) {
            console.warn('[ReportCardModal] Copy failed:', e);
            this._setStatus('Copy failed \u2014 use Download instead.');
        }
    },

    /** Handle download — PNG. */
    async _handleDownload() {
        const dataUrl = this._previewDataUrl;
        if (!dataUrl) {
            this._setStatus('Card not ready yet \u2014 please wait.');
            return;
        }
        try {
            const blob = await (await fetch(dataUrl)).blob();
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            const modeTag = this._ctx.isShadow ? 'shadow' : 'paper';
            const dateTag = new Date(this._ctx.session?.startTime || Date.now()).toISOString().slice(0, 10);
            link.download = `zero_${modeTag}_${dateTag}.png`;
            link.href = url;
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            this._setStatus('Downloaded!');
            this._logShareEvent('download');
        } catch (e) {
            console.warn('[ReportCardModal] Download failed:', e);
            this._setStatus('Download failed \u2014 please try again.');
        }
    },

    /** Log a share event (non-critical). */
    _logShareEvent(action) {
        try {
            DiagnosticsStore.logEvent(EventType.SHARE_GENERATED, {
                type: 'report_card_modal',
                action,
                mode: this._ctx?.isShadow ? 'shadow' : 'paper',
                theme: this._theme,
                custom_bg: !!this._bgDataUrl,
            });
        } catch (_) { /* non-critical */ }
    },

    /** Set ephemeral status text (auto-clears after 4s). */
    _setStatus(text) {
        const el = this._backdrop?.querySelector('#zero-rcm-status');
        if (!el) return;
        el.textContent = text;
        clearTimeout(this._statusTimer);
        if (text) {
            this._statusTimer = setTimeout(() => {
                if (el) el.textContent = '';
            }, 4000);
        }
    },

    /** Theme button base style. */
    _themeButtonStyle(active) {
        return [
            'padding:6px 14px',
            'border-radius:6px',
            'font-size:12px',
            'font-weight:600',
            'cursor:pointer',
            'font-family:system-ui,sans-serif',
            active
                ? 'background:rgba(0,212,170,0.15);color:#00d4aa;border:2px solid #00d4aa;'
                : 'background:rgba(255,255,255,0.05);color:#8b9ab0;border:1px solid rgba(255,255,255,0.1);',
        ].join(';');
    },

    /** Sync preset theme button active states. */
    _updateThemeButtons() {
        const picker = this._backdrop?.querySelector('#zero-rcm-themes');
        if (!picker) return;
        picker.querySelectorAll('[data-theme-key]').forEach(btn => {
            const isActive = btn.dataset.themeKey === this._theme;
            btn.style.cssText = this._themeButtonStyle(isActive);
        });
    },

    /** Mark custom button as active. */
    _setCustomActive() {
        const btn = this._backdrop?.querySelector('#zero-rcm-custom-btn');
        if (btn) btn.style.cssText = this._themeButtonStyle(true);
    },

    /** Clear custom button active state. */
    _clearCustomActive() {
        const btn = this._backdrop?.querySelector('#zero-rcm-custom-btn');
        if (btn) btn.style.cssText = this._themeButtonStyle(false);
    },
};
