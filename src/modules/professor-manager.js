/**
 * Professor Manager
 * Central orchestrator for Professor modal system.
 * Handles versioned persistence, trigger logic, and busy-state deferral.
 */

import { Store } from "./store.js";
import { ProfessorModal } from "./ui/professor-modal.js";
import { OverlayManager } from "./ui/overlay.js";

/**
 * Version numbers for each modal.
 * Increment a version to re-show that modal to all users.
 */
export const PROFESSOR_VERSIONS = {
  firstRun: 1,
  analysisModeIntro: 1,
  shadowModeIntro: 1,
  replayIntro: 1,
};

/**
 * Modal content definitions (locked copy from spec).
 * Calm, factual tone. No emojis. No sales language.
 */
export const PROFESSOR_MODALS = {
  firstRun: {
    title: "Welcome to ZERO",
    body: "ZERO is a paper trading and analysis overlay for Solana trading.\nIt never executes trades and never touches your funds.\n\nUse it to practice, observe, and review your decisions with zero financial risk.",
    footer: "This introduction is shown once.",
    buttonText: "Got it",
  },
  analysisModeIntro: {
    title: "Analysis Mode Active",
    body: "You are trading real money on the platform.\nZERO is only observing and recording trades for review.\n\nNo execution. No automation.",
    footer: "Shown once per account.",
    buttonText: "Continue",
  },
  shadowModeIntro: {
    title: "Shadow Mode Active",
    body: "ZERO will analyze your real trading behavior after the session ends.\n\nThis mode provides reflection, not advice.\nZERO never executes trades.",
    footer: "This message is shown once.",
    buttonText: "I understand",
  },
  replayIntro: {
    title: "Session Replay",
    body: "Replay reconstructs what happened during a completed session,\nincluding trades, timing, notes, and context.\n\nIt is a review tool, not a simulator.",
    footer: "Replay is only available after sessions end.",
    buttonText: "View replay",
  },
  _locked: {
    title: "Professor is part of Elite",
    body: "Behavioral analysis, tilt detection, and strategy performance tracking are available in Elite.",
    footer: "",
    buttonText: "Unlock Elite",
    secondaryText: "Close",
  },
  _trialComplete: {
    title: "Elite Trial Complete",
    body: "You completed your final Elite session.\n\nYour tilt patterns, strategy comparisons, and session decay insights will now be locked.\n\nUpgrade to continue tracking your edge.",
    buttonText: "Unlock Elite",
    secondaryText: "Maybe later",
  },
};

