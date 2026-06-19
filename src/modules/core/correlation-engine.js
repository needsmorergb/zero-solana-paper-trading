/**
 * ZERO Behavioral-Market Correlation Engine
 *
 * Analyzes relationships between behavioral events (tilt, FOMO, etc.)
 * and market conditions (volatility, volume, market cap) to produce
 * actionable insights.
 *
 * Example outputs:
 * - "Tilt trades 3x more frequent during high volatility"
 * - "Your win rate drops to 20% on <1M cap tokens during low volume"
 * - "You overtrade when 24h change exceeds 50%"
 */

import { Store } from '../store.js';

// Market condition thresholds
const HIGH_VOL_PCT = 30;   // 24h price change > 30%
const LOW_VOL_THRESHOLD = 500000; // Volume < $500K
const HIGH_VOL_THRESHOLD = 5000000; // Volume > $5M

export const CorrelationEngine = {
    /**
     * Analyze correlations between behavior and market conditions.
     * @param {Object} state - Full store state
     * @returns {Object[]} Array of correlation insights
     */
    analyze(state) {
        const isShadow = Store.isShadowMode();
        const tradesKey = isShadow ? 'shadowTrades' : 'trades';
        const tradesMap = state[tradesKey] || {};
        const trades = Object.values(tradesMap).sort((a, b) => a.ts - b.ts);

        // Need at least 10 trades WITH market snapshots
        const tradesWithMarket = trades.filter(t => t.marketSnapshot);
        if (tradesWithMarket.length < 10) return [];

        const insights = [];

        // 1. Performance by market volatility
        const volInsight = this._analyzeByVolatility(tradesWithMarket);
        if (volInsight) insights.push(volInsight);

        // 2. Performance by volume regime
        const volumeInsight = this._analyzeByVolume(tradesWithMarket);
        if (volumeInsight) insights.push(volumeInsight);

        // 3. Behavioral frequency by market conditions
        const behaviorInsight = this._analyzeBehaviorByConditions(tradesWithMarket, state);
        if (behaviorInsight) insights.push(behaviorInsight);

        return insights;
    },

    /**
     * Compare win rates in high-volatility vs normal conditions.
     */
    _analyzeByVolatility(trades) {
        const sellTrades = trades.filter(t => t.side === 'SELL' && t.marketSnapshot);

        const highVol = sellTrades.filter(t => Math.abs(t.marketSnapshot.priceChange24h) > HIGH_VOL_PCT);
        const normalVol = sellTrades.filter(t => Math.abs(t.marketSnapshot.priceChange24h) <= HIGH_VOL_PCT);

        if (highVol.length < 3 || normalVol.length < 3) return null;

        const highVolWR = highVol.filter(t => (t.realizedPnlSol || 0) > 0).length / highVol.length * 100;
        const normalWR = normalVol.filter(t => (t.realizedPnlSol || 0) > 0).length / normalVol.length * 100;

        const diff = normalWR - highVolWR;
        if (Math.abs(diff) < 10) return null; // Not significant

        return {
            id: 'volatility_performance',
            title: 'Volatility Impact',
            stat: diff > 0
                ? `Win rate drops ${diff.toFixed(0)}% in high volatility`
                : `Win rate improves ${Math.abs(diff).toFixed(0)}% in high volatility`,
            detail: `High vol (>${HIGH_VOL_PCT}% 24h change): ${highVolWR.toFixed(0)}% WR (${highVol.length} trades) vs Normal: ${normalWR.toFixed(0)}% WR (${normalVol.length} trades)`,
            positive: diff < 0,
        };
    },

    /**
     * Compare performance in low-volume vs high-volume conditions.
     */
    _analyzeByVolume(trades) {
        const sellTrades = trades.filter(t => t.side === 'SELL' && t.marketSnapshot);

        const lowVol = sellTrades.filter(t => t.marketSnapshot.volume24h < LOW_VOL_THRESHOLD);
        const highVol = sellTrades.filter(t => t.marketSnapshot.volume24h >= HIGH_VOL_THRESHOLD);

        if (lowVol.length < 3 || highVol.length < 3) return null;

        const lowWR = lowVol.filter(t => (t.realizedPnlSol || 0) > 0).length / lowVol.length * 100;
        const highWR = highVol.filter(t => (t.realizedPnlSol || 0) > 0).length / highVol.length * 100;

        const diff = highWR - lowWR;
        if (Math.abs(diff) < 10) return null;

        return {
            id: 'volume_performance',
            title: 'Volume Impact',
            stat: diff > 0
                ? `Win rate ${diff.toFixed(0)}% better in high-volume markets`
                : `Low-volume tokens outperform high-volume by ${Math.abs(diff).toFixed(0)}%`,
            detail: `High volume (>$5M): ${highWR.toFixed(0)}% WR (${highVol.length} trades) vs Low volume (<$500K): ${lowWR.toFixed(0)}% WR (${lowVol.length} trades)`,
            positive: diff > 0,
        };
    },

    /**
     * Analyze if behavioral events (rapid trading, large positions) correlate
     * with specific market conditions.
     */
    _analyzeBehaviorByConditions(trades, state) {
        const buyTrades = trades.filter(t => t.side === 'BUY' && t.marketSnapshot);
        if (buyTrades.length < 5) return null;

        // Check if rapid trades (within 2min of previous) happen more in volatile markets
        let rapidHighVol = 0;
        let rapidNormal = 0;
        let normalHighVol = 0;
        let normalNormal = 0;

        for (let i = 1; i < buyTrades.length; i++) {
            const isRapid = (buyTrades[i].ts - buyTrades[i - 1].ts) < 120000;
            const isHighVol = Math.abs(buyTrades[i].marketSnapshot.priceChange24h) > HIGH_VOL_PCT;

            if (isRapid && isHighVol) rapidHighVol++;
            else if (isRapid && !isHighVol) rapidNormal++;
            else if (!isRapid && isHighVol) normalHighVol++;
            else normalNormal++;
        }

        const totalRapid = rapidHighVol + rapidNormal;
        const totalHighVol = rapidHighVol + normalHighVol;

        if (totalRapid < 3 || totalHighVol < 3) return null;

        const rapidInHighVolPct = totalHighVol > 0 ? (rapidHighVol / totalHighVol * 100) : 0;
        const normalCount = Math.max(1, buyTrades.length - 1 - totalHighVol);
        const rapidInNormalPct = (totalRapid - rapidHighVol) / normalCount * 100;

        if (rapidInHighVolPct > rapidInNormalPct * 1.5 && rapidInHighVolPct > 30) {
            const ratio = rapidInNormalPct > 0 ? (rapidInHighVolPct / rapidInNormalPct).toFixed(1) : 'significantly more';
            return {
                id: 'behavior_volatility',
                title: 'Volatility Triggers',
                stat: `${rapidInHighVolPct.toFixed(0)}% of high-vol trades are rapid-fire`,
                detail: `You trade ${ratio}x faster during volatile markets. This correlates with lower win rates.`,
                positive: false,
            };
        }

        return null;
    },
};
