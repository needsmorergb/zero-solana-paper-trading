/**
 * ZERO Adaptive Coaching Engine
 *
 * Wraps CoachingEvaluator with personalization:
 * 1. Response style (gentle/balanced/direct) — affects message tone
 * 2. Trigger sensitivity — adjusts based on per-trigger false alarm rate
 * 3. Intervention frequency — reduces for triggers user consistently handles well
 * 4. CBT-style reframing — "What evidence supports this?" instead of "Stop doing X"
 *
 * Shadow mode gets its own adaptation track since real-money behavior
 * patterns may differ from paper.
 */

import { Store } from '../store.js';
import { CoachingEvaluator } from './coaching-evaluator.js';

// CBT-style reframing templates per trigger type
const CBT_TEMPLATES = {
    rapid_trades: {
        gentle: 'You\'ve placed several trades quickly. What\'s your thesis for this one?',
        balanced: 'Rapid trading detected. Your data shows this pattern underperforms. Pause and verify your edge.',
        direct: 'You\'re firing trades too fast. Your win rate drops significantly in rapid mode. Slow down.',
    },
    strategy_drift: {
        gentle: 'This isn\'t your strongest strategy. What drew you to it right now?',
        balanced: 'You\'re drifting from your proven plays. Your best results come from a different approach.',
        direct: 'Strategy drift. Your data is clear — stick to what works.',
    },
    session_fatigue: {
        gentle: 'You\'ve been trading a while. How are you feeling? Fresh decisions need fresh eyes.',
        balanced: 'Session fatigue zone. Your performance historically drops at this point. Consider wrapping up.',
        direct: 'You\'re past your optimal session length. End the session.',
    },
    oversized_position: {
        gentle: 'This position is larger than your usual. What makes this one different?',
        balanced: 'Position size is above your average. Larger entries haven\'t improved your results.',
        direct: 'Oversized. Your data shows bigger isn\'t better for your style. Size down.',
    },
    poor_time_of_day: {
        gentle: 'Your best trading hours are earlier. Is there a specific reason to trade now?',
        balanced: 'Your win rate is lower at this time of day. Consider waiting for your optimal window.',
        direct: 'Bad time slot. Your data says wait.',
    },
    loss_streak: {
        gentle: 'A few losses in a row. What would your plan be if you stepped away for 5 minutes?',
        balanced: 'Loss streak building. Your data shows recovery improves after a short break.',
        direct: 'Stop. You\'re on a loss streak. Take a 5-minute break before your next trade.',
    },
    profit_giveback: {
        gentle: 'You had a nice run. What\'s your plan to protect these gains?',
        balanced: 'Profits are slipping. Consider whether this trade protects or risks your session gains.',
        direct: 'You\'re giving back profits. Lock in what you have.',
    },
};

