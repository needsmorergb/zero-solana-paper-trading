/**
 * ZERØ License Module
 * Manages Whop membership verification for Elite tier access.
 *
 * Flow:
 *   User enters license key → License.activate(key)
 *     → VERIFY_LICENSE message to background.js
 *     → background.js POSTs to api.get-zero.xyz/verify-membership
 *     → Worker calls Whop API, validates, caches, returns result
 *     → License updates Store with tier + validation timestamp
 *
 * Revalidation:
 *   On boot (if lastVerified > 24h) and periodically via chrome.alarm.
 *   24h grace period if API is unreachable (matches store.js _hasValidLicense).
 */

import { Store } from "./store.js";
import { Logger } from "./logger.js";
import { Referral } from "./referral.js";
import { buildExtensionUrl } from "./upgrade-url.js";

const REVALIDATION_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours

export const License = {
  /**
   * Check if the user has a valid Elite license (from cached state).
   * Does NOT call any API — reads Store only.
   *
   * Delegates to Store.isPaidElite() so there is exactly ONE license-validity
   * derivation (license.valid + lastVerified within the 24h grace). Previously
   * this used a 72h window while the canonical derivation (store.js
   * _hasValidLicense) and revalidate()'s API-error fallback both used 24h — the
   * divergence meant a revoked license could read valid here for up to 72h while
   * isElite()/isPaidElite() already said free. Phase 50 reconciled the constant;
   * this now defers entirely to avoid re-introducing the split.
   * @returns {boolean}
   */
  isValid() {
    return Store.isPaidElite();
  },

  /**
   * Get the stored license key.
   * @returns {string|null}
   */
  getKey() {
    return Store.state?.settings?.license?.key || null;
  },

  /**
   * Get license status for UI display.
   * @returns {{ status: string, plan: string|null, expiresAt: string|null, lastVerified: number|null, maskedKey: string|null }}
   */
  getStatus() {
    const license = Store.state?.settings?.license;
    if (!license || !license.key) {
      return { status: "none", plan: null, expiresAt: null, lastVerified: null, maskedKey: null };
    }

    const key = license.key;
    const maskedKey = key.length > 4 ? "****" + key.slice(-4) : "****";

    return {
      status: license.status || "none",
      plan: license.plan || null,
      expiresAt: license.expiresAt || null,
      lastVerified: license.lastVerified || null,
      maskedKey,
    };
  },

  /**
   * Get a human-readable plan label.
   * @returns {string}
   */
  getPlanLabel() {
    const plan = Store.state?.settings?.license?.plan;
    if (plan === "founders") return "Founders Lifetime";
    if (plan === "annual") return "Annual";
    if (plan === "monthly") return "Monthly";
    return "";
  },

  /**
   * Activate a license key — stores it and triggers verification.
   * @param {string} key - Whop license key or membership ID
   * @returns {Promise<{ ok: boolean, error?: string }>}
   */
  async activate(key) {
    if (!key || typeof key !== "string" || key.trim().length < 4) {
      return { ok: false, error: "Invalid license key" };
    }

    // Ensure Store is loaded before proceeding
    if (!Store.state?.settings?.license) {
      Logger.error("[License] Store not initialized");
      return { ok: false, error: "store_not_ready" };
    }

    key = key.trim();
    Logger.info("[License] Activating key...");

    // Store key temporarily
    Store.state.settings.license.key = key;
    Store.state.settings.license.status = "pending";
    await Store.save();

    // Verify
    const result = await this.revalidate();

    if (result.ok) {
      Logger.info("[License] Activation successful");
    } else {
      Logger.warn("[License] Activation failed:", result.error);
      // Clear the key on hard failure (invalid key)
      if (result.error === "invalid_key" || result.error === "invalid_product") {
        if (Store.state?.settings?.license) {
          Store.state.settings.license.key = null;
          Store.state.settings.license.valid = false;
          Store.state.settings.license.status = "error";
          // D3 (Phase 50): tier derives from license.valid=false → 'free'.
          await Store.save();
        }
      }
    }

    return result;
  },

  /**
   * Deactivate the license — clears key and reverts to Free.
   * @returns {Promise<void>}
   */
  async deactivate() {
    Logger.info("[License] Deactivating...");
    if (!Store.state?.settings) {
      Logger.error("[License] Store not initialized for deactivation");
      return;
    }
    Store.state.settings.license = {
      key: null,
      valid: false,
      // Tombstone, NOT null: Store.save()'s fact-preservation merge keeps whichever
      // license has the newer lastVerified. A null here would read as "0" and the
      // stored valid license (with a real timestamp) would win the merge and
      // RESURRECT the logged-out license. Stamping Date.now() makes this intentional
      // deactivation the freshest write so it persists. valid:false + key:null keep
      // the derived tier 'free' regardless of the timestamp.
      lastVerified: Date.now(),
      expiresAt: null,
      status: "none",
      plan: null,
    };
    // D3 (Phase 50): tier derives from license.valid=false → 'free'.
    await Store.save();
  },

  /**
   * Re-validate the stored license key against the server.
   * @returns {Promise<{ ok: boolean, error?: string }>}
   */
  async revalidate() {
    const key = Store.state?.settings?.license?.key;
    if (!key) return { ok: false, error: "no_key" };

    Logger.info("[License] Revalidating...");

    try {
      const response = await new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: "VERIFY_LICENSE", licenseKey: key }, (res) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          resolve(res || { ok: false, error: "no_response" });
        });
      });

      if (response.ok && response.membership) {
        const m = response.membership;
        // Defensive check before updating state
        if (!Store.state?.settings?.license) {
          Logger.error("[License] Store not initialized during revalidation");
          return { ok: false, error: "store_not_ready" };
        }
        // Phase 39 VIRAL-02 S4: snapshot pre-update tier so we only fire the elite-activated
        // share affordance on the first-time transition from non-elite → elite (not on every revalidation).
        // D3 (Phase 50): derived isElite() snapshot instead of cached settings.tier.
        const wasElite = Store.isElite();
        Store.state.settings.license.valid = m.valid;
        Store.state.settings.license.status = m.status || (m.valid ? "active" : "expired");
        Store.state.settings.license.plan = m.plan || null;
        Store.state.settings.license.expiresAt = m.expiresAt || null;
        Store.state.settings.license.lastVerified = Date.now();
        // D3 (Phase 50): tier derives from license.valid + lastVerified (72h grace).
        // Apply remote feature overrides (kill-switch support)
        if (m.featureOverrides && typeof m.featureOverrides === "object") {
          Store.state.settings.featureOverrides = {
            ...Store.state.settings.featureOverrides,
            ...m.featureOverrides,
          };
        }
        // Apply remote configuration (thresholds, limits, etc.)
        if (m.remoteConfig && typeof m.remoteConfig === "object") {
          Store.state.settings.remoteConfig = {
            ...Store.state.settings.remoteConfig,
            ...m.remoteConfig,
          };
        }
        await Store.save();
        // Fire-and-forget: ensure referral code exists if user is now Elite.
        // This runs at every revalidation, but the helper no-ops if a code already exists.
        if (m.valid) {
            Referral.autoGenerateOnEliteActivation().catch(() => {});
            // Phase 39 VIRAL-02 S4: one-time celebratory share affordance.
            // Only fire on first-time elite activation (wasElite === false), not on every revalidation.
            if (!wasElite) {
                setTimeout(() => {
                    import('./ui/share-card-modal.js').then(({ ShareCardModal }) => {
                        ShareCardModal.open({
                            trigger: 'elite_activated',
                            session: Store.getActiveSession(),
                            tradesMap: Store.getActiveTrades(),
                            isShadow: Store.isShadowMode(),
                            isElite: true,
                            solUsdPrice: Store.state?.solUsdPrice || 0,
                        });
                    }).catch(() => {});
                }, 800);
            }
        }
        return { ok: m.valid, error: m.valid ? undefined : "membership_inactive" };
      }

      // API error — keep cached validity within grace period
      const license = Store.state?.settings?.license;
      if (license?.valid && license?.lastVerified) {
        const GRACE_MS = 24 * 60 * 60 * 1000; // Reduced from 72h to 24h for security
        const elapsed = Date.now() - license.lastVerified;
        if (elapsed < GRACE_MS) {
          Logger.warn("[License] Verification failed, using cached (grace period)");
          return { ok: true };
        }
      }

      // Grace period expired or never verified
      if (Store.state?.settings?.license) {
        Store.state.settings.license.valid = false;
        Store.state.settings.license.status = "error";
        // D3 (Phase 50): tier derives from license.valid=false → 'free'.
        await Store.save();
      }
      return { ok: false, error: response.error || "verification_failed" };
    } catch (e) {
      Logger.error("[License] Revalidation error:", e);
      return { ok: false, error: "network_error" };
    }
  },

  /**
   * Check if revalidation is needed (called on boot).
   * @returns {boolean}
   */
  needsRevalidation() {
    const license = Store.state?.settings?.license;
    if (!license || !license.key) return false;
    // Self-heal (license-persistence safety net): we hold a key but the derived
    // facts say not-valid → re-verify from the server rather than stranding a
    // paying user on Free. Recovers automatically on the very next boot even if
    // some path corrupted license.valid/status.
    if (license.valid !== true) return true;
    if (!license.lastVerified) return true;
    return Date.now() - license.lastVerified > REVALIDATION_INTERVAL_MS;
  },

  /**
   * Open the dashboard pricing page (Whop card + crypto payments).
   */
  openPurchasePage(ctx = {}) {
    // Emit upgrade_click before navigation. openPurchasePage is the chokepoint
    // for the paywall, insights, and settings "Get Elite" CTAs — wiring it here
    // captures clicks that previously fired no analytics event at all (the
    // "upgrade_click only 2 persons" gap).
    try {
      import("./analytics-integration.js").then(({ fireUpgradeClick }) => {
        fireUpgradeClick({
          locked_feature: ctx.locked_feature || "generic",
          destination: "pricing_page",
          trigger: ctx.trigger || "openPurchasePage",
        });
      }).catch(() => {});
    } catch (_) { /* analytics must never block the purchase flow */ }
    window.open(buildExtensionUrl("/pricing"), "_blank");
    Logger.info("[License] Opened pricing page");
  },
};
