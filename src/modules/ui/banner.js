import { Store } from "../store.js";
import { OverlayManager } from "./overlay.js";
import { IDS } from "./ids.js";
import { escapeHtml } from "../../utils/sanitize.js";
import { FeatureManager } from "../featureManager.js";
import { ICONS } from "./icons.js";
import { ModeManager, MODES } from "../mode-manager.js";
import { ModesUI } from "./modes-ui.js";
import { Paywall } from "./paywall.js";
import { buildExtensionUrl } from "../upgrade-url.js";

export const Banner = {
  ensurePageOffset() {
    const body = document.body;
    if (!body) return;

    // Padre uses a full-height app layout — never add body padding there
    // The ZERØ banner is position:fixed and floats without displacing content
    const isPadre = window.location.hostname.includes("padre.gg");
    if (isPadre) return;

    const offset = 44;
    const html = document.documentElement;
    const bodyStyle = getComputedStyle(body);
    const htmlStyle = getComputedStyle(html);
    const isOverflowLocked =
      ["hidden", "clip"].includes(bodyStyle.overflowY) ||
      ["hidden", "clip"].includes(bodyStyle.overflow) ||
      ["hidden", "clip"].includes(htmlStyle.overflowY) ||
      ["hidden", "clip"].includes(htmlStyle.overflow);

    if (isOverflowLocked) return;

    const prev = body.getAttribute("data-paper-prev-padding-top");
    if (!prev) {
      body.setAttribute("data-paper-prev-padding-top", bodyStyle.paddingTop || "0px");
    }
    const currentPadding = Number.parseFloat(bodyStyle.paddingTop || "0") || 0;
    if (currentPadding < offset) {
      body.style.paddingTop = `${offset}px`;
    }
  },

  mountBanner() {
    const root = OverlayManager.getShadowRoot();
    if (!root) return;

    let bar = root.getElementById(IDS.banner);
    if (bar) return;

    bar = document.createElement("div");
    bar.id = IDS.banner;
    bar.setAttribute("data-testid", "zero-banner");
    const modeHint = ModesUI.getBannerHint();
    const trialBadgeHtml = this._getTrialBadgeHtml();
    bar.innerHTML = `
            <div class="inner" style="cursor:pointer;" title="Click to toggle ZERØ Mode" data-testid="banner-toggle">
                <div class="dot" data-testid="banner-dot"></div>
                <div class="label" data-testid="banner-label">ZERØ MODE</div>
                <div class="state" data-testid="banner-state">ENABLED</div>
                <div class="hint" style="margin-left:8px; opacity:0.5; font-size:11px;" data-testid="banner-mode-hint">${escapeHtml(modeHint)}</div>
                ${trialBadgeHtml}
            </div>
            <div style="position:absolute; right:20px; font-size:10px; color:#334155; pointer-events:none;" data-testid="banner-version">v${escapeHtml(String(Store.state?.version || "0.9.1"))}</div>
        `;

    bar.addEventListener("click", async (e) => {
      if (!Store.state) return;
      // Trial CTA click: open paywall, don't toggle enabled
      if (e.target.closest('.trial-cta')) {
        e.stopPropagation();
        Paywall.showUpgradeModal('banner_trial_cta');
        return;
      }
      Store.state.settings.enabled = !Store.state.settings.enabled;
      await Store.save();
      // When disabling, clear chart markers and purge pending alerts
      if (!Store.state.settings.enabled) {
        window.postMessage({ __paper: true, type: "PAPER_CLEAR_MARKERS" }, window.location.origin);
        const session = Store.getActiveSession();
        if (session?.activeAlerts) session.activeAlerts = [];
      }
      // Trigger full update through HUD
      if (window.ZeroHUD && window.ZeroHUD.updateAll) {
        window.ZeroHUD.updateAll();
      }
    });

    const _ctr = root.getElementById("paper-shadow-container") || root;
    _ctr.insertBefore(bar, _ctr.firstChild);
    this.ensurePageOffset();
  },

  updateBanner() {
    const root = OverlayManager.getShadowRoot();
    const bar = root?.getElementById(IDS.banner);
    if (!bar || !Store.state) return;

    const enabled = Store.state.settings.enabled;
    const stateEl = bar.querySelector(".state");
    if (stateEl) stateEl.textContent = enabled ? "ENABLED" : "DISABLED";
    bar.classList.toggle("disabled", !enabled);

    // Update mode hint dynamically
    const hintEl = bar.querySelector(".hint");
    if (hintEl) hintEl.textContent = ModesUI.getBannerHint();

    // Update trial badge
    this._updateTrialBadge(bar);

    this.updateAlerts();
  },

  /**
   * Generate HUD entitlement badge HTML based on the unified
   * Store.getCurrentEntitlement() discriminator (Phase 42 Plan 42-03).
   *
   * Dispatch on ent.type:
   *   - 'paid'    → no badge (paid Elite gets the unadorned experience)
   *   - 'trial'   → "ELITE TRIAL — Nd left" or expired-upgrade badge
   *   - 'preview' → "ELITE PREVIEW — N trades left" (v3.3.2 behavior preserved)
   *   - 'none'    → "ELITE LOCKED — Upgrade" if preview was completed; otherwise nothing
   *
   * Per RESEARCH R-1 + plan 42-03 R-1b: trial-active strictly outranks preview
   * inside getCurrentEntitlement(), so fresh installs see the trial badge and
   * the v3.3.2 preview badge is silently superseded. This is intentional —
   * trial is a stronger entitlement than preview. Existing preview-only users
   * who never auto-redeemed (already shipped before Phase 42) still see the
   * preview badge until their trial activates or runs out.
   *
   * @returns {string}
   */
  _getTrialBadgeHtml() {
    const ent = Store.getCurrentEntitlement();

    if (ent.type === 'paid') return '';

    if (ent.type === 'trial' && !ent.expired) {
      const remaining = ent.daysRemaining;
      const isUrgent = remaining <= 2;
      const badgeStyle = isUrgent
        ? "background:rgba(245,158,11,0.15); border:1px solid rgba(245,158,11,0.3); color:#fbbf24;"
        : "background:rgba(139,92,246,0.15); border:1px solid rgba(139,92,246,0.3); color:#a78bfa;";

      return `
        <div class="trial-badge" data-badge="trial-active" style="margin-left:12px; display:inline-flex; align-items:center; padding:3px 10px; border-radius:12px; font-size:10px; font-weight:600; letter-spacing:0.5px; ${badgeStyle}">
          ELITE TRIAL — ${remaining}d left
        </div>
      `;
    }

    if (ent.type === 'preview') {
      const remaining = ent.tradesRemaining;
      const isUrgent = remaining <= 1;
      const badgeStyle = isUrgent
        ? "background:rgba(245,158,11,0.15); border:1px solid rgba(245,158,11,0.3); color:#fbbf24;"
        : "background:rgba(139,92,246,0.15); border:1px solid rgba(139,92,246,0.3); color:#a78bfa;";

      return `
        <div class="trial-badge" data-badge="elite-preview" style="margin-left:12px; display:inline-flex; align-items:center; padding:3px 10px; border-radius:12px; font-size:10px; font-weight:600; letter-spacing:0.5px; ${badgeStyle}">
          ELITE PREVIEW — ${remaining} trade${remaining !== 1 ? 's' : ''} left
        </div>
      `;
    }

    if (ent.type === 'trial' && ent.expired) {
      return `
        <div class="trial-badge" data-act="show-upgrade" data-badge="trial-expired" style="margin-left:12px; display:inline-flex; align-items:center; padding:3px 10px; border-radius:12px; font-size:10px; font-weight:600; letter-spacing:0.5px; background:rgba(244,114,114,0.15); border:1px solid rgba(244,114,114,0.3); color:#f87171; cursor:pointer;">
          TRIAL EXPIRED — <span style="color:#fca5a5; margin-left:4px;">Upgrade</span>
        </div>
      `;
    }

    // ent.type === 'none' — preserve v3.3.2 "ELITE LOCKED — Upgrade" badge for
    // users whose preview window completed but who never paid. Read preview
    // status directly since getCurrentEntitlement() collapses both never-preview
    // and post-preview into 'none'.
    const preview = Store.getElitePreviewStatus();
    if (preview.completed) {
      return `
        <div class="trial-badge" data-act="show-upgrade" data-badge="elite-locked" style="margin-left:12px; display:inline-flex; align-items:center; padding:3px 10px; border-radius:12px; font-size:10px; font-weight:600; letter-spacing:0.5px; background:rgba(100,116,139,0.15); border:1px solid rgba(100,116,139,0.3); color:#94a3b8; cursor:pointer;">
          ELITE LOCKED — <span style="color:#a78bfa; margin-left:4px;">Upgrade</span>
        </div>
      `;
    }

    return '';
  },

  /**
   * Update trial badge in existing banner.
   * @param {Element} bar
   */
  _updateTrialBadge(bar) {
    const inner = bar.querySelector(".inner");
    if (!inner) return;

    // Remove existing badge OR CTA (both possible from _getTrialBadgeHtml)
    inner.querySelectorAll(".trial-badge, .trial-cta").forEach(el => el.remove());

    // Add new badge/CTA if needed
    const badgeHtml = this._getTrialBadgeHtml();
    if (badgeHtml) {
      inner.insertAdjacentHTML("beforeend", badgeHtml);

      // Click handler for "ELITE LOCKED — Upgrade" badge
      const upgradeBtn = inner.querySelector('[data-act="show-upgrade"]');
      if (upgradeBtn) {
        upgradeBtn.addEventListener("click", () => {
          window.open(buildExtensionUrl("/pricing"), "_blank");
        });
      }
    }
  },

  updateAlerts() {
    const root = OverlayManager.getShadowRoot();
    if (!root || !Store.state) return;

    const flags = FeatureManager.resolveFlags(Store.state, "TILT_DETECTION");
    if (!flags.visible || !Store.state.settings.behavioralAlerts || !Store.state.settings.enabled) {
      const existing = root.getElementById("elite-alert-container");
      if (existing) existing.remove();
      return;
    }

    let container = root.getElementById("elite-alert-container");
    if (!container) {
      container = document.createElement("div");
      container.id = "elite-alert-container";
      container.className = "elite-alert-overlay";
      (root.getElementById("paper-shadow-container") || root).appendChild(container);
    }

    // TTL Cleanup: Prune alerts older than threshold (server-configurable)
    const now = Date.now();
    const TTL_MS = Store.state?.settings?.remoteConfig?.behavioral?.alertTtlMs ?? 20000;
    const session = Store.getActiveSession();  // Mode-aware (paper or shadow)
    const rawAlerts = session.activeAlerts || [];
    const activeAlerts = rawAlerts.filter((a) => now - a.ts < TTL_MS);
    if (activeAlerts.length !== rawAlerts.length) {
      session.activeAlerts = activeAlerts;
    }

    // Alert rendering unified via CoachingBanner (BEHV-01)
    // DOM rendering removed — CoachingBanner.showAlert() handles display
    return;
  },
};
