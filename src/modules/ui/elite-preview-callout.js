/**
 * Elite Preview Callout — First-open anchored card.
 *
 * Shows once on first DEX visit with preview active. Anchored below the
 * "ELITE PREVIEW — X trades left" badge with an upward caret. Teaches
 * the user what the badge means, then gets out of the way.
 */

import { Store } from "../store.js";
import { OverlayManager } from "./overlay.js";

export const ElitePreviewCallout = {
  _active: false,

  /**
   * Check conditions and schedule callout display.
   * Called from HUD.init() after renderAll().
   */
  maybeShow() {
    if (this._active) return;
    // Paid Elite never sees preview chrome. Preview users (isElite()===true)
    // MUST see this callout — that's the whole point. (v3.3.2 regression fix)
    if (Store.isPaidElite()) return;

    const ep = Store.state?.settings?.elitePreview;
    if (!ep?.active || ep.calloutShown) return;

    // Delay 1.5s to let user orient to the page
    setTimeout(() => this._render(), 1500);
  },

  _render() {
    const root = OverlayManager.getShadowRoot();
    if (!root) return;

    // Find the badge to anchor to
    const badge = root.querySelector('[data-badge="elite-preview"]');
    if (!badge) return;

    // Double-check conditions (may have changed during delay). Use
    // isPaidElite so preview users keep seeing the callout. (v3.3.2)
    if (Store.isPaidElite()) return;
    const ep = Store.state?.settings?.elitePreview;
    if (!ep?.active || ep.calloutShown) return;

    this._active = true;

    const card = document.createElement("div");
    card.className = "elite-preview-callout";
    card.style.cssText = `
      position: fixed;
      z-index: 2147483646;
      pointer-events: auto;
      width: 320px;
      background: #1e293b;
      border: 1px solid #8b5cf6;
      border-radius: 10px;
      padding: 16px 20px;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      opacity: 0;
      transform: translateY(8px);
      transition: opacity 250ms ease-out, transform 250ms ease-out;
    `;

    const tradeLimit = Store.getElitePreviewStatus().tradesLimit;

    card.innerHTML = `
      <div style="
        position: absolute; top: -7px; left: 24px;
        width: 12px; height: 12px;
        background: #1e293b;
        border-left: 1px solid #8b5cf6;
        border-top: 1px solid #8b5cf6;
        transform: rotate(45deg);
      "></div>
      <div style="font-size: 14px; font-weight: 600; color: #f8fafc; margin-bottom: 10px;">
        &#9889; You're in Elite Preview
      </div>
      <div style="font-size: 12.5px; line-height: 1.5; color: #94a3b8; margin-bottom: 10px;">
        Your next ${tradeLimit} trades unlock the full
        <span style="color: #c4b5fd;">Elite Dashboard</span> &mdash;
        your trading command center with
        <span style="color: #c4b5fd;">discipline scoring</span>,
        <span style="color: #c4b5fd;">behavioral coaching</span>,
        <span style="color: #c4b5fd;">tilt detection</span>, and
        <span style="color: #c4b5fd;">session replay</span>.
      </div>
      <div style="font-size: 12.5px; line-height: 1.5; color: #94a3b8; margin-bottom: 14px;">
        After your first trade, tap <span style="color: #14b8a6; font-weight: 600;">Stats</span> in the panel to explore it.
        The badge above tracks your remaining preview trades. After your ${ep.tradesLimit || 10}th trade, you'll see your full stats &mdash; and get a chance to extend your preview.
      </div>
      <div style="display: flex; justify-content: flex-end;">
        <button class="callout-dismiss" style="
          background: transparent;
          border: 1px solid #475569;
          border-radius: 6px;
          color: #f8fafc;
          font-size: 12px;
          padding: 4px 14px;
          cursor: pointer;
          transition: background 200ms;
        ">Got it</button>
      </div>
    `;

    // Prevent platform hotkeys
    card.addEventListener("keydown", (e) => e.stopPropagation());

    // Position below badge (fixed positioning = viewport coordinates)
    const badgeRect = badge.getBoundingClientRect();
    let left = badgeRect.left;
    const top = badgeRect.bottom + 8;

    // Keep card within viewport
    if (left + 320 > window.innerWidth - 12) {
      left = window.innerWidth - 320 - 12;
    }
    if (left < 12) left = 12;

    card.style.left = `${left}px`;
    card.style.top = `${top}px`;

    // Dismiss handler
    card.querySelector(".callout-dismiss").addEventListener("click", () => {
      this._dismiss(card);
    });

    // Hover effect on button
    const btn = card.querySelector(".callout-dismiss");
    btn.addEventListener("mouseenter", () => { btn.style.background = "#334155"; });
    btn.addEventListener("mouseleave", () => { btn.style.background = "transparent"; });

    const container = root.getElementById("paper-shadow-container") || root;
    container.appendChild(card);

    // Fade in
    requestAnimationFrame(() => {
      card.style.opacity = "1";
      card.style.transform = "translateY(0)";
    });
  },

  /**
   * Auto-dismiss when user executes a trade.
   * Called from order-execution.js.
   */
  autoDismiss() {
    const root = OverlayManager.getShadowRoot();
    if (!root) return;
    const card = root.querySelector(".elite-preview-callout");
    if (card) this._dismiss(card);
  },

  _dismiss(card) {
    this._active = false;
    card.style.opacity = "0";
    card.style.transform = "translateY(8px)";
    card.addEventListener("transitionend", () => card.remove(), { once: true });

    // Mark as shown so it never appears again
    const ep = Store.state?.settings?.elitePreview;
    if (ep) {
      ep.calloutShown = true;
      Store.save();
    }
  },
};
