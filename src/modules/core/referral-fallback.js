/**
 * ZERØ ReferralFallback module (Plan 39-05)
 *
 * Exports `ReferralFallback` — manual referral submission, payout-wallet update,
 * and bounty stats refresh. Consumed by SettingsPanel via dynamic import.
 *
 * Usage:
 *   const { ReferralFallback } = await import('../core/referral-fallback.js');
 *   await ReferralFallback.submit(code);
 *   await ReferralFallback.updateWallet(wallet);
 *   await ReferralFallback.refreshStats();
 *
 * Endpoints:
 *  - POST /attribution/manual  — single-use manual binding (D-09)
 *  - PUT  /referral/wallet      — owner-checked wallet update (D-07)
 *  - GET  /bounty/stats         — public-facing user stats (Plan 39-04b)
 *
 * Currency rule (D-02): user-facing copy uses USD framing (~$10), not SOL.
 * On-chain payout figures (totalSolPaid) come back from the worker as SOL —
 * those are operational reality and OK to surface as "SOL earned" in stats.
 */

import { Store } from '../store.js';

const WORKER_BASE =
    (typeof globalThis !== 'undefined' && globalThis.ZERO_WORKER_BASE) ||
    'https://zero-context-api.zerodata1.workers.dev';

let _statsCache = { ts: 0, value: null };
const STATS_CACHE_TTL_MS = 60000; // 60s — Settings panel re-open is fast

/**
 * Build the canonical referral share URL. Public — does NOT carry instanceId.
 * This is shared with other people; ?instance= would let them all show up as the
 * sharer in PostHog. Referral codes serve attribution instead.
 */
export function buildReferralShareUrl(code) {
    if (!code) return null;
    return `https://get-zero.xyz/r/${code}`;
}

export const ReferralFallback = {
    /**
     * Submit a manual referral code. Single-use per install (server enforces).
     * @param {string} rawCode  — raw user-input code (worker validates)
     * @returns {{ok: boolean, referrerCode?: string, error?: string}}
     */
    async submit(rawCode) {
        try {
            const settings = Store.state?.settings || {};
            if (settings.manualReferralEntered === true) {
                return { ok: false, error: 'You have already used the manual referral entry' };
            }
            if (settings.referrerInstanceId) {
                return { ok: false, error: 'Already attributed via auto-match' };
            }
            const instanceId = Store.state?.settings?.instanceId;
            if (!instanceId) return { ok: false, error: 'No instanceId available' };
            if (!rawCode || typeof rawCode !== 'string' || !rawCode.trim()) {
                return { ok: false, error: 'Enter a code' };
            }

            const resp = await fetch(`${WORKER_BASE}/attribution/manual`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ instanceId, code: rawCode.trim() }),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data?.ok) {
                return { ok: false, error: data?.error || 'Submission failed' };
            }

            // Persist to Store
            if (!Store.state.settings) Store.state.settings = {};
            Store.state.settings.referrerInstanceId = data.referrer_instance_id;
            Store.state.settings.referrerCode = data.referrer_code;
            Store.state.settings.manualReferralEntered = true;
            Store.state.settings.attributionMatchAttempted = true;
            try {
                if (typeof Store.persist === 'function') await Store.persist();
                else if (typeof Store.save === 'function') Store.save();
            } catch (_) { /* best-effort */ }

            // Best-effort analytics — Phase 40 D-15: route through canonical
            // analytics.track + EVENTS.REFERRAL_ATTRIBUTED with attribution_method='manual'.
            try {
                const [{ analytics }, { EVENTS }] = await Promise.all([
                    import('../analytics.js'),
                    import('../analytics-events.js'),
                ]);
                analytics.track(EVENTS.REFERRAL_ATTRIBUTED, {
                    referrer_instance_id: data.referrer_instance_id,
                    referrer_code: data.referrer_code,
                    attribution_method: 'manual',
                });
            } catch (_) { /* best-effort */ }

            return { ok: true, referrerCode: data.referrer_code };
        } catch (err) {
            return { ok: false, error: err?.message || 'Network error' };
        }
    },

    /**
     * Update payout wallet for the user's referral code.
     * @param {string} wallet — Solana base58 address
     */
    async updateWallet(wallet) {
        try {
            const instanceId = Store.state?.settings?.instanceId;
            if (!instanceId) return { ok: false, error: 'No instanceId' };
            if (!wallet || typeof wallet !== 'string' || !wallet.trim()) {
                return { ok: false, error: 'Enter a wallet address' };
            }
            const resp = await fetch(`${WORKER_BASE}/referral/wallet`, {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ instanceId, wallet: wallet.trim() }),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data?.ok) return { ok: false, error: data?.error || 'Update failed' };

            if (!Store.state.settings) Store.state.settings = {};
            Store.state.settings.referralWallet = wallet.trim();
            try {
                if (typeof Store.persist === 'function') await Store.persist();
                else if (typeof Store.save === 'function') Store.save();
            } catch (_) { /* best-effort */ }
            return { ok: true };
        } catch (err) {
            return { ok: false, error: err?.message || 'Network error' };
        }
    },

    /**
     * Fetch latest bounty stats from the worker. 60s in-memory cache.
     */
    async refreshStats(force = false) {
        try {
            const now = Date.now();
            if (!force && _statsCache.value && (now - _statsCache.ts) < STATS_CACHE_TTL_MS) {
                return _statsCache.value;
            }
            const instanceId = Store.state?.settings?.instanceId;
            if (!instanceId) return null;
            const resp = await fetch(
                `${WORKER_BASE}/bounty/stats?instanceId=${encodeURIComponent(instanceId)}`
            );
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data?.ok) return null;
            const stats = {
                pending: data.stats?.pending || 0,
                eligible: data.stats?.eligible || 0,
                paid: data.stats?.paid || 0,
                queuedReview: data.stats?.queuedReview || 0,
                totalSolPaid: data.stats?.totalSolPaid || 0,
                lastUpdatedAt: now,
            };
            if (!Store.state.settings) Store.state.settings = {};
            Store.state.settings.bountyStats = stats;
            try {
                if (typeof Store.persist === 'function') await Store.persist();
                else if (typeof Store.save === 'function') Store.save();
            } catch (_) { /* best-effort */ }
            _statsCache = { ts: now, value: stats };
            return stats;
        } catch (_) {
            return null;
        }
    },
};
