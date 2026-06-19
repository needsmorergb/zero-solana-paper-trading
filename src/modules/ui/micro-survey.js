/**
 * MicroSurvey — single-question inline survey card mounted into the HUD shadow-DOM.
 *
 * Design intent (per CEO directive 2026-05-26):
 *   - Inline, NOT modal. Modal interrupt-rate is hostile at the funnel moments
 *     we want to capture (post-paywall-dismiss, post-AHA, post-loss-pitch).
 *   - One question, 3-5 options + optional "Other" free-text.
 *   - Persists answered+dismissed state per-id so we NEVER re-ask.
 *   - Submit POSTs to /feedback/submit (best-effort; failure is silent).
 *   - Analytics tracks micro_survey_response / micro_survey_dismissed.
 *
 * API:
 *   MicroSurvey.show({
 *     id: 'why_no_upgrade',
 *     question: 'What stopped you from upgrading just now?',
 *     options: ['Too expensive', 'Don\'t trust it yet', 'Not enough value yet', 'Other'],
 *     allowOther: true,
 *     trigger: 'paywall_dismiss',
 *     context: { ... },
 *   });
 *
 * If `options` is empty/missing AND `allowOther: true`, renders a free-text only
 * survey (used for the AHA recommend question).
 */

import { Store } from "../store.js";
import { OverlayManager } from "./overlay.js";

const FEEDBACK_ENDPOINT = "https://zero-context-api.zerodata1.workers.dev/feedback/submit";
const SURVEY_ID_PREFIX = "zero-micro-survey-";

/**
 * Resolve a mount root for the survey card.
 *   - Inside content scripts: HUD shadow-DOM (via OverlayManager).
 *   - Welcome page / standalone: document.body (no OverlayManager initialized).
 */
function getMountRoot() {
  try {
    const shadowRoot = OverlayManager?.getShadowRoot?.();
    if (shadowRoot) return shadowRoot;
  } catch (_) { /* fall through to document fallback */ }
  if (typeof document !== "undefined" && document.body) return document.body;
  return null;
}

