/**
 * Inline Pricing Component (Phase 50 paywall refactor)
 *
 * Renders a 3-tier × 2-payment-path checkout grid directly inside paywall
 * modals so users can pay without a website round-trip. The previous flow
 * was "View Plans & Pricing" → website → click again → checkout; this
 * collapses it to one click per tier/path.
 *
 * Tiers (canonical source: the marketing-site content source):
 *   - Monthly  $14.99
 *   - Annual   $119      (≈ 7 months free vs monthly)
 *   - Lifetime $349
 *
 * Payment paths:
 *   - Card    → Whop checkout URL with ?metadata[instanceId]=<id> stitched
 *               for webhook attribution (mirrors zero-website's
 *               buildWhopCheckoutUrl in src/lib/payments/checkout-urls.ts).
 *   - Crypto  → Worker /payments/helio/create-link (monthly/annual) or
 *               /payments/helio/create-lifetime-link (lifetime). The worker
 *               smuggles instanceId into product.description for the Helio
 *               webhook handler. Both endpoints return { ok, url }.
 *
 * The static lifetime paylink (https://hel.io/pay/69f924a3d8431c6b3eccf161)
 * is used ONLY as a last-resort fallback after 3 consecutive worker
 * failures. We prefer the create-lifetime-link endpoint because it stitches
 * instanceId for attribution.
 *
 * Usage:
 *   const { html, attachHandlers } = renderInlinePricing({
 *       instanceId,
 *       lockedFeature: 'tilt_detection',  // for analytics
 *       trigger: 'upgrade_modal',         // for analytics
 *   });
 *   container.innerHTML = html;
 *   attachHandlers(container);
 */

import { buildExtensionUrl } from "../upgrade-url.js";

const WHOP_URLS = {
  monthly:  "https://whop.com/checkout/plan_RX90zWhAPwXyq",
  annual:   "https://whop.com/checkout/plan_t5uTjcv22K1Q0",
  lifetime: "https://whop.com/checkout/plan_QG2iFBpVMXEzs",
};

const WORKER_BASE = "https://zero-context-api.zerodata1.workers.dev";
const HELIO_CREATE_LINK = `${WORKER_BASE}/payments/helio/create-link`;
const HELIO_CREATE_LIFETIME_LINK = `${WORKER_BASE}/payments/helio/create-lifetime-link`;
const HELIO_STATIC_LIFETIME_FALLBACK = "https://hel.io/pay/69f924a3d8431c6b3eccf161";
const HELIO_TIMEOUT_MS = 3000;
const HELIO_MAX_FAILURES_BEFORE_FALLBACK = 3;

const TIERS = [
  { id: "monthly",  label: "Monthly",  price: "$14.99",  unit: "/mo",  hint: "Cancel anytime",       featured: false },
  { id: "annual",   label: "Annual",   price: "$119",    unit: "/yr",  hint: "Save vs monthly",      featured: true  },
  { id: "lifetime", label: "Lifetime", price: "$349",    unit: "",     hint: "One-time payment",     featured: false },
];

let _helioFailureStreak = 0;

// ── Phase 44: checkout-gap instrumentation ──────────────────────────────────
// Fire whop_checkout_opened when we open a checkout tab, and whop_checkout_returned
// when the user comes back to the extension/DEX tab without having paid. This
// measures the documented "5-minute death zone" between upgrade_click and the
// payment webhook (subscription_activated), which was previously invisible.
let _checkoutReturnWatch = null;

async function fireCheckoutOpened({ provider, planTier, url, lockedFeature, trigger }) {
  try {
    const { EVENTS } = await import("../analytics-events.js");
    const { analytics } = await import("../analytics.js");
    const { Store } = await import("../store.js");
    // eslint-disable-next-line no-restricted-syntax -- preview-ok: analytics tag, not a feature gate
    const fromTier = Store.isElite?.() ? "elite" : "free";
    const trial = Store.getTrialStatus?.() || {};
    let host = "";
    try { host = new URL(url).host; } catch (_) { /* malformed url — leave blank */ }
    analytics.track(EVENTS.WHOP_CHECKOUT_OPENED, {
      provider,
      plan_tier: planTier,
      locked_feature: lockedFeature || "generic",
      from_tier: fromTier,
      trial_active: !!trial.active,
      trial_days_remaining: trial.daysRemaining ?? null,
      redirect_url_host: host,
      trigger,
    });
    _armCheckoutReturnWatch({ provider, lockedFeature, fromTier });
  } catch (_) { /* analytics must never block checkout */ }
}

