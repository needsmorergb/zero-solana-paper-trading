/**
 * Behavioral Experiments (COACH-04)
 *
 * CBT-style structured experiments. After a session with detected behavioral
 * patterns, assign an experiment for the next session. Surface at session start.
 * After the experiment session, show comparative results.
 *
 * Closes the therapeutic loop: insight -> experiment -> evidence -> updated belief.
 */

import { Store } from '../store.js';

const EXPERIMENT_TEMPLATES = {
    pause_after_tilt: {
        description: 'Pause 5 min after your next TILT alert. Track whether your session outcome improves.',
        targetTriggerId: 'tilt',
        metric: 'sessionPnl'
    },
    wait_before_buy: {
        description: 'Wait 2 min before every buy this session. Track your win rate.',
        targetTriggerId: 'fomo',
        metric: 'winRate'
    },
    reduce_size: {
        description: 'Use 50% of your usual position size this session. Compare your P&L.',
        targetTriggerId: null,
        metric: 'sessionPnl'
    },
    stop_at_contract: {
        description: 'Stop when you hit your contract limit this session. Compare your P&L to sessions where you kept going.',
        targetTriggerId: 'contract_maxLosses',
        metric: 'sessionPnl'
    }
};

export const BehavioralExperiments = {
    assign(triggerType) {
        const settings = Store.state?.settings;
        if (!settings) return null;
        if (!settings.experiments) settings.experiments = { active: null, history: [] };
        if (settings.experiments.active) return null;

        let templateKey = null;
        if (triggerType === 'tilt') templateKey = 'pause_after_tilt';
        else if (triggerType === 'fomo') templateKey = 'wait_before_buy';
        else templateKey = 'reduce_size';

        const template = EXPERIMENT_TEMPLATES[templateKey];
        settings.experiments.active = {
            id: templateKey + '_' + Date.now(),
            type: templateKey,
            description: template.description,
            assignedAt: Date.now(),
            targetTriggerId: template.targetTriggerId,
            metric: template.metric
        };
        return settings.experiments.active;
    },

    getActive() {
        return Store.state?.settings?.experiments?.active ?? null;
    },

    recordResult(sessionPnl, winRate) {
        const experiments = Store.state?.settings?.experiments;
        if (!experiments?.active) return null;
        const exp = experiments.active;
        exp.completedAt = Date.now();
        exp.result = { sessionPnl, winRate };

        if (!experiments.history) experiments.history = [];
        experiments.history.push(exp);
        experiments.active = null;
        return exp;
    },

    getComparison() {
        const experiments = Store.state?.settings?.experiments;
        const history = experiments?.history || [];
        if (history.length < 1) return null;
        const latest = history[history.length - 1];
        // Match dismiss by id when present; fall back to assignedAt timestamp so
        // the X button still works when experiment.id is missing or empty (bug:
        // empty-string id collapsed the truthy guard and dismiss silently no-op'd).
        const latestKey = latest.id || (latest.assignedAt ? `ts:${latest.assignedAt}` : null);
        if (latestKey && experiments?.dismissedComparisonId === latestKey) return null;

        const sessionHistory = Store.getActiveSessionHistory() || [];
        const controlSessions = sessionHistory.filter(s => {
            const sTime = s.startTime || s.startedAt || s.ts;
            return sTime && sTime < latest.assignedAt;
        }).slice(-5);

        if (controlSessions.length === 0) return null;

        const controlAvgPnl = controlSessions.reduce((sum, s) => sum + (s.realized || s.realizedPnlSol || 0), 0) / controlSessions.length;
        const experimentPnl = latest.result?.sessionPnl ?? 0;

        return {
            experiment: latest,
            controlAvgPnl: controlAvgPnl.toFixed(2),
            experimentPnl: experimentPnl.toFixed(2),
            improved: experimentPnl > controlAvgPnl,
            controlCount: controlSessions.length
        };
    },

    dismissComparison(experimentId) {
        const settings = Store.state?.settings;
        if (!settings) return;
        if (!settings.experiments) settings.experiments = { active: null, history: [] };
        // If caller passes a falsy key, derive one from the latest history entry so
        // the dismiss persists across re-renders (defense in depth — getComparison
        // also falls back to assignedAt).
        let key = experimentId;
        if (!key) {
            const history = settings.experiments.history || [];
            const latest = history[history.length - 1];
            key = latest?.id || (latest?.assignedAt ? `ts:${latest.assignedAt}` : null);
        }
        if (!key) return;
        settings.experiments.dismissedComparisonId = key;
        Store.save();
    }
};
