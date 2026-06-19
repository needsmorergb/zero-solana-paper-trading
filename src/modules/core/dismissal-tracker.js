/**
 * Dismissal Tracker (BEHV-11)
 *
 * Records dismissed alerts and correlates with subsequent trade outcomes.
 * Uses Motivational Interviewing framing — no shaming, present user's own data.
 */

import { Store } from '../store.js';

export const DismissalTracker = {
    record(triggerId) {
        const session = Store.getActiveSession();
        if (!session) return;
        if (!session.dismissalHistory) session.dismissalHistory = [];
        session.dismissalHistory.push({
            triggerId,
            dismissedAt: Date.now(),
            outcomeChecked: false,
            outcome: null
        });
    },

    checkOutcomes(latestTrade) {
        const session = Store.getActiveSession();
        if (!session?.dismissalHistory) return null;
        const results = [];

        for (const d of session.dismissalHistory) {
            if (d.outcomeChecked) continue;
            const elapsed = Date.now() - d.dismissedAt;
            if (elapsed > 300000) {
                d.outcomeChecked = true;
                continue;
            }

            const pnl = latestTrade.realizedPnl ?? latestTrade.pnl ?? 0;
            if (pnl < 0) {
                d.outcomeChecked = true;
                d.outcome = pnl;
                d.outcomeTradeId = latestTrade.id;

                const allDismissals = session.dismissalHistory.filter(
                    h => h.triggerId === d.triggerId && h.outcomeChecked
                );
                const correct = allDismissals.filter(h => h.outcome != null && h.outcome < 0);
                const accuracy = allDismissals.length > 0
                    ? Math.round((correct.length / allDismissals.length) * 100)
                    : 0;

                results.push({
                    triggerId: d.triggerId,
                    loss: pnl,
                    accuracy,
                    total: allDismissals.length
                });
            }
        }
        return results.length > 0 ? results : null;
    },

    formatFollowUp(result) {
        const label = result.triggerId.toUpperCase().replace(/_/g, ' ');
        const loss = Math.abs(result.loss).toFixed(2);
        let msg = `The ${label} alert you dismissed was followed by -${loss} SOL.`;
        if (result.total >= 3) {
            msg += ` ${label} alerts have been right ${result.accuracy}% of the time for you.`;
        }
        return msg;
    }
};