function _armCheckoutReturnWatch({ provider, lockedFeature, fromTier }) {
  if (_checkoutReturnWatch) return; // one watch at a time
  const openedAt = Date.now();
  const handler = () => {
    if (document.visibilityState !== "visible") return;
    document.removeEventListener("visibilitychange", handler);
    window.removeEventListener("focus", handler);
    _checkoutReturnWatch = null;
    import("../analytics-events.js").then(({ EVENTS }) =>
      import("../analytics.js").then(({ analytics }) =>
        analytics.track(EVENTS.WHOP_CHECKOUT_RETURNED, {
          provider,
          locked_feature: lockedFeature || "generic",
          from_tier: fromTier,
          time_in_checkout_sec: Math.round((Date.now() - openedAt) / 1000),
        })
      )
    ).catch(() => {});
  };
  _checkoutReturnWatch = handler;
  document.addEventListener("visibilitychange", handler);
  window.addEventListener("focus", handler);
}

/**
 * Build a Whop checkout URL with instanceId metadata stitched.
 * Mirrors zero-website's buildWhopCheckoutUrl — kept local to avoid a
 * cross-repo import (different package, different bundler).
 */
export function buildWhopCheckoutUrl(baseUrl, instanceId) {
  if (!instanceId || typeof instanceId !== "string") {
    console.warn("[InlinePricing] Whop URL: no instanceId — webhook will not stitch attribution");
    return baseUrl;
  }
  const sep = baseUrl.includes("?") ? "&" : "?";
  return `${baseUrl}${sep}metadata[instanceId]=${encodeURIComponent(instanceId)}`;
}

/**
 * POST to the worker to mint a fresh Helio paylink (monthly/annual) or
 * lifetime paylink with instanceId smuggled into product.description.
 * Falls back to the static lifetime paylink after 3 consecutive failures.
 *
 * @returns {Promise<{ok: boolean, url?: string, error?: string}>}
 */
async function createHelioLink(tier, instanceId) {
  const endpoint = tier === "lifetime" ? HELIO_CREATE_LIFETIME_LINK : HELIO_CREATE_LINK;
  const body = tier === "lifetime"
    ? { instanceId }
    : { tier, billing: tier, instanceId };

  const controller = new AbortController();
  const tid = setTimeout(() => controller.abort(), HELIO_TIMEOUT_MS);

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    clearTimeout(tid);

    if (!res.ok) {
      _helioFailureStreak++;
      return { ok: false, error: `worker_${res.status}` };
    }
    const data = await res.json();
    if (!data?.ok || typeof data.url !== "string") {
      _helioFailureStreak++;
      return { ok: false, error: data?.error || "no_url" };
    }
    _helioFailureStreak = 0;
    return { ok: true, url: data.url };
  } catch (e) {
    clearTimeout(tid);
    _helioFailureStreak++;
    return { ok: false, error: e?.name === "AbortError" ? "timeout" : "network" };
  }
}

function renderCard(tier) {
  const featuredBorder = tier.featured
    ? "border:1px solid rgba(139,92,246,0.5); background:rgba(139,92,246,0.06); box-shadow:0 0 18px rgba(139,92,246,0.12);"
    : "border:1px solid rgba(255,255,255,0.08); background:rgba(255,255,255,0.02);";

  return `
    <div class="inline-pricing-card" data-tier="${tier.id}" style="${featuredBorder} border-radius:10px; padding:12px 14px; display:flex; flex-direction:column; gap:8px;">
      <div style="display:flex; align-items:baseline; justify-content:space-between; gap:8px;">
        <div style="display:flex; align-items:baseline; gap:8px;">
          <span style="font-size:12px; font-weight:700; color:#f8fafc; letter-spacing:0.02em;">${tier.label}</span>
          ${tier.featured ? '<span style="font-size:9px; font-weight:700; color:#a78bfa; background:rgba(139,92,246,0.15); padding:2px 6px; border-radius:4px; letter-spacing:0.04em;">BEST VALUE</span>' : ''}
        </div>
        <div style="font-size:14px; font-weight:700; color:#f8fafc;">
          ${tier.price}<span style="font-size:11px; color:#94a3b8; font-weight:500;">${tier.unit}</span>
        </div>
      </div>
      <div style="font-size:10px; color:#64748b;">${tier.hint}</div>
      <div style="display:flex; gap:6px;">
        <button class="inline-pricing-btn" data-act="pay-card" data-tier="${tier.id}"
          style="flex:1; background:linear-gradient(135deg, #8b5cf6 0%, #6366f1 100%); color:white; border:none; padding:8px 10px; border-radius:6px; font-weight:600; font-size:12px; cursor:pointer;">
          Pay with Card
        </button>
        <button class="inline-pricing-btn" data-act="pay-crypto" data-tier="${tier.id}"
          style="flex:1; background:rgba(20,184,166,0.12); color:#5eead4; border:1px solid rgba(20,184,166,0.35); padding:8px 10px; border-radius:6px; font-weight:600; font-size:12px; cursor:pointer;">
          Pay with SOL / USDC
        </button>
      </div>
      <div class="inline-pricing-error" data-tier="${tier.id}"
        style="display:none; font-size:10px; color:#ef4444; margin-top:2px;"></div>
    </div>
  `;
}

