// Import sub-modules
import { PnlCalculator } from "./pnl-calculator.js";
import { Analytics } from "./analytics.js";
import { OrderExecution } from "./order-execution.js";

// Export unified Trading object with all methods
export const Trading = {
  // PnL Calculator methods
  getSolPrice: () => PnlCalculator.getSolPrice(),
  fmtSol: (n) => PnlCalculator.fmtSol(n),
  getUnrealizedPnl: (state, currentTokenMint) =>
    PnlCalculator.getUnrealizedPnl(state, currentTokenMint),

  // Analytics methods
  analyzeRecentTrades: (state) => Analytics.analyzeRecentTrades(state),
  calculateDiscipline: (trade, state) => Analytics.calculateDiscipline(trade, state),
  updateStreaks: (trade, state) => Analytics.updateStreaks(trade, state),

  // Order Execution methods
  // clickTs: timestamp captured at button click for accurate chart marker placement
  // priceSnapshot: { priceUsd, marketCap, source, mint, symbol } captured at clickTs.
  //   When provided, the trade fills at the snapshot price (gates can no longer drift the fill).
  buy: async (amountSol, strategy, tokenInfo, tradePlan, clickTs, priceSnapshot) =>
    await OrderExecution.buy(amountSol, strategy, tokenInfo, tradePlan, clickTs, priceSnapshot),
  sell: async (pct, strategy, tokenInfo, clickTs, priceSnapshot) =>
    await OrderExecution.sell(pct, strategy, tokenInfo, clickTs, priceSnapshot),
  tagTrade: async (tradeId, updates) => await OrderExecution.tagTrade(tradeId, updates),
};
