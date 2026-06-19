/**
 * Pattern Namer (COACH-05)
 *
 * Users define personal labels for destructive behavioral patterns
 * (e.g., "The Revenge Trade" for tilt). Creates cognitive defusion
 * (ACT — Hayes 2004): naming the impulse makes it an observable object,
 * creating psychological distance.
 */

import { Store } from '../store.js';

export const PatternNamer = {
    getName(triggerId) {
        const names = Store.state?.settings?.patternNames || {};
        return names[triggerId] || null;
    },

    setName(triggerId, name) {
        if (!Store.state?.settings) return;
        if (!Store.state.settings.patternNames) Store.state.settings.patternNames = {};
        Store.state.settings.patternNames[triggerId] = name.trim();
    },

    removeName(triggerId) {
        if (Store.state?.settings?.patternNames) {
            delete Store.state.settings.patternNames[triggerId];
        }
    },

    getAllNames() {
        return Store.state?.settings?.patternNames || {};
    },

    formatAlertLabel(triggerId) {
        const name = this.getName(triggerId);
        if (name) return name;
        return triggerId.toUpperCase().replace(/_/g, ' ');
    },

    formatQuestion(triggerId) {
        const name = this.getName(triggerId);
        if (name) return `Is this ${name}?`;
        return null;
    }
};
