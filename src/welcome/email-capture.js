/**
 * ZERØ Welcome — Soft Email Capture (Task 5 / post-D5).
 *
 * Renders a small non-blocking inline form below the demo result card and
 * (separately) below a successful scanner result. NEVER gates the user —
 * dismissing the form or already having a stored email skips rendering.
 *
 * State persisted in Store.state.settings:
 *   - email (string)             set on successful subscribe
 *   - emailCaptureSource (string) which surface captured the email
 *   - emailCaptureDismissed (boolean) user dismissed → never re-show
 *
 * Wire shape (verified against zero-api /email/subscribe handler, line 9213+):
 *   POST https://zero-context-api.zerodata1.workers.dev/email/subscribe
 *   { email, source, instanceId } → { ok: true, alreadySubscribed?: true }
 *                                 | { ok: false, error: string }
 *
 * Server-side analytics fires from the worker; no client analytics event
 * is required here.
 */

import { Store } from '../modules/store.js';
import { buildExtensionUrl } from '../modules/upgrade-url.js';

const SUBSCRIBE_URL = 'https://zero-context-api.zerodata1.workers.dev/email/subscribe';
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Source-aware Box 1 label (D-02). Box 1 always maps to consentType 'reports'.
const LABEL_BY_SOURCE = {
    demo_stats: 'Email me my session reports',
    scanner_alert: "Alert me if this token's score changes",
    welcome: 'Email me my session reports',
};

/**
 * Render an inline email-capture form into the given mount element.
 *
 * @param {HTMLElement} mount  Container element to render into (will be cleared).
 * @param {object} opts
 * @param {string} opts.source  Capture source ('demo_stats' | 'scanner_alert').
 * @param {string} opts.title   Headline text to render above the input.
 */
