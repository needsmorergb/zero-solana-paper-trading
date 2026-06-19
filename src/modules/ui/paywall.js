import { Store } from "../store.js";
import { OverlayManager } from "./overlay.js";
import { FeatureManager } from "../featureManager.js";
import { License } from "../license.js";
import { ICONS } from "./icons.js";
import { renderInlinePricing } from "./inline-pricing.js";
import { maybeFirePaywallImpression } from "../analytics-integration.js";

export const Paywall = {
  _lastLockedFeature: null,
  _modalOpenedAt: 0,

  // Phase 44: emit upgrade_modal_dismissed when a paywall/upgrade modal is closed
  // without converting. Pairs with paywall_impression to measure dismiss rate and
  // how long the commercial moment held attention. Fire-and-forget.
  _fireModalDismissed(trigger) {
    try {
      // eslint-disable-next-line no-restricted-syntax -- preview-ok: analytics tag, not a feature gate
      const fromTier = Store.isElite?.() ? "elite" : "free";
      const timeVisibleMs = this._modalOpenedAt ? Date.now() - this._modalOpenedAt : null;
      const lockedFeature = this._lastLockedFeature || "generic";
      import("../analytics-events.js").then(({ EVENTS }) =>
        import("../analytics.js").then(({ analytics }) =>
          analytics.track(EVENTS.UPGRADE_MODAL_DISMISSED, {
            locked_feature: lockedFeature,
            from_tier: fromTier,
            trigger,
            time_visible_ms: timeVisibleMs,
          })
        )
      ).catch(() => {});
    } catch (_) { /* analytics must never block dismissal */ }
  },

  showLossBasedCTA(accuracySummary, sessionLoss) {
    // Loss-pitch is now a dedicated modal — replaces the generic 5-feature
    // buffet that the audit flagged as emotional whiplash. Single pitch +
    // numbers + inline pricing.
    // eslint-disable-next-line no-restricted-syntax -- preview-ok: don't show upgrade CTA to users with Elite features
    if (Store.isElite()) return;
    if (!accuracySummary || accuracySummary.correctWarnings < 1) return;
    this.showLossPitchModal(accuracySummary, sessionLoss);
  },

  showUpgradeModal(lockedFeature = null) {
    this._lastLockedFeature = lockedFeature;
    this._modalOpenedAt = Date.now();
    const root = OverlayManager.getShadowRoot();

    // Remove existing modal if any
    const existing = root.getElementById("paywall-modal-overlay");
    if (existing) existing.remove();

    // Increment paywall impression counter — used to auto-reveal the license-key
    // input after the user has seen the modal 3+ times (they're likely a returner
    // who paid elsewhere). Persistent across sessions.
    const settings = Store.state?.settings || {};
    settings._paywallImpressionCount = (settings._paywallImpressionCount || 0) + 1;
    const impressionCount = settings._paywallImpressionCount;
    try { Store.save?.(); } catch (_) { /* non-critical */ }
    const autoRevealLicenseInput = impressionCount >= 3;

    // Create modal overlay
    const overlay = document.createElement("div");
    overlay.id = "paywall-modal-overlay";
    overlay.className = "paywall-modal-overlay";
    overlay.setAttribute("data-testid", "paywall-overlay");

    // Feature metadata table — used for both the hero (when a specific feature is
    // locked) and to promote that feature to row #1 in the bundle list with a
    // "← what you just clicked" tag (anti-frame-collision per paywall audit).
    const FEATURES = [
      { key: "SHADOW_MODE",        name: "Shadow Mode",          desc: "Track every real trade with full PnL — no execution",       stroke: "#a78bfa", icon: '<circle cx="12" cy="12" r="3"></circle><path d="M12 1v6m0 10v6m-9-9h6m10 0h6m-2.6-6.4L17.5 6.5m-11 11l-3.9 3.9M21.4 21.4L17.5 17.5m-11-11L2.6 2.6"></path>' },
      { key: "TILT_DETECTION",     name: "Tilt Detection",        desc: "Real-time alerts for emotional trading",                     stroke: "#f59e0b", icon: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line>' },
      { key: "DISCIPLINE_SCORING", name: "Discipline Scoring",    desc: "Track how well you follow your rules",                        stroke: "#6366f1", icon: '<path d="M12 22c5.523 0 10-4.477 10-10S17.523 2 12 2 2 6.477 2 12s4.477 10 10 10z"></path><path d="m9 12 2 2 4-4"></path>' },
      { key: "AI_DEBRIEF",         name: "Post-Session Debrief",  desc: "Post-session behavioral analysis",                            stroke: "#14b8a6", icon: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="16" y1="13" x2="8" y2="13"></line><line x1="16" y1="17" x2="8" y2="17"></line>' },
      { key: "TRADE_PLAN",         name: "Paper Trade Sandbox",   desc: "Practice without risking SOL",                                 stroke: "#8b5cf6", icon: '<rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path>' },
    ];
    const HERO = {
      TRADE_PLAN:         { title: "Trade Planning",       desc: "Set stop losses, targets, and capture your thesis before every trade." },
      DETAILED_LOGS:      { title: "Detailed Logs",        desc: "Export comprehensive trade logs for analysis." },
      AI_DEBRIEF:         { title: "Post-Session Debrief", desc: "Post-session behavioral analysis to accelerate your learning." },
      BEHAVIOR_BASELINE:  { title: "Behavioral Profile",   desc: "Deep psychological profiling and real-time intervention." },
      DISCIPLINE_SCORING: { title: "Discipline Scoring",   desc: "Track how well you stick to your trading rules." },
      MARKET_CONTEXT:     { title: "Market Context",       desc: "Overlay market conditions to see how context affected your trades." },
      SHADOW_MODE:        { title: "Shadow Mode",          desc: "Track every real trade with full PnL — Elite tracks your real on-chain activity without ever executing." },
    };
    const hero = HERO[lockedFeature] || {
      title: "Keep Your Gains",
      desc: "Pro adds Shadow Mode, behavioral coaching, and loss prevention."
    };
    const featureTitle = hero.title;
    const featureDesc = hero.desc;

    // Promote the locked feature to row #1 with a "what you just clicked" tag.
    // Other features collapse into "+ 4 more Elite tools" so the buffet doesn't
    // dilute intent (anti-choice-overload per paywall audit).
    const lockedRow = FEATURES.find(f => f.key === lockedFeature);
    const otherRows = FEATURES.filter(f => f.key !== lockedFeature);
    const renderRow = (f, highlighted = false) => `
      <div class="feature-item" style="${highlighted ? 'background:rgba(139,92,246,0.08); border:1px solid rgba(139,92,246,0.25); border-radius:8px; padding:8px; margin:-4px -4px 4px;' : ''}">
        <svg class="feature-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="${f.stroke}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${f.icon}</svg>
        <div class="feature-text">
          <div class="feature-name">${f.name}${highlighted ? ' <span style="font-size:10px; color:#a78bfa; font-weight:500; margin-left:4px;">← what you just clicked</span>' : ''}</div>
          <div class="feature-desc">${f.desc}</div>
        </div>
      </div>`;
    const featureListHtml = lockedRow
      ? renderRow(lockedRow, true) + otherRows.map(f => renderRow(f, false)).join('')
      : FEATURES.map(f => renderRow(f, false)).join('');

    const instanceId = Store.state?.settings?.instanceId || null;
    const inlinePricingUpgrade = renderInlinePricing({
      instanceId,
      lockedFeature: lockedFeature || 'generic',
      trigger: 'upgrade_modal',
    });

    overlay.innerHTML = `
            <div class="paywall-modal" data-testid="paywall-modal">
                <div class="paywall-header" data-testid="paywall-header">
                    <div class="paywall-badge">
                        ${ICONS.ZERO}
                        <span>ZERØ ELITE</span>
                    </div>
                    <button class="paywall-close" data-act="close" data-testid="paywall-btn-close">${ICONS.X}</button>
                </div>

                <div class="paywall-hero" data-testid="paywall-hero">
                    <h2 class="paywall-title" data-testid="paywall-title">${featureTitle}</h2>
                    <p class="paywall-subtitle" data-testid="paywall-subtitle">${featureDesc}</p>
                </div>

                <div class="paywall-features">
                    ${featureListHtml}
                </div>

                <div class="paywall-economics" style="text-align:center; margin:14px 0 8px; font-size:13px; color:#f8fafc; line-height:1.5; font-weight:600;">
                    $0.49/day. <span style="color:#94a3b8; font-weight:400;">One avoided rug pays for a year.</span>
                </div>

                <div class="paywall-actions" data-pricing-mount="upgrade-modal">${inlinePricingUpgrade.html}</div>

                <div class="paywall-trust" style="display:flex; flex-wrap:wrap; gap:10px 16px; justify-content:center; margin-top:14px; font-size:10px; color:#64748b; line-height:1.4;">
                    <span style="display:inline-flex; align-items:center; gap:4px;">
                        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg>
                        Billing by Whop
                    </span>
                    <span style="display:inline-flex; align-items:center; gap:4px;">
                        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>
                        7-day refund
                    </span>
                    <a href="https://x.com/get_zero_xyz" target="_blank" rel="noopener noreferrer" style="color:#64748b; text-decoration:none; display:inline-flex; align-items:center; gap:4px;">
                        <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>
                        @get_zero_xyz
                    </a>
                </div>

                <div class="paywall-key-toggle" style="text-align:center; margin-top:14px;">
                    <button class="paywall-btn text" data-act="show-key-input" style="background:none; border:none; color:#64748b; font-size:11px; cursor:pointer; padding:6px; text-decoration:underline;">
                        I have a license key
                    </button>
                </div>

                <div class="paywall-key-section" style="display:${autoRevealLicenseInput ? 'block' : 'none'}; margin-top:8px;">
                    <div style="display:flex; gap:8px;">
                        <input type="text" class="paywall-license-input" placeholder="Enter license key (mem_xxx...)" maxlength="64"
                            style="flex:1; background:rgba(255,255,255,0.05); border:1px solid rgba(255,255,255,0.1); border-radius:6px; padding:10px 12px; color:#f8fafc; font-size:13px; outline:none;">
                        <button class="paywall-btn" data-act="activate" style="background:rgba(139,92,246,0.15); border:1px solid rgba(139,92,246,0.3); color:#a78bfa; padding:10px 16px; border-radius:6px; font-weight:600; font-size:13px; cursor:pointer; white-space:nowrap;">
                            Activate
                        </button>
                    </div>
                    <div class="paywall-key-status" style="margin-top:8px; font-size:12px; min-height:18px;"></div>
                </div>
            </div>
        `;

    // Event handlers — backdrop click NO LONGER dismisses (paywall audit: three
    // exits during an active trade flow was too easy; mature SaaS like Linear &
    // Stripe require explicit close on commercial moments).
    overlay.addEventListener("click", async (e) => {
      if (e.target.closest('[data-act="close"]')) {
        overlay.remove();
        Paywall._fireModalDismissed('upgrade_modal');
        // Phase 50 B2: micro-survey — why didn't they upgrade?
        try {
          const { MicroSurvey } = await import('./micro-survey.js');
          MicroSurvey.show({
            id: 'why_no_upgrade',
            question: "What's the main reason you're not upgrading?",
            options: [
              "Too expensive",
              "Don't trust ZERO yet",
              "Not enough value yet",
              "Not the right time",
              "Other",
            ],
            allowOther: true,
            trigger: 'paywall_dismiss',
            context: { locked_feature: Paywall._lastLockedFeature || 'generic' },
          });
        } catch (_) { /* survey is optional; never block close */ }
        return;
      }

      if (e.target.closest('[data-act="show-key-input"]')) {
        const keySection = overlay.querySelector(".paywall-key-section");
        if (keySection) {
          keySection.style.display = keySection.style.display === "none" ? "block" : "none";
          const input = keySection.querySelector(".paywall-license-input");
          if (input) input.focus();
        }
      }

      if (e.target.closest('[data-act="activate"]')) {
        const input = overlay.querySelector(".paywall-license-input");
        const statusEl = overlay.querySelector(".paywall-key-status");
        const key = input?.value?.trim();
        if (!key) {
          if (statusEl) {
            statusEl.textContent = "Please enter a license key";
            statusEl.style.color = "#f59e0b";
          }
          return;
        }

        // Show loading state
        const btn = e.target.closest('[data-act="activate"]');
        const origText = btn.textContent;
        btn.textContent = "Verifying...";
        btn.disabled = true;
        if (statusEl) {
          statusEl.textContent = "Verifying your license...";
          statusEl.style.color = "#94a3b8";
        }

        const result = await License.activate(key);

        btn.textContent = origText;
        btn.disabled = false;

        if (result.ok) {
          if (statusEl) {
            statusEl.textContent = "Elite activated!";
            statusEl.style.color = "#10b981";
          }
          this._showSuccessToast(License.getPlanLabel());
          setTimeout(() => overlay.remove(), 1500);
        } else {
          const errorMsg =
            result.error === "invalid_key"
              ? "Invalid license key"
              : result.error === "invalid_product"
                ? "Key not for this product"
                : result.error === "membership_inactive"
                  ? "Membership is not active"
                  : "Verification failed — try again";
          if (statusEl) {
            statusEl.textContent = errorMsg;
            statusEl.style.color = "#ef4444";
          }
        }
      }
    });

    (root.getElementById("paper-shadow-container") || root).appendChild(overlay);

    // Wire inline-pricing handlers after the overlay is in the DOM.
    const pricingMount = overlay.querySelector('[data-pricing-mount="upgrade-modal"]');
    if (pricingMount) inlinePricingUpgrade.attachHandlers(pricingMount);
  },

  handleUpgrade() {
    License.openPurchasePage();
  },

  _showSuccessToast(planLabel = "") {
    const root = OverlayManager.getShadowRoot();
    const toast = document.createElement("div");
    toast.className = "paywall-toast";
    toast.textContent = planLabel ? `Elite Activated (${planLabel})` : "Elite Activated";
    toast.style.cssText = `
            position: fixed;
            top: 80px;
            left: 50%;
            transform: translateX(-50%);
            background: rgba(16,185,129,0.9);
            color: white;
            padding: 12px 24px;
            border-radius: 8px;
            font-weight: 600;
            font-size: 14px;
            z-index: 2147483647;
            pointer-events: none;
        `;
    (root.getElementById("paper-shadow-container") || root).appendChild(toast);
    setTimeout(() => toast.remove(), 3000);
  },

  /**
   * Boot-time entry surface for an expired trial. Called from each platform
   * boot (boot.<platform>.js) after Store.load(), the HUD mount, AND
   * AnalyticsIntegration.init() (so the paywall_impression wrapper is installed).
   *
   * WHY: the three existing showTrialExpiredModal() callers are all REACTIVE
   * (session-reset confirm, post-expiry trade close) — a user whose trial lapses
   * while away, then returns and just looks at charts, was NEVER shown the
   * paywall. PostHog confirmed ~0 paywall_impression for real users → $0
   * conversions. This makes the commercial moment unavoidable: at most once per
   * UTC day, when the trial is genuinely lapsed (by the CLOCK, not a cached
   * flag), the user is not paid-Elite / not still in an active trial-or-preview,
   * and there are no open positions (paper OR shadow). Open-position case defers
   * via _pendingTrialExpiredModal so it never pops over a live trade.
   * See internal planning notes{,-patch}.md.
   */
  maybeShowExpiredOnBoot() {
    try {
      // 1. Gate: paid OR still-active trial/preview must suppress the paywall.
      // eslint-disable-next-line no-restricted-syntax -- preview-ok: paywall-gating surface (preview/trial users must NOT see the expiry paywall)
      if (Store.isElite()) return;

      // 2. Gate: trial must be genuinely lapsed by the CLOCK, not by a cached
      //    `trial.expired` flag (Phase 50 derivation rule — the timestamp is
      //    the fact; a stale cache must not let a lapsed user dodge the paywall).
      const trial = Store.state?.settings?.trial;
      if (!trial?.activated) return;            // never trialed
      if (!trial?.expiresAt) return;            // no clock to check
      if (Date.now() < trial.expiresAt) return; // still active

      // 3. Open-position deferral (mode-aware — Shadow users have shadowPositions).
      const positions = (typeof Store.getActivePositions === "function")
        ? Store.getActivePositions()
        : (Store.state?.positions || {});
      const hasOpen = Object.values(positions || {}).some(
        (p) => p && Number(p.qtyTokens) > 0,
      );
      if (hasOpen) {
        const s = Store.state?.settings;
        if (s && !s._pendingTrialExpiredModal) {
          s._pendingTrialExpiredModal = true;
          Store.save?.();
        }
        return;
      }

      // 4. Once-per-UTC-day cap — a nudge, not a nag (modal has "Maybe later").
      const today = new Date().toISOString().slice(0, 10);
      const settings = Store.state?.settings || {};
      if (settings._trialExpiredShownDate === today) return;
      settings._trialExpiredShownDate = today;
      Store.save?.();

      // 5. Fire the modal + the impression. We fire the impression DIRECTLY
      //    rather than relying solely on the analytics-integration wrapper:
      //    that wrapper is installed via an async dynamic import inside
      //    AnalyticsIntegration.init()._hookPaywall(), which has NOT resolved
      //    yet when boot calls this synchronously right after init(). Without
      //    this, the modal shows but paywall_impression never fires on boot —
      //    defeating the whole point (measuring reachability). maybeFire is
      //    debounced (5s), so if the wrapper also fires once it installs, the
      //    second call is deduped — never double-counted.
      this.showTrialExpiredModal();
      try {
        maybeFirePaywallImpression({
          locked_feature: "trial_expired",
          trigger: "boot_expiry",
          tier: "free",
          trial_active: false,
        });
      } catch (_) { /* analytics must never block the paywall */ }
    } catch (_) {
      // Never block boot — the reactive callers remain as fallbacks.
    }
  },

  /**
   * Show modal when Elite trial has expired.
   */
  showTrialExpiredModal() {
    const root = OverlayManager.getShadowRoot();
    if (!root) return;

    this._lastLockedFeature = "trial_expired";
    this._modalOpenedAt = Date.now();

    // Remove existing if any
    const existing = root.getElementById("trial-expired-overlay");
    if (existing) existing.remove();

    // Auto-reveal license input after the user has dismissed the trial-expired
    // modal 3+ times (likely a returner who paid elsewhere).
    const settings = Store.state?.settings || {};
    settings._trialExpiredImpressionCount = (settings._trialExpiredImpressionCount || 0) + 1;
    const autoRevealLicenseInput = settings._trialExpiredImpressionCount >= 3;
    try { Store.save?.(); } catch (_) { /* non-critical */ }

    const instanceId = settings.instanceId || null;
    const inlinePricingTrialExpired = renderInlinePricing({
      instanceId,
      lockedFeature: 'trial_expired',
      trigger: 'trial_expired_modal',
    });

    const overlay = document.createElement("div");
    overlay.id = "trial-expired-overlay";
    overlay.className = "paywall-modal-overlay";
    overlay.innerHTML = `
      <div class="paywall-modal" style="text-align:center;">
        <div style="font-size:48px; margin-bottom:16px;">⏱️</div>
        <h2 style="color:#f8fafc; font-size:20px; font-weight:700; margin-bottom:8px;">Your Elite Trial Has Ended</h2>
        <p style="color:#94a3b8; font-size:14px; line-height:1.6; margin:12px 0 16px;">
          Your trading data is preserved. Keep tilt detection, discipline scoring,
          and post-session debriefs working for you.
        </p>

        <div class="paywall-economics" style="margin:0 0 14px; font-size:13px; color:#f8fafc; line-height:1.5; font-weight:600;">
          $0.49/day. <span style="color:#94a3b8; font-weight:400;">One avoided rug pays for a year.</span>
        </div>

        <div data-pricing-mount="trial-expired-modal">${inlinePricingTrialExpired.html}</div>
        <div style="display:flex; flex-direction:column; gap:8px;">
          <button class="paywall-btn text" data-act="dismiss" style="background:none; border:none; color:#64748b; font-size:12px; cursor:pointer; padding:6px; margin-top:6px;">
            Maybe later
          </button>
        </div>

        <div class="paywall-trust" style="display:flex; flex-wrap:wrap; gap:10px 16px; justify-content:center; margin-top:14px; font-size:10px; color:#64748b; line-height:1.4;">
          <span style="display:inline-flex; align-items:center; gap:4px;">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg>
            Billing by Whop
          </span>
          <span style="display:inline-flex; align-items:center; gap:4px;">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>
            7-day refund
          </span>
          <a href="https://x.com/get_zero_xyz" target="_blank" rel="noopener noreferrer" style="color:#64748b; text-decoration:none; display:inline-flex; align-items:center; gap:4px;">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>
            @get_zero_xyz
          </a>
        </div>

        <div class="paywall-key-toggle" style="text-align:center; margin-top:12px;">
          <button class="paywall-btn text" data-act="show-key-input" style="background:none; border:none; color:#64748b; font-size:11px; cursor:pointer; padding:6px; text-decoration:underline;">
            I have a license key
          </button>
        </div>

        <div class="paywall-key-section" style="display:${autoRevealLicenseInput ? 'block' : 'none'}; margin-top:8px;">
          <div style="display:flex; gap:8px;">
            <input type="text" class="paywall-license-input" placeholder="Enter license key (mem_xxx...)" maxlength="64"
              style="flex:1; background:rgba(255,255,255,0.05); border:1px solid rgba(255,255,255,0.1); border-radius:6px; padding:10px 12px; color:#f8fafc; font-size:13px; outline:none;">
            <button class="paywall-btn" data-act="activate" style="background:rgba(139,92,246,0.15); border:1px solid rgba(139,92,246,0.3); color:#a78bfa; padding:10px 16px; border-radius:6px; font-weight:600; font-size:13px; cursor:pointer; white-space:nowrap;">
              Activate
            </button>
          </div>
          <div class="paywall-key-status" style="margin-top:8px; font-size:12px; min-height:18px;"></div>
        </div>
      </div>
    `;

    // Event handlers — backdrop click NO LONGER dismisses; explicit "Maybe later"
    // is the only dismiss path (paywall audit: too easy to escape commercial moment).
    overlay.addEventListener("click", async (e) => {
      if (e.target.closest('[data-act="dismiss"]')) {
        overlay.remove();
        Paywall._fireModalDismissed('trial_expired');
        // Phase 50 B2: micro-survey — why didn't they upgrade post-trial?
        try {
          const { MicroSurvey } = await import('./micro-survey.js');
          MicroSurvey.show({
            id: 'why_no_upgrade',
            question: "What's the main reason you're not upgrading?",
            options: [
              "Too expensive",
              "Don't trust ZERO yet",
              "Not enough value yet",
              "Not the right time",
              "Other",
            ],
            allowOther: true,
            trigger: 'trial_expired_dismiss',
            context: { locked_feature: 'trial_expired' },
          });
        } catch (_) { /* survey is optional; never block close */ }
        return;
      }

      if (e.target.closest('[data-act="show-key-input"]')) {
        const keySection = overlay.querySelector(".paywall-key-section");
        if (keySection) {
          keySection.style.display = keySection.style.display === "none" ? "block" : "none";
          const input = keySection.querySelector(".paywall-license-input");
          if (input) input.focus();
        }
      }

      if (e.target.closest('[data-act="activate"]')) {
        const input = overlay.querySelector(".paywall-license-input");
        const statusEl = overlay.querySelector(".paywall-key-status");
        const key = input?.value?.trim();
        if (!key) {
          if (statusEl) {
            statusEl.textContent = "Please enter a license key";
            statusEl.style.color = "#f59e0b";
          }
          return;
        }

        const btn = e.target.closest('[data-act="activate"]');
        const origText = btn.textContent;
        btn.textContent = "Verifying...";
        btn.disabled = true;
        if (statusEl) {
          statusEl.textContent = "Verifying your license...";
          statusEl.style.color = "#94a3b8";
        }

        const result = await License.activate(key);

        btn.textContent = origText;
        btn.disabled = false;

        if (result.ok) {
          if (statusEl) {
            statusEl.textContent = "Elite activated!";
            statusEl.style.color = "#10b981";
          }
          this._showSuccessToast(License.getPlanLabel());
          setTimeout(() => overlay.remove(), 1500);
        } else {
          const errorMsg =
            result.error === "invalid_key"
              ? "Invalid license key"
              : result.error === "invalid_product"
                ? "Key not for this product"
                : result.error === "membership_inactive"
                  ? "Membership is not active"
                  : "Verification failed — try again";
          if (statusEl) {
            statusEl.textContent = errorMsg;
            statusEl.style.color = "#ef4444";
          }
        }
      }
    });

    (root.getElementById("paper-shadow-container") || root).appendChild(overlay);

    const pricingMount = overlay.querySelector('[data-pricing-mount="trial-expired-modal"]');
    if (pricingMount) inlinePricingTrialExpired.attachHandlers(pricingMount);
  },

  /**
   * Loss-variant single-feature pitch (Phase 50 paywall refactor).
   *
   * Replaces the generic 5-feature buffet that follows "you lost X SOL" with
   * a tight loss receipt: warning timeline → stats row → single pitch →
   * kicker → inline pricing. The audit explicitly called the buffet
   * "emotional whiplash"; this pivots to numbers + one promise.
   *
   * @param {object} accuracySummary - { correctWarnings, accuracyPct }
   * @param {number} sessionLoss - SOL amount (negative or absolute; we abs it)
   */
  showLossPitchModal(accuracySummary, sessionLoss) {
    const root = OverlayManager.getShadowRoot();
    if (!root) return;

    const existing = root.getElementById("paywall-loss-pitch-overlay");
    if (existing) existing.remove();

    const correctWarnings = accuracySummary?.correctWarnings ?? 0;
    const accuracyPct = accuracySummary?.accuracyPct ?? 0;
    const lossAbs = Math.abs(Number(sessionLoss) || 0);
    const lossFormatted = lossAbs.toFixed(2);

    this._lastLockedFeature = 'loss_session';
    this._modalOpenedAt = Date.now();

    // Build warning timeline from the active eventLog. Behavioral alerts
    // come in as category=ALERT or type matching tilt/fomo/panic/oversizing.
    const eventLog = Store.getActiveEventLog?.() || Store.state?.eventLog || [];
    const ALERT_CATEGORIES = new Set(['ALERT', 'BEHAVIORAL', 'WARNING']);
    const ALERT_TYPE_RX = /tilt|fomo|panic|oversiz|revenge|overtrad|profit.?neglect|low.?vol|high.?vol/i;
    const behavioralEvents = eventLog
      .filter(ev => ev && (ALERT_CATEGORIES.has(ev.category) || ALERT_TYPE_RX.test(ev.type || '')))
      .slice(-8); // most recent 8

    const fmtTime = (ts) => {
      try {
        const d = new Date(ts);
        return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
      } catch (_) { return '--:--'; }
    };
    const prettyType = (t = '') => String(t).replace(/[_-]+/g, ' ').toLowerCase();

    const timelineHtml = behavioralEvents.length > 0
      ? behavioralEvents.map(ev => `
          <div style="display:grid; grid-template-columns:50px 1fr 70px; gap:8px; padding:6px 8px; font-size:11px; border-bottom:1px solid rgba(255,255,255,0.04);">
            <span style="color:#64748b; font-variant-numeric:tabular-nums;">${fmtTime(ev.ts)}</span>
            <span style="color:#cbd5e1; text-transform:capitalize;">${prettyType(ev.type)}</span>
            <span style="color:#ef4444; font-weight:600; text-align:right;">Ignored</span>
          </div>
        `).join('')
      : `<div style="padding:8px; font-size:11px; color:#94a3b8; text-align:center;">
           ${correctWarnings} alert${correctWarnings === 1 ? '' : 's'} fired this session — ignored.
         </div>`;

    const instanceId = Store.state?.settings?.instanceId || null;
    const inlinePricingLoss = renderInlinePricing({
      instanceId,
      lockedFeature: 'loss_session',
      trigger: 'loss_pitch_modal',
    });

    // Analytics impression
    (async () => {
      try {
        const { EVENTS } = await import('../analytics-events.js');
        const { analytics } = await import('../analytics.js');
        analytics.track(EVENTS.PAYWALL_IMPRESSION, {
          locked_feature: 'loss_session',
          trigger: 'loss_pitch_modal',
          accuracy_pct: accuracyPct,
          correct_warnings: correctWarnings,
          session_loss_sol: lossAbs,
        });
      } catch (_) { /* non-critical */ }
    })();

    const overlay = document.createElement("div");
    overlay.id = "paywall-loss-pitch-overlay";
    overlay.className = "paywall-modal-overlay";
    overlay.setAttribute("data-testid", "paywall-loss-pitch-overlay");

    overlay.innerHTML = `
      <div class="paywall-modal" data-testid="paywall-loss-pitch-modal">
        <div class="paywall-header">
          <div class="paywall-badge">${ICONS.ZERO}<span>ZERØ ELITE</span></div>
          <button class="paywall-close" data-act="close" data-testid="paywall-loss-pitch-close">${ICONS.X}</button>
        </div>

        <div style="text-align:center; margin:8px 0 14px;">
          <div style="font-size:32px; line-height:1; margin-bottom:6px;">📉</div>
          <h2 style="color:#f8fafc; font-size:17px; font-weight:700; margin:0 0 6px; line-height:1.35;">
            You lost ${lossFormatted} SOL.<br>Elite saw it coming. You traded anyway.
          </h2>
        </div>

        <div style="background:rgba(239,68,68,0.05); border:1px solid rgba(239,68,68,0.2); border-radius:8px; overflow:hidden; margin:8px 0 10px;">
          <div style="font-size:10px; color:#94a3b8; padding:6px 8px; background:rgba(255,255,255,0.02); letter-spacing:0.05em; text-transform:uppercase; font-weight:600;">
            Warnings ignored this session
          </div>
          ${timelineHtml}
        </div>

        <div style="text-align:center; font-size:12px; color:#cbd5e1; margin:10px 0;">
          <span style="color:#f8fafc; font-weight:700;">${correctWarnings}</span> alert${correctWarnings === 1 ? '' : 's'} fired —
          <span style="color:#f8fafc; font-weight:700;">${accuracyPct}%</span> accuracy
        </div>

        <div style="background:rgba(139,92,246,0.06); border:1px solid rgba(139,92,246,0.22); border-radius:8px; padding:12px; margin:10px 0; font-size:13px; color:#e2e8f0; line-height:1.55; text-align:center;">
          Elite doesn't just warn you. It blocks FOMO entries, flags tilt in real time, and scores your discipline.
        </div>

        <div style="text-align:center; font-size:13px; color:#f8fafc; line-height:1.5; margin:12px 0 8px; font-weight:600;">
          ${lossFormatted} SOL lost this session. <span style="color:#94a3b8; font-weight:400;">Elite is $14.99/mo.</span>
        </div>

        <div data-pricing-mount="loss-pitch-modal">${inlinePricingLoss.html}</div>

        <div class="paywall-trust" style="display:flex; flex-wrap:wrap; gap:10px 16px; justify-content:center; margin-top:10px; font-size:10px; color:#64748b; line-height:1.4;">
          <span style="display:inline-flex; align-items:center; gap:4px;">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg>
            Billing by Whop
          </span>
          <span style="display:inline-flex; align-items:center; gap:4px;">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>
            7-day refund
          </span>
          <a href="https://x.com/get_zero_xyz" target="_blank" rel="noopener noreferrer" style="color:#64748b; text-decoration:none; display:inline-flex; align-items:center; gap:4px;">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>
            @get_zero_xyz
          </a>
        </div>
      </div>
    `;

    // No backdrop dismiss — explicit close X only (paywall audit pattern).
    // Prevent platform hotkeys from intercepting keys (inputs in inline pricing).
    overlay.addEventListener("keydown", (e) => e.stopPropagation());
    overlay.addEventListener("click", async (e) => {
      if (e.target.closest('[data-act="close"]')) {
        overlay.remove();
        Paywall._fireModalDismissed('loss_pitch');
        // Phase 50 B2: loss-pitch-specific micro-survey.
        try {
          const { MicroSurvey } = await import('./micro-survey.js');
          MicroSurvey.show({
            id: 'loss_pitch_no_upgrade',
            question: "What would Elite have needed to do to be worth the buy after this loss?",
            options: [
              "Block the trade entirely",
              "Give me a different signal",
              "Cheaper price",
              "Nothing — wouldn't pay anyway",
              "Other",
            ],
            allowOther: true,
            trigger: 'loss_pitch_dismiss',
            context: {
              session_loss_sol: lossAbs,
              correct_warnings: correctWarnings,
            },
          });
        } catch (_) { /* survey is optional; never block close */ }
      }
    });

    (root.getElementById("paper-shadow-container") || root).appendChild(overlay);

    const pricingMount = overlay.querySelector('[data-pricing-mount="loss-pitch-modal"]');
    if (pricingMount) inlinePricingLoss.attachHandlers(pricingMount);
  },

  isFeatureLocked(featureName) {
    if (!FeatureManager) return false;
    const flags = FeatureManager.resolveFlags(Store.state, featureName);
    return flags.gated;
  },

  /**
   * Show a one-time Shadow Mode trial offer modal when a Free user's first real on-chain
   * swap is detected. Called by ShadowTradeIngestion.maybeShowFirstSwapOffer().
   *
   * @param {object} ctx - { side, mint, symbol, solAmount, priceUsd }
   */
  showFirstSwapOffer(ctx) {
    // Plan 37-03 Task 4: route the first-swap offer to the unified RecapModal
    // (Plan 37-05) instead of the legacy upgrade-modal field.
    // Cohort key is kebab-case 'flagged-loss' (matches recap-modal.js COPY map);
    // unknown cohorts safely fall back to 'trial-exhausted' copy.

    // Preserve the one-time flag — multiple call sites rely on it (e.g.
    // ShadowTradeIngestion.maybeShowFirstSwapOffer guards on _shadowTrialOfferShown).
    if (Store.state?.settings) {
      Store.state.settings._shadowTrialOfferShown = true;
    }
    Store.save();

    // Preserve the analytics impression — funnel reporting depends on it.
    // Routed through maybeFirePaywallImpression (5ff9 fix) so collisions with
    // showUpgradeModal/showTrialExpiredModal wrappers in analytics-integration.js
    // don't double-fire within the 5s debounce window.
    import('../analytics-integration.js').then(({ maybeFirePaywallImpression }) => {
      maybeFirePaywallImpression({
        locked_feature: 'first_swap_offer',
        source: 'first_swap_offer_modal',
        symbol: ctx?.symbol || ctx?.position?.symbol,
        mint: ctx?.mint || ctx?.position?.mint,
        cohort: 'flagged-loss',
      });
    }).catch((e) => console.warn('[Paywall] first-swap analytics track failed:', e));

    // Store context for upgrade_click attribution (01-03 pattern).
    this._lastLockedFeature = 'first_swap_offer';

    // Route to RecapModal (37-05). Pass cohort kebab-case + position/trade so the
    // 'flagged-loss' COPY variant can render the symbol + Trust Score.
    import('../core/recap-modal.js').then(({ RecapModal }) => {
      RecapModal.open({
        cohort: 'flagged-loss',
        trade: ctx?.trade,
        position: ctx?.position,
      });
      console.log('[Paywall] First-swap offer routed to RecapModal (cohort=flagged-loss)');
    }).catch((e) => console.error('[Paywall] RecapModal load failed:', e?.message || e));
  },
};
