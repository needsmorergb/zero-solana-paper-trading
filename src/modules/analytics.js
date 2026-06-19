/**
 * ZERØ Analytics Module
 * Lightweight event tracking via Worker proxy → PostHog.
 *
 * Usage:
 *   import { analytics } from './analytics.js';
 *   analytics.track('session_started', { session_type: 'paper', starting_balance: 10 });
 *   analytics.identify(userId, { plan: 'elite', tier: 'elite' });
 *
 * Events are queued in memory and flushed via the background service worker
 * to api.get-zero.xyz/analytics/ingest (which proxies to PostHog).
 * No PostHog key is exposed in the extension — the Worker holds it server-side.
 */

const ANALYTICS_ENDPOINT = 'https://zero-context-api.zerodata1.workers.dev/analytics/ingest';
const FLUSH_INTERVAL_MS = 30000; // 30s
const MAX_QUEUE_SIZE = 100;
const STORAGE_KEY = 'zero_analytics';

class ZeroAnalytics {
    constructor() {
        this._queue = [];
        this._distinctId = null;
        this._userProperties = {};
        this._superProperties = {};
        this._flushTimer = null;
        this._initialized = false;
    }

    /**
     * Initialize analytics with a distinct ID (instanceId or userId).
     * Call once on extension boot.
     * @param {string} distinctId - Unique user/instance identifier
     * @param {object} [properties] - Initial user properties
     */
    init(distinctId, properties = {}) {
        this._distinctId = distinctId;
        this._userProperties = properties;
        this._initialized = true;

        // Load any queued events from storage
        this._loadQueue();

        // Start periodic flush
        this._startFlush();
    }

    /**
     * Set/update the distinct ID (e.g., after login or license activation).
     * @param {string} distinctId
     * @param {object} [properties] - User properties to set
     */
    identify(distinctId, properties = {}) {
        const previousId = this._distinctId;
        this._distinctId = distinctId;
        this._userProperties = { ...this._userProperties, ...properties };

        this._enqueue({
            type: 'identify',
            distinct_id: distinctId,
            properties: {
                ...this._userProperties,
                $anon_distinct_id: previousId !== distinctId ? previousId : undefined,
            },
        });
    }

    /**
     * Track an event.
     * @param {string} eventName - One of the 18 defined events
     * @param {object} [properties] - Event-specific properties
     */
    track(eventName, properties = {}) {
        if (!this._initialized) {
            console.warn('[Analytics] Not initialized, dropping event:', eventName);
            return;
        }

        // Super-properties: instance_id + client_id stamped on every event so
        // post-hoc joins across client-side and server-side (webhook) events
        // remain possible even if the canonical distinct_id changes later.
        const superProps = this._superProperties || {};

        this._enqueue({
            type: 'track',
            event: eventName,
            distinct_id: this._distinctId,
            timestamp: new Date().toISOString(),
            properties: {
                ...superProps,
                ...properties,
                $lib: 'zero-extension',
                $lib_version: typeof chrome !== 'undefined' ? chrome.runtime?.getManifest?.()?.version : 'unknown',
            },
        });
    }

    /**
     * Register super-properties that ride along with every subsequent track() event.
     * Used to keep `instance_id` + `client_id` joinable across the trial→paid funnel.
     * @param {object} properties
     */
    register(properties = {}) {
        this._superProperties = { ...(this._superProperties || {}), ...properties };
    }

    /**
     * Track a page/screen view.
     * @param {string} pageName
     * @param {object} [properties]
     */
    page(pageName, properties = {}) {
        this.track('$pageview', { $current_url: pageName, ...properties });
    }

    /**
     * Set persistent user properties (sent with every subsequent event).
     * @param {object} properties
     */
    setUserProperties(properties) {
        this._userProperties = { ...this._userProperties, ...properties };
    }

    /**
     * Flush all queued events to the Worker endpoint immediately.
     * @returns {Promise<boolean>} true if flush succeeded
     */
    async flush() {
        if (this._queue.length === 0) return true;

        const batch = this._queue.splice(0, MAX_QUEUE_SIZE);

        try {
            // If in content script context, route through background
            if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
                const response = await new Promise((resolve) => {
                    chrome.runtime.sendMessage(
                        { type: 'ANALYTICS_FLUSH', events: batch },
                        (res) => resolve(res)
                    );
                });

                if (response?.ok) {
                    this._saveQueue();
                    return true;
                }

                // Re-queue on non-ok response — don't lose the batch
                console.warn('[Analytics] Flush rejected by background:', response?.error);
                this._queue.unshift(...batch);
                this._saveQueue();
                return false;
            }

            // Direct fetch (background script context)
            const res = await fetch(ANALYTICS_ENDPOINT, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ events: batch }),
            });

            if (res.ok) {
                this._saveQueue();
                return true;
            }

            // Re-queue on failure
            this._queue.unshift(...batch);
            this._saveQueue();
            return false;
        } catch (e) {
            // Re-queue on network error
            this._queue.unshift(...batch);
            this._saveQueue();
            console.warn('[Analytics] Flush failed:', e?.message);
            return false;
        }
    }

    // --- Internal ---

    _enqueue(event) {
        this._queue.push(event);

        // Trim if over limit
        if (this._queue.length > MAX_QUEUE_SIZE * 2) {
            this._queue = this._queue.slice(-MAX_QUEUE_SIZE);
        }

        this._saveQueue();

        // Auto-flush if batch is full
        if (this._queue.length >= MAX_QUEUE_SIZE) {
            this.flush();
        }
    }

    _startFlush() {
        if (this._flushTimer) return;
        this._flushTimer = setInterval(() => this.flush(), FLUSH_INTERVAL_MS);
    }

    _saveQueue() {
        try {
            if (typeof chrome !== 'undefined' && chrome.storage?.local) {
                chrome.storage.local.set({
                    [STORAGE_KEY]: {
                        queue: this._queue,
                        distinctId: this._distinctId,
                        savedAt: Date.now(),
                    },
                });
            }
        } catch (_) { /* non-critical */ }
    }

    async _loadQueue() {
        try {
            if (typeof chrome !== 'undefined' && chrome.storage?.local) {
                const data = await new Promise((resolve) => {
                    chrome.storage.local.get([STORAGE_KEY], (res) => resolve(res[STORAGE_KEY]));
                });
                if (data?.queue?.length) {
                    this._queue = [...data.queue, ...this._queue];
                }
            }
        } catch (_) { /* non-critical */ }
    }

    /**
     * Shutdown — flush remaining events and disable tracking.
     */
    async shutdown() {
        if (this._flushTimer) {
            clearInterval(this._flushTimer);
            this._flushTimer = null;
        }
        await this.flush();
        this._initialized = false;
        this._queue = [];
    }
}

// Singleton export
export const analytics = new ZeroAnalytics();
