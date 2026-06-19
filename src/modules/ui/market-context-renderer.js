/**
 * Shared Market Context Renderer
 * Stateless rendering functions for trust score, signals, and tabbed content.
 * Used by both BuyHud (Paper Mode Elite) and ShadowHud (Shadow/Analysis Mode).
 */

import { NarrativeTrust } from '../core/narrative-trust.js';
import { ICONS } from './icons.js';

export const MarketContextRenderer = {

    renderTrustSummary() {
        const data = NarrativeTrust.getData();
        const score = data.score;
        const confidence = data.confidence;
        const isLoading = NarrativeTrust.loading;

        if (isLoading) {
            return `
                <div class="sh-trust-summary sh-trust-loading-state">
                    <div class="sh-loading-text">Scanning market context...</div>
                    <div class="sh-loading-bar"><div class="sh-loading-bar-fill"></div></div>
                </div>
            `;
        }

        if (score === null) {
            return `
                <div class="sh-trust-summary">
                    <div class="sh-trust-score">Trust: <span class="score-val">--</span>/100</div>
                    <div class="sh-trust-bar"><div class="sh-trust-bar-fill" style="width:0%"></div></div>
                    <span class="sh-confidence-badge low">no data</span>
                </div>
            `;
        }

        const penalties = data.penalties || [];
        const isMonitoring = penalties.includes('possible_impersonation');
        const barClass = score >= 70 ? 'high' : score >= 40 ? 'mid' : 'low';
        const monitoringBadge = isMonitoring
            ? `<span class="sh-monitoring-badge" title="X account linked but hasn't mentioned this token yet. Score updates automatically.">⏳ Monitoring X</span>`
            : '';

        // Telemetry: per-view rendered event (debounced 30s/mint inside the helper)
        // + aha-once first-view event. Both fire from the same call site.
        try {
            import('../analytics-integration.js').then(({ AnalyticsIntegration }) => {
                const mint = data?.mint || data?.token?.mint || '';
                const platform = window.location.hostname.includes('axiom') ? 'axiom'
                               : window.location.hostname.includes('padre') ? 'padre' : 'other';
                AnalyticsIntegration.trackTrustScoreView(score, mint, platform);
                // Per-view telemetry — measures actual production score distribution
                // (v1→v2→v3). Passes the full data object so band/tier0/formulaVersion
                // flow through to PostHog properties.
                AnalyticsIntegration.trackTrustScoreRendered(data, mint, platform);
            }).catch(() => {});
        } catch (_) {}

        return `
            <div class="sh-trust-summary">
                <div class="sh-trust-score">Trust: <span class="score-val">${score}</span>/100</div>
                <div class="sh-trust-bar"><div class="sh-trust-bar-fill ${barClass}" style="width:${score}%"></div></div>
                <span class="sh-confidence-badge ${confidence}">${confidence}</span>
                ${monitoringBadge}
            </div>
        `;
    },

    renderSignals() {
        const isLoading = NarrativeTrust.loading;
        if (isLoading) {
            return `<div class="sh-signals"><span class="sh-signal-label sh-signal-loading">Waiting for data...</span></div>`;
        }

        const signals = NarrativeTrust.getSignals();
        const items = [
            { key: 'xAccountAge', label: 'X', desc: 'Linked X/Twitter account detected' },
            { key: 'recentActivity', label: 'Activity', desc: 'X account age (>30d = established)' },
            { key: 'xCommunities', label: 'X Comm', desc: 'X community group memberships' },
            { key: 'developerHistory', label: 'Dev', desc: 'Deployer on-chain history & holdings' },
            { key: 'lpStatus', label: 'LP', desc: 'Liquidity pool burn/lock status' },
            { key: 'insiderRisk', label: 'Insiders', desc: 'Bundled wallets or insider clusters' },
        ];

        const statusLabels = {
            detected: 'Detected', not_detected: 'Not detected', unavailable: 'No data',
            established: 'Established', new: 'New', active: 'Active',
            burned: 'Burned', locked: 'Locked', not_locked: 'Not locked',
            none_detected: 'None detected', known: 'Known',
        };

        const presentCount = items.filter(item => signals[item.key] !== 'unavailable').length;

        return `
            <div class="sh-signals">
                ${items.map(item => {
                    const val = signals[item.key];
                    const positiveVals = ['active', 'established', 'known', 'burned', 'locked', 'none_detected'];
                    const negativeVals = ['not_locked', 'detected']; // 'detected' is negative for insiderRisk
                    // insiderRisk: 'detected'=bad, 'none_detected'=good. Other signals: 'detected'=good.
                    const isInsiderSignal = item.key === 'insiderRisk';
                    const isPositive = isInsiderSignal ? val === 'none_detected' : (positiveVals.includes(val) || val === 'detected');
                    const isNegative = isInsiderSignal ? val === 'detected' : negativeVals.includes(val);
                    const cls = val === 'unavailable' ? 'unavailable' : isPositive ? 'positive' : isNegative ? 'negative' : 'neutral';
                    const status = statusLabels[val] || val;
                    const tooltip = `${item.label}: ${status}\n${item.desc}\n\uD83D\uDFE2 Safe \u00b7 \uD83D\uDFE1 Caution \u00b7 \uD83D\uDD34 Risk \u00b7 \u26AB No data`;
                    return `<div class="sh-signal-dot ${cls}" data-tooltip="${tooltip}"></div>`;
                }).join('')}
                <span class="sh-signal-label">${presentCount} of ${items.length} signals</span>
            </div>
        `;
    },

    _renderDetailItems(items = []) {
        if (!items.length) {
            return `<div class="sh-detail-empty">No data available</div>`;
        }
        return items.map((item) => {
            const status = ['positive', 'negative', 'neutral', 'unavailable'].includes(item?.status)
                ? item.status
                : 'neutral';
            const label = item?.label || '';
            const detail = item?.detail || 'Unknown';
            return `
                <div class="sh-detail-row ${status}">
                    <span class="sh-detail-label">${label}</span>
                    <span class="sh-detail-value">${detail}</span>
                </div>
            `;
        }).join('');
    },

    _renderDetailGroup(title, items) {
        return `
            <div class="sh-detail-group">
                <div class="sh-detail-title">${title}</div>
                ${this._renderDetailItems(items)}
            </div>
        `;
    },

    renderSummaryTab() {
        const vm = NarrativeTrust.getViewModel();
        const conf = vm?.confidence;
        if (!conf) return '<div class="sh-empty">No data available</div>';

        const confidence = conf.confidence || 'low';
        const score = conf.score ?? null;
        const availableSignals = conf.availableSignals ?? 0;
        const totalSignals = conf.totalSignals ?? 0;

        return `
            <div class="sh-trust-summary-tab">
                <div class="sh-detail-header">
                    <div class="sh-detail-meta">
                        <span class="sh-confidence-badge ${confidence}">${confidence}</span>
                        <span class="sh-detail-score">${score != null ? `Score ${score}` : 'Score --'}</span>
                        <span class="sh-detail-score">${availableSignals}/${totalSignals} signals</span>
                    </div>
                </div>
                ${this._renderDetailGroup('Critical checks', conf.criticalChecks)}
                ${this._renderDetailGroup('Surface signals', conf.surfaceSignals)}
                ${this._renderDetailGroup('Trust drivers', conf.trustDrivers)}
            </div>
        `;
    },

    renderTabs(activeTab, actName = 'tab') {
        const tabs = [
            { id: 'summary', label: 'Summary', icon: ICONS.TRUST_SHIELD },
            { id: 'xAccount', label: 'X', icon: ICONS.TAB_X_ACCOUNT },
            { id: 'website', label: 'Website', icon: ICONS.TAB_WEBSITE },
            { id: 'developer', label: 'Dev', icon: ICONS.TAB_DEVELOPER },
        ];

        return `
            <div class="sh-tabs">
                ${tabs.map(t => `
                    <div class="sh-tab ${t.id === activeTab ? 'active' : ''}" data-act="${actName}" data-tab="${t.id}">
                        <span class="sh-tab-icon">${t.icon}</span> ${t.label}
                    </div>
                `).join('')}
            </div>
        `;
    },

    renderTabContent(activeTab) {
        const vm = NarrativeTrust.getViewModel();

        if (!vm) {
            const msg = NarrativeTrust.loading
                ? 'Fetching context data...'
                : 'No context data available.';
            return `<div class="sh-empty">${msg}</div>`;
        }

        switch (activeTab) {
            case 'summary': return this.renderSummaryTab();
            case 'xAccount': return this.renderXAccountTab(vm.xAccount, vm.fetchedAt);
            case 'website': return this.renderWebsiteTab(vm.website);
            case 'developer': return this.renderDeveloperTab(vm.developer);
            default: return '';
        }
    },

    renderXAccountTab(x, fetchedAt) {
        if (!x) return '';

        const enrichedRows = [
            { label: 'Age', f: x.age },
            { label: 'Followers', f: x.followers },
            { label: 'CA Mentions', f: x.caMentions },
            { label: 'Renames', f: x.renameCount },
            { label: 'Bot Score', f: x.botScore },
            { label: 'Listed By', f: x.listedCount },
            { label: 'Following', f: x.followingCount },
        // Show all enriched fields regardless of status — when enrichment fails (provider_error),
        // hiding these rows makes the tab look broken/empty. Show them with unavailable styling instead.
        ].filter(r => r.f != null)
         .map(r => this.field(r.label, r.f))
         .join('');

        let commHtml;
        const comm = x.communities;
        if (comm && comm.status === 'ok' && comm.items.length > 0) {
            const itemsHtml = comm.items.map(item => {
                const meta = [];
                if (item.memberCount != null) meta.push(`${item.memberCount} members`);
                if (item.activityLevel && item.activityLevel !== 'unknown') meta.push(item.activityLevel);
                const metaStr = meta.length > 0 ? ` <span style="opacity:0.6; font-size:10px;">(${meta.join(' \u00b7 ')})</span>` : '';
                return `<div class="nt-community-item"><a href="${item.url}" target="_blank" rel="noopener" style="color:#a78bfa; text-decoration:none;">${this.escapeHtml(item.name)}</a>${metaStr}</div>`;
            }).join('');
            commHtml = `
                <div class="nt-section-divider" style="margin:8px 0 4px; padding-top:6px; border-top:1px solid rgba(255,255,255,0.06);">
                    <div class="nt-label" style="font-weight:600; margin-bottom:4px;">X Communities</div>
                    ${itemsHtml}
                </div>
            `;
        } else {
            commHtml = `
                <div class="nt-section-divider" style="margin:8px 0 4px; padding-top:6px; border-top:1px solid rgba(255,255,255,0.06);">
                    <div class="nt-field unavailable"><div class="nt-label">X Communities</div><div class="nt-value">No X community detected</div></div>
                </div>
            `;
        }

        const ageLine = fetchedAt ? this._fetchedAgeLine(fetchedAt) : '';

        return `
            ${this.field('Account', x.handle)}
            ${this.field('URL', x.url)}
            ${enrichedRows}
            ${commHtml}
            ${ageLine}
        `;
    },

    renderWebsiteTab(w) {
        if (!w) return '';
        return `
            ${this.field('Domain', w.domain)}
            ${this.field('URL', w.url)}
            ${this.field('Domain Age', w.domainAge)}
            ${this.field('Content', w.contentSummary)}
            ${this.field('Narrative', w.narrativeConsistency)}
        `;
    },

    renderDeveloperTab(d) {
        if (!d) return '';
        return `
            ${this.field('Deployer', d.knownLaunches)}
            ${this.field('Mint Auth', d.mintAuthority)}
            ${this.field('Freeze Auth', d.freezeAuthority)}
            ${this.field('Metadata', d.metadataMutable)}
            ${this.field('Dev Holdings', d.devHoldings)}
            ${this.field('Top 10 Holders', d.holderConcentration)}
            ${this.field('Dev SOL', d.deployerBalance)}
            ${this.field('Wallet Age', d.deployerAge)}
            ${this.field('Dev Tokens', d.recentLaunches)}
            ${this.field('Recent (7d)', d.recentMints7d)}
            ${this.field('Deployer Rep', d.deployerReputation)}
            ${this.field('Mint Age', d.historicalSummary)}
        `;
    },

    field(label, vmField) {
        let display, isUnavailable, isStale;

        if (vmField && typeof vmField === 'object' && 'display' in vmField) {
            display = vmField.display;
            isUnavailable = vmField.status !== 'ok' && vmField.status !== 'stale_cached';
            isStale = vmField.status === 'stale_cached';
        } else {
            display = vmField || 'Not detected';
            isUnavailable = !vmField || vmField === 'unavailable';
            isStale = false;
        }

        const cls = isUnavailable ? 'unavailable' : isStale ? 'stale' : '';
        return `
            <div class="nt-field ${cls}">
                <div class="nt-label">${label}</div>
                <div class="nt-value">${display}</div>
            </div>
        `;
    },

    _fetchedAgeLine(iso) {
        try {
            const ms = Date.now() - new Date(iso).getTime();
            if (!Number.isFinite(ms) || ms < 0) return '';
            const mins = Math.floor(ms / 60000);
            const label = mins < 1 ? 'just now'
                        : mins < 60 ? `${mins}m ago`
                        : mins < 1440 ? `${Math.floor(mins / 60)}h ago`
                        : `${Math.floor(mins / 1440)}d ago`;
            return `
                <div class="nt-field" style="opacity:0.6; border-top:1px solid rgba(255,255,255,0.06); margin-top:6px; padding-top:6px;">
                    <div class="nt-label">Fetched</div>
                    <div class="nt-value" title="${iso}">${label}</div>
                </div>
            `;
        } catch (_) {
            return '';
        }
    },

    escapeHtml(str) {
        const div = document.createElement('div');
        div.textContent = str;
        return div.innerHTML;
    },

    /** Attach mouseenter/mouseleave tooltip for signal dots. Call once per root. */
    bindSignalTooltips(root) {
        let tip = null;

        const show = (dot) => {
            const text = dot.getAttribute('data-tooltip');
            if (!text) return;
            if (!tip) {
                tip = document.createElement('div');
                // Inline styles because tooltip is in light DOM but CSS is in shadow DOM
                Object.assign(tip.style, {
                    position: 'fixed',
                    background: '#1e1e2e',
                    color: '#e2e8f0',
                    fontSize: '10px',
                    lineHeight: '1.5',
                    padding: '8px 10px',
                    borderRadius: '6px',
                    whiteSpace: 'pre-line',
                    width: 'max-content',
                    maxWidth: '220px',
                    pointerEvents: 'none',
                    zIndex: '2147483646',
                    boxShadow: '0 4px 12px rgba(0, 0, 0, 0.5)',
                    border: '1px solid rgba(139, 92, 246, 0.2)',
                    opacity: '0',
                    transition: 'opacity 0.12s ease',
                });
                // Append to shadow DOM container so tooltip shares stacking context with HUD
                const shadowContainer = root.getRootNode().querySelector('#paper-shadow-container');
                (shadowContainer || document.body).appendChild(tip);
            }
            tip.textContent = text;
            tip.style.opacity = '1';

            const rect = dot.getBoundingClientRect();
            tip.style.top = `${rect.bottom + 6}px`;
            tip.style.left = `${rect.left + rect.width / 2}px`;
            tip.style.transform = 'translateX(-50%)';
        };

        const hide = () => {
            if (tip) tip.style.opacity = '0';
        };

        root.addEventListener('mouseenter', (e) => {
            if (e.target.matches('.sh-signal-dot[data-tooltip]')) show(e.target);
        }, true);

        root.addEventListener('mouseleave', (e) => {
            if (e.target.matches('.sh-signal-dot[data-tooltip]')) hide();
        }, true);
    }
};
