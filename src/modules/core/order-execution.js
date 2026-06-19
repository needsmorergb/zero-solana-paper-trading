import { Market } from "./market.js";
import { PnlCalculator } from "./pnl-calculator.js";
import { Store } from "../store.js";
import { Analytics } from "./analytics.js";
import { CoachTips } from "../ui/coach-tips.js";
import { AfterActionReview } from "../ui/after-action-review.js";
import { EliteNudge } from "../ui/elite-nudge.js";
import { ElitePreviewCallout } from "../ui/elite-preview-callout.js";
import { Dashboard } from "../ui/dashboard.js";

export const OrderExecution = {
  // ENTRY Action
  // tokenInfo arg matches existing UI signature but we rely on Market.currentMint for truth
  // clickTs: timestamp captured at button click for accurate marker placement
  // priceSnapshot: { priceUsd, marketCap, source, mint, symbol } captured at clickTs.
  //   When present, the snapshot is used as the fill price (paper-trade fidelity:
  //   the user fills at the price they clicked, NOT at the post-gate price).
  async buy(solAmount, strategy = "MANUAL", tokenInfo = null, tradePlan = null, clickTs = null, priceSnapshot = null) {
    const state = Store.state;
    if (!state?.settings?.enabled) return { success: false, error: "ZERØ is disabled" };

    // Prefer snapshot mint to guard against the user navigating tokens mid-gate.
    const mint = priceSnapshot?.mint || Market.currentMint;
    const priceUsd = priceSnapshot?.priceUsd ?? Market.getExecutionPrice();
    const symbol = priceSnapshot?.symbol || Market.currentSymbol || "UNKNOWN";
    const marketCapForFill = priceSnapshot?.marketCap ?? Market.marketCap;

    if (!mint) return { success: false, error: "No active token context" };
    if (solAmount <= 0) return { success: false, error: "Invalid SOL amount" };
    if (priceUsd <= 0) return { success: false, error: `Price not available (${priceUsd})` };

    // Diagnostic: log price source at trade time + snapshot drift if applicable
    const tickAge = Date.now() - Market.lastTickTs;
    const livePrice = Market.getExecutionPrice();
    const driftPct = priceSnapshot && livePrice > 0 ? ((livePrice - priceUsd) / priceUsd) * 100 : 0;
    console.log(
      `[EXEC] BUY DIAG: price=$${priceUsd}, mcap=$${marketCapForFill}, source=${priceSnapshot?.source || Market.lastSource}, tickAge=${tickAge}ms, snapshot=${!!priceSnapshot}, drift=${driftPct.toFixed(2)}%`
    );

    // PnL Logic
    const solUsd = PnlCalculator.getSolPrice();
    const buyUsd = solAmount * solUsd;
    const qtyDelta = buyUsd / priceUsd;

    // Init position if new
    if (!state.positions[mint]) {
      state.positions[mint] = {
        mint,
        symbol,
        qtyTokens: 0,
        costBasisUsd: 0,
        avgCostUsdPerToken: 0,
        realizedPnlUsd: 0,
        totalSolSpent: 0, // Legacy tracking
        entryMarketCapUsdReference: null,
        lastMarkPriceUsd: priceUsd,
        ts: Date.now(),
      };
    }

    const pos = state.positions[mint];

    // Update WAC
    pos.qtyTokens += qtyDelta;
    pos.costBasisUsd += buyUsd;
    pos.totalSolSpent += solAmount; // Legacy
    pos.avgCostUsdPerToken = pos.qtyTokens > 0 ? pos.costBasisUsd / pos.qtyTokens : 0;

    // Weighted average entry MC (matches content.source.js pattern)
    if (marketCapForFill > 0) {
      const oldSolSpent = pos.totalSolSpent - solAmount;
      if (pos.entryMarketCapUsdReference === null || oldSolSpent <= 0) {
        pos.entryMarketCapUsdReference = marketCapForFill;
      } else {
        pos.entryMarketCapUsdReference =
          (oldSolSpent * pos.entryMarketCapUsdReference + solAmount * marketCapForFill) / pos.totalSolSpent;
      }
    }

    console.log(
      `[EXEC] BUY ${symbol}: +${qtyDelta.toFixed(2)} ($${buyUsd.toFixed(2)}) @ $${priceUsd}`
    );

    const fillData = {
      side: "BUY",
      mint,
      symbol,
      solAmount,
      usdNotional: buyUsd,
      qtyTokensDelta: qtyDelta,
      fillPriceUsd: priceUsd,
      marketCapUsdAtFill: marketCapForFill,
      priceSource: priceSnapshot?.source || Market.lastSource || "unknown",
      strategy,
      ...(tradePlan || {}),
    };

    const fillId = this.recordFill(state, fillData, clickTs);

    // Deduct SOL from session balance
    state.session.balance -= solAmount;

    // Discipline scoring + event logging (matching shadow-trade-ingestion pattern)
    let discResult = null;
    try {
      const trade = state.trades[fillId];
      if (trade) {
        discResult = Analytics.calculateDiscipline(trade, state);
        Analytics.logTradeEvent(state, trade);
        Analytics.detectBuyPatterns(trade, state); // FOMO + SUNK_COST (BUY-side; were dead before)
      }
    } catch (e) {
      console.warn("[OrderExecution] Analytics error (BUY):", e);
    }

    await Store.save();

    // Show Elite Preview End modal after save completes (avoids race)
    if (state._showPreviewEndModal) {
      delete state._showPreviewEndModal;
      import('../ui/elite-preview-end.js').then(m => m.ElitePreviewEnd.show()).catch(() => {});
      // Analytics: preview window closed — fire and forget
      const _ep = state.settings?.elitePreview;
      if (_ep) {
        Promise.all([import('../analytics-events.js'), import('../analytics.js')])
          .then(([{ EVENTS }, { analytics }]) => {
            analytics.track(EVENTS.ELITE_PREVIEW_COMPLETED, {
              trades_used: _ep.tradesUsed,
              is_bonus_round: _ep.tradesUsed > 5,
            });
          })
          .catch(() => {});
      }
    }

    // Discipline penalty toast (before general coach tips to avoid rate limit conflict)
    try {
      if (discResult?.penalty > 0) CoachTips.showDisciplinePenalty(discResult.penalty, discResult.reasons);
    } catch (_) {}

    // Check behavioral triggers for Coach Tips
    try {
      CoachTips.checkTriggers({ side: 'BUY', solAmount });
    } catch (e) { /* Coach tips should not block trade */ }

    return { success: true, message: `Bought ${symbol}`, trade: { id: fillId } };
  },

  // EXIT Action
  // clickTs: timestamp captured at button click for accurate marker placement
  // priceSnapshot: { priceUsd, marketCap, source, mint, symbol } captured at clickTs.
  //   When present, the sell fills at the snapshot price (paper-trade fidelity).
  async sell(percent, strategy = "MANUAL", tokenInfo = null, clickTs = null, priceSnapshot = null) {
    const state = Store.state;
    if (!state?.settings?.enabled) return { success: false, error: "ZERØ is disabled" };

    const mint = priceSnapshot?.mint || Market.currentMint;
    // Use snapshot price when available so sell proceeds match the price the user clicked at,
    // not the post-gate price. Falls back to live execution price if no snapshot.
    const priceUsd = priceSnapshot?.priceUsd ?? Market.getExecutionPrice();
    const symbol = priceSnapshot?.symbol || Market.currentSymbol || "UNKNOWN";
    const marketCapForFill = priceSnapshot?.marketCap ?? Market.marketCap;

    if (!mint) return { success: false, error: "No active token context" };
    if (!state.positions[mint] || state.positions[mint].qtyTokens <= 0)
      return { success: false, error: "No open position" };

    const pos = state.positions[mint];

    // Diagnostic: log price source and position state at sell time + snapshot drift
    const tickAge = Date.now() - Market.lastTickTs;
    const livePrice = Market.getExecutionPrice();
    const driftPct = priceSnapshot && livePrice > 0 ? ((livePrice - priceUsd) / priceUsd) * 100 : 0;
    console.log(
      `[EXEC] SELL DIAG: price=$${priceUsd}, mcap=$${marketCapForFill}, source=${priceSnapshot?.source || Market.lastSource}, tickAge=${tickAge}ms, snapshot=${!!priceSnapshot}, drift=${driftPct.toFixed(2)}%`
    );
    console.log(
      `[EXEC] SELL DIAG: avgCost=$${pos.avgCostUsdPerToken}, qty=${pos.qtyTokens}, costBasis=$${pos.costBasisUsd}`
    );

    // Percent defaults to 100
    const pct =
      percent === undefined || percent === null ? 100 : Math.min(Math.max(percent, 0), 100);

    // qtyDelta = clamp(qty * pct/100, 0, qty)
    const rawDelta = pos.qtyTokens * (pct / 100);
    const qtyDelta = Math.min(rawDelta, pos.qtyTokens);

    if (qtyDelta <= 0) return { success: false, error: "Zero quantity exit" };

    const proceedsUsd = qtyDelta * priceUsd;

    // WAC Close Math
    // costRemovedUsd = qtyDelta * avgCostUsdPerToken
    // realizedPnlUsd += proceedsUsd - costRemovedUsd

    const costRemovedUsd = qtyDelta * pos.avgCostUsdPerToken;
    const pnlEventUsd = proceedsUsd - costRemovedUsd;

    pos.realizedPnlUsd += pnlEventUsd;
    pos.qtyTokens -= qtyDelta;
    pos.costBasisUsd -= costRemovedUsd;

    // Legacy SOL tracking adjustment (Approximate)
    const solUsd = PnlCalculator.getSolPrice();
    pos.totalSolSpent -= costRemovedUsd / solUsd;

    // Track if position is fully closed for AAR
    const positionFullyClosed = pos.qtyTokens < 0.000001;
    const holdTime = positionFullyClosed ? Date.now() - pos.ts : 0;
    const entryPrice = pos.avgCostUsdPerToken; // Capture before reset
    const positionCostSol = costRemovedUsd / solUsd; // SOL cost basis for AAR

    if (positionFullyClosed) {
      // Close Position
      pos.qtyTokens = 0;
      pos.costBasisUsd = 0;
      pos.avgCostUsdPerToken = 0;
      pos.totalSolSpent = 0;
      pos.entryMarketCapUsdReference = null;
      pos.alertedGreenToRed = false; // Clear alert flag so future positions can trigger alerts
    }

    console.log(
      `[EXEC] SELL ${symbol}: -${qtyDelta.toFixed(2)} ($${proceedsUsd.toFixed(2)}) PnL: $${pnlEventUsd.toFixed(2)}`
    );

    // Convert to SOL for session tracking
    const proceedsSol = proceedsUsd / solUsd;
    const pnlEventSol = pnlEventUsd / solUsd;

    const fillData = {
      side: "SELL",
      mint,
      symbol,
      percent: pct,
      qtyTokensDelta: -qtyDelta,
      proceedsUsd,
      fillPriceUsd: priceUsd,
      marketCapUsdAtFill: marketCapForFill,
      priceSource: priceSnapshot?.source || Market.lastSource || "unknown",
      strategy,
      realizedPnlSol: pnlEventSol,
    };

    const fillId = this.recordFill(state, fillData, clickTs);

    // Update session balance (add back SOL proceeds from sale)
    state.session.balance += proceedsSol;

    // Track realized PnL in session
    state.session.realized = (state.session.realized || 0) + pnlEventSol;
    console.log(`[EXEC] SELL SESSION: realized=${state.session.realized.toFixed(6)} SOL, pnlEvent=${pnlEventSol.toFixed(6)} SOL, balance=${state.session.balance.toFixed(6)} SOL`);

    // Update win/loss streaks via Analytics. Thread cost basis / ROI / entry time so the win-onset
    // (EUPHORIA multiple) and PANIC (fast-stop) detectors have what they need.
    try {
      const _costSol = solUsd > 0 ? costRemovedUsd / solUsd : 0;
      const _roiPct = costRemovedUsd > 0 ? (pnlEventUsd / costRemovedUsd) * 100 : null;
      Analytics.updateStreaks(
        {
          side: "SELL",
          realizedPnlSol: pnlEventSol,
          mint,
          symbol,
          costSol: _costSol,
          roiPct: _roiPct,
          entryTs: pos.ts || null,
          ts: Date.now(),
        },
        state
      );
    } catch (e) {
      /* Analytics should not block trade recording */
    }

    // Discipline scoring + event logging (matching shadow-trade-ingestion pattern)
    let discResult = null;
    try {
      const trade = state.trades[fillId];
      if (trade) {
        discResult = Analytics.calculateDiscipline(trade, state);
        Analytics.logTradeEvent(state, trade);
      }
    } catch (e) {
      console.warn("[OrderExecution] Analytics error (SELL):", e);
    }

    await Store.save();

    // After SELL: check if last paper position just closed — fire deferred expiry modal if pending
    this._maybeFirePendingExpiry();

    // Show Elite Preview End modal after save completes (avoids race)
    if (state._showPreviewEndModal) {
      delete state._showPreviewEndModal;
      import('../ui/elite-preview-end.js').then(m => m.ElitePreviewEnd.show()).catch(() => {});
      // Analytics: preview window closed — fire and forget
      const _ep = state.settings?.elitePreview;
      if (_ep) {
        Promise.all([import('../analytics-events.js'), import('../analytics.js')])
          .then(([{ EVENTS }, { analytics }]) => {
            analytics.track(EVENTS.ELITE_PREVIEW_COMPLETED, {
              trades_used: _ep.tradesUsed,
              is_bonus_round: _ep.tradesUsed > 5,
            });
          })
          .catch(() => {});
      }
    }

    // Discipline penalty toast
    try {
      if (discResult?.penalty > 0) CoachTips.showDisciplinePenalty(discResult.penalty, discResult.reasons);
    } catch (_) {}

    // Check behavioral triggers for Coach Tips
    try {
      CoachTips.checkTriggers({ side: 'SELL', solAmount: proceedsSol, realizedPnlSol: pnlEventSol });
    } catch (e) { /* Coach tips should not block trade */ }

    // Loss-pitch paywall trigger (Stage 7 #1): after a realized loss with
    // ignored Elite alerts, fire the dedicated loss-pitch modal. Once per
    // session, free-tier only, non-trivial losses only. Wrapped in try/catch
    // so analytics/paywall failures NEVER break trade settlement.
    try {
      // eslint-disable-next-line no-restricted-syntax -- preview-ok: Elite preview already gets alerts; don't insult them with loss pitch
      const isEliteish = Store.isElite();
      if (
        pnlEventSol < -0.05 &&
        !isEliteish &&
        !state.session?._lossPitchFiredThisSession
      ) {
        let summary = null;
        try {
          summary = Analytics.generateAlertAccuracySummary?.(state);
        } catch (_) { /* analytics fail-soft */ }

        // Fallback: synthesize a minimal summary from coachingHistory if the
        // strict (>=2 outcomes) gate returned null but at least one alert
        // has been confirmed correct this session.
        if (!summary) {
          let correct = 0;
          const history = state?.coachingHistory || {};
          for (const tracker of Object.values(history)) {
            correct += tracker?.correctWarnings || 0;
          }
          if (correct >= 1) {
            summary = { correctWarnings: correct, accuracyPct: 100, alertsFired: correct, falseAlarms: 0 };
          }
        }

        if (summary && summary.correctWarnings >= 1) {
          // Set gate BEFORE the modal shows so a Store.save failure can't
          // result in a double-fire.
          state.session._lossPitchFiredThisSession = true;
          try { await Store.save(); } catch (_) { /* gate persistence non-critical */ }
          import('../ui/paywall.js').then(({ Paywall }) => {
            Paywall.showLossBasedCTA(summary, Math.abs(pnlEventSol));
          }).catch((e) => {
            console.warn('[OrderExecution] Loss-pitch Paywall load failed:', e?.message || e);
          });
        }
      }
    } catch (e) {
      console.warn('[OrderExecution] Loss-pitch trigger error (non-fatal):', e?.message || e);
    }

    // Show After Action Review if position fully closed (Elite only)
    if (positionFullyClosed) {
      try {
        AfterActionReview.show({
          symbol,
          entryPrice,
          exitPrice: priceUsd,
          size: positionCostSol,
          holdTime,
          realizedPnl: pnlEventSol
        });
      } catch (e) { /* AAR should not block trade */ }

      // Check for Elite Nudge (one-time for skipped users)
      try {
        EliteNudge.checkAndShow();
      } catch (e) { /* Elite nudge should not block trade */ }
    }

    return { success: true, message: `Sold ${pct}% ${symbol}`, trade: { id: fillId } };
  },

  // Tagging (Emotion/Notes)
  async tagTrade(tradeId, updates) {
    const state = Store.state;
    const fill = state.fills ? state.fills.find((f) => f.id === tradeId) : null;
    if (fill) {
      Object.assign(fill, updates);
      await Store.save();
      return true;
    }
    return false;
  },

  // clickTs: optional timestamp from button click for accurate marker placement
  recordFill(state, fillData, clickTs = null) {
    if (!state.fills) state.fills = [];
    if (!state.trades) state.trades = {};
    const id = Date.now().toString(36) + Math.random().toString(36).substr(2, 5);

    // Capture market snapshot at trade time for behavioral-market correlation
    const marketCtx = Market.context;
    const marketSnapshot = marketCtx ? {
      volume24h: marketCtx.vol24h || 0,
      priceChange24h: marketCtx.priceChange24h || 0,
      marketCap: Market.marketCap || 0,
      liquidity: marketCtx.liquidityUsd || 0,
    } : null;

    const fill = {
      id,
      ts: clickTs || Date.now(), // Use click timestamp if provided
      ...fillData,
      marketSnapshot,
    };
    state.fills.unshift(fill);
    state.trades[id] = fill;

    // Track in session
    if (state.session) {
      if (!state.session.trades) state.session.trades = [];
      state.session.trades.push(id);
      state.session.tradeCount = (state.session.tradeCount || 0) + 1;
      // Update activity timestamp
      state.session.lastActivityTs = Date.now();
    }

    // Cap history (e.g. 500)
    if (state.fills.length > 500) state.fills.pop();

    // Auto-dismiss the first-open callout if still showing
    try { ElitePreviewCallout.autoDismiss(); } catch (_) {}

    // Check Elite Preview trade count (only BUY entries count, not SELLs).
    // v3.4.4 single-budget model: limit default is 10 (was 5) and shadow BUYs
    // tick the same counter via shadow-trade-ingestion.
    const ep = state.settings?.elitePreview;
    if (ep?.active && fillData.side === "BUY") {
      const limit = state.settings?.remoteConfig?.elitePreview?.tradesLimit ?? ep.tradesLimit ?? 10;
      ep.tradesUsed = (ep.tradesUsed || 0) + 1;

      // Auto-open Dashboard on 2nd BUY during Elite Preview (once only).
      // Mode-aware (v3.4.4): only auto-open if the current trade is in PAPER
      // context. If user is in SHADOW mode, defer — opening Dashboard mid
      // on-chain observation is jarring. The mode-manager picks up
      // dashboardAutoOpenPending on the next switch back to paper.
      const currentMode = state.settings?.tradingMode || 'paper';
      const isPaperContext = currentMode === 'paper' || currentMode === 'paper-elite';
      if (ep.tradesUsed === 2 && !ep.dashboardAutoOpened) {
        if (isPaperContext) {
          ep.dashboardAutoOpened = true;
          setTimeout(() => {
            try { Dashboard.open(); } catch (_) {}
          }, 400);
        } else {
          ep.dashboardAutoOpenPending = true;
        }
      }

      if (ep.tradesUsed >= limit) {
        ep.active = false;
        ep.completedAt = Date.now();
        // Snapshot stats for frosted Dashboard preview
        const _session = Store.getActiveSession();
        ep.finalDisciplineScore = _session?.disciplineScore ?? null;
        ep.finalPnl = _session?.realized ?? 0;
        ep.finalTradeCount = ep.tradesUsed;
        ep.dashboardViewed = false; // Track if user has seen final Dashboard
        // D3 (Phase 50): tier derives from elitePreview.active=false (set above)
        // + no license + no trial → 'free'. No explicit tier write needed.
        state.settings.tradingMode = 'paper';
        state._showPreviewEndModal = true; // Flag for caller (after Store.save)

        // Plan 37-05 Task 3 — fire the recap modal as the conversion surface.
        // Per D-13: trial-exhaustion is the safety-net trigger and always fires
        // regardless of recapTriggerFiredAt mutual-exclusion (37-03 Task 4),
        // because users who never hit a flagged-loss / session-3 / week-2 /
        // graduating trigger still need a conversion event at trial end.
        import('./recap-modal.js').then(({ RecapModal }) => {
          RecapModal.open({ cohort: 'trial-exhausted' });
        }).catch((e) => {
          console.warn('[OrderExecution] RecapModal load failed:', e?.message || e);
        });
      }
    }

    // 924a fix — engagement-based paywall pressure for Free users who skipped
    // the experienced-onboarding path. Without this, a Free user with no
    // elitePreview.active can paper-trade indefinitely without any modal
    // pressure (only feature-click paywalls fire). Fires on the first BUY at
    // or after tradeCount=10; session-level flag prevents re-fire. Gated to
    // BUYs because a paywall on a SELL feels punitive — the 10th fill being
    // a SELL still arms the next BUY to trigger.
    if (
      fillData.side === "BUY" &&
      !Store.isElite() &&
      !ep?.active &&
      (state.session?.tradeCount || 0) >= 10 &&
      !state.session?._tradeCountPaywallFired
    ) {
      state.session._tradeCountPaywallFired = true;
      import('../ui/paywall.js').then(({ Paywall }) => {
        Paywall.showUpgradeModal('trade_count_10');
      }).catch((e) => {
        console.warn('[OrderExecution] trade-count Paywall load failed:', e?.message || e);
      });
    }

    return id;
  },

  _maybeFirePendingExpiry() {
    try {
      if (!Store.state?.settings?._pendingTrialExpiredModal) return;

      // Paper path: check paper positions directly (not mode-aware getActivePositions)
      // because the user may have switched modes since the deferral.
      const positions = Store.state?.positions || {};
      const hasOpen = Object.values(positions).some(
        (p) => p && Number(p.qtyTokens) > 0
      );
      if (hasOpen) return;

      // Clear flag BEFORE firing to guarantee single-fire semantics.
      Store.state.settings._pendingTrialExpiredModal = false;
      Store.save();

      import('../ui/paywall.js').then(({ Paywall }) => {
        Paywall.showTrialExpiredModal();
        console.log('[Trial] Deferred expiry modal fired after final paper position closed');
      }).catch((e) => {
        console.warn('[OrderExecution] Failed to load Paywall for deferred expiry:', e);
      });
    } catch (e) {
      console.warn('[OrderExecution] _maybeFirePendingExpiry error:', e);
    }
  },
};
