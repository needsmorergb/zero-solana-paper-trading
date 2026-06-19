/**
 * Professor Modal
 * Reusable accessible modal component for Professor messaging system.
 * Features: ESC dismiss, focus trap, ARIA attributes, click-outside dismiss.
 */

import { OverlayManager } from "./overlay.js";

export const ProfessorModal = {
  _overlay: null,
  _escHandler: null,
  _trapHandler: null,
  _focusableElements: [],
  _previousActiveElement: null,
  _onDismissCallback: null,

  /**
   * Show a Professor modal.
   * @param {Object} options
   * @param {string} options.title - Modal title
   * @param {string} options.body - Modal body text
   * @param {string} options.footer - Small footer text
   * @param {string} options.buttonText - Primary button text
   * @param {Function} [options.onDismiss] - Callback when modal is dismissed
   * @returns {boolean} true if modal was shown, false if blocked
   */
  show({ title, body, footer, buttonText, onDismiss }) {
    const root = OverlayManager.getShadowRoot();
    if (!root) {
      console.warn("[ProfessorModal] No shadow root available");
      return false;
    }

    // Prevent duplicate modals
    if (this._overlay) {
      console.warn("[ProfessorModal] Modal already open");
      return false;
    }

    // Store previous focus for restoration
    this._previousActiveElement = root.activeElement || document.activeElement;
    this._onDismissCallback = onDismiss;

    // Create overlay
    const overlay = document.createElement("div");
    overlay.className = "professor-modal-overlay";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-labelledby", "professor-modal-title");
    overlay.setAttribute("aria-describedby", "professor-modal-body");

    overlay.innerHTML = `
      <div class="professor-modal">
        <h2 id="professor-modal-title" class="professor-modal-title">${this._escapeHtml(title)}</h2>
        <p id="professor-modal-body" class="professor-modal-body">${this._escapeHtml(body)}</p>
        <p class="professor-modal-footer">${this._escapeHtml(footer)}</p>
        <button class="professor-modal-btn" data-action="dismiss">${this._escapeHtml(buttonText)}</button>
      </div>
    `;

    this._overlay = overlay;
    this._bindEvents(overlay);

    const container = root.getElementById("paper-shadow-container") || root;
    container.appendChild(overlay);

    // Focus the button after append
    requestAnimationFrame(() => {
      const btn = overlay.querySelector('[data-action="dismiss"]');
      if (btn) btn.focus();
    });

    // Setup focus trap
    this._setupFocusTrap(overlay);

    return true;
  },

  /**
   * Show locked state modal with upgrade CTA.
   * @param {Object} options
   * @param {string} options.title - Modal title
   * @param {string} options.body - Modal body text
   * @param {string} options.buttonText - Primary button text
   * @param {string} [options.secondaryText] - Secondary button text
   * @param {Function} [options.onUnlock] - Callback for upgrade button
   * @param {Function} [options.onDismiss] - Callback for close
   * @returns {boolean}
   */
  showLocked({ title, body, buttonText, secondaryText, onUnlock, onDismiss }) {
    const root = OverlayManager.getShadowRoot();
    if (!root) {
      console.warn("[ProfessorModal] No shadow root available");
      return false;
    }

    if (this._overlay) {
      console.warn("[ProfessorModal] Modal already open");
      return false;
    }

    this._previousActiveElement = root.activeElement || document.activeElement;
    this._onDismissCallback = onDismiss;

    const overlay = document.createElement("div");
    overlay.className = "professor-modal-overlay";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-labelledby", "professor-modal-title");
    overlay.setAttribute("aria-describedby", "professor-modal-body");

    overlay.innerHTML = `
      <div class="professor-modal professor-modal-locked">
        <div class="professor-modal-lock-icon">
          <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <rect x="3" y="11" width="18" height="11" rx="2" ry="2"/>
            <path d="M7 11V7a5 5 0 0110 0v4"/>
          </svg>
        </div>
        <h2 id="professor-modal-title" class="professor-modal-title">${this._escapeHtml(title)}</h2>
        <p id="professor-modal-body" class="professor-modal-body">${this._escapeHtml(body)}</p>
        <div class="professor-modal-actions">
          <button class="professor-modal-btn professor-modal-btn-primary" data-action="unlock">${this._escapeHtml(buttonText)}</button>
          ${secondaryText ? `<button class="professor-modal-btn professor-modal-btn-secondary" data-action="dismiss">${this._escapeHtml(secondaryText)}</button>` : ""}
        </div>
      </div>
    `;

    this._overlay = overlay;

    // Bind unlock action
    const unlockBtn = overlay.querySelector('[data-action="unlock"]');
    if (unlockBtn) {
      unlockBtn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.close();
        if (onUnlock) onUnlock();
      };
    }

    // Bind dismiss action
    const dismissBtn = overlay.querySelector('[data-action="dismiss"]');
    if (dismissBtn) {
      dismissBtn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.close();
      };
    }

    // Click outside dismiss
    overlay.onclick = (e) => {
      if (e.target === overlay) this.close();
    };

    // ESC handler
    this._escHandler = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        this.close();
      }
    };
    document.addEventListener("keydown", this._escHandler);

    const container2 = root.getElementById("paper-shadow-container") || root;
    container2.appendChild(overlay);
    requestAnimationFrame(() => unlockBtn?.focus());
    this._setupFocusTrap(overlay);

    return true;
  },

  /**
   * Close the modal and cleanup.
   */
  close() {
    if (!this._overlay) return;

    // Animate out
    this._overlay.style.animation = "professorModalFadeOut 0.15s ease-out forwards";

    setTimeout(() => {
      if (this._overlay) {
        this._overlay.remove();
        this._overlay = null;
      }

      // Remove event listeners
      if (this._escHandler) {
        document.removeEventListener("keydown", this._escHandler);
        this._escHandler = null;
      }
      if (this._trapHandler) {
        document.removeEventListener("keydown", this._trapHandler);
        this._trapHandler = null;
      }

      // Restore previous focus
      if (this._previousActiveElement && typeof this._previousActiveElement.focus === "function") {
        try {
          this._previousActiveElement.focus();
        } catch (e) {
          // Ignore focus errors
        }
      }
      this._previousActiveElement = null;

      // Fire callback
      if (this._onDismissCallback) {
        const cb = this._onDismissCallback;
        this._onDismissCallback = null;
        cb();
      }
    }, 150);
  },

  /**
   * Check if modal is currently open.
   */
  isOpen() {
    return !!this._overlay;
  },

  /** @private */
  _bindEvents(overlay) {
    // Dismiss button
    const btn = overlay.querySelector('[data-action="dismiss"]');
    if (btn) {
      btn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.close();
      };
    }

    // Click outside (on overlay background)
    overlay.onclick = (e) => {
      if (e.target === overlay) {
        this.close();
      }
    };

    // ESC key handler
    this._escHandler = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        this.close();
      }
    };
    document.addEventListener("keydown", this._escHandler);
  },

  /** @private */
  _setupFocusTrap(overlay) {
    const focusableSelectors = [
      "button",
      "[href]",
      "input:not([disabled])",
      "select:not([disabled])",
      "textarea:not([disabled])",
      '[tabindex]:not([tabindex="-1"])',
    ].join(", ");

    const focusable = overlay.querySelectorAll(focusableSelectors);
    this._focusableElements = Array.from(focusable);

    if (this._focusableElements.length === 0) return;

    this._trapHandler = (e) => {
      if (e.key !== "Tab") return;

      const first = this._focusableElements[0];
      const last = this._focusableElements[this._focusableElements.length - 1];
      const active = document.activeElement;

      // Shift+Tab from first element -> go to last
      if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      }
      // Tab from last element -> go to first
      else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", this._trapHandler);
  },

  /** @private */
  _escapeHtml(str) {
    if (!str) return "";
    const div = document.createElement("div");
    div.textContent = str;
    return div.innerHTML;
  },
};
