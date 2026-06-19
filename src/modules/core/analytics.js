import { Store } from "../store.js";
import { FeatureManager } from "../featureManager.js";
import { Market } from "./market.js";
import { DiagnosticsStore } from "../diagnostics-store.js";
import { EventType } from "../schemas.js";
import { computeGivebackBand, euphoriaQualifies } from "./alert-logic.js";

// Event Categories
export const EVENT_CATEGORIES = {
  TRADE: "TRADE",
  ALERT: "ALERT",
  DISCIPLINE: "DISCIPLINE",
  SYSTEM: "SYSTEM",
  MILESTONE: "MILESTONE",
};

// Remote config accessor with fallbacks (server-controlled thresholds)
const getConfig = (category, key, fallback) => {
  return Store.state?.settings?.remoteConfig?.[category]?.[key] ?? fallback;
};

// Behavioral thresholds (server can override via remoteConfig)
const BEHAVIORAL_DEFAULTS = {
  fomoIntervalMs: 60000,
  revengeWindowMs: 45000, // tightened from 60s — isolates impulsive re-entry from deliberate scale-in
  oversizingPct: 50,
  tiltLossStreak: 2,
  panicSellWindowMs: 120000,
  panicScratchFloorPct: -5, // don't flag a trivial scratch-loss fast exit as panic
  lowVolumeThreshold: 500000,
  highVolatilityPct: 50,
  overtradingWindowMs: 300000,
  profitNeglectPeakPct: 10, // legacy (kept for back-compat)
  // PROFIT_NEGLECT recalibration (per-position, relative give-back)
  profitNeglectPeakFloorPct: 40, // position must have peaked >= +40% to be worth protecting
  profitNeglectGivebackFrac: 0.5, // fired once it gives back >= 50% of the peak gain
  profitNeglectMinHoldPct: 5, // still >= +5% green (else it's a loss, not "neglected profit")
  // VELOCITY recalibration (only nag while it's actually hurting)
  velocityDrawdownSol: -0.5,
  velocityWinRateCeiling: 40,
  // PROTECT_GAINS (session-level drawdown-from-peak — the +4->0 catch)
  protectGainsMinPeakSol: 0.5, // never nag a session that was only ever up a little
  protectGainsMinPeakPct: 20, // peak gain >= 20% of starting balance
  protectGainsBands: [40, 60, 80], // % of peak gain given back (escalating, one fire per band)
  protectGainsDebounceTicks: 3, // give-back must hold N ticks (filters stale-price jitter)
  // Win-onset celebrations (EUPHORIA spike + WIN_STREAK + session big-green)
  euphoriaRoiX: 3.0, // single trade >= 3x cost basis
  euphoriaAbsSol: 0.5, // AND >= 0.5 SOL absolute (kills "3x of dust")
  euphoriaSessionPct: 25, // AND >= 25% of session start balance
  winStreakCount: 4, // consecutive wins
  winStreakPnlSol: 0.5, // AND cumulative streak PnL >= 0.5 SOL
  bigGreenSessionPct: 30, // session realized >= +30% of start = "big green day"
  bigGreenMinSol: 1.0, // AND >= 1.0 SOL absolute
};

const ALERT_COOLDOWN_MS = 60000; // 60s per-trigger cooldown (BEHV-06)

const ALERT_STYLE_WRAP = {
  gentle: { prefix: 'Something to consider: ', suffix: ' — just a thought.' },
  balanced: { prefix: '', suffix: '' },
  direct: { prefix: 'Heads up: ', suffix: '' },
};
const ALERT_TEMPLATES = {
  TILT: (d) => `${d.lossStreak || '?'} losses in a row.${d.afterLossWinRate ? ` Your win rate drops to ${d.afterLossWinRate}% after loss streaks.` : ' Consider whether your next trade is a plan or a reaction.'}`,
  FOMO: () => 'Quick entry after a loss. Revenge trades have a lower win rate — is this setup in your plan?',
  PANIC: (d) => `Cut that one fast${d.holdTime ? ` (${d.holdTime})` : ''}. Sometimes that's the right call — if it was the fear talking, give yourself a beat before the next entry.`,
  SUNK_COST: () => 'Adding to a losing position. Your plan should define max adds — check before sizing up.',
  VELOCITY: (d) => `${d.tradeCount || 5} trades in ${d.windowMin || 5} min while down${d.rapidWinRate ? `. Your win rate on rapid trades is ${d.rapidWinRate}%` : ''}. The fast-trade-while-losing loop is where accounts bleed.`,
  PROFIT_NEGLECT: (d) => `${d.symbol || 'Token'} peaked at +${d.peakPct || '?'}% and you're still up +${d.currentPct || '?'}% — about half that run has slipped. Lock in what's left before it round-trips.`,
};
function getFormattedMessage(type, data, state) {
  const template = ALERT_TEMPLATES[type];
  if (!template) return data?.message || `${type} alert`;
  const style = state?.coachingProfile?.responseStyle || state?.settings?.professor?.responseStyle || 'balanced';
  const wrap = ALERT_STYLE_WRAP[style] || ALERT_STYLE_WRAP.balanced;
  const body = template(data || {});
  return `${wrap.prefix}${body}${wrap.suffix}`;
}

