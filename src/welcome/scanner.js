/**
 * ZERØ Welcome Scanner — paste-CA bar + scan + result render.
 *
 * Reframe (2026-05-03): demoted from welcome-page hero to below-fold
 * secondary surface. For the ~15-25% of installers who arrived with a
 * CA in clipboard, the scanner still works exactly as before. For the
 * majority who landed on the welcome page without a CA in mind, the
 * launcher above takes precedence.
 *
 * Subscribes to NarrativeTrust updates and renders MarketContextRenderer
 * output into #scan-result. Per RESEARCH Pitfall 2: do NOT call the
 * NarrativeTrust orchestrator init function — it subscribes to Market
 * which expects content-script bridge messages. fetchForMint(mint)
 * works standalone.
 *
 * The post-scan CTA (D-07c Trojan @takeprofit ref) is now wired into
 * the launcher's Trojan secondary tile (`launcher.js`); no longer
 * rendered as a separate post-scan section.
 */

import { NarrativeTrust } from '../modules/core/narrative-trust.js';
import { MarketContextRenderer } from '../modules/ui/market-context-renderer.js';
import { analytics } from '../modules/analytics.js';
import { EVENTS } from '../modules/analytics-events.js';
import { renderEmailCaptureForm } from './email-capture.js';

const SOLANA_MINT_REGEX = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

let _ntSubscribed = false;
// Phase 40 D-11: source enum for SCANNER_LOOKUP_PERFORMED ('typed' | 'clipboard_paste' | 'url_param')
let _lastInputSource = 'typed';

export function validateMint(input) {
    return SOLANA_MINT_REGEX.test(String(input || '').trim());
}

export function initScanner() {
    const root = document.getElementById('scanner-root');
    if (!root) {
        console.error('[Scanner] #scanner-root not found in welcome.html');
        return;
    }
    root.innerHTML = `
        <div class="scanner-secondary-header">
            <h2 class="scanner-secondary-title">Have a CA already?</h2>
            <p class="scanner-secondary-sub">Paste any Solana token to see Trust Score, holders, and X enrichment.</p>
        </div>
        <div class="paste-bar" data-testid="welcome-paste-bar">
            <input id="scanner-input" data-testid="welcome-paste-input" type="text" autocomplete="off" placeholder="Paste a Solana token address…" />
            <button id="scan-btn" data-testid="welcome-scan-btn">Scan</button>
        </div>
        <div id="scanner-invalid-msg" class="invalid-mint-message" hidden>That doesn't look like a Solana token. Open a DEX above to start trading.</div>
        <div id="scan-result" data-testid="welcome-scan-result"></div>
    `;
    const inputEl = document.getElementById('scanner-input');
    const btnEl = document.getElementById('scan-btn');
    btnEl.addEventListener('click', () => {
        scanMint(inputEl.value);
    });
    inputEl.addEventListener('keydown', (e) => {
        // Welcome page is a regular DOM (no DEX hotkey conflict), but match
        // the project convention of stopping propagation for any input.
        e.stopPropagation();
        if (e.key === 'Enter') scanMint(e.currentTarget.value);
    });
    // Phase 40 D-11: detect input source for SCANNER_LOOKUP_PERFORMED.source prop
    inputEl.addEventListener('paste', () => { _lastInputSource = 'clipboard_paste'; });
    try {
        const urlCa = new URLSearchParams(location.search).get('ca');
        if (urlCa) _lastInputSource = 'url_param';
    } catch (_) { /* non-critical */ }
    if (!_ntSubscribed) {
        NarrativeTrust.subscribe(renderScanResult);
        _ntSubscribed = true;
    }
}

export async function scanMint(rawMint) {
    const mint = String(rawMint || '').trim();
    const invalidMsg = document.getElementById('scanner-invalid-msg');
    if (!validateMint(mint)) {
        if (invalidMsg) invalidMsg.hidden = false;
        return;
    }
    if (invalidMsg) invalidMsg.hidden = true;
    const resultEl = document.getElementById('scan-result');
    if (resultEl) resultEl.innerHTML = '<div class="scan-loading" data-testid="welcome-scan-loading">Loading scan…</div>';
    try {
        await NarrativeTrust.fetchForMint(mint);
        // notify() fires → renderScanResult() runs via subscribe
        // Phase 40 D-10/D-11: emit SCANNER_LOOKUP_PERFORMED. ASVS V5 mitigation
        // T-40-02-MINT-VALIDATION — mint is validated by validateMint() above; do NOT
        // move this emit before that guard.
        try {
            const data = NarrativeTrust.getData?.();
            const trust_score = (data && typeof data.score === 'number') ? data.score : null;
            analytics.track(EVENTS.SCANNER_LOOKUP_PERFORMED, {
                mint,
                trust_score,
                source: _lastInputSource,
                // FOLLOWUP: wire Phase 38 client throttling response here once worker exposes these fields
                throttled: null,
                remaining_lookups: null,
            });
        } catch (_) { /* non-critical: never block scan UX on analytics */ }
    } catch (e) {
        console.warn('[Scanner] fetchForMint failed:', e);
        if (resultEl) resultEl.innerHTML = '<div class="scan-error">Scan failed. Try again.</div>';
    }
}

function renderScanResult() {
    const data = NarrativeTrust.getData();
    if (!data || data.score == null) return;
    const container = document.getElementById('scan-result');
    if (!container) return;
    container.innerHTML = `
        <div class="market-context-container scanner-result" data-testid="welcome-scan-rendered">
            ${MarketContextRenderer.renderTrustSummary()}
            ${MarketContextRenderer.renderSignals()}
            ${MarketContextRenderer.renderTabs('summary', 'mc-tab')}
            <div class="sh-tab-content" data-tab-content>
                ${MarketContextRenderer.renderTabContent('summary')}
            </div>
            <div class="post-scan-handoff">
                <p>Want to trade this token? Open a DEX above &mdash; ZERØ's already there.</p>
            </div>
            <div id="scanner-email-capture-root"></div>
        </div>
    `;
    MarketContextRenderer.bindSignalTooltips(container);
    // Soft email capture (Task 5): non-blocking inline form below the scan
    // result. Skipped if user already subscribed or previously dismissed.
    try {
        const mount = container.querySelector('#scanner-email-capture-root');
        if (mount) {
            renderEmailCaptureForm(mount, {
                source: 'scanner_alert',
                title: "Get alerted if this token's score changes",
            });
        }
    } catch (e) { console.warn('[Scanner] email capture mount failed:', e?.message); }
    // Phase 40 D-13: SCANNER_TOKEN_CLICKED — fire once on first click of the rendered Trust panel.
    try {
        const panel = container.querySelector('.market-context-container');
        if (panel && !panel._zeroClickWired) {
            panel._zeroClickWired = true;
            panel.addEventListener('click', () => {
                const m = NarrativeTrust.getData?.()?.mint;
                if (m) analytics.track(EVENTS.SCANNER_TOKEN_CLICKED, { mint: m });
            }, { once: true });
        }
    } catch (_) { /* non-critical */ }
}