export function renderEmailCaptureForm(mount, opts) {
    if (!mount) return;
    const source = opts?.source || 'unknown';
    const title = opts?.title || 'Get email updates';
    const box1Label = LABEL_BY_SOURCE[source] || 'Email me my session reports';
    const privacyUrl = buildExtensionUrl('/privacy');

    // Hard skip if user already gave an email or explicitly dismissed.
    const settings = Store?.state?.settings || {};
    if (settings.email) return;
    if (settings.emailCaptureDismissed) return;

    mount.innerHTML = `
        <div class="email-capture" data-testid="welcome-email-capture" data-source="${escapeAttr(source)}">
            <button type="button" class="email-capture-dismiss" aria-label="Dismiss" data-testid="welcome-email-dismiss">×</button>
            <div class="email-capture-title">${escapeHtml(title)}</div>
            <form class="email-capture-form" data-testid="welcome-email-form">
                <input
                    type="email"
                    class="email-capture-input"
                    placeholder="you@example.com"
                    autocomplete="email"
                    required
                    data-testid="welcome-email-input"
                />
                <div class="email-capture-consent">
                    <label class="email-capture-consent-row">
                        <input type="checkbox" class="email-capture-reports-cb" data-testid="welcome-consent-reports" />
                        <span>${escapeHtml(box1Label)}</span>
                    </label>
                    <label class="email-capture-consent-row">
                        <input type="checkbox" class="email-capture-promos-cb" data-testid="welcome-consent-promos" />
                        <span>Product news &amp; promos</span>
                    </label>
                </div>
                <div class="email-capture-privacy-link">
                    By subscribing, you agree to our
                    <a href="${escapeAttr(privacyUrl)}" target="_blank" rel="noopener">Privacy Policy</a>.
                </div>
                <button type="submit" class="email-capture-submit" data-testid="welcome-email-submit">Subscribe</button>
                <div class="email-capture-consent-hint" data-role="consent-hint" aria-live="polite">Tick at least one option above</div>
            </form>
            <div class="email-capture-error" data-role="error" hidden></div>
        </div>
    `;

    const root = mount.querySelector('.email-capture');
    const input = mount.querySelector('.email-capture-input');
    const form = mount.querySelector('.email-capture-form');
    const errEl = mount.querySelector('[data-role="error"]');
    const dismissBtn = mount.querySelector('.email-capture-dismiss');
    const submitBtn = mount.querySelector('.email-capture-submit');
    const reportsCb = mount.querySelector('.email-capture-reports-cb');
    const promosCb = mount.querySelector('.email-capture-promos-cb');
    const hintEl = mount.querySelector('[data-role="consent-hint"]');

    // Prevent platform-hotkey interception (project convention) — inputs + checkboxes.
    input.addEventListener('keydown', (e) => { e.stopPropagation(); });
    reportsCb.addEventListener('keydown', (e) => { e.stopPropagation(); });
    promosCb.addEventListener('keydown', (e) => { e.stopPropagation(); });

    // D-04 consent gate: submit disabled until at least one box is ticked.
    function updateSubmitState() {
        const anyChecked = reportsCb.checked || promosCb.checked;
        submitBtn.disabled = !anyChecked;
        submitBtn.style.opacity = anyChecked ? '1' : '0.4';
        submitBtn.style.cursor = anyChecked ? '' : 'not-allowed';
        hintEl.hidden = anyChecked;
    }
    reportsCb.addEventListener('change', updateSubmitState);
    promosCb.addEventListener('change', updateSubmitState);
    updateSubmitState(); // initial disabled state (both unchecked)

    dismissBtn.addEventListener('click', async () => {
        try {
            Store.state.settings.emailCaptureDismissed = true;
            await Store.save();
        } catch (_) { /* non-critical */ }
        if (root && root.parentNode) root.parentNode.removeChild(root);
    });

    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const email = String(input.value || '').trim();
        if (!EMAIL_REGEX.test(email)) {
            showError(errEl, 'Please enter a valid email.');
            return;
        }
        const consentTypes = [
            ...(reportsCb.checked ? ['reports'] : []),
            ...(promosCb.checked ? ['promos'] : []),
        ];
        // D-04: never submit PII without affirmative consent (defense — gate already disables).
        if (consentTypes.length === 0) {
            showError(errEl, 'Tick at least one option above.');
            return;
        }
        showError(errEl, '');
        submitBtn.disabled = true;
        submitBtn.textContent = 'Sending…';

        const instanceId = Store?.state?.settings?.instanceId || null;

        try {
            const resp = await fetch(SUBSCRIBE_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email, source, instanceId, consentTypes }),
            });
            let body = null;
            try { body = await resp.json(); } catch (_) { /* may be empty */ }
            if (!resp.ok || !body || body.ok !== true) {
                const errCode = body?.error || `http_${resp.status}`;
                throw new Error(errCode);
            }
            // Persist locally so we never re-render the form for this user.
            try {
                Store.state.settings.email = email;
                Store.state.settings.emailCaptureSource = source;
                await Store.save();
            } catch (_) { /* persistence best-effort; UI confirm still shows */ }

            // Replace form with the double-opt-in confirmation state.
            if (root) {
                const domain = email.split('@')[1] || '';
                const redacted = email.slice(0, 3) + '***@' + domain;
                root.innerHTML = `
                    <div class="email-capture-confirm" data-testid="welcome-email-confirm">
                        ✓ Check your inbox to confirm.
                        <div style="font-size:12px;color:rgba(255,255,255,0.50);margin-top:4px;font-weight:400">
                            We sent a link to ${escapeHtml(redacted)}. Click it to activate your subscription.
                        </div>
                    </div>
                `;
            }
        } catch (err) {
            submitBtn.disabled = false;
            submitBtn.textContent = 'Subscribe';
            const msg = err?.message === 'invalid_email'
                ? 'That email looks off — try again.'
                : err?.message === 'rate_limited'
                    ? 'Too many requests — please wait a moment.'
                    : 'Could not subscribe. Please try again.';
            showError(errEl, msg);
        }
    });
}

function showError(el, msg) {
    if (!el) return;
    if (!msg) {
        el.hidden = true;
        el.textContent = '';
        return;
    }
    el.hidden = false;
    el.textContent = msg;
}

function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
}

function escapeAttr(s) {
    return escapeHtml(s);
}
