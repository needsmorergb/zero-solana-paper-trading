/**
 * Email Gate - Full-screen modal that blocks extension until email is provided.
 * Required to use ZERØ. No dismiss, no skip.
 */

import { Store } from "../store.js";
import { OverlayManager } from "./overlay.js";

function escapeHtml(s) {
  return String(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

export const EmailNudge = {
  _modal: null,

  checkAndShow() {
    if (Store.state?.settings?.email) return;
    this.show();
  },

  show() {
    const root = OverlayManager.getShadowRoot();
    if (!root) return;

    if (this._modal) {
      this._modal.remove();
      this._modal = null;
    }

    const platform = OverlayManager.platformName || "your DEX";

    const overlay = document.createElement("div");
    overlay.className = "email-gate-overlay";
    overlay.innerHTML = `
      <div class="email-gate-modal">
        <div class="email-gate-logo">ZERØ</div>
        <h2 class="email-gate-title">Unlock ZERØ</h2>
        <p class="email-gate-subtitle">Test any Solana token. Zero risk, full data.</p>
        <div class="email-gate-bullets">
          <div class="email-gate-bullet">✦ Simulated buys &amp; sells on live charts</div>
          <div class="email-gate-bullet">✦ Track your P&amp;L without risking SOL</div>
          <div class="email-gate-bullet">✦ Works right here on ${platform}</div>
        </div>
        <div class="email-gate-form">
          <input type="email" class="email-gate-input" placeholder="you@email.com" autocomplete="email" />
          <button class="email-gate-btn" data-act="submit" disabled>Get Access</button>
        </div>
        <div class="email-gate-status"></div>
        <p class="email-gate-privacy">One email per week max. Unsubscribe anytime.</p>
      </div>
    `;

    (root.getElementById("paper-shadow-container") || root).appendChild(overlay);
    this._modal = overlay;

    const input = overlay.querySelector(".email-gate-input");
    const btn = overlay.querySelector('[data-act="submit"]');

    // Focus input
    setTimeout(() => input?.focus(), 100);

    // Enable button when email looks valid
    input?.addEventListener("input", () => {
      const valid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.value.trim());
      btn.disabled = !valid;
    });

    // Submit
    btn?.addEventListener("click", () => this._handleSubmit(overlay));
    input?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !btn.disabled) this._handleSubmit(overlay);
    });
  },

  async _handleSubmit(overlay) {
    const input = overlay.querySelector(".email-gate-input");
    const btn = overlay.querySelector('[data-act="submit"]');
    const status = overlay.querySelector(".email-gate-status");
    const email = (input?.value || "").trim();

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      if (status) {
        status.textContent = "Please enter a valid email address";
        status.style.color = "#f59e0b";
      }
      input?.focus();
      return;
    }

    btn.textContent = "Submitting...";
    btn.disabled = true;
    input.disabled = true;

    try {
      const response = await new Promise((resolve) => {
        chrome.runtime.sendMessage(
          { type: "SUBMIT_EMAIL", email, source: "gate" },
          resolve
        );
      });

      if (response?.ok) {
        Store.state.settings.email = email;
        Store.save();

        // Replace form with success state
        const modal = overlay.querySelector(".email-gate-modal");
        if (modal) {
          const bullets = modal.querySelector(".email-gate-bullets");
          if (bullets) bullets.remove();
          const form = modal.querySelector(".email-gate-form");
          if (form) form.remove();
          const privacy = modal.querySelector(".email-gate-privacy");
          if (privacy) privacy.remove();

          const subtitle = modal.querySelector(".email-gate-subtitle");
          if (subtitle) subtitle.remove();

          const title = modal.querySelector(".email-gate-title");
          if (title) title.textContent = "You're in.";

          if (response.promoCode) {
            if (status) {
              status.innerHTML = `
                <div style="margin-top:12px;font-size:13px;color:#94a3b8;">Your promo code for free Elite days:</div>
                <div class="email-gate-promo">${escapeHtml(response.promoCode)}</div>
                <div style="font-size:12px;color:#64748b;margin-top:8px;">Check your inbox for details.</div>
              `;
              status.style.color = "";
            }
            setTimeout(() => this._close(overlay), 5000);
          } else {
            if (status) {
              status.textContent = "";
            }
            setTimeout(() => this._close(overlay), 1500);
          }
        }
      } else {
        btn.textContent = "Get Access";
        btn.disabled = false;
        input.disabled = false;
        if (status) {
          if (response?.alreadySubscribed) {
            Store.state.settings.email = email;
            Store.save();
            status.textContent = "Welcome back!";
            status.style.color = "#14b8a6";
            setTimeout(() => this._close(overlay), 2000);
          } else {
            status.textContent = "Something went wrong — try again";
            status.style.color = "#ef4444";
          }
        }
      }
    } catch (_) {
      btn.textContent = "Get Access";
      btn.disabled = false;
      input.disabled = false;
      if (status) {
        status.textContent = "Network error — try again";
        status.style.color = "#ef4444";
      }
    }
  },

  _close(overlay) {
    if (!overlay || !overlay.parentNode) return;
    overlay.classList.add("fade-out");
    setTimeout(() => {
      overlay.remove();
      if (this._modal === overlay) this._modal = null;
      // Resume HUD init now that email is captured
      if (window.ZeroHUD?.init) {
        window.ZeroHUD.init();
      }
    }, 300);
  },
};