export const MicroSurvey = {
  /**
   * Show the survey card. Idempotent — silently no-ops if user already
   * answered OR dismissed this id, or another survey is currently visible.
   *
   * @param {object} opts
   * @param {string} opts.id          - Unique survey id (used for dedup)
   * @param {string} opts.question    - Question text
   * @param {string[]} [opts.options] - Choice options (3-5); empty = free-text only
   * @param {boolean} [opts.allowOther] - Include "Other" text input
   * @param {string} [opts.trigger]   - Trigger site name (analytics + worker)
   * @param {object} [opts.context]   - Extra analytics props (forwarded to worker)
   */
  show(opts) {
    try {
      if (!opts || !opts.id || !opts.question) return;
      const settings = Store?.state?.settings;
      if (!settings) return;

      // Dedup: answered or dismissed → never re-show this id.
      const answered = settings._microSurveyAnswered || {};
      const dismissed = settings._microSurveyDismissed || {};
      if (answered[opts.id] || dismissed[opts.id]) return;

      const root = getMountRoot();
      if (!root) return;

      // Only allow ONE survey card visible at a time.
      const existing = root.querySelector(`[data-zero-micro-survey="1"]`);
      if (existing) return;

      this._render(root, opts);
    } catch (e) {
      // Survey is OPTIONAL UI — never block any other code path.
      try { console.warn("[MicroSurvey] show() failed:", e?.message); } catch (_) { /* noop */ }
    }
  },

  _render(root, opts) {
    const {
      id,
      question,
      options = [],
      allowOther = false,
      trigger = "unknown",
      context = {},
    } = opts;

    // Resolve container: HUD shadow-DOM has a "paper-shadow-container" wrapper;
    // welcome-page mount on document.body uses the body itself.
    let container = root;
    try {
      if (typeof root.getElementById === "function") {
        container = root.getElementById("paper-shadow-container") || root;
      }
    } catch (_) { /* fall through */ }

    const card = document.createElement("div");
    card.id = SURVEY_ID_PREFIX + id;
    card.setAttribute("data-zero-micro-survey", "1");
    card.setAttribute("data-survey-id", id);
    card.setAttribute("data-testid", `micro-survey-${id}`);
    card.style.cssText = `
      position: fixed;
      left: 50%;
      bottom: 24px;
      transform: translateX(-50%);
      width: min(420px, calc(100vw - 32px));
      background: rgba(15, 23, 42, 0.96);
      border: 1px solid rgba(139, 92, 246, 0.35);
      border-radius: 10px;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4);
      padding: 14px 16px 12px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 13px;
      color: #e2e8f0;
      z-index: 2147483646;
      pointer-events: auto;
      animation: zero-micro-survey-in 200ms ease-out;
    `;
    // CRITICAL: the HUD shadow host + paper-shadow-container are
    // pointer-events:none (so the DEX page stays interactive where the HUD
    // doesn't paint). Children MUST opt back in or every click — including the
    // dismiss X — passes through and the card becomes an un-closable trap. The
    // cssText above sets it, but set it again explicitly in case a future edit
    // drops it from the template.
    card.style.pointerEvents = "auto";

    const hasOptions = Array.isArray(options) && options.length > 0;
    const freeTextOnly = !hasOptions && allowOther;

    // Prevent platform hotkeys (T, etc.) from firing while user types.
    card.addEventListener("keydown", (e) => e.stopPropagation());

    const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => (
      { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
    ));

    // Header — question + close X
    const header = `
      <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px; margin-bottom:10px;">
        <div style="font-size:13px; font-weight:600; line-height:1.4; color:#f8fafc;">
          ${escapeHtml(question)}
        </div>
        <button data-act="dismiss" aria-label="Dismiss" data-testid="micro-survey-dismiss"
          style="background:none; border:none; color:#64748b; font-size:18px; line-height:1; cursor:pointer; padding:0 4px; flex-shrink:0;">×</button>
      </div>
    `;

    // Body — options (chips) or free-text only
    let body = "";
    if (hasOptions) {
      body = `
        <div data-act="options" style="display:flex; flex-wrap:wrap; gap:6px; margin-bottom:8px;">
          ${options.map((o, i) => `
            <button data-act="choice" data-choice="${escapeHtml(o)}" data-idx="${i}"
              data-testid="micro-survey-choice-${i}"
              style="background:rgba(255,255,255,0.04); border:1px solid rgba(255,255,255,0.1); color:#cbd5e1; padding:6px 10px; border-radius:6px; font-size:12px; cursor:pointer; font-family:inherit;">
              ${escapeHtml(o)}
            </button>
          `).join("")}
        </div>
        <div data-act="other-wrap" style="display:none; margin-top:6px;">
          <textarea data-act="other-text" maxlength="500" rows="2" placeholder="Tell us more (optional)..."
            data-testid="micro-survey-other-text"
            style="width:100%; box-sizing:border-box; background:rgba(255,255,255,0.04); border:1px solid rgba(255,255,255,0.12); border-radius:6px; padding:8px; color:#f8fafc; font-size:12px; font-family:inherit; resize:vertical; outline:none;"></textarea>
          <div style="display:flex; justify-content:flex-end; gap:6px; margin-top:6px;">
            <button data-act="submit-other" data-testid="micro-survey-submit"
              style="background:rgba(139,92,246,0.2); border:1px solid rgba(139,92,246,0.4); color:#a78bfa; padding:6px 12px; border-radius:6px; font-size:12px; cursor:pointer; font-weight:600; font-family:inherit;">
              Submit
            </button>
          </div>
        </div>
      `;
    } else if (freeTextOnly) {
      body = `
        <textarea data-act="freetext" maxlength="500" rows="3" placeholder="Type your answer..."
          data-testid="micro-survey-freetext"
          style="width:100%; box-sizing:border-box; background:rgba(255,255,255,0.04); border:1px solid rgba(255,255,255,0.12); border-radius:6px; padding:8px; color:#f8fafc; font-size:12px; font-family:inherit; resize:vertical; outline:none;"></textarea>
        <div style="display:flex; justify-content:flex-end; gap:6px; margin-top:8px;">
          <button data-act="submit-freetext" data-testid="micro-survey-submit"
            style="background:rgba(139,92,246,0.2); border:1px solid rgba(139,92,246,0.4); color:#a78bfa; padding:6px 12px; border-radius:6px; font-size:12px; cursor:pointer; font-weight:600; font-family:inherit;">
            Submit
          </button>
        </div>
      `;
    }

    card.innerHTML = header + body;

    // Inject keyframes once. Shadow-DOM exposes getElementById; document.body
    // does not, so fall back to a querySelector against the document head.
    let hasStyle = false;
    try {
      if (typeof root.getElementById === "function") {
        hasStyle = !!root.getElementById("zero-micro-survey-style");
      } else if (typeof document !== "undefined") {
        hasStyle = !!document.getElementById("zero-micro-survey-style");
      }
    } catch (_) { /* default false */ }
    if (!hasStyle) {
      const style = document.createElement("style");
      style.id = "zero-micro-survey-style";
      style.textContent = `@keyframes zero-micro-survey-in { from { opacity: 0; transform: translateX(-50%) translateY(8px); } to { opacity: 1; transform: translateX(-50%) translateY(0); } }`;
      try {
        // Prefer document <head> when mounting outside a shadow root so the
        // keyframes are global; fall back to appending into the root itself.
        if (root === document.body && document.head) {
          document.head.appendChild(style);
        } else {
          root.appendChild(style);
        }
      } catch (_) { /* noop */ }
    }

    // Click handler — single delegated listener
    card.addEventListener("click", async (e) => {
      const target = e.target;

      if (target.closest('[data-act="dismiss"]')) {
        this._markDismissed(id);
        this._trackDismissed(id, trigger);
        card.remove();
        return;
      }

      const choiceBtn = target.closest('[data-act="choice"]');
      if (choiceBtn) {
        const choice = choiceBtn.getAttribute("data-choice");
        // If choice is "Other" and allowOther, reveal the textarea — but do
        // NOT submit yet. Otherwise, submit immediately.
        if (allowOther && /^other$/i.test(choice)) {
          const wrap = card.querySelector('[data-act="other-wrap"]');
          if (wrap) {
            wrap.style.display = "block";
            const ta = wrap.querySelector('[data-act="other-text"]');
            if (ta) ta.focus();
          }
          // Visually mark the Other chip as selected
          card.querySelectorAll('[data-act="choice"]').forEach((b) => {
            b.style.background = "rgba(255,255,255,0.04)";
            b.style.borderColor = "rgba(255,255,255,0.1)";
          });
          choiceBtn.style.background = "rgba(139,92,246,0.15)";
          choiceBtn.style.borderColor = "rgba(139,92,246,0.4)";
          return;
        }
        await this._submit({ id, trigger, choice, context, card });
        return;
      }

      if (target.closest('[data-act="submit-other"]')) {
        const ta = card.querySelector('[data-act="other-text"]');
        const text = (ta?.value || "").trim().slice(0, 500);
        await this._submit({ id, trigger, choice: "Other", other_text: text, context, card });
        return;
      }

      if (target.closest('[data-act="submit-freetext"]')) {
        const ta = card.querySelector('[data-act="freetext"]');
        const text = (ta?.value || "").trim().slice(0, 500);
        if (!text) return; // require some input for free-text-only
        await this._submit({ id, trigger, choice: text.slice(0, 200), other_text: text, context, card });
        return;
      }
    });

    container.appendChild(card);
  },

  async _submit({ id, trigger, choice, other_text, context, card }) {
    try {
      this._markAnswered(id);
      this._trackResponse(id, choice, !!other_text);

      const instanceId = Store?.state?.settings?.instanceId || null;
      const payload = {
        id,
        trigger,
        choice: String(choice || "").slice(0, 200),
        other_text: other_text ? String(other_text).slice(0, 500) : undefined,
        instanceId,
        context: context || {},
      };

      // Fire-and-forget POST. Failure is silent — survey is optional UI.
      fetch(FEEDBACK_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }).catch(() => { /* silent */ });

      // Replace card body with brief thank-you, then auto-dismiss.
      try {
        card.innerHTML = `<div style="padding:10px 4px; text-align:center; color:#10b981; font-size:13px; font-weight:600;">Thanks — that helps.</div>`;
        setTimeout(() => card.remove(), 1500);
      } catch (_) {
        try { card.remove(); } catch (__) { /* noop */ }
      }
    } catch (e) {
      try { console.warn("[MicroSurvey] submit failed:", e?.message); } catch (_) { /* noop */ }
      try { card.remove(); } catch (__) { /* noop */ }
    }
  },

  _markAnswered(id) {
    try {
      const settings = Store?.state?.settings;
      if (!settings) return;
      if (!settings._microSurveyAnswered || typeof settings._microSurveyAnswered !== "object") {
        settings._microSurveyAnswered = {};
      }
      settings._microSurveyAnswered[id] = true;
      Store.save?.();
    } catch (_) { /* noop */ }
  },

  _markDismissed(id) {
    try {
      const settings = Store?.state?.settings;
      if (!settings) return;
      if (!settings._microSurveyDismissed || typeof settings._microSurveyDismissed !== "object") {
        settings._microSurveyDismissed = {};
      }
      settings._microSurveyDismissed[id] = true;
      Store.save?.();
    } catch (_) { /* noop */ }
  },

  _trackResponse(id, choice, hasOther) {
    // Defer analytics import to avoid circular issues; best-effort fire.
    import("../analytics.js").then(({ analytics }) => {
      try {
        analytics.track("micro_survey_response", {
          id,
          choice: String(choice || "").slice(0, 200),
          has_other: !!hasOther,
        });
      } catch (_) { /* noop */ }
    }).catch(() => { /* noop */ });
  },

  _trackDismissed(id, trigger) {
    import("../analytics.js").then(({ analytics }) => {
      try {
        analytics.track("micro_survey_dismissed", { id, trigger });
      } catch (_) { /* noop */ }
    }).catch(() => { /* noop */ });
  },
};

export default MicroSurvey;