export const Analytics = {
  // --- Mode-aware state resolver ---
  _resolve(state) {
    const isShadow = state.settings?.tradingMode === "shadow";
    return {
      session: isShadow ? state.shadowSession : state.session,
      trades: isShadow ? state.shadowTrades : state.trades,
      positions: isShadow ? state.shadowPositions : state.positions,
      behavior: isShadow ? state.shadowBehavior : state.behavior,
      eventLog: isShadow ? state.shadowEventLog : state.eventLog,
      isShadow,
    };
  },

  // ==========================================
  // PERSISTENT EVENT LOGGING
  // ==========================================

  logEvent(state, type, category, message, data = {}) {
    const { eventLog } = this._resolve(state);
    if (!eventLog) return;

    const event = {
      id: `evt_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
      ts: Date.now(),
      type,
      category,
      message,
      data,
    };

    eventLog.push(event);

    // Keep only last 100 events
    if (eventLog.length > 100) {
      eventLog.splice(0, eventLog.length - 100);
    }

    console.log(`[EVENT LOG] [${category}] ${type}: ${message}`);
    return event;
  },

  logTradeEvent(state, trade) {
    const price = trade.priceUsd || trade.fillPriceUsd;
    const pnlText = trade.realizedPnlSol
      ? `P&L: ${trade.realizedPnlSol > 0 ? "+" : ""}${trade.realizedPnlSol.toFixed(4)} SOL`
      : `Size: ${(trade.solAmount || 0).toFixed(4)} SOL`;

    const message = `${trade.side} ${trade.symbol} @ $${price?.toFixed(6) || "N/A"} | ${pnlText}`;

    this.logEvent(state, trade.side, EVENT_CATEGORIES.TRADE, message, {
      tradeId: trade.id,
      symbol: trade.symbol,
      priceUsd: price,
      solAmount: trade.solAmount,
      realizedPnlSol: trade.realizedPnlSol,
      strategy: trade.strategy,
      riskDefined: trade.riskDefined,
    });
  },

  logDisciplineEvent(state, score, penalty, reasons) {
    if (penalty <= 0) return;

    const message = `Discipline -${penalty} pts: ${reasons.join(", ")}`;
    this.logEvent(state, "PENALTY", EVENT_CATEGORIES.DISCIPLINE, message, {
      score,
      penalty,
      reasons,
    });
  },

  logAlertEvent(state, alertType, message) {
    this.logEvent(state, alertType, EVENT_CATEGORIES.ALERT, message, { alertType });
  },

  logMilestone(state, type, message, data = {}) {
    this.logEvent(state, type, EVENT_CATEGORIES.MILESTONE, message, data);
  },

  getEventLog(state, options = {}) {
    const { category, limit = 50, offset = 0 } = options;
    const { eventLog } = this._resolve(state);
    let events = eventLog || [];

    if (category) {
      events = events.filter((e) => e.category === category);
    }

    // Sort by timestamp descending (most recent first)
    events = events.sort((a, b) => b.ts - a.ts);

    return events.slice(offset, offset + limit);
  },

  getEventStats(state) {
    const { eventLog } = this._resolve(state);
    const events = eventLog || [];
    const stats = {
      total: events.length,
      trades: events.filter((e) => e.category === EVENT_CATEGORIES.TRADE).length,
      alerts: events.filter((e) => e.category === EVENT_CATEGORIES.ALERT).length,
      disciplineEvents: events.filter((e) => e.category === EVENT_CATEGORIES.DISCIPLINE).length,
      milestones: events.filter((e) => e.category === EVENT_CATEGORIES.MILESTONE).length,
    };
    return stats;
  },

  analyzeRecentTrades(state) {
    const { trades: tradesMap } = this._resolve(state);
    const trades = Object.values(tradesMap || {}).sort((a, b) => a.ts - b.ts);
    if (trades.length === 0) return null;

    const recentTrades = trades.slice(-10);

    let wins = 0,
      losses = 0;
    const totalHoldTimeMs = 0;
    let totalPnlSol = 0;
    let avgEntryMc = 0,
      avgExitMc = 0;
    let entryMcCount = 0,
      exitMcCount = 0;
    const quickFlips = 0;
    const longHolds = 0;

    for (const trade of recentTrades) {
      const pnl = trade.realizedPnlSol || 0;
      if (pnl > 0) wins++;
      else if (pnl < 0) losses++;

      totalPnlSol += pnl;

      if (trade.marketCap) {
        avgExitMc += trade.marketCap;
        exitMcCount++;
      }
    }

    const winRate = recentTrades.length > 0 ? (wins / recentTrades.length) * 100 : 0;

    // Advanced Metrics
    const grossProfits = recentTrades.reduce(
      (sum, t) => sum + Math.max(0, t.realizedPnlSol || 0),
      0
    );
    const grossLosses = Math.abs(
      recentTrades.reduce((sum, t) => sum + Math.min(0, t.realizedPnlSol || 0), 0)
    );
    const profitFactor =
      grossLosses > 0 ? (grossProfits / grossLosses).toFixed(2) : grossProfits > 0 ? "MAX" : "0.00";

    // Max Drawdown (Last 10 trades)
    let peak = 0,
      maxDd = 0,
      currentBal = 0;
    recentTrades.forEach((t) => {
      currentBal += t.realizedPnlSol || 0;
      if (currentBal > peak) peak = currentBal;
      const dd = peak - currentBal;
      if (dd > maxDd) maxDd = dd;
    });

    return {
      totalTrades: recentTrades.length,
      wins,
      losses,
      winRate: winRate.toFixed(1),
      profitFactor,
      maxDrawdown: maxDd.toFixed(4),
      totalPnlSol,
    };
  },

  calculateDiscipline(trade, state) {
    const { session, trades: tradesMap } = this._resolve(state);
    const flags = FeatureManager.resolveFlags(state, "DISCIPLINE_SCORING");
    if (!flags.enabled) return { score: session.disciplineScore || 100, penalty: 0, reasons: [] };

    // Base score: 100
    // Penalties are cumulative
    const trades = Object.values(tradesMap || {}).sort((a, b) => a.ts - b.ts);
    const prevTrade = trades.length > 1 ? trades[trades.length - 2] : null;

    let penalty = 0;
    const reasons = [];

    // 1. FOMO Check (Freq < configurable threshold)
    const fomoInterval = getConfig("behavioral", "fomoIntervalMs", BEHAVIORAL_DEFAULTS.fomoIntervalMs);
    if (prevTrade && trade.ts - prevTrade.ts < fomoInterval) {
      penalty += 10;
      reasons.push("FOMO (Rapid logic)");
    }

    // 2. Strategy Check
    if (!trade.strategy || trade.strategy === "Unknown" || trade.strategy === "Other") {
      penalty += 5;
      reasons.push("No Strategy");
    }

    // 3. Oversize Check — adaptive threshold that tightens as portfolio grows
    if (trade.side === "BUY") {
      const basePct = getConfig("behavioral", "oversizingPct", BEHAVIORAL_DEFAULTS.oversizingPct);
      const portfolioSize = session.equity || state.settings?.startSol || 10;
      const adaptiveMaxPct = basePct / (1 + Math.log10(Math.max(portfolioSize, 1)));
      if (trade.solAmount > portfolioSize * (adaptiveMaxPct / 100)) {
        penalty += 20;
        reasons.push(`Oversizing (>${Math.round(adaptiveMaxPct)}% of ${portfolioSize.toFixed(1)} SOL)`);
      }

      // 4. No Trade Plan (Elite feature - only penalize if feature is available)
      const planFlags = FeatureManager.resolveFlags(state, "TRADE_PLAN");
      if (planFlags.interactive && !trade.riskDefined) {
        penalty += 5;
        reasons.push("No Stop Loss Defined");
      }
    }

    // 5. Plan vs Actual - Stop Violation Check (on SELL trades)
    if (trade.side === "SELL") {
      const result = this.checkPlanAdherence(trade, state);
      if (result.penalty > 0) {
        penalty += result.penalty;
        reasons.push(...result.reasons);
      }
    }

    // Apply penalty
    let score = session.disciplineScore !== undefined ? session.disciplineScore : 100;
    score = Math.max(0, score - penalty);

    if (penalty > 0) {
      session.disciplineScore = score;
      console.log(`[DISCIPLINE] Score -${penalty} (${reasons.join(", ")})`);
      this.logDisciplineEvent(state, score, penalty, reasons);

      // Accumulate penalties for UI display (tooltip, dashboard breakdown)
      if (!session.disciplinePenalties) session.disciplinePenalties = [];
      session.disciplinePenalties.push({ penalty, reasons, ts: Date.now() });
    } else if (score < 100) {
      // Recovery: clean trades (no penalties) earn back points
      // Conditions: trade has a strategy, and for BUY trades, has risk defined
      const hasStrategy = trade.strategy && trade.strategy !== "Unknown" && trade.strategy !== "Other";
      const hasRisk = trade.side === "SELL" || trade.riskDefined;
      // Find the matching BUY for this SELL to compute real hold time (not just time since prev trade)
      let holdTime = Infinity;
      if (trade.side === "SELL" && trade.mint) {
        const matchingBuy = trades.find(t => t.side === "BUY" && t.mint === trade.mint && t.ts < trade.ts);
        if (matchingBuy) holdTime = trade.ts - matchingBuy.ts;
      }
      const notRapid = holdTime > 120000; // Hold for at least 2 minutes

      if (hasStrategy && hasRisk && notRapid) {
        // Calculate max recovery cap: can't recover more than total penalties this session
        const totalPenalties = (session.disciplinePenalties || []).reduce((s, p) => s + p.penalty, 0);
        const totalRecoveries = (session.disciplineRecoveries || []).reduce((s, r) => s + r.amount, 0);
        const recoveryRoom = Math.min(100 - score, totalPenalties - totalRecoveries);

        if (recoveryRoom > 0) {
          const recovery = Math.min(3, recoveryRoom);
          score = Math.min(100, score + recovery);
          session.disciplineScore = score;

          if (!session.disciplineRecoveries) session.disciplineRecoveries = [];
          session.disciplineRecoveries.push({ amount: recovery, reason: "Disciplined trade", ts: Date.now() });

          console.log(`[DISCIPLINE] Score +${recovery} (Disciplined trade recovery → ${score})`);
          this.logDisciplineEvent(state, score, -recovery, ["Recovery: Disciplined trade"]);
        }
      } else {
        session.disciplineScore = score;
      }
    } else {
      session.disciplineScore = score;
    }

    return { score, penalty, reasons };
  },

  // Check if trade exit adhered to the original plan
  checkPlanAdherence(sellTrade, state) {
    let penalty = 0;
    const reasons = [];

    // Find the corresponding BUY trade for this position
    const { trades: tradesMap } = this._resolve(state);
    const trades = Object.values(tradesMap || {}).sort((a, b) => a.ts - b.ts);
    const buyTrade = trades.find(
      (t) => t.side === "BUY" && t.mint === sellTrade.mint && t.ts < sellTrade.ts && t.riskDefined
    );

    if (!buyTrade || !buyTrade.plannedStop) return { penalty: 0, reasons: [] };

    const exitPrice = sellTrade.priceUsd;
    const plannedStop = buyTrade.plannedStop; // SOL loss threshold (negative, e.g. -0.05)
    const plannedTarget = buyTrade.plannedTarget;
    const entryPrice = buyTrade.priceUsd;
    const realizedSol = sellTrade.realizedPnlSol || 0;

    // Stop Violation: Lost more SOL than the planned stop loss threshold
    // plannedStop is negative (e.g. -0.05 = max 0.05 SOL loss)
    // If realized loss exceeds that, the trader didn't honor their stop
    const stopThreshold = plannedStop < 0 ? plannedStop : -Math.abs(plannedStop);
    if (realizedSol < stopThreshold) {
      const overageSOL = Math.abs(realizedSol - stopThreshold).toFixed(4);
      penalty += 15;
      reasons.push(`Stop Violated (${overageSOL} SOL past stop)`);
    }

    // NOTE: No penalty for closing a profitable trade early.
    // Taking profit is good discipline — targets are aspirational, not obligations.

    // Store adherence data on the sell trade for analytics
    sellTrade.planAdherence = {
      hadPlan: true,
      plannedStop,
      plannedTarget,
      entryPrice,
      exitPrice,
      stopViolated: realizedSol < stopThreshold,
      hitTarget: plannedTarget && exitPrice >= plannedTarget,
    };

    return { penalty, reasons };
  },

  // Calculate R-Multiple for a trade (requires defined risk)
  calculateRMultiple(sellTrade, state) {
    const { trades: tradesMap } = this._resolve(state);
    const trades = Object.values(tradesMap || {}).sort((a, b) => a.ts - b.ts);
    const buyTrade = trades.find(
      (t) => t.side === "BUY" && t.mint === sellTrade.mint && t.ts < sellTrade.ts && t.riskDefined
    );

    if (!buyTrade || !buyTrade.plannedStop) return null;

    const plannedRisk = Math.abs(buyTrade.plannedStop); // SOL risk (positive)
    if (plannedRisk <= 0) return null;

    const realizedSol = sellTrade.realizedPnlSol || 0;

    // R-Multiple = Realized PnL / Planned Risk (both in SOL)
    const rMultiple = realizedSol / plannedRisk;

    return {
      rMultiple: parseFloat(rMultiple.toFixed(2)),
      entryPrice: buyTrade.priceUsd,
      exitPrice: sellTrade.priceUsd,
      stopPrice: buyTrade.plannedStop,
      riskSol: plannedRisk,
      pnlSol: realizedSol,
    };
  },

  updateStreaks(trade, state) {
    // Only update streaks on SELL trades
    if (trade.side !== "SELL") return;

    const { session } = this._resolve(state);
    const pnl = trade.realizedPnlSol || 0;

    if (pnl > 0) {
      // Win
      session.winStreak = (session.winStreak || 0) + 1;
      session.lossStreak = 0;
      console.log(`[ZERØ] Win! +${pnl.toFixed(4)} SOL. Win streak: ${session.winStreak}`);
    } else if (pnl < 0) {
      // Loss
      session.lossStreak = (session.lossStreak || 0) + 1;
      session.winStreak = 0;
      console.log(`[ZERØ] Loss. ${pnl.toFixed(4)} SOL. Loss streak: ${session.lossStreak}`);
    }

    // Equity Snapshot
    if (!session.equityHistory) session.equityHistory = [];
    session.equityHistory.push({
      ts: Date.now(),
      equity: session.balance + (session.realized || 0),
    });
    if (session.equityHistory.length > 50) session.equityHistory.shift();

    this.detectTilt(trade, state);
    this.detectPanicSell(trade, state);
    this.detectWinCelebration(trade, state); // EUPHORIA spike + WIN_STREAK + session big-green
    this.checkDailyLossLimit(state);
    this.monitorMarketRegime(state);
    this.updateProfile(state);
    this.checkBehaviorAuditReady(state);
    // NOTE: detectFomo / detectSunkCost are BUY-side and now run via detectBuyPatterns()
    // from the BUY path (order-execution.buy / shadow buy). They were previously called
    // here in the SELL-only path and could never fire (dead). DRIFT was cut entirely.

    // Update vulnerability score (BEHV-09)
    try {
      import('./vulnerability-scorer.js').then(({ VulnerabilityScorer }) => {
        const score = VulnerabilityScorer.compute();
        const behavior = Store.getActiveBehavior();
        if (behavior) behavior.vulnerabilityScore = score;
      }).catch(() => {});
    } catch (_) {}
  },

  /**
   * Check if trader has enough trades for the Trader DNA audit.
   * Sets state flag so the PnL HUD can show a one-time notification.
   */
  checkBehaviorAuditReady(state) {
    const isShadow = Store.isShadowMode();
    const flagKey = isShadow ? 'shadowBehaviorAuditShown' : 'behaviorAuditShown';
    if (state.settings?.[flagKey]) return; // Already shown

    const { trades: tradesMap } = this._resolve(state);
    const tradeCount = Object.keys(tradesMap || {}).length;
    if (tradeCount >= 10 && !state._behaviorAuditPending) {
      state._behaviorAuditPending = true;
      console.log(`[ZERØ] Trader DNA ready — ${tradeCount} trades. Audit available.`);
    }
  },

  /**
   * Check if session losses exceed the configured daily loss limit.
   * Sets session.tiltLocked = true when breached. Buy HUD reads this flag.
   */
  checkDailyLossLimit(state) {
    const { session } = this._resolve(state);
    const realized = session.realized || 0;
    if (realized >= 0) return; // only relevant in the red

    const limit = state.settings?.dailyLossLimitSol;

    // Path A: the trader set their OWN limit — honor it as a hard gate (their Ulysses contract).
    // Copy honors that sober decision; NO loss figure (shame is the load-bearing risk here).
    if (limit && limit > 0) {
      if (Math.abs(realized) >= limit && !session.tiltLocked) {
        session.tiltLocked = true;
        session.tiltLockedAt = Date.now();
        console.log(`[ZERØ] DAILY LOSS LIMIT HIT: ${realized.toFixed(4)} SOL exceeds -${limit}`);
        this.addAlert(
          state,
          "LOSS_LIMIT",
          `Earlier you decided this was your stopping point — and you're there. That call was made with a clear head. Buying is paused until tomorrow; selling stays open.`,
          "critical",
          { cta: { kind: "closeday", label: "Close ZERO for today" } }
        );
        try {
          DiagnosticsStore.logEvent(EventType.SAFEGUARD_TRIGGERED, {
            type: 'daily_loss_limit', limitSol: limit, realizedSol: realized,
            mode: Store.isShadowMode() ? 'shadow' : 'paper',
          });
        } catch (_) { /* non-critical */ }
      }
      return;
    }

    // Path B: no limit set — SOFT-PROMPT once (never an auto-lock; silently locking a stranger out
    // of their own session trains uninstall). Offer to set a stop; the trader picks the number.
    const startBal = state.settings?.startSol || 10;
    const softThreshold = startBal * 0.4;
    if (Math.abs(realized) >= softThreshold && !session._lossSoftPrompted) {
      session._lossSoftPrompted = true;
      console.log(`[ZERØ] Loss soft-prompt at ${realized.toFixed(4)} SOL (no limit set)`);
      this.addAlert(
        state,
        "LOSS_LIMIT",
        `Down a chunk today. Want to set a stop for the rest of the session? You pick the number — it's just a line you decide not to cross.`,
        "high",
        { cta: { kind: "setlimit", label: "Set a stop" } }
      );
    }
  },

  monitorMarketRegime(state) {
    const flags = FeatureManager.resolveFlags(state, "ADVANCED_COACHING");
    if (!flags.enabled) return;

    const ctx = Market.context;
    if (!ctx) return;

    const vol = ctx.vol24h;
    const chg = Math.abs(ctx.priceChange24h);

    // 1. Choppy / Low Vol Warning
    const lowVolThreshold = getConfig("behavioral", "lowVolumeThreshold", BEHAVIORAL_DEFAULTS.lowVolumeThreshold);
    if (vol < lowVolThreshold && Date.now() - (state.lastRegimeAlert || 0) > 3600000) {
      this.addAlert(
        state,
        "MARKET_REGIME",
        "LOW VOLUME: Liquidity is thin ($<500k). Slippage may be high."
      );
      state.lastRegimeAlert = Date.now();
    }

    // 2. High Volatility Warning
    const highVolatility = getConfig("behavioral", "highVolatilityPct", BEHAVIORAL_DEFAULTS.highVolatilityPct);
    if (chg > highVolatility && Date.now() - (state.lastRegimeAlert || 0) > 3600000) {
      this.addAlert(
        state,
        "MARKET_REGIME",
        "HIGH VOLATILITY: 24h change is >50%. Expect rapid swings."
      );
      state.lastRegimeAlert = Date.now();
    }
  },

  detectTilt(trade, state) {
    const flags = FeatureManager.resolveFlags(state, "TILT_DETECTION");
    if (!flags.enabled) return;

    const { session, behavior } = this._resolve(state);
    if (behavior.lastTiltAlertTs && Date.now() - behavior.lastTiltAlertTs < ALERT_COOLDOWN_MS) return;

    const lossStreak = session.lossStreak || 0;
    const tiltThreshold = getConfig("behavioral", "tiltLossStreak", BEHAVIORAL_DEFAULTS.tiltLossStreak);
    if (lossStreak < tiltThreshold) return;

    // Contract-aware: if the trader pre-committed a max loss streak, quote their own words back
    // (commitment-consistency beats a generic warning) and treat reaching it as the critical tier.
    // No SOL figure, no command verbs — shame is the load-bearing risk at the wound.
    const contract = session.sessionContract;
    const contractMax =
      contract?.accepted && !contract?.skipped ? contract.maxLosses : null;

    let message;
    let severity;
    if (contractMax && lossStreak >= contractMax) {
      severity = "critical";
      message = `You said you'd stop at ${contractMax} losses — you're at ${lossStreak}. That line was you, looking out for you.`;
    } else if (lossStreak >= tiltThreshold + 4) {
      severity = "critical";
      message = `${lossStreak} in a row. The game's built to do this — not you. Stepping away here is the strong move.`;
    } else if (lossStreak >= tiltThreshold + 2) {
      severity = "high";
      message = `${lossStreak} losses in a row. This is the spot where good traders step back, not size up.`;
    } else {
      severity = "medium";
      message = getFormattedMessage("TILT", { lossStreak }, state);
    }

    this.addAlert(state, "TILT", message, severity);
    behavior.tiltFrequency = (behavior.tiltFrequency || 0) + 1;
    behavior.lastTiltAlertTs = Date.now();
  },

  detectSunkCost(trade, state) {
    if (trade.side !== "BUY") return;
    const flags = FeatureManager.resolveFlags(state, "TILT_DETECTION");
    if (!flags.enabled) return;

    const { positions, behavior } = this._resolve(state);
    if (behavior.lastSunkCostAlertTs && Date.now() - behavior.lastSunkCostAlertTs < ALERT_COOLDOWN_MS) return;

    const pos = positions[trade.mint];
    if (pos && (pos.pnlSol || 0) < 0) {
      this.addAlert(
        state,
        "SUNK_COST",
        getFormattedMessage("SUNK_COST", {}, state)
      );
      behavior.sunkCostFrequency = (behavior.sunkCostFrequency || 0) + 1;
      behavior.lastSunkCostAlertTs = Date.now();
    }
  },

  detectOvertrading(state) {
    if (!state.settings?.enabled) return;
    const flags = FeatureManager.resolveFlags(state, "TILT_DETECTION");
    if (!flags.enabled) return;

    const { session, trades: tradesMap, behavior } = this._resolve(state);
    const overtradingWindow = getConfig("behavioral", "overtradingWindowMs", BEHAVIORAL_DEFAULTS.overtradingWindowMs);

    // RATE LIMIT: cooldown matches the detection window
    // so the same set of trades can't re-trigger the alert
    if (behavior.lastOvertradingAlertTs && Date.now() - behavior.lastOvertradingAlertTs < overtradingWindow) {
      return;
    }

    const trades = Object.values(tradesMap || {}).sort((a, b) => a.ts - b.ts);

    if (trades.length < 5) return;

    // Style-aware threshold: cache on session, recompute every 5 trades
    let styleMultiplier = 1.0;
    if (!session._cachedStyle || (session._cachedStyleTradeCount || 0) < trades.length - 5) {
      session._cachedStyle = this._determineTradingStyle(trades);
      session._cachedStyleTradeCount = trades.length;
    }
    const tradingStyle = session._cachedStyle?.style || 'Day Trader';
    if (tradingStyle === 'Scalper') {
      styleMultiplier = 0.5;
    } else if (tradingStyle === 'Position Trader') {
      styleMultiplier = 2.0;
    }
    const adjustedWindow = overtradingWindow * styleMultiplier;

    const last5 = trades.slice(-5);
    const timeSpan = last5[4].ts - last5[0].ts;
    const timeSinceLast = Date.now() - last5[4].ts;

    if (timeSpan < adjustedWindow && timeSinceLast < adjustedWindow) {
      // Only nag when overtrading is ACTUALLY hurting: in drawdown OR a poor rapid-trade record.
      // Overtrading while green is just a fast trader; overtrading while bleeding is the spiral.
      const drawdownSol = getConfig("behavioral", "velocityDrawdownSol", BEHAVIORAL_DEFAULTS.velocityDrawdownSol);
      const winRateCeiling = getConfig("behavioral", "velocityWinRateCeiling", BEHAVIORAL_DEFAULTS.velocityWinRateCeiling);
      const recentSells = trades.filter((t) => t.side === "SELL").slice(-10);
      const rapidWins = recentSells.filter((t) => (t.realizedPnlSol || 0) > 0).length;
      const rapidWinRate = recentSells.length >= 3 ? Math.round((rapidWins / recentSells.length) * 100) : null;
      const inDrawdown = (session.realized || 0) < drawdownSol;
      const poorRapid = rapidWinRate !== null && rapidWinRate < winRateCeiling;
      if (!inDrawdown && !poorRapid) return; // green & fine — not the spiral, don't nag

      console.log(
        `[ZERØ ALERT] Overtrading Detected: 5 trades in ${(timeSpan / 1000).toFixed(1)}s (style: ${tradingStyle}, drawdown=${inDrawdown}, rapidWR=${rapidWinRate})`,
        last5.map((t) => t.id)
      );
      this.addAlert(
        state,
        "VELOCITY",
        getFormattedMessage("VELOCITY", { tradeCount: 5, windowMin: Math.round(adjustedWindow / 60000), rapidWinRate }, state)
      );
      behavior.overtradingFrequency = (behavior.overtradingFrequency || 0) + 1;
      behavior.lastOvertradingAlertTs = Date.now();
      // Live discipline penalty removed — number-shaped judgments move to the post-session debrief
      // (a falling score shown mid-spiral accelerates the chase).
    }
  },

  monitorProfitOverstay(state) {
    if (!state.settings?.enabled) return;
    const flags = FeatureManager.resolveFlags(state, "TILT_DETECTION");
    if (!flags.enabled) return;

    const { session, positions, behavior } = this._resolve(state);

    // Recalibrated to RELATIVE give-back (the old fixed -3% band fired on a tiny retrace of a small
    // winner — pure noise). Now: position peaked >= peakFloor%, gave back >= givebackFrac of that peak,
    // but is STILL green (>= minHold%). It's the per-position sibling of PROTECT_GAINS.
    const peakFloor = getConfig("behavioral", "profitNeglectPeakFloorPct", BEHAVIORAL_DEFAULTS.profitNeglectPeakFloorPct);
    const givebackFrac = getConfig("behavioral", "profitNeglectGivebackFrac", BEHAVIORAL_DEFAULTS.profitNeglectGivebackFrac);
    const minHold = getConfig("behavioral", "profitNeglectMinHoldPct", BEHAVIORAL_DEFAULTS.profitNeglectMinHoldPct);

    Object.values(positions).forEach((pos) => {
      if (pos.qtyTokens <= 0) return; // Skip closed positions
      const pnlPct = pos.pnlPct || 0;
      const peakPct = pos.peakPnlPct !== undefined ? pos.peakPnlPct : 0;
      if (peakPct < peakFloor) return; // not a meaningful winner worth protecting
      if (pnlPct < minHold) return; // already underwater — that's a loss, not neglected profit
      if (pos.alertedGreenToRed) return; // one fire per peak (re-armed elsewhere on close)
      const givenBack = peakPct > 0 ? (peakPct - pnlPct) / peakPct : 0;
      if (givenBack < givebackFrac) return;
      // Shared gain-protection cooldown so PROFIT_NEGLECT + PROTECT_GAINS never double-banner.
      if (session._lastGainProtectTs && Date.now() - session._lastGainProtectTs < 60000) return;

      this.addAlert(
        state,
        "PROFIT_NEGLECT",
        getFormattedMessage("PROFIT_NEGLECT", { symbol: pos.symbol, peakPct: Math.round(peakPct), currentPct: Math.round(pnlPct) }, state),
        "medium",
        { variant: "celebrate", cta: { kind: "bank50", label: "Bank 50%" } }
      );
      pos.alertedGreenToRed = true;
      session._lastGainProtectTs = Date.now();
      behavior.profitNeglectFrequency = (behavior.profitNeglectFrequency || 0) + 1;
    });
  },

  // BUY-side pattern detection. Called from the BUY path (order-execution.buy / shadow buy).
  // FOMO + SUNK_COST are BUY-only; they were previously (mis)wired into the SELL-only updateStreaks
  // and could never fire. DRIFT was cut entirely — it gated itself behind "3+ profitable tagged
  // strategies", so it self-selected away from the undisciplined trader it was meant to help, and
  // strategy-tagging is noise on memecoins. Its strategy-edge insight moves to the post-session recap.
  detectBuyPatterns(trade, state) {
    if (!trade || trade.side !== "BUY") return;
    this.detectFomo(trade, state);
    this.detectSunkCost(trade, state);
  },

  /**
   * PROTECT_GAINS — session-level drawdown-from-peak (the +4->0 catch). Runs on the price tick.
   * Fires while STILL NET GREEN as the day's gains are given back, at escalating bands. Peak/equity
   * are tracked in pnl-calculator (session.peakEquity / session.startEquity) — `equityNow` is passed in.
   * Debounced N ticks so stale non-current-token prices can't jitter it into a false fire.
   */
  detectGiveback(state, equityNow) {
    const flags = FeatureManager.resolveFlags(state, "TILT_DETECTION");
    if (!flags.enabled) return;
    if (typeof equityNow !== "number" || !isFinite(equityNow)) return;

    const { session, behavior } = this._resolve(state);
    const start = session.startEquity || state.settings?.startSol || 10;
    const peak = session.peakEquity != null ? session.peakEquity : equityNow;
    const debounceTicks = getConfig("behavioral", "protectGainsDebounceTicks", BEHAVIORAL_DEFAULTS.protectGainsDebounceTicks);

    // Pure decision (floors + still-green guard + which band) — see alert-logic.js / the guard test.
    const { band, peakGain, netGain } = computeGivebackBand({
      start,
      peak,
      equityNow,
      minPeakSol: getConfig("behavioral", "protectGainsMinPeakSol", BEHAVIORAL_DEFAULTS.protectGainsMinPeakSol),
      minPeakPct: getConfig("behavioral", "protectGainsMinPeakPct", BEHAVIORAL_DEFAULTS.protectGainsMinPeakPct),
      bands: getConfig("behavioral", "protectGainsBands", BEHAVIORAL_DEFAULTS.protectGainsBands),
    });
    if (band === 0) { session._givebackDebounce = 0; return; }

    // Debounce — the give-back must hold N consecutive ticks (filters stale-price jitter).
    if (session._givebackBand === band) {
      session._givebackDebounce = (session._givebackDebounce || 0) + 1;
    } else {
      session._givebackBand = band;
      session._givebackDebounce = 1;
    }
    if (session._givebackDebounce < debounceTicks) return;

    session._givebackFired = session._givebackFired || {};
    if (session._givebackFired[band]) return; // each band fires at most once per session
    if (session._lastGainProtectTs && Date.now() - session._lastGainProtectTs < 60000) return; // shared cooldown
    session._givebackFired[band] = true;
    session._lastGainProtectTs = Date.now();

    const isShadow = Store.isShadowMode();
    const peakStr = `+${peakGain.toFixed(1)} SOL`;
    const nowStr = `+${netGain.toFixed(1)} SOL`;
    const cta = isShadow ? { kind: "endsession", label: "Lock in the day" } : { kind: "bank50", label: "Bank 50%" };
    let severity = "medium";
    let message;
    if (band >= 80) {
      severity = "high";
      message = `You're still up ${nowStr} — but most of today's run is gone. Lock in the win while it's still a win.`;
    } else if (band >= 60) {
      message = `Half your green day has slipped. You peaked at ${peakStr}, you're at ${nowStr}. Secure it before it's a memory.`;
    } else {
      message = `You peaked at ${peakStr} today and you're still up ${nowStr} — about a third of the run has slipped. Bank some and let the rest ride.`;
    }
    const tp = session.sessionContract?.takeProfitSol;
    if (tp && netGain >= tp) {
      message = `You said you'd bank at +${tp} SOL. You got there and it's sliding off. ${message}`;
    }

    this.addAlert(state, "PROTECT_GAINS", message, severity, { variant: "celebrate", cta });
    behavior.protectGainsFrequency = (behavior.protectGainsFrequency || 0) + 1;
  },

  /**
   * Win-onset celebrations on a winning SELL: EUPHORIA spike (single trade), WIN_STREAK, and a
   * session-level big-green (catches a +X SOL day spread across bags with no single 3x). Celebrate
   * first, then offer the protective one-tap. One celebration per sell tick (euphoria > streak > big).
   */
  detectWinCelebration(trade, state) {
    if (!trade || trade.side !== "SELL") return;
    const flags = FeatureManager.resolveFlags(state, "TILT_DETECTION");
    if (!flags.enabled) return;
    const { session, behavior } = this._resolve(state);
    const pnl = trade.realizedPnlSol || 0;
    if (pnl <= 0) return; // only celebrate winning sells
    if ((session.realized || 0) < 0) return; // never celebrate on a net-red day

    const start = session.startEquity || state.settings?.startSol || 10;
    const realized = session.realized || 0;
    const isShadow = Store.isShadowMode();
    const cta = isShadow ? { kind: "endsession", label: "Lock in the day" } : { kind: "bank50", label: "Bank 50%" };
    const tp = session.sessionContract?.takeProfitSol;
    const tpX = session.sessionContract?.bankAtMultiple;
    const dayStr = `+${realized.toFixed(1)} SOL`;

    // Trigger A — single-trade euphoria spike (ROI x AND absolute SOL AND session-relative floor).
    const roiX = getConfig("behavioral", "euphoriaRoiX", BEHAVIORAL_DEFAULTS.euphoriaRoiX);
    const absSol = getConfig("behavioral", "euphoriaAbsSol", BEHAVIORAL_DEFAULTS.euphoriaAbsSol);
    const sessPct = getConfig("behavioral", "euphoriaSessionPct", BEHAVIORAL_DEFAULTS.euphoriaSessionPct);
    const { qualifies: euphoriaOk, multiple } = euphoriaQualifies({
      pnlSol: pnl, costSol: trade.costSol, startBal: start, roiX, absSol, sessionPct: sessPct,
    });
    const mint = trade.mint;
    session._euphoriaFiredMints = session._euphoriaFiredMints || {};
    if (euphoriaOk && (!mint || !session._euphoriaFiredMints[mint])) {
      if (mint) session._euphoriaFiredMints[mint] = true;
      let message = `Clean ${multiple.toFixed(1)}x — +${pnl.toFixed(1)} SOL on that one. ${dayStr} on the day. Wins like this are when discipline slips — bank the bag or keep your size honest.`;
      if (tpX && multiple >= tpX) {
        message = `You called it — ${multiple.toFixed(1)}x. You said you'd bank a ${tpX}x. ${dayStr} on the day, in your hand. Honor the plan?`;
      }
      this.addAlert(state, "EUPHORIA", message, "medium", { variant: "celebrate", cta });
      behavior.euphoriaFrequency = (behavior.euphoriaFrequency || 0) + 1;
      return;
    }

    // Trigger B — win streak.
    const streakCount = getConfig("behavioral", "winStreakCount", BEHAVIORAL_DEFAULTS.winStreakCount);
    const streakPnl = getConfig("behavioral", "winStreakPnlSol", BEHAVIORAL_DEFAULTS.winStreakPnlSol);
    const winStreak = session.winStreak || 0;
    if (winStreak >= streakCount && realized >= streakPnl && session._winStreakAlertedAt !== winStreak) {
      session._winStreakAlertedAt = winStreak;
      let message = `${winStreak} green in a row — ${dayStr} on the day. You're reading it right now. Good spot to bank a chunk while you're hot.`;
      if (tp && realized >= tp) {
        message = `${winStreak} straight — and you're past your +${tp} SOL number. That's a closed mission. Bank it?`;
      }
      this.addAlert(state, "WIN_STREAK", message, "medium", { variant: "celebrate", cta });
      behavior.winStreakFrequency = (behavior.winStreakFrequency || 0) + 1;
      return;
    }

    // Trigger C — session big-green (multi-bag +X day with no single 3x).
    const bigPct = getConfig("behavioral", "bigGreenSessionPct", BEHAVIORAL_DEFAULTS.bigGreenSessionPct);
    const bigMinSol = getConfig("behavioral", "bigGreenMinSol", BEHAVIORAL_DEFAULTS.bigGreenMinSol);
    if (!session._bigGreenFired && realized >= bigMinSol && start > 0 && (realized / start) * 100 >= bigPct) {
      session._bigGreenFired = true;
      let message = `${dayStr} on the day. That's a real green day. Banking a winning day is the skilled move — want to lock some in?`;
      if (tp && realized >= tp) {
        message = `${dayStr} — you hit the +${tp} SOL you came for. Lock it in and the day's a win on the record.`;
      }
      this.addAlert(state, "EUPHORIA", message, "medium", { variant: "celebrate", cta });
      behavior.euphoriaFrequency = (behavior.euphoriaFrequency || 0) + 1;
    }
  },

  detectFomo(trade, state) {
    if (trade.side !== "BUY") return;
    const flags = FeatureManager.resolveFlags(state, "TILT_DETECTION"); // Use Tilt Detection as proxy for behavioral
    if (!flags.enabled) return;

    const { trades: tradesMap, behavior } = this._resolve(state);
    if (behavior.lastFomoAlertTs && Date.now() - behavior.lastFomoAlertTs < ALERT_COOLDOWN_MS) return;

    const trades = Object.values(tradesMap || {}).sort((a, b) => a.ts - b.ts);
    const prevTrade = trades.length > 1 ? trades[trades.length - 2] : null;

    // FOMO: Rapid buy after a loss or without strategy at potentially high MC
    const revengeWindow = getConfig("behavioral", "revengeWindowMs", BEHAVIORAL_DEFAULTS.revengeWindowMs);
    if (
      prevTrade &&
      trade.ts - prevTrade.ts < revengeWindow &&
      prevTrade.side === "SELL" &&
      (prevTrade.realizedPnlSol || 0) < 0
    ) {
      this.addAlert(state, "FOMO", getFormattedMessage("FOMO", {}, state));
      behavior.fomoTrades = (behavior.fomoTrades || 0) + 1;
      behavior.lastFomoAlertTs = Date.now();
    }
  },

  detectPanicSell(trade, state) {
    if (trade.side !== "SELL") return;
    const flags = FeatureManager.resolveFlags(state, "TILT_DETECTION");
    if (!flags.enabled) return;

    const { behavior } = this._resolve(state);
    if (behavior.lastPanicAlertTs && Date.now() - behavior.lastPanicAlertTs < ALERT_COOLDOWN_MS) return;

    // Panic = a fast, fear-driven exit at a loss. Requires entryTs + roiPct threaded onto the SELL
    // trade object (see order-execution.sell / shadow-trade-ingestion); without them this no-ops.
    const panicWindow = getConfig("behavioral", "panicSellWindowMs", BEHAVIORAL_DEFAULTS.panicSellWindowMs);
    const scratchFloor = getConfig("behavioral", "panicScratchFloorPct", BEHAVIORAL_DEFAULTS.panicScratchFloorPct);

    const fast = trade.entryTs && trade.ts - trade.entryTs < panicWindow;
    const atLoss = (trade.realizedPnlSol || 0) < 0;
    if (!fast || !atLoss) return;

    // Don't punish a DISCIPLINED fast stop: a trivial scratch loss, or an exit that matched a
    // pre-declared stop. Panic is reactivity to fear, not a planned cut.
    const roiPct = typeof trade.roiPct === "number" ? trade.roiPct : null;
    if (roiPct !== null && roiPct > scratchFloor) return; // loss smaller than scratch floor → not panic
    if (trade.matchedStop) return; // hit a pre-declared stop → discipline, not panic

    const holdMs = trade.ts - trade.entryTs;
    const holdLabel = holdMs < 60000 ? `${Math.round(holdMs / 1000)}s` : `${Math.round(holdMs / 60000)}m`;
    this.addAlert(state, "PANIC", getFormattedMessage("PANIC", { holdTime: holdLabel }, state));
    behavior.panicSells = (behavior.panicSells || 0) + 1;
    behavior.lastPanicAlertTs = Date.now();
  },

  // Loss-side / "active harm" alert types (used by the celebration guard + arbitration)
  _lossSideTypes: ["TILT", "FOMO", "PANIC", "SUNK_COST", "VELOCITY", "LOSS_LIMIT"],

  /**
   * Push + render a behavioral alert through the single CoachingBanner surface.
   * opts: { variant?: 'celebrate', cta?: { kind, label } }
   * Lightweight arbitration (NOT a full priority bus — see plan):
   *  - never celebrate over a net-red session or while a loss-side alert is live
   *  - a lower-severity alert never interrupts a live critical one
   *  - after a per-session banner ceiling, only safety/critical still render (state still tracked)
   */
  addAlert(state, type, message, severity, opts = {}) {
    const { session } = this._resolve(state);
    if (!session.activeAlerts) session.activeAlerts = [];
    const now = Date.now();
    const sev = severity || "medium";
    const sevRank = { medium: 1, high: 2, critical: 3 }[sev] || 1;
    const isCelebrate = opts.variant === "celebrate";

    // Guard 1: wins never render over a losing day or stacked on a live loss-side alert
    if (isCelebrate) {
      if ((session.realized || 0) < 0) return;
      const lossLive = session.activeAlerts.some(
        (a) => this._lossSideTypes.includes(a.type) && now - a.ts < 12000
      );
      if (lossLive) return;
    }

    // Guard 2: don't let a lower-severity alert interrupt a live critical one
    const criticalLive = session.activeAlerts.some(
      (a) => a.severity === "critical" && now - a.ts < ALERT_COOLDOWN_MS
    );
    if (criticalLive && sevRank < 3 && type !== "LOSS_LIMIT") return;

    const alert = { type, message, ts: now, severity: sev, variant: opts.variant || null };
    session.activeAlerts.push(alert);

    // Keep only last 3 alerts (for active display)
    if (session.activeAlerts.length > 3) session.activeAlerts.shift();

    // Log to persistent event log
    this.logAlertEvent(state, type, message);

    console.log(`[ELITE ALERT] ${type}: ${message} (severity: ${sev})`);

    // Guard 3: per-session banner ceiling — past it, only safety/critical still surface.
    // State is already tracked above so the post-session debrief still sees the event.
    session._alertCount = (session._alertCount || 0) + 1;
    if (session._alertCount > 6 && sevRank < 3 && type !== "LOSS_LIMIT") {
      console.log(`[ELITE ALERT] ${type}: banner suppressed (session ceiling reached)`);
      return;
    }

    // Render via unified CoachingBanner (BEHV-01 — single alert surface)
    try {
      import('../ui/coaching-banner.js').then(({ CoachingBanner }) => {
        CoachingBanner.showAlert(type, message, sev, opts);
      }).catch(() => {});
    } catch (_) { /* non-critical — alert still tracked in state */ }
  },

  updateProfile(state) {
    const { behavior: b } = this._resolve(state);
    const totalMistakes = (b.tiltFrequency || 0) + (b.fomoTrades || 0) + (b.panicSells || 0);

    if (totalMistakes === 0) b.profile = "Disciplined";
    else if (b.tiltFrequency > 2) b.profile = "Emotional";
    else if (b.fomoTrades > 2) b.profile = "Impulsive";
    else if (b.panicSells > 2) b.profile = "Hesitant";
    else b.profile = "Improving";
  },

  /**
   * Check if the trader is currently in a tilt state.
   * Used by Buy HUD to show confirmation overlay before trade execution.
   * @returns {{ tilted: boolean, reasons: string[] }}
   */
  isTiltState(state) {
    const { session } = this._resolve(state);
    const reasons = [];

    if ((session.lossStreak || 0) >= 3) reasons.push("Loss streak: " + session.lossStreak);
    if ((session.disciplineScore ?? 100) < 50) reasons.push("Discipline score: " + session.disciplineScore);
    if (session.tiltLocked) reasons.push("Daily loss limit hit");

    // Check for active tilt alerts
    const alerts = session.activeAlerts || [];
    const now = Date.now();
    const tiltAlert = alerts.find((a) => a.type === "TILT" && now - a.ts < 10000);
    if (tiltAlert) reasons.push("Active tilt alert");

    return { tilted: reasons.length > 0, reasons };
  },

  getProfessorDebrief(state) {
    const { session } = this._resolve(state);
    const score = session.disciplineScore !== undefined ? session.disciplineScore : 100;
    const stats = this.analyzeRecentTrades(state) || { winRate: 0, style: "balanced" };

    let critique = "Keep your discipline score high to trade like a pro.";

    if (score < 70) {
      critique = "You're trading emotionally. Stop, breathe, and stick to your strategy.";
    } else if (stats.winRate > 60 && score >= 90) {
      critique = "Excellent execution. You're trading with professional-grade discipline.";
    } else if (stats.style === "scalper" && score < 90) {
      critique = "Scalping requires perfect discipline. Watch your sizing.";
    } else if (stats.totalTrades >= 3 && stats.winRate < 40) {
      critique = "Market conditions are tough. Focus on high-conviction setups only.";
    }

    return { score, critique };
  },

  generateXShareText(state) {
    const mode = state.settings?.tradingMode || "paper";
    const isElite = Store.getTierLabel(state) === "elite";
    const { trades: tradesMap, session } = this._resolve(state);
    const trades = Object.values(tradesMap || {});
    const sellTrades = trades.filter((t) => t.side === "SELL");

    // Calculate stats
    const wins = sellTrades.filter((t) => (t.realizedPnlSol || 0) > 0).length;
    const losses = sellTrades.filter((t) => (t.realizedPnlSol || 0) < 0).length;
    const totalPnl = session.realized || 0;
    const winRate = sellTrades.length > 0 ? ((wins / sellTrades.length) * 100).toFixed(0) : 0;
    const disciplineScore = session.disciplineScore || 100;

    // Get streak info
    const winStreak = session.winStreak || 0;
    const lossStreak = session.lossStreak || 0;
    const currentStreak = winStreak > 0 ? `${winStreak}W` : lossStreak > 0 ? `${lossStreak}L` : "0";

    // Format PNL
    const pnlFormatted = totalPnl >= 0 ? `+${totalPnl.toFixed(3)}` : totalPnl.toFixed(3);
    const pnlTag = totalPnl >= 0 ? "[PROFIT]" : "[DRAWDOWN]";

    // Generate post
    let text = `ZERO Trading Session Complete\n\n`;
    text += `${pnlTag} P&L: ${pnlFormatted} SOL\n`;
    text += `WIN RATE: ${winRate}%\n`;
    text += `HISTORY: ${wins}W / ${losses}L\n`;
    text += `STREAK: ${currentStreak}\n`;
    text += `DISCIPLINE: ${disciplineScore}/100\n`;

    // Elite: Add behavioral annotations
    if (isElite && trades.length >= 5) {
      const profile = this.generateTraderProfile(state);
      if (profile.ready) {
        text += `STYLE: ${profile.tradingStyle?.style || "N/A"}\n`;
        if (profile.bestStrategies && profile.bestStrategies.length > 0) {
          text += `BEST PLAY: ${profile.bestStrategies[0].name}\n`;
        }
      }
    }

    text += `\n`;

    // Mode-aware share copy (no emoji)
    if (mode === "shadow") {
      text += `Real trades analyzed with ZERO behavioral coaching.\n`;
    } else if (mode === "analysis") {
      text += `Real trades observed and reviewed with ZERO.\n`;
    } else {
      text += `Paper trading session tracked with ZERO.\n`;
    }

    // Session summary line
    const tradeCount = trades.length;
    const durationMin = session.startTime ? Math.floor((Date.now() - session.startTime) / 60000) : 0;
    if (tradeCount > 0 && durationMin > 0) {
      text += `${tradeCount} trades | ${durationMin}m session\n`;
    }

    text += `\nhttps://get-zero.xyz\n\n`;
    text += `#Solana #Trading #Crypto`;
    if (mode === "shadow") text += ` #ShadowMode`;
    const handle = state.settings?.xHandle?.trim();
    if (handle) text += `\n@${handle}`;

    // Log share event to diagnostics
    try {
      DiagnosticsStore.logEvent(EventType.SHARE_GENERATED, {
        mode,
        tier: isElite ? 'elite' : 'free',
        tradeCount,
        winRate: +winRate,
      });
    } catch (_) { /* non-critical */ }

    return text;
  },

  /**
   * Analyze trades filtered by source category.
   * source: 'paper' | 'real' | 'all'
   */
  analyzeTradesBySource(state, source) {
    const { trades: tradesMap } = this._resolve(state);
    const allTrades = Object.values(tradesMap || {}).sort((a, b) => a.ts - b.ts);
    let trades;
    if (source === "paper") {
      trades = allTrades.filter((t) => t.mode === "paper" || !t.mode);
    } else if (source === "real") {
      trades = allTrades.filter((t) => t.mode === "analysis" || t.mode === "shadow");
    } else {
      trades = allTrades;
    }

    if (trades.length === 0) return null;
    const recentTrades = trades.slice(-10);

    let wins = 0,
      losses = 0;
    let totalPnlSol = 0;

    for (const trade of recentTrades) {
      const pnl = trade.realizedPnlSol || 0;
      if (pnl > 0) wins++;
      else if (pnl < 0) losses++;
      totalPnlSol += pnl;
    }

    const winRate = recentTrades.length > 0 ? (wins / recentTrades.length) * 100 : 0;
    const grossProfits = recentTrades.reduce(
      (sum, t) => sum + Math.max(0, t.realizedPnlSol || 0),
      0
    );
    const grossLosses = Math.abs(
      recentTrades.reduce((sum, t) => sum + Math.min(0, t.realizedPnlSol || 0), 0)
    );
    const profitFactor =
      grossLosses > 0 ? (grossProfits / grossLosses).toFixed(2) : grossProfits > 0 ? "MAX" : "0.00";

    let peak = 0,
      maxDd = 0,
      currentBal = 0;
    recentTrades.forEach((t) => {
      currentBal += t.realizedPnlSol || 0;
      if (currentBal > peak) peak = currentBal;
      const dd = peak - currentBal;
      if (dd > maxDd) maxDd = dd;
    });

    return {
      totalTrades: recentTrades.length,
      wins,
      losses,
      winRate: winRate.toFixed(1),
      profitFactor,
      maxDrawdown: maxDd.toFixed(4),
      totalPnlSol,
      source,
    };
  },

  // ==========================================
  // EXPORT FUNCTIONALITY
  // ==========================================

  exportToCSV(state) {
    const { trades: tradesMap } = this._resolve(state);
    const trades = Object.values(tradesMap || {}).sort((a, b) => a.ts - b.ts);
    if (trades.length === 0) return null;

    // CSV Header
    const headers = [
      "Trade ID",
      "Timestamp",
      "Side",
      "Symbol",
      "Token Mint",
      "SOL Amount",
      "Token Qty",
      "Price USD",
      "Market Cap",
      "Realized PnL (SOL)",
      "Strategy",
      "Emotion",
      "Mode",
      "Planned Stop",
      "Planned Target",
      "Risk Defined",
      "Entry Thesis",
    ];

    const rows = trades.map((t) => [
      t.id,
      new Date(t.ts).toISOString(),
      t.side,
      t.symbol || "",
      t.mint || "",
      t.solAmount?.toFixed(6) || "",
      t.qtyTokens?.toFixed(6) || "",
      t.priceUsd?.toFixed(8) || "",
      t.marketCap?.toFixed(2) || "",
      t.realizedPnlSol?.toFixed(6) || "",
      t.strategy || "",
      t.emotion || "",
      t.mode || "paper",
      t.plannedStop?.toFixed(8) || "",
      t.plannedTarget?.toFixed(8) || "",
      t.riskDefined ? "Yes" : "No",
      `"${(t.entryThesis || "").replace(/"/g, '""')}"`,
    ]);

    const csvContent = [headers.join(","), ...rows.map((r) => r.join(","))].join("\n");

    return csvContent;
  },

  exportToJSON(state) {
    const { trades: tradesMap, session, behavior } = this._resolve(state);
    const trades = Object.values(tradesMap || {}).sort((a, b) => a.ts - b.ts);

    const exportData = {
      exportedAt: new Date().toISOString(),
      version: state.version || "1.0.0",
      session: {
        balance: session.balance,
        equity: session.equity,
        realized: session.realized,
        winStreak: session.winStreak,
        lossStreak: session.lossStreak,
        disciplineScore: session.disciplineScore,
        tradeCount: trades.length,
      },
      behavior: {
        profile: behavior.profile,
        tiltFrequency: behavior.tiltFrequency,
        fomoTrades: behavior.fomoTrades,
        panicSells: behavior.panicSells,
        sunkCostFrequency: behavior.sunkCostFrequency,
        overtradingFrequency: behavior.overtradingFrequency,
        profitNeglectFrequency: behavior.profitNeglectFrequency,
      },
      analytics: this.analyzeRecentTrades(state),
      trades: trades.map((t) => ({
        id: t.id,
        timestamp: new Date(t.ts).toISOString(),
        side: t.side,
        symbol: t.symbol,
        mint: t.mint,
        solAmount: t.solAmount,
        qtyTokens: t.qtyTokens,
        priceUsd: t.priceUsd,
        marketCap: t.marketCap,
        realizedPnlSol: t.realizedPnlSol,
        strategy: t.strategy,
        emotion: t.emotion,
        mode: t.mode,
        tradePlan: {
          plannedStop: t.plannedStop,
          plannedTarget: t.plannedTarget,
          entryThesis: t.entryThesis,
          riskDefined: t.riskDefined,
        },
        planAdherence: t.planAdherence || null,
      })),
    };

    return JSON.stringify(exportData, null, 2);
  },

  downloadExport(content, filename, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  },

  exportTradesAsCSV(state) {
    const csv = this.exportToCSV(state);
    if (!csv) {
      console.warn("[Export] No trades to export");
      return false;
    }
    const filename = `zero_trades_${new Date().toISOString().split("T")[0]}.csv`;
    this.downloadExport(csv, filename, "text/csv;charset=utf-8;");
    return true;
  },

  exportSessionAsJSON(state) {
    const json = this.exportToJSON(state);
    const filename = `zero_session_${new Date().toISOString().split("T")[0]}.json`;
    this.downloadExport(json, filename, "application/json");
    return true;
  },

  // ==========================================
  // CONSISTENCY SCORE
  // ==========================================

  /**
   * Calculate Consistency Score (0-100)
   * Measures:
   * - Win Rate Stability (variance in rolling win rate)
   * - Position Sizing Consistency (variance in trade sizes)
   * - Trade Frequency Stability (time between trades)
   * - Strategy Focus (% of trades using top 2 strategies)
   */
  // ==========================================
  // PERSONAL TRADER PROFILE (ELITE)
  // ==========================================

  /**
   * Generate a comprehensive trader profile based on historical data
   * Analyzes: Best strategies, worst conditions, optimal session length, best time of day
   */
  generateTraderProfile(state) {
    const { trades: tradesMap } = this._resolve(state);
    const trades = Object.values(tradesMap || {}).sort((a, b) => a.ts - b.ts);

    if (trades.length < 10) {
      return {
        ready: false,
        message: "Need 10+ trades to generate your profile",
        tradesNeeded: 10 - trades.length,
      };
    }

    const sellTrades = trades.filter((t) => t.side === "SELL");
    const buyTrades = trades.filter((t) => t.side === "BUY");

    return {
      ready: true,
      generatedAt: Date.now(),
      tradeCount: trades.length,
      bestStrategies: this._analyzeBestStrategies(buyTrades, sellTrades, trades),
      worstConditions: this._analyzeWorstConditions(trades, state),
      optimalSessionLength: this._analyzeOptimalSessionLength(trades, state),
      bestTimeOfDay: this._analyzeBestTimeOfDay(sellTrades),
      tradingStyle: this._determineTradingStyle(trades),
      riskProfile: this._analyzeRiskProfile(buyTrades, state),
      emotionalPatterns: this._analyzeEmotionalPatterns(trades, state),
    };
  },

  _analyzeBestStrategies(buyTrades, sellTrades, allTrades) {
    const strategyStats = {};

    // Group by strategy
    buyTrades.forEach((buy) => {
      const strat = buy.strategy || "Unknown";
      if (!strategyStats[strat]) {
        strategyStats[strat] = { count: 0, wins: 0, totalPnl: 0, avgHoldTime: 0, trades: [] };
      }
      strategyStats[strat].count++;
      strategyStats[strat].trades.push(buy);
    });

    // Match sells to calculate P&L
    sellTrades.forEach((sell) => {
      const matchingBuy = allTrades.find(
        (t) => t.side === "BUY" && t.mint === sell.mint && t.ts < sell.ts
      );
      if (matchingBuy) {
        const strat = matchingBuy.strategy || "Unknown";
        if (strategyStats[strat]) {
          const pnl = sell.realizedPnlSol || 0;
          strategyStats[strat].totalPnl += pnl;
          if (pnl > 0) strategyStats[strat].wins++;
          strategyStats[strat].avgHoldTime += sell.ts - matchingBuy.ts;
        }
      }
    });

    // Calculate metrics
    const results = Object.entries(strategyStats)
      .filter(([_, s]) => s.count >= 2) // Need at least 2 trades
      .map(([name, s]) => ({
        name,
        count: s.count,
        winRate: s.count > 0 ? ((s.wins / s.count) * 100).toFixed(1) : 0,
        totalPnl: s.totalPnl,
        avgPnl: s.count > 0 ? s.totalPnl / s.count : 0,
        avgHoldTime: s.wins > 0 ? Math.round(s.avgHoldTime / s.wins / 60000) : 0, // in minutes
      }))
      .sort((a, b) => b.totalPnl - a.totalPnl);

    return {
      top: results.slice(0, 3),
      worst: results
        .filter((s) => s.totalPnl < 0)
        .sort((a, b) => a.totalPnl - b.totalPnl)
        .slice(0, 2),
      mostUsed: results.sort((a, b) => b.count - a.count)[0] || null,
    };
  },

  _analyzeWorstConditions(trades, state) {
    const conditions = [];

    // 1. Performance after losses
    let afterLossWins = 0,
      afterLossTotal = 0;
    for (let i = 1; i < trades.length; i++) {
      if (trades[i - 1].side === "SELL" && (trades[i - 1].realizedPnlSol || 0) < 0) {
        afterLossTotal++;
        if (trades[i].side === "SELL" && (trades[i].realizedPnlSol || 0) > 0) {
          afterLossWins++;
        }
      }
    }
    if (afterLossTotal >= 3) {
      const afterLossWinRate = ((afterLossWins / afterLossTotal) * 100).toFixed(0);
      if (afterLossWinRate < 40) {
        conditions.push({
          type: "AFTER_LOSS",
          label: "After Losing Trades",
          severity: "high",
          stat: `${afterLossWinRate}% win rate`,
          advice: "Take a 5-minute break after losses before your next trade.",
        });
      }
    }

    // 2. Rapid trading performance
    let rapidWins = 0,
      rapidTotal = 0;
    for (let i = 1; i < trades.length; i++) {
      if (trades[i].ts - trades[i - 1].ts < 120000) {
        // Within 2 minutes
        rapidTotal++;
        if (trades[i].side === "SELL" && (trades[i].realizedPnlSol || 0) > 0) {
          rapidWins++;
        }
      }
    }
    if (rapidTotal >= 3) {
      const rapidWinRate = ((rapidWins / rapidTotal) * 100).toFixed(0);
      if (rapidWinRate < 35) {
        conditions.push({
          type: "RAPID_TRADING",
          label: "Rapid-Fire Trading",
          severity: "high",
          stat: `${rapidWinRate}% win rate`,
          advice: "Slow down. Wait at least 2 minutes between trades.",
        });
      }
    }

    // 3. Large position performance
    const avgSize =
      trades.filter((t) => t.side === "BUY").reduce((sum, t) => sum + (t.solAmount || 0), 0) /
      trades.filter((t) => t.side === "BUY").length;
    let largeWins = 0,
      largeTotal = 0;
    trades
      .filter((t) => t.side === "SELL")
      .forEach((t) => {
        const matchingBuy = trades.find(
          (b) => b.side === "BUY" && b.mint === t.mint && b.ts < t.ts
        );
        if (matchingBuy && matchingBuy.solAmount > avgSize * 1.5) {
          largeTotal++;
          if ((t.realizedPnlSol || 0) > 0) largeWins++;
        }
      });
    if (largeTotal >= 2) {
      const largeWinRate = ((largeWins / largeTotal) * 100).toFixed(0);
      if (largeWinRate < 40) {
        conditions.push({
          type: "LARGE_POSITIONS",
          label: "Oversized Positions",
          severity: "medium",
          stat: `${largeWinRate}% win rate`,
          advice: "Your large trades underperform. Stick to consistent sizing.",
        });
      }
    }

    // 4. Late session performance (last hour)
    const sessionTrades = this._groupBySession(trades, state);
    let lateWins = 0,
      lateTotal = 0;
    sessionTrades.forEach((session) => {
      if (session.length < 5) return;
      const sessionStart = session[0].ts;
      const lateThreshold = sessionStart + 60 * 60 * 1000; // 1 hour in
      session
        .filter((t) => t.ts > lateThreshold && t.side === "SELL")
        .forEach((t) => {
          lateTotal++;
          if ((t.realizedPnlSol || 0) > 0) lateWins++;
        });
    });
    if (lateTotal >= 3) {
      const lateWinRate = ((lateWins / lateTotal) * 100).toFixed(0);
      if (lateWinRate < 35) {
        conditions.push({
          type: "LATE_SESSION",
          label: "Extended Sessions",
          severity: "medium",
          stat: `${lateWinRate}% win rate`,
          advice: "Your performance drops after 1 hour. Consider shorter sessions.",
        });
      }
    }

    return conditions.sort(
      (a, b) => (b.severity === "high" ? 1 : 0) - (a.severity === "high" ? 1 : 0)
    );
  },

  _analyzeOptimalSessionLength(trades, state) {
    const sessionTrades = this._groupBySession(trades, state);
    if (sessionTrades.length < 2) {
      return { optimal: null, message: "Need more session data" };
    }

    const sessionPerformance = sessionTrades.map((session) => {
      const duration =
        session.length > 0 ? (session[session.length - 1].ts - session[0].ts) / 60000 : 0;
      const sells = session.filter((t) => t.side === "SELL");
      const pnl = sells.reduce((sum, t) => sum + (t.realizedPnlSol || 0), 0);
      const wins = sells.filter((t) => (t.realizedPnlSol || 0) > 0).length;
      const winRate = sells.length > 0 ? (wins / sells.length) * 100 : 0;

      return { duration, pnl, winRate, tradeCount: session.length };
    });

    // Find optimal duration bucket
    const buckets = {
      short: { range: "< 30 min", sessions: [], avgPnl: 0, avgWinRate: 0 },
      medium: { range: "30-60 min", sessions: [], avgPnl: 0, avgWinRate: 0 },
      long: { range: "60-120 min", sessions: [], avgPnl: 0, avgWinRate: 0 },
      extended: { range: "> 120 min", sessions: [], avgPnl: 0, avgWinRate: 0 },
    };

    sessionPerformance.forEach((s) => {
      if (s.duration < 30) buckets.short.sessions.push(s);
      else if (s.duration < 60) buckets.medium.sessions.push(s);
      else if (s.duration < 120) buckets.long.sessions.push(s);
      else buckets.extended.sessions.push(s);
    });

    Object.values(buckets).forEach((b) => {
      if (b.sessions.length > 0) {
        b.avgPnl = b.sessions.reduce((sum, s) => sum + s.pnl, 0) / b.sessions.length;
        b.avgWinRate = b.sessions.reduce((sum, s) => sum + s.winRate, 0) / b.sessions.length;
      }
    });

    const best = Object.entries(buckets)
      .filter(([_, b]) => b.sessions.length >= 1)
      .sort((a, b) => b[1].avgPnl - a[1].avgPnl)[0];

    return {
      optimal: best ? best[1].range : null,
      bestPnl: best ? best[1].avgPnl.toFixed(4) : 0,
      bestWinRate: best ? best[1].avgWinRate.toFixed(1) : 0,
      buckets: Object.fromEntries(
        Object.entries(buckets).map(([k, v]) => [
          k,
          {
            range: v.range,
            count: v.sessions.length,
            avgPnl: v.avgPnl.toFixed(4),
            avgWinRate: v.avgWinRate.toFixed(1),
          },
        ])
      ),
    };
  },

  _analyzeBestTimeOfDay(sellTrades) {
    if (sellTrades.length < 5) {
      return { best: null, message: "Need more trades" };
    }

    const timeSlots = {
      morning: { range: "6AM-12PM", wins: 0, total: 0, pnl: 0 },
      afternoon: { range: "12PM-6PM", wins: 0, total: 0, pnl: 0 },
      evening: { range: "6PM-12AM", wins: 0, total: 0, pnl: 0 },
      night: { range: "12AM-6AM", wins: 0, total: 0, pnl: 0 },
    };

    sellTrades.forEach((t) => {
      const hour = new Date(t.ts).getHours();
      let slot;
      if (hour >= 6 && hour < 12) slot = "morning";
      else if (hour >= 12 && hour < 18) slot = "afternoon";
      else if (hour >= 18 && hour < 24) slot = "evening";
      else slot = "night";

      timeSlots[slot].total++;
      timeSlots[slot].pnl += t.realizedPnlSol || 0;
      if ((t.realizedPnlSol || 0) > 0) timeSlots[slot].wins++;
    });

    const results = Object.entries(timeSlots)
      .filter(([_, s]) => s.total >= 2)
      .map(([name, s]) => ({
        name,
        range: s.range,
        winRate: s.total > 0 ? ((s.wins / s.total) * 100).toFixed(1) : 0,
        pnl: s.pnl,
        count: s.total,
      }))
      .sort((a, b) => b.pnl - a.pnl);

    return {
      best: results[0] || null,
      worst: results[results.length - 1] || null,
      breakdown: results,
    };
  },

  _determineTradingStyle(trades) {
    const sellTrades = trades.filter((t) => t.side === "SELL");
    if (sellTrades.length < 5) return { style: "Unknown", description: "Need more data" };

    // Calculate average hold time
    let totalHoldTime = 0,
      holdCount = 0;
    sellTrades.forEach((sell) => {
      const buy = trades.find((t) => t.side === "BUY" && t.mint === sell.mint && t.ts < sell.ts);
      if (buy) {
        totalHoldTime += sell.ts - buy.ts;
        holdCount++;
      }
    });
    const avgHoldMinutes = holdCount > 0 ? totalHoldTime / holdCount / 60000 : 0;

    // Determine style
    if (avgHoldMinutes < 5) {
      return {
        style: "Scalper",
        description: "Quick in-and-out trades, high frequency",
        avgHold: avgHoldMinutes.toFixed(1),
      };
    } else if (avgHoldMinutes < 30) {
      return {
        style: "Day Trader",
        description: "Short-term positions, momentum focused",
        avgHold: avgHoldMinutes.toFixed(1),
      };
    } else if (avgHoldMinutes < 120) {
      return {
        style: "Swing Trader",
        description: "Medium holds, trend following",
        avgHold: avgHoldMinutes.toFixed(1),
      };
    } else {
      return {
        style: "Position Trader",
        description: "Long holds, conviction plays",
        avgHold: avgHoldMinutes.toFixed(1),
      };
    }
  },

  _analyzeRiskProfile(buyTrades, state) {
    if (buyTrades.length < 3) return { profile: "Unknown", avgRisk: 0 };

    const { session } = this._resolve(state);
    const startSol = session.balance || state.settings?.startSol || 10;
    const riskPcts = buyTrades.map((t) => (t.solAmount / startSol) * 100);
    const avgRisk = riskPcts.reduce((a, b) => a + b, 0) / riskPcts.length;
    const maxRisk = Math.max(...riskPcts);
    const plansUsed = buyTrades.filter((t) => t.riskDefined).length;
    const planRate = ((plansUsed / buyTrades.length) * 100).toFixed(0);

    let profile;
    if (avgRisk < 5) profile = "Conservative";
    else if (avgRisk < 15) profile = "Moderate";
    else if (avgRisk < 30) profile = "Aggressive";
    else profile = "High Risk";

    return {
      profile,
      avgRisk: avgRisk.toFixed(1),
      maxRisk: maxRisk.toFixed(1),
      planUsageRate: planRate,
      plansUsed,
    };
  },

  _analyzeEmotionalPatterns(trades, state) {
    const { behavior } = this._resolve(state);
    const patterns = [];

    if ((behavior.fomoTrades || 0) > 2) {
      patterns.push({
        type: "FOMO",
        frequency: behavior.fomoTrades,
        advice: "Wait 60 seconds before entering after seeing green candles.",
      });
    }
    if ((behavior.panicSells || 0) > 2) {
      patterns.push({
        type: "Panic Selling",
        frequency: behavior.panicSells,
        advice: "Set stop losses in advance and trust them.",
      });
    }
    if ((behavior.tiltFrequency || 0) > 1) {
      patterns.push({
        type: "Tilt Trading",
        frequency: behavior.tiltFrequency,
        advice: "Take a mandatory break after 3 consecutive losses.",
      });
    }
    if ((behavior.sunkCostFrequency || 0) > 1) {
      patterns.push({
        type: "Sunk Cost Bias",
        frequency: behavior.sunkCostFrequency,
        advice: "Never average down more than once per position.",
      });
    }

    return patterns;
  },

  _groupBySession(trades, state) {
    // Group trades into sessions (gap of > 30 mins = new session)
    const sessions = [];
    let currentSession = [];
    const SESSION_GAP = 30 * 60 * 1000; // 30 minutes

    trades.forEach((trade, i) => {
      if (i === 0) {
        currentSession.push(trade);
      } else if (trade.ts - trades[i - 1].ts > SESSION_GAP) {
        if (currentSession.length > 0) sessions.push(currentSession);
        currentSession = [trade];
      } else {
        currentSession.push(trade);
      }
    });
    if (currentSession.length > 0) sessions.push(currentSession);

    return sessions;
  },

  // ==========================================
  // TRADER DNA — First-10-Trade Behavior Audit
  // ==========================================

  /**
   * Generate a "Trader DNA" audit from the first 10+ trades.
   * Designed as a one-time "aha moment" showing the user who they are as a trader.
   * @returns {{ ready: boolean, style: string, riskProfile: string, tendency: string, topStrategy: object|null, insight: string, stats: object }}
   */
  generateAlertAccuracySummary(state) {
    const history = state?.coachingHistory;
    if (!history) return null;

    let totalShown = 0;
    let totalCorrect = 0;
    let totalFalseAlarms = 0;

    for (const tracker of Object.values(history)) {
      totalShown += tracker.shown || 0;
      totalCorrect += tracker.correctWarnings || 0;
      totalFalseAlarms += tracker.falseAlarms || 0;
    }

    const totalOutcomes = totalCorrect + totalFalseAlarms;
    if (totalOutcomes < 2) return null;

    const accuracyPct = totalOutcomes > 0
      ? Math.round((totalCorrect / totalOutcomes) * 100)
      : 0;

    return { alertsFired: totalShown, correctWarnings: totalCorrect, falseAlarms: totalFalseAlarms, accuracyPct };
  },

  generateBehaviorAudit(state) {
    const { trades: tradesMap, session, behavior } = this._resolve(state);
    const trades = Object.values(tradesMap || {}).sort((a, b) => a.ts - b.ts);

    if (trades.length < 10) {
      return { ready: false, tradesNeeded: 10 - trades.length };
    }

    const sellTrades = trades.filter(t => t.side === 'SELL');
    const buyTrades = trades.filter(t => t.side === 'BUY');
    const wins = sellTrades.filter(t => (t.realizedPnlSol || 0) > 0).length;
    const losses = sellTrades.filter(t => (t.realizedPnlSol || 0) < 0).length;
    const winRate = sellTrades.length > 0 ? ((wins / sellTrades.length) * 100) : 0;

    // 1. Trading Style (from hold times)
    const styleObj = this._determineTradingStyle(trades);
    const styleLabel = styleObj.style; // Extract string from object

    // 2. Risk Profile
    const riskProfile = this._analyzeRiskProfile(buyTrades, state);

    // 3. Emotional Tendency (from behavioral flags)
    const totalBehavioral = (behavior.tiltFrequency || 0) + (behavior.fomoTrades || 0) +
      (behavior.panicSells || 0) + (behavior.overtradingFrequency || 0);
    let tendency = 'Disciplined';
    if (totalBehavioral === 0) tendency = 'Disciplined';
    else if ((behavior.fomoTrades || 0) > (behavior.tiltFrequency || 0)) tendency = 'Reactive';
    else if ((behavior.tiltFrequency || 0) > 1) tendency = 'Impulsive';
    else tendency = 'Developing';

    // 4. Top strategy
    const strategyAnalysis = this._analyzeBestStrategies(buyTrades, sellTrades, trades);
    const topStrategy = strategyAnalysis.top?.[0] || null;

    // 5. Key insight — the one thing that matters most
    let insight = '';
    const disciplineScore = session.disciplineScore ?? 100;

    if (disciplineScore >= 90 && winRate >= 50) {
      insight = `Strong start. ${winRate.toFixed(0)}% win rate with ${disciplineScore}/100 discipline. Your edge is consistency.`;
    } else if (winRate >= 60 && disciplineScore < 70) {
      insight = `You're winning ${winRate.toFixed(0)}% of trades but discipline is ${disciplineScore}/100. Your instincts are good — adding structure will amplify results.`;
    } else if (winRate < 40 && totalBehavioral > 2) {
      insight = `${winRate.toFixed(0)}% win rate with ${totalBehavioral} behavioral flags. Emotional trades are costing you. Focus on following your plan.`;
    } else if (topStrategy && parseFloat(topStrategy.winRate) > 60) {
      insight = `${topStrategy.name} is your best play (${topStrategy.winRate}% WR). Lean into what works.`;
    } else {
      insight = `${trades.length} trades analyzed. Your ${styleLabel} style has a ${winRate.toFixed(0)}% win rate. Keep building data for deeper insights.`;
    }

    // Log to diagnostics
    try {
      DiagnosticsStore.logEvent(EventType.TRADER_PROFILE_UPDATE, {
        source: 'behavior_audit',
        style: styleLabel,
        riskProfile: riskProfile.profile,
        tendency,
        winRate: +winRate.toFixed(1),
        disciplineScore,
        tradeCount: trades.length,
        mode: Store.isShadowMode() ? 'shadow' : 'paper',
      });
    } catch (_) { /* non-critical */ }

    return {
      ready: true,
      style: styleLabel,
      riskProfile: riskProfile.profile,
      tendency,
      topStrategy,
      insight,
      stats: {
        tradeCount: trades.length,
        winRate: +winRate.toFixed(1),
        wins,
        losses,
        disciplineScore,
        totalPnlSol: sellTrades.reduce((s, t) => s + (t.realizedPnlSol || 0), 0),
        behavioralFlags: totalBehavioral,
      },
    };
  },

  // ==========================================
  // CROSS-MODE TRADE FILTERING
  // ==========================================

  _getFilteredTradesMap(state, modeFilter) {
    const paperTrades = state.trades || {};
    const shadowTrades = state.shadowTrades || {};
    const merged = Object.assign({}, paperTrades, shadowTrades);

    if (modeFilter === "all") return merged;

    const filtered = {};
    for (const [id, trade] of Object.entries(merged)) {
      if (modeFilter === "paper") {
        if (trade.mode === "paper" || trade.mode === undefined) {
          filtered[id] = trade;
        }
      } else if (modeFilter === "real") {
        if (trade.mode === "analysis" || trade.mode === "shadow") {
          filtered[id] = trade;
        }
      }
    }
    return filtered;
  },

  // ==========================================
  // TIME-OF-DAY ANALYSIS
  // ==========================================

  analyzeTimeOfDay(state, modeFilter) {
    const tradesMap = this._getFilteredTradesMap(state, modeFilter || "all");
    const sellTrades = Object.values(tradesMap).filter((t) => t.side === "SELL");

    // Initialize 24 buckets
    const buckets = [];
    for (let h = 0; h < 24; h++) {
      buckets.push({ hour: h, netPnl: 0, wins: 0, losses: 0, count: 0 });
    }

    for (const trade of sellTrades) {
      const hour = new Date(trade.ts).getHours();
      const pnl = trade.realizedPnlSol || 0;
      buckets[hour].count++;
      buckets[hour].netPnl += pnl;
      if (pnl > 0) buckets[hour].wins++;
      else if (pnl < 0) buckets[hour].losses++;
    }

    // Top 3 hours by netPnl where count >= 5
    const qualifying = buckets.filter((b) => b.count >= 5);
    const topHours = qualifying
      .slice()
      .sort((a, b) => b.netPnl - a.netPnl)
      .slice(0, 3);

    return {
      buckets,
      topHours,
      hasEnoughData: qualifying.length >= 1,
    };
  },

  // ==========================================
  // MARKET CAP BUCKET ANALYSIS
  // ==========================================

  analyzeMarketCapBuckets(state, modeFilter) {
    const tradesMap = this._getFilteredTradesMap(state, modeFilter || "all");
    const sellTrades = Object.values(tradesMap).filter(
      (t) => t.side === "SELL" && t.marketCapUsdAtFill > 0
    );

    const ranges = [
      { label: "<1M", max: 1e6 },
      { label: "1-5M", max: 5e6 },
      { label: "5-20M", max: 20e6 },
      { label: "20-100M", max: 100e6 },
      { label: ">100M", max: Infinity },
    ];

    const buckets = ranges.map((r) => ({
      label: r.label,
      max: r.max,
      netPnl: 0,
      wins: 0,
      losses: 0,
      count: 0,
      winRate: 0,
    }));

    for (const trade of sellTrades) {
      const mc = trade.marketCapUsdAtFill;
      for (const bucket of buckets) {
        if (mc <= bucket.max) {
          const pnl = trade.realizedPnlSol || 0;
          bucket.count++;
          bucket.netPnl += pnl;
          if (pnl > 0) bucket.wins++;
          else if (pnl < 0) bucket.losses++;
          break;
        }
      }
    }

    // Calculate win rates
    for (const bucket of buckets) {
      bucket.winRate = bucket.count > 0 ? ((bucket.wins / bucket.count) * 100) : 0;
    }

    // Clean up internal max field before returning
    const result = buckets.map(({ label, netPnl, wins, losses, count, winRate }) => ({
      label, netPnl, wins, losses, count, winRate,
    }));

    return {
      buckets: result,
      hasData: sellTrades.length > 0,
    };
  },

  // ==========================================
  // PLAN ADHERENCE ANALYSIS
  // ==========================================

  analyzePlanAdherence(state) {
    const tradesMap = Store.getActiveTrades() || {};
    const sellTrades = Object.values(tradesMap).filter(
      (t) => t.side === "SELL" && t.planAdherence
    );

    let totalPlanned = sellTrades.length;
    let stopsRespected = 0;
    let totalStops = 0;
    let targetsHit = 0;
    let totalTargets = 0;

    for (const trade of sellTrades) {
      const pa = trade.planAdherence;
      if (pa.plannedStop !== undefined && pa.plannedStop !== null) {
        totalStops++;
        if (!pa.stopViolated) stopsRespected++;
      }
      if (pa.plannedTarget !== undefined && pa.plannedTarget !== null) {
        totalTargets++;
        if (pa.hitTarget) targetsHit++;
      }
    }

    return {
      totalPlanned,
      stopsRespected,
      totalStops,
      targetsHit,
      totalTargets,
    };
  },

  // ==========================================
  // EMOTION BREAKDOWN ANALYSIS
  // ==========================================

  analyzeEmotionBreakdown(state) {
    const tradesMap = Store.getActiveTrades() || {};
    const sellTrades = Object.values(tradesMap).filter(
      (t) => t.side === "SELL" && t.emotion
    );

    const emotionMap = {};
    for (const trade of sellTrades) {
      const tag = trade.emotion;
      if (!emotionMap[tag]) {
        emotionMap[tag] = { tag, count: 0, netPnl: 0, wins: 0, losses: 0, winRate: 0 };
      }
      const entry = emotionMap[tag];
      const pnl = trade.realizedPnlSol || 0;
      entry.count++;
      entry.netPnl += pnl;
      if (pnl > 0) entry.wins++;
      else if (pnl < 0) entry.losses++;
    }

    const emotions = Object.values(emotionMap);
    for (const e of emotions) {
      e.winRate = e.count > 0 ? ((e.wins / e.count) * 100) : 0;
    }

    return {
      emotions,
      hasData: emotions.length > 0,
    };
  },

  // ==========================================
  // SESSION REPLAY — TRADE LOOKUP
  // ==========================================

  getTradesForSession(state, session) {
    if (!session || !Array.isArray(session.trades) || session.trades.length === 0) {
      return [];
    }

    const paperTrades = state.trades || {};
    const shadowTrades = state.shadowTrades || {};
    const results = [];

    for (const id of session.trades) {
      const trade = paperTrades[id] || shadowTrades[id];
      if (trade) results.push(trade);
    }

    results.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    return results;
  },

  calculateConsistencyScore(state) {
    const { trades: tradesMap } = this._resolve(state);
    const trades = Object.values(tradesMap || {}).sort((a, b) => a.ts - b.ts);
    if (trades.length < 5) {
      return { score: null, message: "Need 5+ trades for consistency score", breakdown: null };
    }

    const breakdown = {
      winRateStability: 0,
      sizingConsistency: 0,
      frequencyStability: 0,
      strategyFocus: 0,
    };

    // 1. Win Rate Stability (25 pts)
    // Calculate rolling 5-trade win rates and measure variance
    const sellTrades = trades.filter((t) => t.side === "SELL");
    if (sellTrades.length >= 5) {
      const windowSize = Math.min(5, Math.floor(sellTrades.length / 2));
      const rollingWinRates = [];

      for (let i = windowSize; i <= sellTrades.length; i++) {
        const window = sellTrades.slice(i - windowSize, i);
        const wins = window.filter((t) => (t.realizedPnlSol || 0) > 0).length;
        rollingWinRates.push(wins / windowSize);
      }

      if (rollingWinRates.length > 1) {
        const avg = rollingWinRates.reduce((a, b) => a + b, 0) / rollingWinRates.length;
        const variance =
          rollingWinRates.reduce((sum, r) => sum + Math.pow(r - avg, 2), 0) /
          rollingWinRates.length;
        const stdDev = Math.sqrt(variance);
        // Lower stdDev = more stable = higher score
        breakdown.winRateStability = Math.max(0, 25 - stdDev * 100);
      } else {
        breakdown.winRateStability = 20; // Not enough data
      }
    } else {
      breakdown.winRateStability = 15; // Minimal data
    }

    // 2. Position Sizing Consistency (25 pts)
    // Measure variance in SOL amounts
    const buyTrades = trades.filter((t) => t.side === "BUY");
    if (buyTrades.length >= 3) {
      const sizes = buyTrades.map((t) => t.solAmount);
      const avgSize = sizes.reduce((a, b) => a + b, 0) / sizes.length;
      const variance = sizes.reduce((sum, s) => sum + Math.pow(s - avgSize, 2), 0) / sizes.length;
      const cv = Math.sqrt(variance) / avgSize; // Coefficient of variation
      // Lower CV = more consistent sizing
      breakdown.sizingConsistency = Math.max(0, 25 - cv * 25);
    } else {
      breakdown.sizingConsistency = 15;
    }

    // 3. Trade Frequency Stability (25 pts)
    // Measure variance in time between trades
    if (trades.length >= 4) {
      const intervals = [];
      for (let i = 1; i < trades.length; i++) {
        intervals.push(trades[i].ts - trades[i - 1].ts);
      }
      const avgInterval = intervals.reduce((a, b) => a + b, 0) / intervals.length;
      const variance =
        intervals.reduce((sum, i) => sum + Math.pow(i - avgInterval, 2), 0) / intervals.length;
      const cv = Math.sqrt(variance) / avgInterval;
      // Lower CV = more consistent timing
      breakdown.frequencyStability = Math.max(0, 25 - cv * 12.5);
    } else {
      breakdown.frequencyStability = 15;
    }

    // 4. Strategy Focus (25 pts)
    // % of trades using top 2 strategies
    const strategyCounts = {};
    buyTrades.forEach((t) => {
      const strat = t.strategy || "Unknown";
      strategyCounts[strat] = (strategyCounts[strat] || 0) + 1;
    });

    const sortedStrategies = Object.entries(strategyCounts).sort((a, b) => b[1] - a[1]);
    const top2Count = sortedStrategies.slice(0, 2).reduce((sum, [_, count]) => sum + count, 0);
    const focusRatio = buyTrades.length > 0 ? top2Count / buyTrades.length : 0;
    breakdown.strategyFocus = focusRatio * 25;

    // Calculate total score
    const score = Math.round(
      breakdown.winRateStability +
        breakdown.sizingConsistency +
        breakdown.frequencyStability +
        breakdown.strategyFocus
    );

    let message = "";
    if (score >= 80) message = "Highly consistent trading patterns";
    else if (score >= 60) message = "Good consistency, minor variations";
    else if (score >= 40) message = "Moderate consistency, room for improvement";
    else message = "Inconsistent patterns detected";

    return {
      score,
      message,
      breakdown: {
        winRateStability: Math.round(breakdown.winRateStability),
        sizingConsistency: Math.round(breakdown.sizingConsistency),
        frequencyStability: Math.round(breakdown.frequencyStability),
        strategyFocus: Math.round(breakdown.strategyFocus),
      },
    };
  },
};