export const AdaptiveCoach = {
    /**
     * Evaluate pre-trade context with adaptive personalization.
     * Wraps CoachingEvaluator.evaluate() with tone and sensitivity adjustments.
     *
     * @param {Object} context - { side, solAmount, strategy, mint }
     * @param {Object} state - Full store state
     * @returns {Object|null} - { triggerId, severity, message, confidence, adapted: true }
     */
    evaluate(context, state) {
        const profile = state.coachingProfile;
        if (!profile) return CoachingEvaluator.evaluate(context, state);

        // Get base evaluation
        const result = CoachingEvaluator.evaluate(context, state);
        if (!result) return null;

        const triggerId = result.triggerId;
        const tracker = state.coachingHistory?.[triggerId];

        // Adaptive sensitivity: skip if user handles this trigger well
        if (tracker && tracker.shown >= 5) {
            const heededRate = tracker.heeded / tracker.shown;
            const falseAlarmRate = tracker.falseAlarms / Math.max(1, tracker.correctWarnings + tracker.falseAlarms);

            // If user heeds <10% and false alarm rate is >60%, this trigger is noise for them
            if (heededRate < 0.1 && falseAlarmRate > 0.6) {
                console.log(`[AdaptiveCoach] Suppressing ${triggerId} — low heed rate, high false alarm`);
                return null;
            }
        }

        // Adaptive message tone
        const style = profile.responseStyle || 'balanced';
        const cbtTemplate = CBT_TEMPLATES[triggerId]?.[style];

        if (cbtTemplate) {
            // Replace the standard message with CBT-style reframing
            const adaptedMessage = {
                main: cbtTemplate,
                footer: result.message?.footer,
            };

            // If we have data-driven stats, append them
            if (result.message?.main && style !== 'gentle') {
                // Extract the data portion from the original message (after the first line)
                const originalLines = result.message.main.split('\n');
                if (originalLines.length > 1) {
                    adaptedMessage.main += '\n' + originalLines.slice(1).join('\n');
                }
            }

            return {
                ...result,
                message: adaptedMessage,
                adapted: true,
                adaptiveStyle: style,
            };
        }

        return { ...result, adapted: false };
    },

    /**
     * Record that user acknowledged a pattern (e.g., clicked "I know" on a coaching alert).
     * Acknowledged patterns get longer cooldowns.
     */
    acknowledgePattern(triggerId) {
        const state = Store.state;
        if (!state) return;
        if (!state.coachingProfile) this._ensureProfile(state);

        const profile = state.coachingProfile;
        if (!profile.acknowledgedPatterns.includes(triggerId)) {
            profile.acknowledgedPatterns.push(triggerId);
        }

        // Double the cooldown for acknowledged triggers
        if (!profile.adaptiveThresholds[triggerId]) {
            profile.adaptiveThresholds[triggerId] = {};
        }
        profile.adaptiveThresholds[triggerId].cooldownMultiplier = 2.0;

        Store.save();
    },

    /**
     * Get the current coaching profile, creating default if needed.
     */
    getProfile() {
        const state = Store.state;
        if (!state) return null;
        if (!state.coachingProfile) this._ensureProfile(state);
        return state.coachingProfile;
    },

    /**
     * Update response style preference.
     * @param {'gentle'|'balanced'|'direct'} style
     */
    setResponseStyle(style) {
        const state = Store.state;
        if (!state) return;
        if (!state.coachingProfile) this._ensureProfile(state);
        state.coachingProfile.responseStyle = style;
        Store.save();
    },

    /**
     * Auto-detect weaknesses from coaching history.
     * Called periodically to keep the profile current.
     */
    updateWeaknesses() {
        const state = Store.state;
        if (!state) return;
        if (!state.coachingHistory) return;
        if (!state.coachingProfile) this._ensureProfile(state);

        const weaknesses = [];
        for (const [triggerId, tracker] of Object.entries(state.coachingHistory)) {
            if (tracker.shown >= 3 && tracker.correctWarnings > tracker.falseAlarms) {
                weaknesses.push(triggerId);
            }
        }
        state.coachingProfile.knownWeaknesses = weaknesses;
        Store.save();
    },

    _ensureProfile(state) {
        if (!state) return;
        if (!state.coachingProfile) {
            state.coachingProfile = {
                responseStyle: 'balanced',
                knownWeaknesses: [],
                acknowledgedPatterns: [],
                interventionHistory: [],
                adaptiveThresholds: {},
            };
        }
    },

    formatAlertMessage(type, data, state) {
        const style = state?.coachingProfile?.responseStyle || state?.settings?.professor?.responseStyle || 'balanced';

        const STYLE_WRAP = {
            gentle: { prefix: 'Something to consider: ', suffix: ' — just a thought.' },
            balanced: { prefix: '', suffix: '' },
            direct: { prefix: 'Heads up: ', suffix: '' },
        };

        const templates = {
            TILT: (d) => `${d.lossStreak || '?'} losses in a row.${d.afterLossWinRate ? ` Your win rate drops to ${d.afterLossWinRate}% after loss streaks.` : ' Consider whether your next trade is a plan or a reaction.'}`,
            FOMO: () => 'Quick entry after a loss. Revenge trades have a lower win rate — is this setup in your plan?',
            PANIC: (d) => `Sold ${d.holdTime || 'quickly'} after entry at a loss. Did this exit follow your plan, or was it reactive?`,
            SUNK_COST: () => 'Adding to a losing position. Your plan should define max adds — check before sizing up.',
            VELOCITY: (d) => `${d.tradeCount || 5} trades in ${d.windowMin || 5} minutes.${d.rapidWinRate ? ` Your win rate on rapid trades is ${d.rapidWinRate}%.` : ''}`,
            DRIFT: (d) => `Trading without your usual strategy.${d.bestStrategy ? ` Your best setup is ${d.bestStrategy}.` : ''}`,
            PROFIT_NEGLECT: (d) => `${d.symbol || 'Token'} peaked at +${d.peakPct || '?'}%, now ${d.currentPct || '?'}%. Consider taking partial profits.`,
            MARKET_REGIME: (d) => d.message,
            LOSS_LIMIT: (d) => d.message,
        };

        const wrap = STYLE_WRAP[style] || STYLE_WRAP.balanced;
        const template = templates[type];
        const body = template ? template(data || {}) : (data?.message || type);
        return `${wrap.prefix}${body}${wrap.suffix}`;
    },
};
