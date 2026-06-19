// Session-Close Uploader
// Captures raw trades + equity curve on session end (paper or shadow)
// and enqueues a persistent payload for background.js to upload.

import { Store } from './store.js';

// Same base URL as background.js endpoints
const WORKER_BASE = 'https://zero-context-api.zerodata1.workers.dev';

export const SessionCloseUploader = {
    /**
     * Build the payload for a session that just ended.
     * Called BEFORE Store.startNewSession resets state.
     *
     * @param {Object} closingSession - The session object being closed
     * @param {Object} tradesMap - Map of trade ID -> trade object (paper or shadow)
     * @param {Object} behavior - Behavior state for the closing session
     * @param {string} mode - 'paper' | 'shadow'
     */
    async captureSessionSnapshot(closingSession, tradesMap, behavior, mode) {
        try {
            if (!closingSession || !closingSession.id) return;

            const tradeIds = Array.isArray(closingSession.trades) ? closingSession.trades : [];
            const trades = tradeIds
                .map(id => tradesMap?.[id])
                .filter(Boolean)
                .map(t => ({
                    id: t.id,
                    ts: t.ts,
                    side: t.side,
                    symbol: t.symbol,
                    mint: t.mint || null,                          // Phase 10: cross-token analysis
                    solAmount: t.solAmount || 0,
                    realizedPnlSol: t.realizedPnlSol || 0,
                    holdTimeMs: t.holdTime || t.holdTimeMs || 0,
                    marketCapUsdAtFill: t.marketCapUsdAtFill || 0, // Phase 10: MCap bucket analysis
                }));

            const payload = {
                instanceId: Store.state?.settings?.instanceId || null,
                sessionId: closingSession.id,
                mode,
                startTime: closingSession.startTime || closingSession.startedAt || null,
                endTime: Date.now(),
                realizedPnlSol: closingSession.realized || 0,
                disciplineScore: closingSession.disciplineScore || 100,
                // Phase 52 (52-02): debrief fields so the worker can build the email report.
                peakEquity: closingSession.peakEquity ?? null,
                startEquity: closingSession.startEquity ?? null,
                protectGainsFrequency: (behavior && behavior.protectGainsFrequency) || 0,
                equityHistory: Array.isArray(closingSession.equityHistory) ? closingSession.equityHistory.slice(-50) : [],
                trades,
                behavior: behavior || {},
                // Tier is DERIVED (Phase 50 removed settings.tier). Use isPaidElite() — the
                // conversion-target gate the 52-03 report uses for free-vs-Elite detail.
                tier: (Store && typeof Store.isPaidElite === 'function' && Store.isPaidElite()) ? 'paid' : 'free',
            };

            await Store.enqueueSessionClose(payload);
            console.log(`[SessionClose] Queued ${mode} session ${closingSession.id} (${trades.length} trades)`);

            // Notify background service worker to drain NOW (best-effort)
            try {
                chrome.runtime.sendMessage({ type: 'SESSION_CLOSE_DRAIN' });
            } catch (_) { /* ignore — SW may be offline */ }
        } catch (err) {
            console.warn('[SessionClose] captureSessionSnapshot failed:', err);
        }
    },
};