/**
 * Render the inline pricing grid as a string + return an attachHandlers
 * function that wires up click handlers on the rendered DOM.
 *
 * @param {object} opts
 * @param {string} opts.instanceId        - Store.state.settings.instanceId
 * @param {string} [opts.lockedFeature]   - For analytics.upgrade_click locked_feature
 * @param {string} [opts.trigger]         - For analytics.upgrade_click trigger (e.g., 'upgrade_modal')
 * @returns {{ html: string, attachHandlers: (rootEl: Element) => void }}
 */
export function renderInlinePricing({ instanceId, lockedFeature = null, trigger = "upgrade_modal" } = {}) {
  const html = `
    <div class="inline-pricing-grid" data-testid="inline-pricing-grid"
      style="display:flex; flex-direction:column; gap:8px; margin:8px 0 12px;">
      ${TIERS.map(renderCard).join("")}
    </div>
  `;

  const fireUpgradeClick = async ({ tier, payment_method }) => {
    try {
      const { EVENTS } = await import("../analytics-events.js");
      const { analytics } = await import("../analytics.js");
      analytics.track(EVENTS.UPGRADE_CLICK, {
        tier,
        payment_method,
        destination: "checkout",
        locked_feature: lockedFeature || "generic",
        trigger,
      });
    } catch (_) { /* non-critical */ }
  };

  const attachHandlers = (rootEl) => {
    if (!rootEl) return;
    rootEl.addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-act='pay-card'], [data-act='pay-crypto']");
      if (!btn) return;
      const act = btn.dataset.act;
      const tier = btn.dataset.tier;
      if (!tier) return;

      const errorEl = rootEl.querySelector(`.inline-pricing-error[data-tier="${tier}"]`);
      if (errorEl) { errorEl.style.display = "none"; errorEl.textContent = ""; }

      if (act === "pay-card") {
        await fireUpgradeClick({ tier, payment_method: "whop" });
        const url = buildWhopCheckoutUrl(WHOP_URLS[tier], instanceId);
        await fireCheckoutOpened({ provider: "whop", planTier: tier, url, lockedFeature, trigger });
        window.open(url, "_blank", "noopener,noreferrer");
        return;
      }

      if (act === "pay-crypto") {
        await fireUpgradeClick({ tier, payment_method: "helio" });
        const origText = btn.textContent;
        btn.textContent = "Loading…";
        btn.disabled = true;

        const result = await createHelioLink(tier, instanceId);

        btn.textContent = origText;
        btn.disabled = false;

        if (result.ok && result.url) {
          await fireCheckoutOpened({ provider: "helio", planTier: tier, url: result.url, lockedFeature, trigger });
          window.open(result.url, "_blank", "noopener,noreferrer");
          return;
        }

        // Worker failed — surface inline error, then degrade gracefully.
        if (errorEl) {
          errorEl.textContent = `Crypto link unavailable (${result.error || "unknown"}) — opening fallback…`;
          errorEl.style.display = "block";
        }
        // After 3 consecutive failures, fall back: lifetime → static paylink,
        // monthly/annual → website upgrade page in a new tab.
        if (_helioFailureStreak >= HELIO_MAX_FAILURES_BEFORE_FALLBACK) {
          if (tier === "lifetime") {
            window.open(HELIO_STATIC_LIFETIME_FALLBACK, "_blank", "noopener,noreferrer");
          } else {
            window.open(buildExtensionUrl("/pricing"), "_blank", "noopener,noreferrer");
          }
        }
      }
    });
  };

  return { html, attachHandlers };
}
