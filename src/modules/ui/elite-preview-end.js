/**
 * Elite Preview End Modal
 *
 * Shown after the user completes their preview trade budget (10 trades, v3.4.4
 * single-budget model; spent across paper and shadow BUYs in any mix).
 * Detects whether the user's preview was paper-only, shadow-only, or mixed
 * and adapts heading/description/stat block accordingly. Aggregates PnL and
 * trade counts across both mode histories within the preview window.
 * Explains what they experienced, shows their stats, and offers upgrade path.
 * Also captures email if they haven't provided one yet.
 */

import { Store } from "../store.js";
import { OverlayManager } from "./overlay.js";
import { License } from "../license.js";
import { Dashboard } from "./dashboard.js";
import { renderInlinePricing } from "./inline-pricing.js";

export const ElitePreviewEnd = {
  show() {
    const root = OverlayManager.getShadowRoot();
    if (!root) return;

    // Remove existing if any
    const existing = root.getElementById("elite-preview-end-overlay");
    if (existing) existing.remove();

    // Gather cumulative stats across entire preview period.
    // v3.4.4 single-budget model: preview trades can be paper, shadow, or
    // mixed — aggregate across BOTH mode histories within the preview window
    // so the modal reflects what the user actually did.
    const ep = Store.state?.settings?.elitePreview || {};
    const previewTradeCount = ep.tradesUsed || 0;
    const previewStart = ep.activatedAt || 0;

    const paperSession = Store.state?.session || {};
    const shadowSession = Store.state?.shadowSession || {};
    const paperHistory = Store.state?.sessionHistory || [];
    const shadowHistory = Store.state?.shadowSessionHistory || [];

    // Per-mode trade and PnL aggregation since preview start
    let paperPnl = (paperSession.startTime && paperSession.startTime >= previewStart) ? (paperSession.realized ?? 0) : 0;
    let paperCount = (paperSession.startTime && paperSession.startTime >= previewStart) ? (paperSession.tradeCount ?? 0) : 0;
    for (const past of paperHistory) {
      if (past.startTime && past.startTime >= previewStart) {
        paperPnl += past.realized ?? 0;
        paperCount += past.tradeCount ?? 0;
      }
    }
    let shadowPnl = (shadowSession.startTime && shadowSession.startTime >= previewStart) ? (shadowSession.realized ?? 0) : 0;
    let shadowCount = (shadowSession.startTime && shadowSession.startTime >= previewStart) ? (shadowSession.tradeCount ?? 0) : 0;
    for (const past of shadowHistory) {
      if (past.startTime && past.startTime >= previewStart) {
        shadowPnl += past.realized ?? 0;
        shadowCount += past.tradeCount ?? 0;
      }
    }
    const totalPnl = paperPnl + shadowPnl;

    // Mode mix classification (drives heading + description copy)
    let mixMode; // 'paper-only' | 'shadow-only' | 'mixed'
    if (shadowCount === 0) mixMode = 'paper-only';
    else if (paperCount === 0) mixMode = 'shadow-only';
    else mixMode = 'mixed';

    // Discipline comes from whichever session has more activity within preview
    const discipline = (shadowCount > paperCount ? shadowSession.disciplineScore : paperSession.disciplineScore) ?? null;
    const hasEmail = !!Store.state?.settings?.email;

    // Behavior: pick the mode the user spent more budget in (matches the
    // discipline-source above so the modal's narrative stays consistent).
    const behavior = (shadowCount > paperCount ? Store.state?.shadowBehavior : Store.state?.behavior) || {};
    const dominantSession = shadowCount > paperCount ? shadowSession : paperSession;
    const penalties = dominantSession.disciplinePenalties || [];
    const fomoCount = behavior.fomoTrades || 0;
    const panicCount = behavior.panicSells || 0;
    const totalPenaltyPts = 100 - (dominantSession.disciplineScore ?? 100);
    const allReasons = penalties.flatMap(p => p.reasons || []);
    const behaviorMsg = (() => {
      if (fomoCount > 0 || panicCount > 0) {
        const n = fomoCount + panicCount;
        return `ZERØ flagged ${n} emotional trade${n === 1 ? '' : 's'} — FOMO entries and panic exits that cost real traders 2-3x their intended loss.`;
      }
      if (totalPenaltyPts > 15) {
        return `Your discipline dropped ${totalPenaltyPts} points this session — the same patterns follow you into real money.`;
      }
      if (behavior.profile && behavior.profile !== 'Disciplined') {
        return `ZERØ profiled you as ${behavior.profile}. Elite tracks whether that changes over time.`;
      }
      return `You traded cleanly — no behavioral flags. Elite tracks whether that holds under pressure, across sessions.`;
    })();

    const pnlColor = totalPnl >= 0 ? "#10b981" : "#ef4444";
    const pnlSign = totalPnl >= 0 ? "+" : "";

    const overlay = document.createElement("div");
    overlay.id = "elite-preview-end-overlay";
    overlay.style.cssText = `
      position: fixed; inset: 0; z-index: 2147483646;
      background: rgba(0,0,0,0.75); backdrop-filter: blur(4px);
      display: flex; align-items: center; justify-content: center;
      pointer-events: auto;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    `;

    const instanceId = Store.state?.settings?.instanceId || null;
    const inlinePricing = renderInlinePricing({
      instanceId,
      lockedFeature: 'elite_preview_end',
      trigger: 'elite_preview_end_modal',
    });

    overlay.innerHTML = `
      <div style="
        background: linear-gradient(145deg, #1e1b2e 0%, #0f172a 100%);
        border: 1px solid rgba(139,92,246,0.3);
        border-radius: 16px; padding: 32px; max-width: 420px; width: 90%;
        box-shadow: 0 0 60px rgba(139,92,246,0.15);
        position: relative;
      ">
        <button data-act="dismiss" style="
          position: absolute; top: 12px; right: 12px;
          background: none; border: none; color: #64748b;
          font-size: 20px; cursor: pointer; padding: 4px 8px;
          line-height: 1;
        ">&times;</button>

        <div style="text-align: center; margin-bottom: 20px;">
          <div style="font-size: 40px; margin-bottom: 8px;">&#127942;</div>
          <h2 style="color: #f8fafc; font-size: 20px; font-weight: 700; margin: 0 0 6px;">
            ${hasEmail ? 'Your Bonus Trades Are Up' : 'Your Elite Preview is Complete'}
          </h2>
          <p style="color: #94a3b8; font-size: 13px; line-height: 1.5; margin: 0;">
            ${hasEmail ? `You've used all ${previewTradeCount} preview trades. Ready to keep going?`
              : mixMode === 'shadow-only'
                ? `You observed ${shadowCount} real trade${shadowCount === 1 ? '' : 's'} with Elite analytics.<br>Here's what your Dashboard tracked:`
                : mixMode === 'mixed'
                  ? `${paperCount} paper trade${paperCount === 1 ? '' : 's'} and ${shadowCount} real trade${shadowCount === 1 ? '' : 's'} — all with Elite analytics.<br>Here's what your Dashboard tracked:`
                  : `You just traded with Elite-level analytics.<br>Here's what your Dashboard tracked:`}
          </p>
        </div>

        ${(previewTradeCount > 0 || discipline !== null) ? `
        <div style="
          display: flex; justify-content: center; gap: 16px;
          margin-bottom: 20px; padding: 12px;
          background: rgba(255,255,255,0.03); border-radius: 10px;
          border: 1px solid rgba(255,255,255,0.06);
        ">
          <div style="text-align: center;">
            <div style="color: #94a3b8; font-size: 10px; text-transform: uppercase; letter-spacing: 0.05em;">Trades</div>
            <div style="color: #f8fafc; font-size: 18px; font-weight: 700;">${previewTradeCount}</div>
          </div>
          <div style="text-align: center;">
            <div style="color: #94a3b8; font-size: 10px; text-transform: uppercase; letter-spacing: 0.05em;">P&L</div>
            <div style="color: ${pnlColor}; font-size: 18px; font-weight: 700;">${pnlSign}${totalPnl.toFixed(4)} SOL</div>
          </div>
          ${discipline !== null ? `
          <div style="text-align: center;">
            <div style="color: #94a3b8; font-size: 10px; text-transform: uppercase; letter-spacing: 0.05em;">Discipline</div>
            <div style="color: #8b5cf6; font-size: 18px; font-weight: 700;">${Math.round(discipline)}/100</div>
          </div>` : ''}
        </div>` : ''}

        <div style="background: rgba(139,92,246,0.08); border: 1px solid rgba(139,92,246,0.2); border-radius: 8px; padding: 12px; margin: 12px 0; font-size: 12px; color: #94a3b8; line-height: 1.5;">
          These patterns don't disappear when you switch to real money.<br>${behaviorMsg}
        </div>

        <div style="display: flex; flex-direction: column; gap: 8px; margin-bottom: 20px;">
          <div style="display: flex; align-items: center; gap: 10px; padding: 6px 0;">
            <span style="color: #8b5cf6; font-size: 14px;">&#10003;</span>
            <span style="color: #cbd5e1; font-size: 13px;">Dashboard Command Center (all your metrics in one place)</span>
          </div>
          <div style="display: flex; align-items: center; gap: 10px; padding: 6px 0;">
            <span style="color: #6366f1; font-size: 14px;">&#10003;</span>
            <span style="color: #cbd5e1; font-size: 13px;">Discipline Scoring & Tilt Detection (0-100 accountability)</span>
          </div>
          <div style="display: flex; align-items: center; gap: 10px; padding: 6px 0;">
            <span style="color: #f59e0b; font-size: 14px;">&#10003;</span>
            <span style="color: #cbd5e1; font-size: 13px;">Session Replay & Trade Timeline (review every entry/exit)</span>
          </div>
          <div style="display: flex; align-items: center; gap: 10px; padding: 6px 0;">
            <span style="color: #10b981; font-size: 14px;">&#10003;</span>
            <span style="color: #cbd5e1; font-size: 13px;">Risk Management Console (drawdown, daily limits, hazards)</span>
          </div>
          <div style="display: flex; align-items: center; gap: 10px; padding: 6px 0;">
            <span style="color: #14b8a6; font-size: 14px;">&#10003;</span>
            <span style="color: #cbd5e1; font-size: 13px;">Market Context & Trust Scoring (token risk, LP analysis)</span>
          </div>
        </div>

        <div data-pricing-mount="elite-preview-end">${inlinePricing.html}</div>

        <div style="display: flex; flex-direction: column; gap: 10px;">
          <button data-act="open-dashboard" style="
            background: rgba(20,184,166,0.12);
            border: 1px solid rgba(20,184,166,0.3);
            color: #14b8a6; padding: 10px 20px; border-radius: 8px;
            font-weight: 600; font-size: 13px; cursor: pointer;
            transition: background 0.2s;
          ">View Your Command Center</button>

          <button data-act="show-key-input" style="
            display: none; background: none; border: none; color: #8b5cf6;
            font-size: 12px; cursor: pointer; padding: 6px;
          ">I have a license key</button>

          <button data-act="dismiss" style="
            background: none; border: none; color: #64748b;
            font-size: 12px; cursor: pointer; padding: 6px;
          ">Continue Free</button>
        </div>

        <div class="preview-key-section" style="display: block; margin-top: 12px;">
          <div style="display: flex; gap: 8px;">
            <input type="text" class="preview-license-input" placeholder="Enter license key (mem_xxx...)" maxlength="64"
              style="flex: 1; background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.1);
                border-radius: 6px; padding: 10px 12px; color: #f8fafc; font-size: 13px; outline: none;">
            <button data-act="activate" style="
              background: rgba(139,92,246,0.15); border: 1px solid rgba(139,92,246,0.3);
              color: #a78bfa; padding: 10px 16px; border-radius: 6px;
              font-weight: 600; font-size: 13px; cursor: pointer; white-space: nowrap;
            ">Activate</button>
          </div>
          <div class="preview-key-status" style="margin-top: 8px; font-size: 12px; min-height: 18px;"></div>
        </div>

        ${!hasEmail ? `
        <div style="margin-top: 16px; padding-top: 16px; border-top: 1px solid rgba(255,255,255,0.06);">
          <p style="color: #f8fafc; font-size: 12px; font-weight: 600; margin: 0 0 4px; text-align: center;">
            Get 5 more trades free
          </p>
          <p style="color: #94a3b8; font-size: 11px; margin: 0 0 8px; text-align: center;">
            Submit your email and we'll re-activate your preview instantly &mdash; 5 more trades, no card required.
          </p>
          <div style="display: flex; gap: 8px;">
            <input type="email" class="preview-email-input" placeholder="you@email.com"
              style="flex: 1; background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.1);
                border-radius: 6px; padding: 8px 12px; color: #f8fafc; font-size: 12px; outline: none;">
            <button data-act="subscribe" style="
              background: rgba(139,92,246,0.15); border: 1px solid rgba(139,92,246,0.3);
              color: #a78bfa; padding: 8px 12px; border-radius: 6px;
              font-weight: 600; font-size: 12px; cursor: pointer;
            ">Unlock 5 More Trades</button>
          </div>
          <div class="preview-email-status" style="margin-top: 4px; font-size: 11px; min-height: 16px;"></div>
        </div>` : ''}
      </div>
    `;

    // Prevent platform hotkeys from intercepting
    overlay.addEventListener("keydown", (e) => e.stopPropagation());

    // Event handlers
    overlay.addEventListener("click", async (e) => {
      const act = e.target.closest("[data-act]")?.dataset?.act;
      if (!act && e.target === overlay) { overlay.remove(); return; }

      if (act === "dismiss") {
        overlay.remove();
        try {
          const { EVENTS } = await import('../analytics-events.js');
          const { analytics } = await import('../analytics.js');
          analytics.track(EVENTS.ELITE_PREVIEW_MODAL_CTA, { cta: 'dismiss' });
        } catch (_) {}
      }

      if (act === "open-dashboard") {
        overlay.remove();
        Dashboard.open();
        try {
          const { EVENTS } = await import('../analytics-events.js');
          const { analytics } = await import('../analytics.js');
          analytics.track(EVENTS.ELITE_PREVIEW_MODAL_CTA, { cta: 'open-dashboard' });
        } catch (_) {}
      }

      if (act === "show-key-input") {
        const keySection = overlay.querySelector(".preview-key-section");
        if (keySection) {
          keySection.style.display = keySection.style.display === "none" ? "block" : "none";
          const input = keySection.querySelector(".preview-license-input");
          if (input) input.focus();
        }
      }

      if (act === "activate") {
        const input = overlay.querySelector(".preview-license-input");
        const statusEl = overlay.querySelector(".preview-key-status");
        const key = input?.value?.trim();
        if (!key) {
          if (statusEl) { statusEl.textContent = "Please enter a license key"; statusEl.style.color = "#f59e0b"; }
          return;
        }

        const btn = e.target.closest("[data-act='activate']");
        const origText = btn.textContent;
        btn.textContent = "Verifying...";
        btn.disabled = true;
        if (statusEl) { statusEl.textContent = "Verifying your license..."; statusEl.style.color = "#94a3b8"; }

        const result = await License.activate(key);
        btn.textContent = origText;
        btn.disabled = false;

        if (result.ok) {
          if (statusEl) { statusEl.textContent = "Elite activated!"; statusEl.style.color = "#10b981"; }
          try {
            const { EVENTS } = await import('../analytics-events.js');
            const { analytics } = await import('../analytics.js');
            analytics.track(EVENTS.ELITE_PREVIEW_MODAL_CTA, { cta: 'license-key' });
          } catch (_) {}
          setTimeout(() => overlay.remove(), 1500);
        } else {
          const errorMsg = result.error === "invalid_key" ? "Invalid license key"
            : result.error === "invalid_product" ? "Key not for this product"
            : result.error === "membership_inactive" ? "Membership is not active"
            : "Verification failed — try again";
          if (statusEl) { statusEl.textContent = errorMsg; statusEl.style.color = "#ef4444"; }
        }
      }

      if (act === "subscribe") {
        const input = overlay.querySelector(".preview-email-input");
        const statusEl = overlay.querySelector(".preview-email-status");
        const email = input?.value?.trim();
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          if (statusEl) { statusEl.textContent = "Enter a valid email"; statusEl.style.color = "#f59e0b"; }
          return;
        }

        const btn = e.target.closest("[data-act='subscribe']");
        btn.textContent = "...";
        btn.disabled = true;

        try {
          const result = await new Promise((resolve) => {
            chrome.runtime.sendMessage({ type: "SUBMIT_EMAIL", email, source: "elite-preview-end" }, resolve);
          });
          if (Store.state?.settings) Store.state.settings.email = email;

          // Track CTA click regardless of outcome
          try {
            const { EVENTS } = await import('../analytics-events.js');
            const { analytics } = await import('../analytics.js');
            analytics.track(EVENTS.ELITE_PREVIEW_MODAL_CTA, { cta: 'email-submit' });
          } catch (_) {}

          if (result?.bonusTrades > 0) {
            // Bonus granted — re-sync in-memory state from chrome.storage.local
            await Store.load();
            // Track bonus grant
            try {
              const { EVENTS } = await import('../analytics-events.js');
              const { analytics } = await import('../analytics.js');
              analytics.track(EVENTS.ELITE_PREVIEW_BONUS_GRANTED, { bonus_trades: result.bonusTrades });
            } catch (_) {}
            // Brief confirmation so user sees "it worked"
            if (statusEl) { statusEl.textContent = '5 bonus trades unlocked \u2014 resuming...'; statusEl.style.color = '#10b981'; }
            await new Promise(r => setTimeout(r, 1500));
            // Force HUD to repaint from freshly loaded elite state
            window.ZeroHUD?.renderAll?.();
            overlay.remove();
          } else {
            await Store.save();
            if (statusEl) { statusEl.textContent = "Subscribed!"; statusEl.style.color = "#10b981"; }
            input.disabled = true;
            btn.textContent = "Done";
          }
        } catch {
          btn.textContent = "Send";
          btn.disabled = false;
          if (statusEl) { statusEl.textContent = "Failed — try again"; statusEl.style.color = "#ef4444"; }
        }
      }
    });

    (root.getElementById("paper-shadow-container") || root).appendChild(overlay);

    // Wire inline-pricing handlers after the overlay is in the DOM.
    const pricingMount = overlay.querySelector('[data-pricing-mount="elite-preview-end"]');
    if (pricingMount) {
      inlinePricing.attachHandlers(pricingMount);
      // Mirror the legacy ELITE_PREVIEW_MODAL_CTA event so the existing
      // preview-funnel dashboards keep counting purchase clicks from this modal.
      pricingMount.addEventListener("click", async (e) => {
        const btn = e.target.closest("[data-act='pay-card'], [data-act='pay-crypto']");
        if (!btn) return;
        try {
          const { EVENTS } = await import('../analytics-events.js');
          const { analytics } = await import('../analytics.js');
          analytics.track(EVENTS.ELITE_PREVIEW_MODAL_CTA, { cta: 'purchase' });
        } catch (_) {}
      });
    }
  },
};
