/**
 * Self-Exclusion (BEHV-13)
 *
 * Voluntary lockout — "Lock me out for 30 min."
 * Hides Buy HUD, shows countdown. Override requires 60-second countdown.
 * State persists via chrome.storage through Store.save().
 */

import { Store } from '../store.js';

export const SelfExclusion = {
    async lock(durationMs = 1800000) {
        const lockout = {
            active: true,
            expiresAt: Date.now() + durationMs,
            reason: 'voluntary',
            lockedAt: Date.now()
        };
        Store.state.lockout = lockout;
        await Store.save();
    },

    isLocked() {
        const lockout = Store.state?.lockout;
        if (!lockout?.active) return false;
        if (Date.now() >= lockout.expiresAt) {
            this.unlock();
            return false;
        }
        return true;
    },

    getRemainingMs() {
        const lockout = Store.state?.lockout;
        if (!lockout?.active) return 0;
        return Math.max(0, lockout.expiresAt - Date.now());
    },

    async unlock() {
        if (Store.state.lockout) {
            Store.state.lockout.active = false;
        }
        await Store.save();
    },

    async requestEarlyUnlock(container) {
        return new Promise((resolve) => {
            let remaining = 60;
            const el = document.createElement('div');
            el.className = 'self-exclusion-unlock';
            el.innerHTML = `
                <div class="se-title">Early Unlock</div>
                <div class="se-countdown">${remaining}s</div>
                <div class="se-msg">Wait to unlock. This friction is intentional.</div>
                <button class="se-cancel friction-btn-secondary">Cancel</button>
            `;
            container.appendChild(el);

            const countdownEl = el.querySelector('.se-countdown');
            const cancelBtn = el.querySelector('.se-cancel');
            cancelBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                clearInterval(timer);
                el.remove();
                resolve(false);
            });

            const timer = setInterval(() => {
                remaining--;
                countdownEl.textContent = remaining + 's';
                if (remaining <= 0) {
                    clearInterval(timer);
                    el.innerHTML = `
                        <div class="se-title">Ready to Unlock</div>
                        <button class="se-unlock-btn friction-btn-primary" style="background:rgba(20,184,166,0.15);border-color:rgba(20,184,166,0.3);color:#14b8a6;">Unlock & Resume Trading</button>
                        <button class="se-cancel friction-btn-secondary" style="margin-top:6px;">Stay Locked Out</button>
                    `;
                    el.querySelector('.se-unlock-btn').addEventListener('click', (e) => {
                        e.stopPropagation();
                        this.unlock();
                        el.remove();
                        resolve(true);
                    });
                    el.querySelector('.se-cancel').addEventListener('click', (e) => {
                        e.stopPropagation();
                        el.remove();
                        resolve(false);
                    });
                }
            }, 1000);
        });
    }
};
