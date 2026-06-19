// Phase 40 D-16..D-21: analytics debug overlay strip.
// Settings-gated dev tool; passive observer of analytics.track + flush.
// Probes analytics._queue directly (no browser SDK is loaded; the extension uses
// a Worker proxy for ingest, so there are no third-party SDK internals to read).
//
// CRITICAL D-21: This module's _record method MUST NEVER invoke analytics.track().
// Doing so would cause infinite recursion through the monkey-patched track wrapper.

import { Store } from '../store.js';
import { analytics } from '../analytics.js';
import { OverlayManager } from './overlay.js';

export const RING_BUFFER_MAX = 50;

export const AnalyticsDebugStrip = {
    _mounted: false,
    _root: null,
    _ring: [],
    _counters: {},
    _flushStatus: { last: null, queueSize: 0, lastResult: 'idle' },
    _flushTimer: null,
    _origTrack: null,
    _origFlush: null,

    init() {
        if (Store.state?.settings?.analyticsDebugOverlay) {
            try { this.mount(); } catch (e) { console.warn('[DebugStrip] mount failed:', e?.message); }
        }
    },

    mount() {
        if (this._mounted) return;
        const container = OverlayManager?.getContainer?.();
        if (!container) return;
        this._root = this._buildDom();
        try { container.appendChild(this._root); } catch (_) { /* non-critical */ }
        this._wireTrackSubscription();
        this._wireFlushSubscription();
        this._startFlushProbe();
        this._mounted = true;
    },

    unmount() {
        if (!this._mounted) return;
        try { this._root?.parentNode?.removeChild(this._root); } catch (_) {}
        this._unwireTrackSubscription();
        this._unwireFlushSubscription();
        if (this._flushTimer) { clearInterval(this._flushTimer); this._flushTimer = null; }
        this._root = null;
        this._mounted = false;
    },

    _buildDom() {
        // Build a position:fixed bottom strip per 40-UI-SPEC.md.
        // Header (22px) + counters (36px) + events list (flex) + flush footer (right-docked).
        const root = document.createElement('div');
        root.setAttribute('data-testid', 'analytics-debug-strip');
        root.setAttribute('role', 'log');
        root.setAttribute('aria-live', 'polite');
        root.setAttribute('aria-label', 'Analytics debug log');
        root.style.cssText = [
            'position:fixed', 'left:0', 'right:0', 'bottom:0',
            'z-index:2147482900',                              // one below modals
            'background:#0a0e13',
            'color:#94a3b8',
            'font-family:"JetBrains Mono","SF Mono",Menlo,Consolas,"Liberation Mono",monospace',
            'font-size:11px',
            'border-top:1px solid rgba(20,184,166,0.15)',
            'max-height:240px',
            'overflow:hidden',
            'pointer-events:auto',
        ].join(';');
        root.innerHTML = `
            <div data-region="header" style="height:22px;background:#0d1117;padding:4px 8px;display:flex;align-items:center;justify-content:space-between;font-family:Inter,-apple-system,sans-serif;font-size:11px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;color:#f8fafc;">
                <span>ANALYTICS DEBUG</span>
                <span style="color:#64748b;font-weight:400;text-transform:none;letter-spacing:normal;">v${(typeof chrome !== 'undefined' && chrome.runtime?.getManifest?.()?.version) || 'unknown'} · ${Store.getTierLabel()}</span>
            </div>
            <div data-region="counters" style="height:36px;padding:8px;overflow-x:auto;white-space:nowrap;color:#94a3b8;border-bottom:1px solid rgba(255,255,255,0.05);">(no events yet)</div>
            <div data-region="events" style="max-height:150px;overflow-y:auto;padding:4px 8px;color:#f8fafc;"></div>
            <div data-region="flush" style="padding:4px 8px;border-top:1px solid rgba(255,255,255,0.05);color:#64748b;">queue:0  last flush:—  result:idle</div>
        `;
        return root;
    },

    _record(eventName, props) {
        const entry = {
            ts: Date.now(),
            event: eventName,
            props: props || {},
            version: (typeof chrome !== 'undefined' && chrome.runtime?.getManifest?.()?.version) || 'unknown',
            tier: Store.getTierLabel(),
        };
        this._ring.unshift(entry);
        if (this._ring.length > RING_BUFFER_MAX) this._ring.length = RING_BUFFER_MAX;
        this._counters[eventName] = (this._counters[eventName] || 0) + 1;
        this._renderEvents();
        this._renderCounters();
        // CRITICAL D-21: this method MUST NEVER call analytics.track() (recursion).
    },

    _wireTrackSubscription() {
        if (this._origTrack) return;
        // Store the existing reference directly (no .bind) so unmount can restore
        // exactly the same function reference the caller had before mount.
        this._origTrack = analytics.track;
        const self = this;
        // CR-03: store wrapper reference so unmount can reference-equality check
        // before restoring — avoids clobbering any third-party wrapper installed later.
        this._wrappedTrack = function (eventName, props = {}) {
            // Call original FIRST so observer failure can't break tracking.
            const result = self._origTrack.call(analytics, eventName, props);
            try { self._record(eventName, props); } catch (_) { /* observer failure swallowed */ }
            return result;
        };
        analytics.track = this._wrappedTrack;
    },

    _unwireTrackSubscription() {
        if (!this._origTrack) return;
        // CR-03 fix: only restore if our wrapper is still the outermost.
        // If something else wrapped analytics.track after our mount, leave the
        // chain intact — un-wrapping would silently clobber the later wrapper.
        if (analytics.track === this._wrappedTrack) {
            analytics.track = this._origTrack;
        } else {
            console.warn('[AnalyticsDebugStrip] unmount: another wrapper detected, leaves chain intact');
        }
        this._origTrack = null;
        this._wrappedTrack = null;
    },

    _wireFlushSubscription() {
        if (this._origFlush) return;
        this._origFlush = analytics.flush;
        const self = this;
        // CR-03: capture wrapper reference for guarded unmount restoration.
        this._wrappedFlush = async function () {
            const t = Date.now();
            try {
                const result = await self._origFlush.call(analytics);
                self._flushStatus.last = t;
                self._flushStatus.lastResult = result ? 'accepted' : 'rejected';
                self._renderFlush();
                return result;
            } catch (e) {
                self._flushStatus.last = t;
                self._flushStatus.lastResult = 'error:' + (e?.message || 'unknown');
                self._renderFlush();
                throw e;
            }
        };
        analytics.flush = this._wrappedFlush;
    },

    _unwireFlushSubscription() {
        if (!this._origFlush) return;
        // CR-03 fix: symmetric guard — only restore when our wrapper is outermost.
        if (analytics.flush === this._wrappedFlush) {
            analytics.flush = this._origFlush;
        } else {
            console.warn('[AnalyticsDebugStrip] unmount: another flush wrapper detected, leaves chain intact');
        }
        this._origFlush = null;
        this._wrappedFlush = null;
    },

    _startFlushProbe() {
        if (this._flushTimer) return;
        this._flushTimer = setInterval(() => {
            this._flushStatus.queueSize = analytics._queue?.length || 0;
            this._renderFlush();
        }, 1000);
    },

    _renderEvents() {
        if (!this._root) return;
        const region = this._root.querySelector('[data-region="events"]');
        if (!region) return;
        region.innerHTML = this._ring.map((e) => {
            const ts = new Date(e.ts).toISOString().slice(11, 23);
            let propsStr = '';
            try { propsStr = JSON.stringify(e.props); } catch (_) { propsStr = '{?}'; }
            if (propsStr.length > 80) propsStr = propsStr.slice(0, 77) + '…';
            return `<div style="line-height:1.4;"><span style="color:#94a3b8;">${ts}</span>  <span style="color:#14b8a6;font-weight:600;">${e.event}</span>  <span style="color:#f8fafc;">${propsStr}</span>  <span style="color:#64748b;">v${e.version} ${e.tier}</span></div>`;
        }).join('');
    },

    _renderCounters() {
        if (!this._root) return;
        const region = this._root.querySelector('[data-region="counters"]');
        if (!region) return;
        const parts = Object.entries(this._counters).map(([k, v]) => `${k}:${v}`).join(' · ');
        region.textContent = parts || '(no events yet)';
    },

    _renderFlush() {
        if (!this._root) return;
        const region = this._root.querySelector('[data-region="flush"]');
        if (!region) return;
        const lastStr = this._flushStatus.last ? new Date(this._flushStatus.last).toISOString().slice(11, 19) : '—';
        region.textContent = `queue:${this._flushStatus.queueSize}  last flush:${lastStr}  result:${this._flushStatus.lastResult}`;
    },
};
