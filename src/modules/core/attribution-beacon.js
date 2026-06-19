/**
 * AttributionBeacon — Phase 39 Plan 03b (VIRAL-03).
 *
 * On first extension boot (after instanceId is generated), POST exactly once to
 * zero-api /attribution/match. The worker scans its 24h click ledger for an
 * IP+UA hash match against the /r/<code> visit and binds the install to a
 * referrer.
 *
 * Idempotency contract (W10):
 *   - settings.attributionMatchAttempted is the fired-once flag.
 *   - The flag is set to `true` BEFORE the fetch, then persisted, so a crashed
 *     or aborted call still counts as "tried" — prevents an infinite retry
 *     loop on every boot if the worker is unreachable.
 *   - Subsequent runOnce() calls short-circuit on the flag.
 *
 * Soft-fail per D-09: this beacon NEVER throws and NEVER blocks boot.
 *
 * On successful match, persists settings.referrerInstanceId + referrerCode
 * and fires a `referral_attributed` analytics event.
 */

import { Store } from '../store.js';

const WORKER_BASE =
    (typeof globalThis !== 'undefined' && globalThis.ZERO_WORKER_BASE) ||
    'https://zero-context-api.zerodata1.workers.dev';

export const AttributionBeacon = {
    /**
     * Fire /attribution/match exactly once per install. Idempotent.
     * @returns {Promise<{skipped:boolean, matched?:boolean, reason?:string, [k:string]:any}>}
     */
    async runOnce() {
        try {
            const settings = (Store.state && Store.state.settings) || {};
            if (settings.attributionMatchAttempted === true) {
                return { skipped: true, reason: 'already-attempted' };
            }

            const instanceId = settings.instanceId;
            if (!instanceId || typeof instanceId !== 'string' || !instanceId.startsWith('inst_')) {
                return { skipped: true, reason: 'no-instanceId' };
            }

            // Mark attempted BEFORE fetch — crashed/aborted call still counts as
            // "tried" (idempotency contract). The flag is persisted immediately
            // so a SW restart mid-fetch can't double-fire.
            Store.state.settings.attributionMatchAttempted = true;
            try {
                if (typeof Store.save === 'function') {
                    await Store.save();
                }
            } catch (e) {
                // Persist failure is non-fatal — in-memory flag still prevents
                // a second fire within this boot.
                console.log('[AttributionBeacon] flag persist failed (non-fatal):', e?.message);
            }

            const resp = await fetch(`${WORKER_BASE}/attribution/match`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ instanceId }),
            }).catch((e) => {
                console.log('[AttributionBeacon] fetch failed (soft-fail per D-09):', e?.message);
                return null;
            });

            if (!resp || !resp.ok) {
                return { skipped: false, matched: false, reason: 'fetch-failed-or-non-200' };
            }

            const data = await resp.json().catch(() => ({}));
            if (!data || !data.matched) {
                return { skipped: false, matched: false };
            }

            // Persist the binding.
            Store.state.settings.referrerInstanceId = data.referrer_instance_id || null;
            Store.state.settings.referrerCode = data.referrer_code || null;
            Store.state.settings.attributionMatchedAt = Date.now();
            try {
                if (typeof Store.save === 'function') {
                    await Store.save();
                }
            } catch (e) {
                console.log('[AttributionBeacon] save failed (non-fatal):', e?.message);
            }

            // Phase 48 — when the worker returned an extended trial, apply it to
            // local state and notify the welcome banner so the "30 days" copy
            // replaces the stale "7 days" copy without a reload.
            const trialExtended = !!(data.trial && data.trial.daysLimit === 30);
            if (data.trial) {
                try {
                    Store.applyEntitlement(data);
                } catch (e) {
                    console.log('[AttributionBeacon] applyEntitlement failed (non-fatal):', e?.message);
                }
                if (trialExtended && typeof globalThis !== 'undefined' && typeof globalThis.dispatchEvent === 'function') {
                    try {
                        globalThis.dispatchEvent(new CustomEvent('zero:trial-extended'));
                    } catch (_) { /* non-fatal */ }
                }
            }

            // Fire-and-forget analytics — Phase 40 D-15: route through canonical
            // analytics.track + EVENTS.REFERRAL_ATTRIBUTED with attribution_method='fingerprint'.
            try {
                const [{ analytics }, { EVENTS }] = await Promise.all([
                    import('../analytics.js'),
                    import('../analytics-events.js'),
                ]);
                analytics.track(EVENTS.REFERRAL_ATTRIBUTED, {
                    referrer_instance_id: data.referrer_instance_id,
                    referrer_code: data.referrer_code,
                    attribution_method: 'fingerprint',
                    trial_extended: trialExtended,
                });
            } catch (_) {
                /* analytics best-effort */
            }

            console.log('[AttributionBeacon] matched referrer', data.referrer_code);
            return { skipped: false, matched: true, ...data };
        } catch (err) {
            console.log('[AttributionBeacon] error (soft-fail):', err?.message);
            return { skipped: false, error: err?.message };
        }
    },
};
