/**
 * ZERO Referral System
 *
 * Client-side referral code management. Codes are generated and verified
 * server-side via the Cloudflare Worker.
 */

import { Store } from './store.js';

const API_BASE = 'https://zero-context-api.zerodata1.workers.dev';

export const Referral = {
    // H6: Mutex flags to prevent concurrent async operations
    _generating: false,
    _checking: false,

    async generateCode() {
        if (!Store.state?.settings) return { ok: false, error: 'Store not ready' };
        if (this._generating) return { ok: false, error: 'Already generating' };

        const instanceId = Store.state?.settings?.instanceId;
        if (!instanceId) return { ok: false, error: 'Instance ID required' };

        // H1: Ensure referral state exists before accessing
        this._ensureReferralState();

        if (Store.state.settings.referral.code) {
            return { ok: true, code: Store.state.settings.referral.code, shareUrl: this.getShareUrl() };
        }

        this._generating = true;
        try {
            const resp = await fetch(`${API_BASE}/referral/generate`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ instanceId }),
            });

            if (!resp.ok) {
                const body = await resp.json().catch(() => ({}));
                return { ok: false, error: body.error || `HTTP ${resp.status || 'Unknown'}` };
            }

            const data = await resp.json();
            if (data.code) {
                Store.state.settings.referral.code = data.code;
                Store.state.settings.referral.shareUrl = data.shareUrl || null;
                await Store.save();
                return { ok: true, code: data.code, shareUrl: data.shareUrl };
            }

            return { ok: false, error: 'No code returned' };
        } catch (e) {
            console.warn('[Referral] Generate failed:', e);
            return { ok: false, error: e.message };
        } finally {
            this._generating = false;
        }
    },

    /**
     * Called from license.js + store.js applyEntitlement when tier becomes 'elite'.
     * Fire-and-forget: silently generates a referral code so it is ready when the user
     * opens the dashboard. Skips if a code already exists. Never throws — caller can
     * safely ignore the return value.
     */
    async autoGenerateOnEliteActivation() {
        try {
            // Skip if code already exists
            const existing = Store.state?.settings?.referral?.code;
            if (existing) {
                console.log('[Referral] Auto-gen skipped — code already exists:', existing);
                return;
            }
            // Skip if instanceId not yet available
            const instanceId = Store.state?.settings?.instanceId;
            if (!instanceId) {
                console.log('[Referral] Auto-gen skipped — no instanceId yet');
                return;
            }
            console.log('[Referral] Auto-generating code at Elite activation');
            const result = await this.generateCode();
            if (result.ok) {
                console.log('[Referral] Auto-gen success:', result.code);
            } else {
                console.warn('[Referral] Auto-gen failed (non-fatal):', result.error);
            }
        } catch (e) {
            console.warn('[Referral] Auto-gen threw (non-fatal):', e);
        }
    },

    async redeemCode(code) {
        if (!code || typeof code !== 'string') return { ok: false, error: 'Invalid code' };
        if (!Store.state?.settings) return { ok: false, error: 'Store not ready' };

        this._ensureReferralState();

        if (Store.state.settings.referral.referredBy) {
            return { ok: false, error: 'Already have a referral' };
        }

        try {
            const resp = await fetch(`${API_BASE}/referral/redeem`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    code,
                    clientId: Store.state?.settings?.instanceId || 'unknown',
                }),
            });

            if (!resp.ok) {
                const body = await resp.json().catch(() => ({}));
                return { ok: false, error: body.error || `HTTP ${resp.status || 'Unknown'}` };
            }

            const data = await resp.json();
            if (data.ok) {
                Store.state.settings.referral.referredBy = code;
                Store.state.settings.referral.redeemedAt = Date.now();
                await Store.save();
                return { ok: true };
            }

            return { ok: false, error: data.error || 'Redemption failed' };
        } catch (e) {
            console.warn('[Referral] Redeem failed:', e);
            return { ok: false, error: e.message };
        }
    },

    async checkStatus() {
        if (!Store.state?.settings) return { ok: false, count: 0 };
        if (this._checking) return { ok: false, count: Store.state.settings.referral?.referralCount || 0 };

        const instanceId = Store.state?.settings?.instanceId;
        if (!instanceId) return { ok: false, count: 0 };

        this._checking = true;
        try {
            const resp = await fetch(`${API_BASE}/referral/stats?instanceId=${encodeURIComponent(instanceId)}`);
            if (!resp.ok) return { ok: false, count: Store.state.settings.referral?.referralCount || 0 };

            const data = await resp.json();
            if (data.ok) {
                this._ensureReferralState();
                Store.state.settings.referral.referralCount = data.totalReferrals || 0;
                Store.state.settings.referral.lastChecked = Date.now();
                if (data.code && !Store.state.settings.referral.code) {
                    Store.state.settings.referral.code = data.code;
                }
                await Store.save();
            }

            return { ok: true, count: data.totalReferrals || 0, daysEarned: data.daysEarned || 0 };
        } catch (e) {
            return { ok: false, count: Store.state.settings.referral?.referralCount || 0 };
        } finally {
            this._checking = false;
        }
    },

    getShareUrl() {
        const ref = Store.state?.settings?.referral;
        if (!ref?.code) return null;
        return ref.shareUrl || `https://get-zero.xyz/ref/${ref.code}`;
    },

    getStatus() {
        const ref = Store.state?.settings?.referral;
        return {
            hasCode: !!ref?.code,
            code: ref?.code || null,
            referralCount: ref?.referralCount || 0,
            referredBy: ref?.referredBy || null,
            shareUrl: this.getShareUrl(),
        };
    },

    // M9: Made async, await Store.save()
    async checkUrlForReferral() {
        try {
            if (!Store.state?.settings) return;
            const params = new URLSearchParams(window.location.search);
            const ref = params.get('ref');
            if (ref && !Store.state.settings.referral?.referredBy) {
                this._ensureReferralState();
                Store.state.settings.referral.pendingCode = ref;
                await Store.save();
                console.log(`[Referral] Pending referral code captured: ${ref}`);
            }
        } catch (_) { /* URL parsing not available */ }
    },

    // H1: Guard against Store.state.settings being null
    _ensureReferralState() {
        if (!Store.state?.settings) return;
        if (!Store.state.settings.referral) {
            Store.state.settings.referral = {
                code: null, referredBy: null, referralCount: 0,
                lastChecked: null, pendingCode: null, redeemedAt: null,
            };
        }
    },
};
