/**
 * Post-session debrief data model — Phase 52 Plan 02.
 *
 * PURE function: (session, trades, behavior) → DebriefModel. No Store reads, no
 * DOM. Shared substrate for the in-app recap-modal debrief (Surface 4) and the
 * email report (52-03). Selecting the session-adaptive hook here (not in the
 * templates) keeps the two surfaces from diverging.
 *
 * Hook thresholds (D-12, locked):
 *   giveback:   peakGainSol > 0.1 AND givebackPct > 40
 *   best_win:   bestWinSol > 0.05
 *   percentile: fallback
 *
 * `isFreeUser` is intentionally NOT computed here (the model is pure and tier is
 * derived via Store). The caller (recap-modal / worker) sets it. We return null
 * so a forgotten assignment fails visibly rather than silently gating everyone.
 */

/**
 * @param {object} session  Active session (peakEquity, startEquity, equity, realized, disciplineScore, tradeCount, equityHistory, startTime, endTime, id)
 * @param {object} trades   Trade fill map (keyed by id) — values carry { side, realizedPnlSol, ts, symbol }
 * @param {object} behavior Behavioral analytics state (tiltFrequency, panicSells, fomoTrades, protectGainsFrequency)
 * @returns {object} DebriefModel
 */
export function computeDebriefModel(session, trades, behavior) {
    const s = session || {};
    const b = behavior || {};
    const tradesArr = Object.values(trades || {}).sort((a, b2) => (a?.ts || 0) - (b2?.ts || 0));
    const sells = tradesArr.filter((t) => t && t.side === 'SELL');

    // Peak-vs-close giveback (give-back hook — D-12)
    const peakEquity = s.peakEquity || s.startEquity || s.balance || 10;
    const closeEquity = (s.equity ?? s.balance ?? 10);
    const startEquity = s.startEquity || s.balance || 10;
    const givebackSol = Math.max(0, peakEquity - closeEquity);
    const peakGainSol = Math.max(0, peakEquity - startEquity);
    const givebackPct = peakGainSol > 0 ? (givebackSol / peakGainSol) * 100 : 0;

    // Best single win (biggest-win hook — D-12)
    const bestWinSol = sells.length
        ? Math.max(0, ...sells.map((t) => t.realizedPnlSol || 0))
        : 0;

    const disciplineScore = s.disciplineScore != null ? s.disciplineScore : 100;

    // Hook selection (D-12)
    let hookType;
    if (peakGainSol > 0.1 && givebackPct > 40) {
        hookType = 'giveback';
    } else if (bestWinSol > 0.05) {
        hookType = 'best_win';
    } else {
        hookType = 'percentile';
    }

    const startTime = s.startTime || s.endTime || Date.now();
    const endTime = s.endTime || Date.now();
    const durationMin = Math.max(0, Math.floor((endTime - startTime) / 60000));

    return {
        sessionId: s.id,
        startTime,
        endTime,
        durationMin,

        // Core metrics
        realizedSol: s.realized || 0,
        disciplineScore,
        tradeCount: s.tradeCount || tradesArr.length,

        // Peak / giveback
        peakEquitySol: peakEquity,
        startEquitySol: startEquity,
        closeEquitySol: closeEquity,
        peakGainSol,
        givebackSol,
        givebackPct,

        // Best win
        bestWinSol,

        // Behavioral pattern counts
        tiltFrequency: b.tiltFrequency || 0,
        panicSells: b.panicSells || 0,
        fomoTrades: b.fomoTrades || 0,
        protectGainsFrequency: b.protectGainsFrequency || 0,

        // Equity curve (for blur / curve rendering)
        equityHistory: s.equityHistory || [],

        // Hook selection
        hookType,

        // Gating — resolved at render time by the caller (tier derivation). Not hard-coded.
        isFreeUser: null,
    };
}
