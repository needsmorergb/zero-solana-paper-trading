/**
 * Trial Module — Server-authoritative session-based Elite trial.
 *
 * Handles promo code redemption, session recording, and urgency messaging.
 * All trial state is managed on the server (Worker KV); local state is read-only cache.
 */
import { Store } from "./store.js";

export const Trial = {
  /**
   * Redeem a promo code to activate Elite trial.
   * @param {string} code - Promo code entered by user
   * @returns {Promise<{ok: boolean, error?: string}>}
   */
  async redeem(code) {
    const instanceId = Store.state?.settings?.instanceId;
    if (!instanceId) {
      console.error("[Trial] No instanceId available");
      return { ok: false, error: "no_instance_id" };
    }

    const normalizedCode = String(code).toUpperCase().trim();
    if (!normalizedCode || normalizedCode.length < 3) {
      return { ok: false, error: "invalid_code" };
    }

    try {
      const response = await chrome.runtime.sendMessage({
        type: "REDEEM_PROMO",
        code: normalizedCode,
        instanceId,
      });

      if (response?.ok) {
        Store.applyEntitlement(response);
        console.log("[Trial] Promo redeemed successfully:", normalizedCode);
        return { ok: true };
      }

      console.warn("[Trial] Promo redemption failed:", response?.error);
      return { ok: false, error: response?.error || "unknown" };
    } catch (e) {
      console.error("[Trial] Redeem error:", e);
      return { ok: false, error: "network_error" };
    }
  },

  /**
   * Silently auto-redeem the reserved AUTOTRIAL_WELCOME promo on first welcome view.
   *
   * Phase 42 Plan 42-02: this is the activation-funnel fix. It runs at most once per
   * install (gated by Store.state.settings._trialAutoOffered) and never downgrades a
   * paid user. The flag is stamped BEFORE the network call so that a transient worker
   * failure cannot loop on every reload.
   *
   * Returns:
   *   { ok: true }                                    — fresh redeem succeeded
   *   { ok: true, source: 'race_already_redeemed' }   — server says already_used (race); treat as success
   *   { ok: false, skipped: 'already_offered' }       — _trialAutoOffered already true
   *   { ok: false, skipped: 'paid_elite' }            — paid Whop license active, never auto-redeem
   *   { ok: false, skipped: 'already_used' }          — trial previously activated (manual code, etc.)
   *   { ok: false, error: '...' }                     — propagated from redeem()
   *
   * @returns {Promise<{ok: boolean, skipped?: string, source?: string, error?: string}>}
   */
  async autoRedeemWelcome() {
    // Guard 1: idempotency — only auto-redeem once per install, EVER
    if (Store.state?.settings?._trialAutoOffered) {
      return { ok: false, skipped: "already_offered" };
    }
    // Guard 2: never auto-redeem for paid Whop users (R-2: paid-downgrade protection).
    // Use isPaidElite(), NOT isElite() — isElite() includes Elite Preview users
    // (the project conventions "CRITICAL" lesson, v3.3.1 funnel regression).
    // eslint-disable-next-line no-restricted-syntax -- preview-ok: paid-only suppression of auto-redeem
    if (Store.isPaidElite()) {
      Store.state.settings._trialAutoOffered = true;
      await Store.save();
      return { ok: false, skipped: "paid_elite" };
    }
    // Guard 3: never auto-redeem if the user already used the trial (manual promo earlier, etc.)
    if (this.hasBeenUsed()) {
      Store.state.settings._trialAutoOffered = true;
      await Store.save();
      return { ok: false, skipped: "already_used" };
    }
    // Stamp BEFORE the network call so a transient failure cannot loop on every reload.
    Store.state.settings._trialAutoOffered = true;
    await Store.save();
    const res = await this.redeem("AUTOTRIAL_WELCOME");
    // Race tolerance: server says "already_used" → treat as success
    // (per Handoff OQ-4 + RESEARCH OQ-4)
    if (!res.ok && res.error === "already_used") {
      return { ok: true, source: "race_already_redeemed" };
    }
    return res;
  },

  /**
   * Record a session start with the server.
   * Should be called at the beginning of startNewSession() when trial is active.
   * @returns {Promise<{ok: boolean, expired?: boolean}>}
   */
  async recordSessionStart() {
    const trial = Store.state?.settings?.trial;
    const activated = trial?.activated === true;
    const cachedExpired = trial?.expired === true;

    // Ping the server when the trial has been activated and the cache hasn't yet
    // been told it's expired — even if the local clock is past expiresAt. Without
    // this, an expired-but-unsynced trial keeps `tier: 'elite'` forever because
    // the server is the only path that writes the post-expiry tier downgrade.
    if (!activated || cachedExpired) {
      // Local fast-path for the "activated && locally-expired && cache says not expired"
      // case is handled by the early-return below — but only when we KNOW the trial
      // was activated. Untouched / never-activated trials still skip.
      return { ok: true };
    }

    const instanceId = Store.state?.settings?.instanceId;
    if (!instanceId) {
      console.error("[Trial] No instanceId for session recording");
      return { ok: false };
    }

    try {
      const response = await chrome.runtime.sendMessage({
        type: "TRIAL_SESSION",
        instanceId,
      });

      if (response) {
        Store.applyEntitlement(response);
        const expired = response.trial?.expired || false;
        console.log(`[Trial] Session recorded, expired: ${expired}`);
        return { ok: true, expired };
      }

      return { ok: false };
    } catch (e) {
      console.error("[Trial] Session record error:", e);
      return { ok: false };
    }
  },

  // D3 (Phase 50): Trial.reconcileLocalExpiry() deleted. It had a latent
  // path bug (read `settings.licenseKey` flat, but real path is
  // `settings.license.key` nested — guard was always truthy and would have
  // downgraded paid Elite users if it ever fired on them). D3 architecturally
  // cures the class — Store.isElite() / _trialIsActive() read trial.expiresAt
  // directly, so the timestamp IS the truth. No reconcile needed.

  /**
   * Check if trial is currently active (not expired, sessions remaining).
   * @returns {boolean}
   */
  isActive() {
    return Store.isTrialActive();
  },

  /**
   * Check if a promo code has ever been used on this instance.
   * Used to hide "Have a promo code?" link after trial used.
   * @returns {boolean}
   */
  hasBeenUsed() {
    const t = Store.getTrialStatus();
    return t.activated || t.expired || t.active;
  },

  /**
   * Get remaining trial days.
   * @returns {number}
   */
  getRemaining() {
    return Store.getTrialRemaining();
  },

  /**
   * Get trial status object.
   * @returns {{ active: boolean, daysRemaining: number, expiresAt: number|null, expired: boolean }}
   */
  getStatus() {
    return Store.getTrialStatus();
  },

  /**
   * Get urgency message if trial is ending soon.
   * @returns {string|null}
   */
  getUrgencyMessage() {
    if (!this.isActive()) return null;

    const remaining = this.getRemaining();

    if (remaining <= 1) {
      return "Final day of your Elite trial. Features lock at midnight.";
    }
    if (remaining <= 2) {
      return "You have 2 days left in your Elite trial.";
    }

    return null;
  },

  /**
   * Format days remaining for display.
   * @returns {string} e.g., "5 days left"
   */
  formatProgress() {
    const remaining = this.getRemaining();
    return remaining === 1 ? "1 day left" : `${remaining} days left`;
  },
};
