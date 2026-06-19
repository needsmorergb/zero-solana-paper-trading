/**
 * ZERO Data Manager
 * Centralized data export, selective delete, and full wipe functionality.
 * Provides user control over their trading data.
 */

import { Store } from './store.js';
import { DiagnosticsStore } from './diagnostics-store.js';
import { Analytics } from './core/analytics.js';

export const DataManager = {
    /**
     * Export ALL user data as a single JSON file.
     * Includes paper + shadow sessions, trades, behavior, coaching history.
     */
    exportAllData() {
        const state = Store.state;
        if (!state) return null;

        const exportData = {
            exportedAt: new Date().toISOString(),
            extensionVersion: state.version || 'unknown',
            settings: {
                tradingMode: state.settings?.tradingMode,
                tier: Store.getTierLabel(state),
                startSol: state.settings?.startSol,
                strategies: state.settings?.strategies,
            },
            paper: {
                session: state.session,
                trades: state.trades || {},
                behavior: state.behavior,
                sessionHistory: state.sessionHistory || [],
                eventLog: state.eventLog || [],
            },
            shadow: {
                session: state.shadowSession,
                trades: state.shadowTrades || {},
                behavior: state.shadowBehavior,
                sessionHistory: state.shadowSessionHistory || [],
                eventLog: state.shadowEventLog || [],
            },
            coaching: {
                history: state.coachingHistory || {},
                profile: state.coachingProfile || {},
            },
            analytics: Analytics.analyzeRecentTrades(state) || {},
        };

        const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.download = `zero_data_export_${new Date().toISOString().slice(0, 10)}.json`;
        link.href = url;
        link.click();
        URL.revokeObjectURL(url);

        return true;
    },

    /**
     * Delete specific sessions from history.
     * @param {'paper'|'shadow'} mode
     * @param {number[]} indices - Array of session indices to remove
     */
    deleteSessions(mode, indices) {
        const key = mode === 'shadow' ? 'shadowSessionHistory' : 'sessionHistory';
        if (!Store.state[key]) return;

        // Sort indices descending to avoid index shifting
        const sorted = [...indices].sort((a, b) => b - a);
        for (const idx of sorted) {
            if (idx >= 0 && idx < Store.state[key].length) {
                Store.state[key].splice(idx, 1);
            }
        }
        Store.save();
    },

    /**
     * Clear all session history for a mode.
     * @param {'paper'|'shadow'|'both'} mode
     */
    clearSessionHistory(mode) {
        if (mode === 'paper' || mode === 'both') {
            Store.state.sessionHistory = [];
        }
        if (mode === 'shadow' || mode === 'both') {
            Store.state.shadowSessionHistory = [];
        }
        Store.save();
    },

    /**
     * Full data wipe — clears ALL local ZERO data.
     * Optionally notifies server to purge server-side data.
     * @param {{ notifyServer?: boolean }} options
     */
    async fullWipe(options = {}) {
        // Clear main store
        await Store.clear();

        // Clear diagnostics store
        await DiagnosticsStore.clearAllData();

        // Notify server (fire-and-forget)
        if (options.notifyServer) {
            try {
                const clientId = DiagnosticsStore.getClientId();
                if (clientId) {
                    chrome.runtime.sendMessage({
                        type: 'DELETE_USER_DATA',
                        clientId,
                    });
                }
            } catch (_) { /* non-critical */ }
        }

        return true;
    },

    /**
     * Get data size summary for display in settings.
     * @returns {{ paperTrades: number, shadowTrades: number, paperSessions: number, shadowSessions: number, totalEvents: number }}
     */
    getDataSummary() {
        const state = Store.state;
        if (!state) return { paperTrades: 0, shadowTrades: 0, paperSessions: 0, shadowSessions: 0, totalEvents: 0 };

        return {
            paperTrades: Object.keys(state.trades || {}).length,
            shadowTrades: Object.keys(state.shadowTrades || {}).length,
            paperSessions: (state.sessionHistory || []).length,
            shadowSessions: (state.shadowSessionHistory || []).length,
            totalEvents: (state.eventLog || []).length + (state.shadowEventLog || []).length,
        };
    },
};
