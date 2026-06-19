/**
 * Pre-Session Contract (BEHV-10)
 *
 * Before the first trade of each session, asks the user to set limits
 * (max losses, max SOL loss, max time). Alerts reference the user's
 * own commitments — leveraging commitment-consistency bias (Cialdini 2006).
 */

import { Store } from '../store.js';

export const SessionContract = {
    isAccepted() {
        return Store.getActiveSession()?.sessionContract?.accepted === true;
    },

    getCommitments() {
        return Store.getActiveSession()?.sessionContract ?? {};
    },

    accept(maxLosses, maxLossSol, maxDurationMin, takeProfitSol, bankAtMultiple) {
        const session = Store.getActiveSession();
        if (!session) return;
        session.sessionContract = {
            maxLosses: maxLosses || null,
            maxLossSol: maxLossSol || null,
            maxDurationMin: maxDurationMin || null,
            // Upside pre-commitment (the "meaningful but not pushing" linchpin): win alerts quote
            // these back ("you said you'd bank a 3x") so the nudge is the trader's own sober voice.
            takeProfitSol: takeProfitSol || null,
            bankAtMultiple: bankAtMultiple || null,
            upsideHonored: false,
            accepted: true,
            skipped: false,
            acceptedAt: Date.now()
        };
    },

    skip() {
        const session = Store.getActiveSession();
        if (!session) return;
        session.sessionContract = { accepted: true, skipped: true, acceptedAt: Date.now() };
    },

    check() {
        const contract = this.getCommitments();
        if (!contract.accepted || contract.skipped) return null;
        const session = Store.getActiveSession();
        const violations = [];

        if (contract.maxLosses != null) {
            const streak = this._currentLossStreak();
            if (streak >= contract.maxLosses) {
                violations.push({
                    type: 'maxLosses',
                    message: `You said you'd stop at ${contract.maxLosses} losses. You're at ${streak}.`,
                    severity: 85
                });
            }
        }
        if (contract.maxLossSol != null && session) {
            const pnl = session.realized ?? session.realizedPnlSol ?? 0;
            if (pnl < 0 && Math.abs(pnl) >= contract.maxLossSol) {
                violations.push({
                    type: 'maxLoss',
                    message: `You set a max loss of ${contract.maxLossSol} SOL. You've lost ${Math.abs(pnl).toFixed(2)} SOL.`,
                    severity: 90
                });
            }
        }
        if (contract.maxDurationMin != null && session?.startTime) {
            const elapsed = (Date.now() - session.startTime) / 60000;
            if (elapsed >= contract.maxDurationMin) {
                violations.push({
                    type: 'maxDuration',
                    message: `You planned to trade for ${contract.maxDurationMin} min. It's been ${Math.round(elapsed)} min.`,
                    severity: 75
                });
            }
        }
        return violations.length > 0 ? violations : null;
    },

    /**
     * Upside commitment check — consumed by the win-side / PROTECT_GAINS alerts to switch to
     * intention-aware copy. ctx: { multiple?, sessionPnlSol? }. Returns null when no contract.
     */
    checkUpside(ctx = {}) {
        const c = this.getCommitments();
        if (!c.accepted || c.skipped) return null;
        const hasCommitment = !!(c.takeProfitSol || c.bankAtMultiple);
        if (!hasCommitment) return { hasCommitment: false, metBy: null, target: null, honored: !!c.upsideHonored };
        let metBy = null, target = null;
        if (c.takeProfitSol != null && (ctx.sessionPnlSol ?? -Infinity) >= c.takeProfitSol) {
            metBy = 'sol'; target = `+${c.takeProfitSol} SOL`;
        } else if (c.bankAtMultiple != null && (ctx.multiple ?? 0) >= c.bankAtMultiple) {
            metBy = 'x'; target = `${c.bankAtMultiple}x`;
        }
        return { hasCommitment: true, metBy, target, honored: !!c.upsideHonored };
    },

    markUpsideHonored() {
        const c = this.getCommitments();
        if (c && c.accepted) c.upsideHonored = true;
    },

    _currentLossStreak() {
        const trades = Object.values(Store.getActiveTrades() || {});
        const sorted = trades.filter(t => t.side === 'EXIT' || t.side === 'SELL')
            .sort((a, b) => (b.ts || b.createdAt || 0) - (a.ts || a.createdAt || 0));
        let streak = 0;
        for (const t of sorted) {
            if ((t.realizedPnl ?? t.pnl ?? 0) < 0) streak++;
            else break;
        }
        return streak;
    },

    renderCard(container) {
        return new Promise((resolve) => {
            const el = document.createElement('div');
            el.className = 'friction-confirm';
            el.innerHTML = `
                <div style="font-size:13px;font-weight:700;color:#f8fafc;margin-bottom:8px;">Set Your Session Limits</div>
                <div style="display:flex;flex-direction:column;gap:6px;margin-bottom:10px;">
                    <label style="font-size:11px;color:#94a3b8;">Max consecutive losses before pause
                        <input type="number" class="friction-input" data-field="losses" value="3" min="1" max="20" style="margin-top:2px;">
                    </label>
                    <label style="font-size:11px;color:#94a3b8;">Max loss (SOL)
                        <input type="number" class="friction-input" data-field="sol" placeholder="Optional" min="0" step="0.1" style="margin-top:2px;">
                    </label>
                    <label style="font-size:11px;color:#94a3b8;">Max session time (minutes)
                        <input type="number" class="friction-input" data-field="time" placeholder="Optional" min="5" step="5" style="margin-top:2px;">
                    </label>
                    <label style="font-size:11px;color:#5eead4;">If today goes well, I'll bank at…
                        <div style="display:flex;gap:6px;margin-top:2px;">
                            <input type="number" class="friction-input" data-field="banksol" placeholder="+SOL" min="0" step="0.1" style="flex:1;">
                            <input type="number" class="friction-input" data-field="bankx" placeholder="or Nx" min="1" step="0.5" style="flex:1;">
                        </div>
                    </label>
                </div>
                <div class="friction-btns">
                    <button class="friction-btn-primary" data-act="accept" style="background:rgba(20,184,166,0.15);border-color:rgba(20,184,166,0.3);color:#14b8a6;">Start Trading</button>
                    <button class="friction-btn-secondary" data-act="skip">Skip</button>
                </div>
            `;

            // Prevent platform hotkey interception
            el.querySelectorAll('input').forEach(input => {
                input.addEventListener('keydown', (e) => { e.stopPropagation(); });
            });

            el.querySelector('[data-act="accept"]').addEventListener('click', (e) => {
                e.stopPropagation();
                const losses = parseInt(el.querySelector('[data-field="losses"]').value) || null;
                const sol = parseFloat(el.querySelector('[data-field="sol"]').value) || null;
                const time = parseInt(el.querySelector('[data-field="time"]').value) || null;
                const banksol = parseFloat(el.querySelector('[data-field="banksol"]').value) || null;
                const bankx = parseFloat(el.querySelector('[data-field="bankx"]').value) || null;
                this.accept(losses, sol, time, banksol, bankx);
                el.remove();
                resolve();
            });

            el.querySelector('[data-act="skip"]').addEventListener('click', (e) => {
                e.stopPropagation();
                this.skip();
                el.remove();
                resolve();
            });

            container.appendChild(el);
        });
    }
};