export const EMAIL_NUDGE_CSS = `
.email-gate-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.85);
  backdrop-filter: blur(8px);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 2147483647;
  pointer-events: auto;
  animation: emailGateFadeIn 0.3s ease-out;
  font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
}
.email-gate-overlay * { box-sizing: border-box; }
.email-gate-overlay.fade-out { animation: emailGateFadeOut 0.3s ease-out forwards; }

.email-gate-modal {
  background: linear-gradient(160deg, #1a1a2e 0%, #0f172a 100%);
  border: 1px solid rgba(139, 92, 246, 0.3);
  border-radius: 20px;
  padding: 40px 36px;
  max-width: 440px;
  width: 90%;
  text-align: center;
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.6), 0 0 40px rgba(139, 92, 246, 0.1);
}

.email-gate-logo {
  font-size: 32px;
  font-weight: 800;
  letter-spacing: 4px;
  background: linear-gradient(135deg, #8b5cf6, #14b8a6);
  -webkit-background-clip: text;
  -webkit-text-fill-color: transparent;
  background-clip: text;
  margin-bottom: 20px;
}

.email-gate-title {
  font-size: 22px;
  font-weight: 700;
  color: #f8fafc;
  margin: 0 0 8px;
}

.email-gate-subtitle {
  font-size: 14px;
  color: #94a3b8;
  margin: 0 0 20px;
  line-height: 1.6;
}

.email-gate-bullets {
  text-align: left;
  margin: 0 auto 24px;
  max-width: 300px;
}
.email-gate-bullet {
  font-size: 13px;
  color: #cbd5e1;
  line-height: 1.5;
  padding: 4px 0;
}

.email-gate-form {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.email-gate-input {
  width: 100%;
  background: rgba(255, 255, 255, 0.06);
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 10px;
  padding: 14px 16px;
  color: #f8fafc;
  font-size: 15px;
  outline: none;
  transition: border-color 0.2s;
}
.email-gate-input:focus {
  border-color: rgba(139, 92, 246, 0.5);
  box-shadow: 0 0 0 3px rgba(139, 92, 246, 0.1);
}
.email-gate-input::placeholder { color: #64748b; }
.email-gate-input:disabled { opacity: 0.5; }

.email-gate-btn {
  width: 100%;
  padding: 14px 20px;
  background: linear-gradient(135deg, #8b5cf6 0%, #6366f1 100%);
  border: none;
  border-radius: 10px;
  color: white;
  font-size: 15px;
  font-weight: 700;
  cursor: pointer;
  transition: all 0.2s;
}
.email-gate-btn:hover:not(:disabled) {
  transform: translateY(-1px);
  box-shadow: 0 6px 20px rgba(139, 92, 246, 0.4);
}
.email-gate-btn:disabled {
  opacity: 0.4;
  cursor: default;
  transform: none;
  box-shadow: none;
}

.email-gate-status {
  font-size: 13px;
  min-height: 20px;
  margin-top: 8px;
  line-height: 1.5;
}

.email-gate-promo {
  font-family: 'JetBrains Mono', 'Courier New', monospace;
  font-size: 20px;
  font-weight: 700;
  color: #14b8a6;
  letter-spacing: 2px;
  margin: 12px 0;
  padding: 12px 20px;
  background: rgba(20, 184, 166, 0.08);
  border: 1px solid rgba(20, 184, 166, 0.25);
  border-radius: 10px;
  display: inline-block;
}

.email-gate-privacy {
  font-size: 11px;
  color: #475569;
  margin: 16px 0 0;
}

@keyframes emailGateFadeIn { from { opacity: 0; } to { opacity: 1; } }
@keyframes emailGateFadeOut { from { opacity: 1; } to { opacity: 0; } }
`;