export const ProfessorManager = {
  _pending: null, // Queued modal: { key, resolve }
  _deferTimeout: null,

  /**
   * Check if Professor feature is accessible.
   * Prefers explicit entitlement.features.professor (server-authoritative),
   * falls back to tier === 'elite' when the worker /verify-membership response
   * didn't include a membership block. Without the fallback, any Elite user
   * whose entitlement wasn't populated (older license activation, server
   * response without membership) is locked despite tier=elite.
   * @returns {{ allowed: boolean, reason: string }}
   */
  isProfessorAccessible() {
    const settings = Store.state?.settings;
    const entitlement = settings?.entitlement;

    if (entitlement?.features?.professor === true) {
      return { allowed: true, reason: "ok" };
    }

    if (Store.isElite()) {
      return { allowed: true, reason: "tier_elite" };
    }

    const trial = settings?.trial;
    if (trial?.activated && !trial.expired) {
      return { allowed: true, reason: "trial_active" };
    }

    return { allowed: false, reason: "free_tier" };
  },

  /**
   * Get trial urgency message if applicable.
   * @returns {string|null}
   */
  getTrialMessage() {
    const entitlement = Store.state?.settings?.entitlement;
    if (!entitlement) return null;

    // Active subscribers: no messaging
    if (entitlement.subscriptionStatus === "active") return null;

    // Non-trialing: no messaging
    if (entitlement.subscriptionStatus !== "trialing") return null;

    const remaining = entitlement.trialRemaining || 0;

    if (remaining === 2) {
      return "You have 2 Elite sessions remaining.";
    }
    if (remaining === 1) {
      return "Final Elite session. Behavioral tracking will lock after this session.";
    }

    return null;
  },

  /**
   * Check if a modal should be shown (version comparison).
   * @param {string} key - Modal key from PROFESSOR_VERSIONS
   * @returns {boolean}
   */
  shouldShow(key) {
    if (!PROFESSOR_VERSIONS[key]) return false;

    const seen = Store.state?.settings?.professorSeen?.[key];
    if (!seen) return true;

    return seen.version < PROFESSOR_VERSIONS[key];
  },

  /**
   * Mark a modal as seen (persists version + timestamp).
   * @param {string} key - Modal key
   */
  async markSeen(key) {
    if (!Store.state?.settings) return;

    // Initialize professorSeen if missing
    if (!Store.state.settings.professorSeen) {
      Store.state.settings.professorSeen = {};
    }

    Store.state.settings.professorSeen[key] = {
      version: PROFESSOR_VERSIONS[key],
      seenAt: Date.now(),
    };

    await Store.save();
  },

  /**
   * Check if user is in a "busy" state (typing, modal open).
   * @returns {boolean}
   */
  _isUserBusy() {
    const root = OverlayManager.getShadowRoot();
    if (!root) return false;

    // Check if user is typing in an input
    const activeEl = root.activeElement || document.activeElement;
    if (activeEl) {
      const tag = activeEl.tagName?.toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA") {
        return true;
      }
    }

    // Check if another modal is already open
    const openModals = root.querySelectorAll(
      ".professor-modal-overlay, .paywall-modal-overlay, .emotion-modal-overlay, .replay-overlay, .paper-dashboard-overlay"
    );
    if (openModals.length > 0) {
      return true;
    }

    // Check if Professor modal is already showing
    if (ProfessorModal.isOpen()) {
      return true;
    }

    return false;
  },

  /**
   * Internal: Show a modal with busy-state deferral.
   * @param {string} key - Modal key
   * @returns {Promise<boolean>} - Resolves true if shown, false if skipped
   */
  async _showModal(key) {
    // Check if should show
    if (!this.shouldShow(key)) {
      return false;
    }

    // If busy, queue and wait
    if (this._isUserBusy()) {
      return new Promise((resolve) => {
        this._pending = { key, resolve };
        this._scheduleDeferredCheck();
      });
    }

    // Show the modal
    return this._doShow(key);
  },

  /**
   * Internal: Actually show the modal and wait for dismissal.
   * @param {string} key - Modal key
   * @returns {Promise<boolean>}
   */
  _doShow(key) {
    return new Promise((resolve) => {
      const content = PROFESSOR_MODALS[key];
      if (!content) {
        console.warn("[ProfessorManager] Unknown modal key:", key);
        resolve(false);
        return;
      }

      const shown = ProfessorModal.show({
        title: content.title,
        body: content.body,
        footer: content.footer,
        buttonText: content.buttonText,
        onDismiss: async () => {
          await this.markSeen(key);
          resolve(true);
        },
      });

      if (!shown) {
        resolve(false);
      }
    });
  },

  /**
   * Schedule a deferred check for pending modal.
   */
  _scheduleDeferredCheck() {
    if (this._deferTimeout) return;

    this._deferTimeout = setTimeout(() => {
      this._deferTimeout = null;
      this._processPending();
    }, 500);
  },

  /**
   * Process pending modal if user is no longer busy.
   */
  _processPending() {
    if (!this._pending) return;

    if (this._isUserBusy()) {
      this._scheduleDeferredCheck();
      return;
    }

    const { key, resolve } = this._pending;
    this._pending = null;

    this._doShow(key).then(resolve);
  },

  /**
   * Show the Professor locked state modal.
   * @returns {Promise<boolean>}
   */
  _showLockedState() {
    return new Promise((resolve) => {
      const content = PROFESSOR_MODALS._locked;

      const shown = ProfessorModal.showLocked({
        title: content.title,
        body: content.body,
        buttonText: content.buttonText,
        secondaryText: content.secondaryText,
        onUnlock: () => {
          // Import Paywall dynamically to avoid circular deps
          import("./ui/paywall.js").then(({ Paywall }) => {
            Paywall.showUpgradeModal('professor_locked');
          });
        },
        onDismiss: () => resolve(false),
      });

      if (!shown) resolve(false);
    });
  },

  // ========== Public Trigger Methods ==========

  /**
   * Show First Run modal (on first install).
   * @returns {Promise<boolean>}
   */
  async showFirstRun() {
    return this._showModal("firstRun");
  },

  /**
   * Show Analysis Mode intro (first switch to Analysis).
   * Gated by Professor access - shows locked state if not accessible.
   * @returns {Promise<boolean>}
   */
  async showAnalysisModeIntro() {
    const access = this.isProfessorAccessible();
    if (!access.allowed) {
      return this._showLockedState();
    }
    return this._showModal("analysisModeIntro");
  },

  /**
   * Show Shadow Mode intro (first switch to Shadow).
   * Gated by Professor access - shows locked state if not accessible.
   * @returns {Promise<boolean>}
   */
  async showShadowModeIntro() {
    const access = this.isProfessorAccessible();
    if (!access.allowed) {
      return this._showLockedState();
    }
    return this._showModal("shadowModeIntro");
  },

  /**
   * Show Replay intro (first time opening Replay).
   * Gated by Professor access - shows locked state if not accessible.
   * Returns true if modal was shown (caller should wait), false if already seen.
   * @param {Function} [onComplete] - Callback after modal is dismissed
   * @returns {Promise<boolean>}
   */
  async showReplayIntro(onComplete) {
    // Check Professor access first
    const access = this.isProfessorAccessible();
    if (!access.allowed) {
      await this._showLockedState();
      if (onComplete) onComplete(); // Still allow replay to open
      return false;
    }

    if (!this.shouldShow("replayIntro")) {
      return false;
    }

    // If busy, defer
    if (this._isUserBusy()) {
      return new Promise((resolve) => {
        this._pending = {
          key: "replayIntro",
          resolve: (shown) => {
            if (shown && onComplete) onComplete();
            resolve(shown);
          },
        };
        this._scheduleDeferredCheck();
      });
    }

    return new Promise((resolve) => {
      const content = PROFESSOR_MODALS.replayIntro;

      const shown = ProfessorModal.show({
        title: content.title,
        body: content.body,
        footer: content.footer,
        buttonText: content.buttonText,
        onDismiss: async () => {
          await this.markSeen("replayIntro");
          if (onComplete) onComplete();
          resolve(true);
        },
      });

      if (!shown) {
        resolve(false);
      }
    });
  },

  /**
   * Reset a specific modal's seen state (for testing/dev).
   * @param {string} [key] - Modal key, or omit to reset all
   */
  async resetSeen(key) {
    if (!Store.state?.settings?.professorSeen) return;

    if (key) {
      Store.state.settings.professorSeen[key] = null;
    } else {
      Store.state.settings.professorSeen = {
        firstRun: null,
        analysisModeIntro: null,
        shadowModeIntro: null,
        replayIntro: null,
      };
    }

    await Store.save();
    console.log("[ProfessorManager] Reset seen state:", key || "all");
  },

  /**
   * Show final Elite trial summary modal.
   * Called after completing the last trial session.
   */
  showFinalTrialSummary() {
    const content = PROFESSOR_MODALS._trialComplete;

    ProfessorModal.showLocked({
      title: content.title,
      body: content.body,
      buttonText: content.buttonText,
      secondaryText: content.secondaryText,
      onUnlock: () => {
        import("./ui/paywall.js").then(({ Paywall }) => {
          Paywall.showUpgradeModal('elite_preview_end');
        });
      },
    });
  },
};
