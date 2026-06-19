/**
 * ZERØ Settings Panel
 * Extended settings with Elite feature cards and Privacy & Data panel.
 */

import { Professor } from './professor.js';
import { Store } from '../store.js';
import { DiagnosticsStore } from '../diagnostics-store.js';
import { OverlayManager } from './overlay.js';
import { TEASED_FEATURES, FeatureManager } from '../featureManager.js';
import { renderEliteLockedCard } from './elite-helpers.js';
import { ModeManager, MODES } from '../mode-manager.js';
import { ICONS } from './icons.js';
import { AnalyticsIntegration } from '../analytics-integration.js';
import { License } from '../license.js';
import { buildExtensionUrl } from '../upgrade-url.js';
import { Paywall } from './paywall.js';
import { Trial } from '../trial.js';

// Referral bounty examples — 25% of each plan's sticker price.
// Sticker prices live in zero-website/src/content/siteContent.ts ($14.99 / $119 / $349).
// If plans change, update both locations.
const REFERRAL_BOUNTY_EXAMPLES = {
    monthly: '$3.75',
    annual: '$29.75',
    founders: '$87.25',
};

// Phase 48 — extended trial duration granted to users who arrive via /r/<code>
// (vs the 7-day standard for direct installs). Keep in sync with the worker
// constant in zero-api/src/index.js (REFERRAL_TRIAL_DURATION_MS).
const REFERRAL_INVITEE_TRIAL_DAYS = 30;
const STANDARD_TRIAL_DAYS = 7;

export const SettingsPanel = {
    /**
     * Show the full settings modal (replaces old mini-settings).
     */
    show() {
        const container = OverlayManager.getContainer();
        const existing = container.querySelector('.zero-settings-overlay');
        if (existing) existing.remove();

        const overlay = document.createElement('div');
        overlay.className = 'confirm-modal-overlay zero-settings-overlay';
        overlay.setAttribute('data-testid', 'settings-overlay');

        const currentMode = Store.state.settings.tradingMode || 'paper';
        // v3.4.4: include Elite Preview users in the access gate so the Shadow
        // Mode option is visually unlocked during preview (matches the runtime
        // gate in mode-manager.js). the project conventions: use Store.isElite() for
        // feature-access gates, not FeatureManager.isElite() (tier-only).
        const isElite = Store.isElite();
        // No auto-remapping - paper and paper-elite are distinct modes
        const displayMode = currentMode;
        const diagState = DiagnosticsStore.state || {};
        const isAutoSend = diagState.settings?.privacy?.autoSendDiagnostics || false;
        const lastUpload = diagState.settings?.diagnostics?.lastUploadedEventTs || 0;
        const lastError = diagState.upload?.lastError || null;
        const queueLen = (diagState.upload?.queue || []).length;
        // Analytics consent - default to opted-in (true) if undefined
        const analyticsConsent = Store.state.settings.analyticsConsent !== false;

        overlay.innerHTML = `
            <div class="settings-modal" style="width:440px; max-height:85vh; overflow-y:auto;" data-testid="settings-modal">
                <div class="settings-header" data-testid="settings-header">
                    <div class="settings-title" data-testid="settings-title">${ICONS.MODE_PAPER} Settings</div>
                    <button class="settings-close" data-testid="settings-btn-close">\u00D7</button>
                </div>

                <!-- Mode Selection -->
                <div class="settings-section-title">Trading Mode</div>

                <div class="setting-row" style="flex-direction:column; align-items:stretch; gap:8px;">
                    <label class="mode-option ${displayMode === 'paper' ? 'active' : ''}" data-mode="paper" style="display:flex; align-items:center; gap:10px; padding:10px 12px; border-radius:8px; cursor:pointer; border:1px solid ${displayMode === 'paper' ? 'rgba(20,184,166,0.3)' : 'rgba(255,255,255,0.06)'}; background:${displayMode === 'paper' ? 'rgba(20,184,166,0.06)' : 'transparent'};">
                        <input type="radio" name="tradingMode" value="paper" ${displayMode === 'paper' ? 'checked' : ''} style="accent-color:#14b8a6;" data-testid="settings-mode-radio-paper">
                        <div style="flex:1;">
                            <div style="font-size:12px; font-weight:600; color:#f8fafc; display:flex; align-items:center; gap:6px;">
                                ${ICONS.MODE_PAPER} Paper Mode
                                <span style="font-size:9px; padding:1px 6px; border-radius:3px; background:rgba(20,184,166,0.12); color:#14b8a6; font-weight:700;">FREE</span>
                            </div>
                            <div style="font-size:11px; color:#64748b; margin-top:3px;">Simulated trades. BUY / SELL HUD visible.</div>
                        </div>
                    </label>

                    <label class="mode-option ${displayMode === 'analysis' ? 'active' : ''}" data-mode="analysis" style="display:flex; align-items:center; gap:10px; padding:10px 12px; border-radius:8px; cursor:pointer; border:1px solid ${displayMode === 'analysis' ? 'rgba(96,165,250,0.3)' : 'rgba(255,255,255,0.06)'}; background:${displayMode === 'analysis' ? 'rgba(96,165,250,0.06)' : 'transparent'};">
                        <input type="radio" name="tradingMode" value="analysis" ${displayMode === 'analysis' ? 'checked' : ''} style="accent-color:#60a5fa;" data-testid="settings-mode-radio-analysis">
                        <div style="flex:1;">
                            <div style="font-size:12px; font-weight:600; color:#f8fafc; display:flex; align-items:center; gap:6px;">
                                ${ICONS.MODE_ANALYSIS} Analysis Mode
                                <span style="font-size:9px; padding:1px 6px; border-radius:3px; background:rgba(96,165,250,0.12); color:#60a5fa; font-weight:700;">FREE</span>
                            </div>
                            <div style="font-size:11px; color:#64748b; margin-top:3px;">Observes real trades only. No BUY / SELL HUD.</div>
                        </div>
                    </label>

                    <label class="mode-option ${displayMode === 'paper-elite' ? 'active' : ''}" data-mode="paper-elite" style="display:flex; align-items:center; gap:10px; padding:10px 12px; border-radius:8px; cursor:pointer; border:1px solid ${displayMode === 'paper-elite' ? 'rgba(139,92,246,0.3)' : 'rgba(255,255,255,0.06)'}; background:${displayMode === 'paper-elite' ? 'rgba(139,92,246,0.06)' : 'transparent'}; ${!isElite ? 'opacity:0.5;' : ''}">
                        <input type="radio" name="tradingMode" value="paper-elite" ${displayMode === 'paper-elite' ? 'checked' : ''} style="accent-color:#a78bfa;" data-testid="settings-mode-radio-paper-elite">
                        <div style="flex:1;">
                            <div style="font-size:12px; font-weight:600; color:#f8fafc; display:flex; align-items:center; gap:6px;">
                                ${ICONS.MODE_PAPER} Paper Mode
                                <span style="font-size:9px; padding:1px 6px; border-radius:3px; background:rgba(139,92,246,0.12); color:#a78bfa; font-weight:700;">ELITE</span>
                                ${!isElite ? '<span style="font-size:10px; opacity:0.6;">&#128274;</span>' : ''}
                            </div>
                            <div style="font-size:11px; color:#64748b; margin-top:3px;">Simulated trades with elite analytics — discipline scoring, tilt detection, AI debrief, and cross-session trader profiling.</div>
                        </div>
                    </label>

                    <label class="mode-option ${displayMode === 'shadow' ? 'active' : ''}" data-mode="shadow" style="display:flex; align-items:center; gap:10px; padding:10px 12px; border-radius:8px; cursor:pointer; border:1px solid ${displayMode === 'shadow' ? 'rgba(139,92,246,0.3)' : 'rgba(255,255,255,0.06)'}; background:${displayMode === 'shadow' ? 'rgba(139,92,246,0.06)' : 'transparent'}; ${!isElite ? 'opacity:0.5;' : ''}">
                        <input type="radio" name="tradingMode" value="shadow" ${displayMode === 'shadow' ? 'checked' : ''} style="accent-color:#a78bfa;" data-testid="settings-mode-radio-shadow">
                        <div style="flex:1;">
                            <div style="font-size:12px; font-weight:600; color:#f8fafc; display:flex; align-items:center; gap:6px;">
                                ${ICONS.MODE_SHADOW} Shadow Mode
                                <span style="font-size:9px; padding:1px 6px; border-radius:3px; background:rgba(139,92,246,0.12); color:#a78bfa; font-weight:700;">ELITE</span>
                                ${!isElite ? '<span style="font-size:10px; opacity:0.6;">&#128274;</span>' : ''}
                            </div>
                            <div style="font-size:11px; color:#64748b; margin-top:3px;">Analyze real trades with elite behavioral analysis — discipline scoring, tilt detection, AI debrief, and trader profiling.</div>
                        </div>
                    </label>
                </div>

                <div class="setting-row">
                     <div class="setting-info">
                        <div class="setting-name">Walkthrough</div>
                        <div class="setting-desc">Replay the introductory walkthrough.</div>
                    </div>
                    <button class="settings-action-btn" data-setting-act="replayWalkthrough" style="width:auto; padding:6px 12px; font-size:12px;" data-testid="settings-btn-walkthrough">View walkthrough</button>
                </div>

                ${isElite ? `
                <!-- Coaching Style (Elite) -->
                <div class="settings-section-title">Coaching Style</div>
                <div class="setting-row">
                    <div class="setting-info">
                        <div class="setting-name">Coaching Tone</div>
                        <div class="setting-desc">How coaching alerts communicate with you.</div>
                    </div>
                    <select data-setting="coachingStyle" style="
                        background: #1e293b; color: #f8fafc; border: 1px solid #334155;
                        border-radius: 6px; padding: 4px 8px; font-size: 12px; cursor: pointer;
                    " data-testid="settings-coaching-style">
                        <option value="gentle" ${(Store.state?.coachingProfile?.responseStyle || 'balanced') === 'gentle' ? 'selected' : ''}>Gentle</option>
                        <option value="balanced" ${(Store.state?.coachingProfile?.responseStyle || 'balanced') === 'balanced' ? 'selected' : ''}>Balanced</option>
                        <option value="direct" ${(Store.state?.coachingProfile?.responseStyle || 'balanced') === 'direct' ? 'selected' : ''}>Direct</option>
                    </select>
                </div>

                <!-- Daily Loss Limit (Elite) -->
                <div class="setting-row">
                    <div class="setting-info">
                        <div class="setting-name">Daily Loss Limit</div>
                        <div class="setting-desc">Pause trading after losing this many SOL. Leave empty to disable.</div>
                    </div>
                    <input type="text" inputmode="decimal" data-setting="dailyLossLimit"
                        placeholder="e.g. 2"
                        value="${Store.state?.settings?.dailyLossLimitSol || ''}"
                        style="background:#1e293b;color:#f8fafc;border:1px solid #334155;border-radius:6px;padding:4px 8px;font-size:12px;width:60px;text-align:right;"
                        data-testid="settings-daily-loss-limit">
                </div>

                <div class="setting-row">
                    <div class="setting-info">
                        <div class="setting-name">Tilt Confirmation</div>
                        <div class="setting-desc">Show a 3-second confirmation overlay before trades when in tilt state.</div>
                    </div>
                    <label class="toggle-switch">
                        <input type="checkbox" data-setting="tiltLock" ${Store.state?.settings?.tiltLockEnabled ? 'checked' : ''} data-testid="settings-toggle-tilt-lock">
                        <span class="slider"></span>
                    </label>
                </div>
                ` : ''}

                <!-- Privacy & Data -->
                <div class="settings-section-title">Optional diagnostics (off by default)</div>

                <div class="privacy-info-box">
                    <p>ZERØ stores your trading data locally on your device by default.</p>
                    <p>You can optionally enable diagnostics to help improve ZERØ and unlock deeper features over time. Diagnostics help us understand session flow, feature usage, and where tools break down — not your private trading decisions.</p>
                    <ul style="margin:8px 0 8px 16px; padding:0; list-style-type:disc; color:#94a3b8; font-size:11px;">
                        <li>Improves Elite features</li>
                        <li>Helps analytics become more accurate</li>
                        <li>Helps fix bugs faster</li>
                        <li>Shapes future tools based on real usage</li>
                    </ul>
                    <p style="margin-top:12px; font-weight:600; color:#f8fafc;">What is NOT included:</p>
                    <ul style="margin:4px 0 8px 16px; padding:0; list-style-type:disc; color:#ef4444; font-size:11px;">
                        <li>Real funds or wallet access</li>
                        <li>Private keys or credentials</li>
                        <li>Raw page content or keystrokes</li>
                        <li>Any data sold or shared with third parties</li>
                    </ul>
                </div>

                <div class="setting-row">
                    <div class="setting-info">
                        <div class="setting-name">Enable diagnostics</div>
                        <div class="setting-desc">Enable optional diagnostics to help improve ZERØ and future features.</div>
                        <div class="setting-desc" style="opacity:0.6; margin-top:4px;">Some future features may improve faster with anonymized diagnostics enabled.</div>
                    </div>
                    <label class="toggle-switch">
                        <input type="checkbox" data-setting="autoSend" ${isAutoSend ? 'checked' : ''} data-testid="settings-toggle-auto-send">
                        <span class="slider"></span>
                    </label>
                </div>

                <div class="diag-status">
                    <div class="diag-status-row">
                        <span class="diag-label">Uploads</span>
                        <span class="diag-value ${isAutoSend ? 'enabled' : 'disabled'}">${isAutoSend ? 'Enabled' : 'Disabled'}</span>
                    </div>
                    ${lastUpload > 0 ? `
                    <div class="diag-status-row">
                        <span class="diag-label">Last upload</span>
                        <span class="diag-value">${new Date(lastUpload).toLocaleString()}</span>
                    </div>` : ''}
                    ${lastError ? `
                    <div class="diag-status-row">
                        <span class="diag-label">Last error</span>
                        <span class="diag-value error">${lastError}</span>
                    </div>` : ''}
                    ${queueLen > 0 ? `
                    <div class="diag-status-row">
                        <span class="diag-label">Queued packets</span>
                        <span class="diag-value">${queueLen}</span>
                    </div>` : ''}
                </div>

                <div class="settings-btn-row">
                    <button class="settings-action-btn" data-setting-act="viewPayload" data-testid="settings-btn-view-payload">View sample payload</button>
                    <button class="settings-action-btn danger" data-setting-act="deleteQueue" data-testid="settings-btn-delete-queue">Delete queued uploads</button>
                    <button class="settings-action-btn danger" data-setting-act="deleteLocal" data-testid="settings-btn-delete-local">Delete local ZERØ data</button>
                </div>

                <!-- Analytics -->
                <div class="settings-section-title">Analytics</div>

                <div class="setting-row">
                    <div class="setting-info">
                        <div class="setting-name">Share usage data</div>
                        <div class="setting-desc">Share anonymous usage data to help improve ZERO. No personal data or trade details are collected.</div>
                    </div>
                    <label class="toggle-switch">
                        <input type="checkbox" data-setting="analyticsConsent" ${analyticsConsent ? 'checked' : ''} data-testid="settings-toggle-analytics">
                        <span class="slider"></span>
                    </label>
                </div>

                <div class="setting-row">
                    <div class="setting-info">
                        <div class="setting-name">Analytics debug overlay</div>
                        <div class="setting-desc">Show a developer console at the bottom of the page with live analytics events. Useful for support sessions. Off by default.</div>
                    </div>
                    <label class="toggle-switch">
                        <input type="checkbox" data-setting="analyticsDebugOverlay" ${Store.state?.settings?.analyticsDebugOverlay ? 'checked' : ''} data-testid="settings-toggle-analytics-debug-overlay">
                        <span class="slider"></span>
                    </label>
                </div>

                <!-- Your Data -->
                <div class="settings-section-title">Your Data</div>
                <div class="setting-row">
                    <div class="setting-info">
                        <div class="setting-name">Export All Data</div>
                        <div class="setting-desc">Download a JSON file with all your paper + shadow trades, sessions, and coaching history.</div>
                    </div>
                    <button class="settings-action-btn" data-setting-act="exportAllData" style="width:auto; padding:6px 12px; font-size:12px;" data-testid="settings-btn-export-data">Download JSON</button>
                </div>
                <div class="setting-row">
                    <div class="setting-info">
                        <div class="setting-name">Clear Session History</div>
                        <div class="setting-desc">Delete all past session records. Current session is not affected.</div>
                    </div>
                    <button class="settings-action-btn danger" data-setting-act="clearHistory" style="width:auto; padding:6px 12px; font-size:12px;" data-testid="settings-btn-clear-history">Clear History</button>
                </div>

                <!-- Elite -->
                <div class="settings-section-title" style="display:flex; align-items:center; gap:8px;">
                    Elite
                    <span style="font-size:9px; font-weight:800; padding:2px 8px; border-radius:4px; background:${FeatureManager.isElite(Store.state) ? 'rgba(16,185,129,0.15)' : 'rgba(139,92,246,0.15)'}; color:${FeatureManager.isElite(Store.state) ? '#10b981' : '#8b5cf6'}; letter-spacing:0.5px; text-transform:uppercase;">
                        ${FeatureManager.isElite(Store.state) ? 'Active' : 'Free'}
                    </span>
                </div>

                ${FeatureManager.isElite(Store.state) ? `
                <div style="padding:12px 16px; background:rgba(16,185,129,0.05); border:1px solid rgba(16,185,129,0.15); border-radius:10px; margin-bottom:12px;">
                    <div style="font-size:12px; font-weight:600; color:#10b981;">Elite Active</div>
                    <div style="font-size:11px; color:#64748b; margin-top:4px;">All advanced insights and behavioral analytics are unlocked.</div>
                </div>
                ` : `
                <div style="font-size:11px; color:#64748b; margin-bottom:12px; line-height:1.5;">
                    Unlock cross-session context and behavioral analytics.
                </div>
                <div style="display:flex; flex-direction:column; gap:8px; margin-bottom:12px;">
                    ${TEASED_FEATURES.ELITE.map(f => renderEliteLockedCard(f.name, f.desc)).join('')}
                </div>
                <button data-act="settings-get-elite" style="width:100%;padding:10px;background:linear-gradient(135deg,rgba(139,92,246,0.2),rgba(99,102,241,0.15));border:1.5px solid rgba(139,92,246,0.4);color:#a78bfa;border-radius:8px;font-weight:700;font-size:12px;cursor:pointer;text-transform:uppercase;letter-spacing:0.5px;">Unlock Elite →</button>
                `}

                <!-- Referral Gateway (Elite only) -->
                ${FeatureManager.isElite(Store.state) ? `
                <div class="settings-section-title">Referral Rewards</div>
                <div class="setting-row" data-act="open-referral-dashboard" style="cursor:pointer;" data-testid="settings-row-referral-gateway">
                    <div class="setting-info">
                        <div class="setting-name">View your referral rewards</div>
                        <div class="setting-desc">Share your code — friends get a free trial, you earn extra Elite time. Track your code, redemptions, and rewards on the dashboard.</div>
                    </div>
                    <button class="settings-action-btn" data-act="open-referral-dashboard" style="width:auto; padding:6px 12px; font-size:12px; background:rgba(139,92,246,0.12); color:#a78bfa; border-color:rgba(139,92,246,0.3);" data-testid="settings-btn-open-referral">Open →</button>
                </div>
                ` : ''}

                <!-- Phase 39 Plan 39-05: Refer & Earn (visible to all users) -->
                ${this._renderReferralSection()}

                <!-- Resources -->
                <div class="settings-section-title">Resources</div>
                <div class="setting-row" data-setting-act="openWebDashboard" style="cursor:pointer;" data-testid="settings-row-web-dashboard">
                    <div class="setting-info">
                        <div class="setting-name">Web Dashboard ↗</div>
                        <div class="setting-desc">Open get-zero.xyz in a new tab — full session history and account.</div>
                    </div>
                    <button class="settings-action-btn" data-setting-act="openWebDashboard" style="width:auto; padding:6px 12px; font-size:12px;" data-testid="settings-btn-web-dashboard">Open →</button>
                </div>

                <div style="margin-top:20px; text-align:center; font-size:11px; color:#64748b;">
                    ZERØ v${Store.state.version || '2.0.0'}
                </div>
            </div>
        `;

        container.appendChild(overlay);
        this._bind(overlay);
        // Phase 39 Plan 39-05: lazy-load fresh bounty stats on panel open (60s cache)
        this._loadReferralStats(overlay);
    },

    /**
     * Phase 39 Plan 39-05: Refer & Earn section (visible to all).
     * Null-safe accessors for v9→v10 referral fields.
     * W11: SLA disclosure must contain "14 days" AND "weekly".
     */
    _renderReferralSection() {
        const settings = (Store.state && Store.state.settings) || {};
        const code = settings.referralCode || null;
        const wallet = settings.referralWallet || '';
        const referrerInstanceId = settings.referrerInstanceId || null;
        const referrerCode = settings.referrerCode || null;
        const manualReferralEntered = settings.manualReferralEntered === true;
        const stats = settings.bountyStats || { pending: 0, eligible: 0, paid: 0, queuedReview: 0, totalSolPaid: 0 };
        const totalSolPaidNum = typeof stats.totalSolPaid === 'number' ? stats.totalSolPaid : 0;

        const shareUrlDisplay = code
            ? `get-zero.xyz/r/${code}`
            : 'Share your first card to claim your code';

        const showFallback = !referrerInstanceId && !manualReferralEntered;

        return `
            <div class="settings-section-title">Refer &amp; Earn</div>
            <div class="zero-referral-section" data-testid="settings-referral-section" style="background:rgba(139,92,246,0.04); border:1px solid rgba(139,92,246,0.15); border-radius:10px; padding:14px; margin-bottom:12px;">
                <div style="font-size:12px; font-weight:700; color:#f8fafc; margin-bottom:4px;">Earn 25% on every referral, paid in SOL.</div>
                <div class="zero-ref-sub" style="font-size:11px; color:#94a3b8; line-height:1.5; margin-bottom:12px;">
                    Your friends get ${REFERRAL_INVITEE_TRIAL_DAYS} days of Elite (instead of ${STANDARD_TRIAL_DAYS}) through your link.<br>
                    Monthly: ~${REFERRAL_BOUNTY_EXAMPLES.monthly} · Annual: ~${REFERRAL_BOUNTY_EXAMPLES.annual} · Founders: ~${REFERRAL_BOUNTY_EXAMPLES.founders} — paid in SOL after a 14-day refund window.
                </div>

                <div class="zero-ref-code-block" style="margin-bottom:12px;">
                    <label style="display:block; font-size:10px; font-weight:600; color:#94a3b8; text-transform:uppercase; letter-spacing:0.5px; margin-bottom:4px;">Your referral link</label>
                    <div class="zero-ref-link-row" style="display:flex; gap:6px; align-items:center;">
                        <input id="zero-ref-link" readonly value="${shareUrlDisplay}"
                            style="flex:1; background:#1e293b; color:#f8fafc; border:1px solid #334155; border-radius:6px; padding:6px 8px; font-size:11px; font-family:monospace;"
                            data-testid="settings-referral-link">
                        <button id="zero-ref-copy" class="settings-action-btn" ${code ? '' : 'disabled'}
                            style="width:auto; padding:6px 10px; font-size:11px; ${code ? '' : 'opacity:0.4; cursor:not-allowed;'}"
                            data-testid="settings-referral-copy">Copy</button>
                    </div>
                </div>

                <div class="zero-ref-stats" style="display:grid; grid-template-columns:repeat(4,1fr); gap:8px; margin-bottom:10px;" data-testid="settings-referral-stats">
                    <div class="stat" style="background:rgba(15,23,42,0.6); border:1px solid rgba(255,255,255,0.05); border-radius:8px; padding:8px; text-align:center;">
                        <span class="num" style="display:block; font-size:16px; font-weight:700; color:#f8fafc;">${stats.pending || 0}</span>
                        <span class="lbl" style="display:block; font-size:9px; color:#64748b; text-transform:uppercase; letter-spacing:0.5px; margin-top:2px;">Pending</span>
                    </div>
                    <div class="stat" style="background:rgba(15,23,42,0.6); border:1px solid rgba(255,255,255,0.05); border-radius:8px; padding:8px; text-align:center;">
                        <span class="num" style="display:block; font-size:16px; font-weight:700; color:#f8fafc;">${stats.eligible || 0}</span>
                        <span class="lbl" style="display:block; font-size:9px; color:#64748b; text-transform:uppercase; letter-spacing:0.5px; margin-top:2px;">Eligible</span>
                    </div>
                    <div class="stat" style="background:rgba(15,23,42,0.6); border:1px solid rgba(255,255,255,0.05); border-radius:8px; padding:8px; text-align:center;">
                        <span class="num" style="display:block; font-size:16px; font-weight:700; color:#10b981;">${stats.paid || 0}</span>
                        <span class="lbl" style="display:block; font-size:9px; color:#64748b; text-transform:uppercase; letter-spacing:0.5px; margin-top:2px;">Paid</span>
                    </div>
                    <div class="stat" style="background:rgba(15,23,42,0.6); border:1px solid rgba(255,255,255,0.05); border-radius:8px; padding:8px; text-align:center;">
                        <span class="num" style="display:block; font-size:16px; font-weight:700; color:#10b981;">${totalSolPaidNum.toFixed(3)}</span>
                        <span class="lbl" style="display:block; font-size:9px; color:#64748b; text-transform:uppercase; letter-spacing:0.5px; margin-top:2px;">SOL earned</span>
                    </div>
                </div>

                <p class="zero-ref-sla" data-testid="settings-referral-sla" style="font-size:10px; color:#64748b; line-height:1.5; margin:0 0 12px 0;">
                    Bounties pay out within ~14 days after a friend upgrades, processed in weekly operator batches.
                </p>

                <div class="zero-ref-wallet" style="margin-bottom:${showFallback ? '12px' : '0'};">
                    <label style="display:block; font-size:10px; font-weight:600; color:#94a3b8; text-transform:uppercase; letter-spacing:0.5px; margin-bottom:4px;">Payout wallet</label>
                    <div style="display:flex; gap:6px; align-items:center;">
                        <input id="zero-ref-wallet-input" placeholder="Solana wallet address" value="${wallet || ''}"
                            style="flex:1; background:#1e293b; color:#f8fafc; border:1px solid #334155; border-radius:6px; padding:6px 8px; font-size:11px; font-family:monospace;"
                            data-testid="settings-referral-wallet-input">
                        <button id="zero-ref-wallet-save" class="settings-action-btn"
                            style="width:auto; padding:6px 10px; font-size:11px;"
                            data-testid="settings-referral-wallet-save">Save</button>
                    </div>
                    <div class="zero-ref-wallet-msg" id="zero-ref-wallet-msg" style="font-size:10px; margin-top:4px; min-height:12px;"></div>
                </div>

                ${showFallback ? `
                <div class="zero-ref-fallback" style="border-top:1px solid rgba(255,255,255,0.06); padding-top:10px;">
                    <label style="display:block; font-size:10px; font-weight:600; color:#94a3b8; text-transform:uppercase; letter-spacing:0.5px; margin-bottom:4px;">Got a referral code from a friend?</label>
                    <p class="zero-ref-fallback-sub" style="font-size:10px; color:#64748b; margin:0 0 6px 0; line-height:1.5;">
                        If a friend referred you and we missed it, paste their code here. One-time only.
                    </p>
                    <div class="zero-ref-fallback-row" style="display:flex; gap:6px; align-items:center;">
                        <input id="zero-ref-manual-input" placeholder="friend's code"
                            style="flex:1; background:#1e293b; color:#f8fafc; border:1px solid #334155; border-radius:6px; padding:6px 8px; font-size:11px; font-family:monospace;"
                            data-testid="settings-referral-manual-input">
                        <button id="zero-ref-manual-submit" class="settings-action-btn"
                            style="width:auto; padding:6px 10px; font-size:11px;"
                            data-testid="settings-referral-manual-submit">Apply</button>
                    </div>
                    <div class="zero-ref-manual-msg" id="zero-ref-manual-msg" style="font-size:10px; margin-top:4px; min-height:12px;"></div>
                </div>
                ` : ''}

                ${referrerCode ? `
                <div class="zero-ref-credit" style="margin-top:10px; font-size:10px; color:#64748b;">
                    Referred by <strong style="color:#a78bfa;">${referrerCode}</strong>
                </div>
                ` : ''}
            </div>
        `;
    },

    /**
     * Re-render only the referral section in place (after stats refresh / manual submit).
     */
    _rerenderReferralSection(overlay) {
        if (!overlay) return;
        const existing = overlay.querySelector('.zero-referral-section');
        if (!existing) return;
        const wrapper = document.createElement('div');
        wrapper.innerHTML = this._renderReferralSection();
        // wrapper has: section-title div + zero-referral-section div
        const newSectionTitle = wrapper.querySelector('.settings-section-title');
        const newSection = wrapper.querySelector('.zero-referral-section');
        if (!newSection) return;
        // Replace old section
        existing.replaceWith(newSection);
        // Rebind handlers for the freshly rendered section
        this._bindReferralSection(overlay);
    },

    /**
     * Lazy-load fresh stats on panel open. Soft-fail.
     */
    _loadReferralStats(overlay) {
        import('../core/referral-fallback.js').then(({ ReferralFallback }) => {
            ReferralFallback.refreshStats().then((stats) => {
                if (!stats) return;
                this._rerenderReferralSection(overlay);
            }).catch(() => { /* soft-fail */ });
        }).catch(() => { /* module load failed — leave cached values */ });
    },

    /**
     * Bind events for the referral section (idempotent — safe to call after rerender).
     */
    _bindReferralSection(overlay) {
        if (!overlay) return;
        const root = overlay.querySelector('.zero-referral-section');
        if (!root) return;

        const code = (Store.state?.settings?.referralCode) || null;

        // Copy link
        const copyBtn = root.querySelector('#zero-ref-copy');
        if (copyBtn && code) {
            copyBtn.onclick = async () => {
                try {
                    const { buildReferralShareUrl } = await import('../core/referral-fallback.js');
                    const shareUrl = buildReferralShareUrl(code);
                    await navigator.clipboard.writeText(shareUrl);
                    copyBtn.textContent = 'Copied!';
                    setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1500);
                } catch (_) {
                    copyBtn.textContent = 'Failed';
                    setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1500);
                }
            };
        }

        // Save wallet
        const walletSaveBtn = root.querySelector('#zero-ref-wallet-save');
        const walletInput = root.querySelector('#zero-ref-wallet-input');
        const walletMsg = root.querySelector('#zero-ref-wallet-msg');
        if (walletSaveBtn && walletInput) {
            walletSaveBtn.onclick = async () => {
                const newWallet = (walletInput.value || '').trim();
                if (!newWallet) {
                    if (walletMsg) {
                        walletMsg.textContent = 'Enter a wallet address.';
                        walletMsg.style.color = '#ef4444';
                    }
                    return;
                }
                if (walletMsg) {
                    walletMsg.textContent = 'Saving...';
                    walletMsg.style.color = '#94a3b8';
                }
                walletSaveBtn.disabled = true;
                try {
                    const { ReferralFallback } = await import('../core/referral-fallback.js');
                    const result = await ReferralFallback.updateWallet(newWallet);
                    if (result.ok) {
                        if (walletMsg) {
                            walletMsg.textContent = '✓ Saved';
                            walletMsg.style.color = '#10b981';
                        }
                    } else {
                        if (walletMsg) {
                            walletMsg.textContent = '✗ ' + (result.error || 'Failed');
                            walletMsg.style.color = '#ef4444';
                        }
                    }
                } catch (err) {
                    if (walletMsg) {
                        walletMsg.textContent = '✗ ' + (err?.message || 'Network error');
                        walletMsg.style.color = '#ef4444';
                    }
                } finally {
                    walletSaveBtn.disabled = false;
                }
            };
        }

        // Manual fallback submit
        const manualBtn = root.querySelector('#zero-ref-manual-submit');
        const manualInput = root.querySelector('#zero-ref-manual-input');
        const manualMsg = root.querySelector('#zero-ref-manual-msg');
        if (manualBtn && manualInput) {
            manualBtn.onclick = async () => {
                const codeIn = (manualInput.value || '').trim();
                if (!codeIn) {
                    if (manualMsg) {
                        manualMsg.textContent = 'Enter a code.';
                        manualMsg.style.color = '#ef4444';
                    }
                    return;
                }
                if (manualMsg) {
                    manualMsg.textContent = 'Submitting...';
                    manualMsg.style.color = '#94a3b8';
                }
                manualBtn.disabled = true;
                try {
                    const { ReferralFallback } = await import('../core/referral-fallback.js');
                    const result = await ReferralFallback.submit(codeIn);
                    if (result.ok) {
                        if (manualMsg) {
                            manualMsg.textContent = `✓ Linked to ${result.referrerCode}`;
                            manualMsg.style.color = '#10b981';
                        }
                        setTimeout(() => this._rerenderReferralSection(overlay), 1200);
                    } else {
                        if (manualMsg) {
                            manualMsg.textContent = '✗ ' + (result.error || 'Failed');
                            manualMsg.style.color = '#ef4444';
                        }
                    }
                } catch (err) {
                    if (manualMsg) {
                        manualMsg.textContent = '✗ ' + (err?.message || 'Network error');
                        manualMsg.style.color = '#ef4444';
                    }
                } finally {
                    manualBtn.disabled = false;
                }
            };
        }

        // the project conventions rule: keydown stopPropagation on all referral inputs to prevent
        // platform hotkeys (Axiom/Padre 'T' etc.) from intercepting keystrokes.
        root.querySelectorAll('input').forEach((inp) => {
            inp.addEventListener('keydown', (e) => e.stopPropagation());
        });
    },

    _bind(overlay) {
        // Phase 39 Plan 39-05: bind referral section handlers (Copy / Save wallet / Apply manual code)
        this._bindReferralSection(overlay);

        const close = () => {
            overlay.remove();
            if (window.ZeroHUD && window.ZeroHUD.updateAll) window.ZeroHUD.updateAll();
        };

        // Close
        overlay.querySelector('.settings-close').onclick = close;
        overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

        // Start Trial button
        const startTrialBtn = overlay.querySelector('[data-act="settings-start-trial"]');
        if (startTrialBtn) startTrialBtn.onclick = () => Paywall.showUpgradeModal('settings_start_trial');

        // Get Elite button
        const getEliteBtn = overlay.querySelector('[data-act="settings-get-elite"]');
        if (getEliteBtn) getEliteBtn.onclick = () => Paywall.showUpgradeModal('settings_get_elite');

        // Referral dashboard gateway (Elite only)
        overlay.querySelectorAll('[data-act="open-referral-dashboard"]').forEach(el => {
            el.addEventListener('click', (e) => {
                e.stopPropagation();
                const url = buildExtensionUrl('/referrals');
                try {
                    if (chrome?.tabs?.create) {
                        chrome.tabs.create({ url, active: true });
                    } else {
                        window.open(url, '_blank', 'noopener');
                    }
                } catch (_) {
                    window.open(url, '_blank', 'noopener');
                }
            });
        });

        // Mode radio buttons
        const modeRadios = overlay.querySelectorAll('input[name="tradingMode"]');
        const isEliteNow = FeatureManager.isElite(Store.state);
        modeRadios.forEach(radio => {
            radio.onchange = async (e) => {
                const radioValue = e.target.value;

                // Gate elite modes for free users
                if ((radioValue === 'paper-elite' || radioValue === 'shadow') && !isEliteNow) {
                    // Revert and show upgrade modal
                    const currentRadio = overlay.querySelector(`input[name="tradingMode"][value="${ModeManager.getMode()}"]`);
                    if (currentRadio) currentRadio.checked = true;
                    Paywall.showUpgradeModal('settings_mode_locked');
                    return;
                }

                const success = await ModeManager.setMode(radioValue);
                if (!success) {
                    // Revert radio to current mode if gated
                    const currentRadio = overlay.querySelector(`input[name="tradingMode"][value="${ModeManager.getMode()}"]`);
                    if (currentRadio) currentRadio.checked = true;
                    return;
                }

                // Update visual state of mode options
                overlay.querySelectorAll('.mode-option').forEach(opt => {
                    const mode = opt.getAttribute('data-mode');
                    const isActive = mode === radioValue;
                    const colors = { paper: '20,184,166', analysis: '96,165,250', 'paper-elite': '139,92,246', shadow: '139,92,246' };
                    const c = colors[mode] || colors.paper;
                    opt.style.borderColor = isActive ? `rgba(${c},0.3)` : 'rgba(255,255,255,0.06)';
                    opt.style.background = isActive ? `rgba(${c},0.06)` : 'transparent';
                });
                // Trigger HUD update
                if (window.ZeroHUD && window.ZeroHUD.renderAll) window.ZeroHUD.renderAll();
                // When switching back to a paper mode, reset marker tracking so the next
                // Market event triggers a redraw of markers for the current token
                // (markers were cleared when leaving paper mode earlier).
                const isPaperMode = radioValue === 'paper' || radioValue === 'paper-elite';
                if (isPaperMode && window.ZeroHUD) {
                    window.ZeroHUD.lastMarkersDrawnForMint = null;
                }
            };
        });

        // Auto-send diagnostics toggle
        const autoSendToggle = overlay.querySelector('[data-setting="autoSend"]');
        if (autoSendToggle) {
            autoSendToggle.onchange = (e) => {
                if (e.target.checked) {
                    this._showConsentModal(overlay, () => {
                        DiagnosticsStore.enableAutoSend();
                        this._refreshDiagStatus(overlay, true);
                    }, () => {
                        e.target.checked = false;
                    });
                } else {
                    DiagnosticsStore.disableAutoSend();
                    this._refreshDiagStatus(overlay, false);
                }
            };
        }

        // Analytics consent toggle
        const analyticsToggle = overlay.querySelector('[data-setting="analyticsConsent"]');
        if (analyticsToggle) {
            analyticsToggle.onchange = async (e) => {
                const platform = window.PLATFORM?.name || 'Unknown';
                await AnalyticsIntegration.setEnabled(e.target.checked, platform);
            };
        }

        // Analytics debug overlay toggle (Phase 40 FUNL-06) — mount/unmount immediately
        const debugOverlayToggle = overlay.querySelector('[data-setting="analyticsDebugOverlay"]');
        if (debugOverlayToggle) {
            debugOverlayToggle.onchange = async (e) => {
                try {
                    Store.state.settings.analyticsDebugOverlay = !!e.target.checked;
                    await Store.save();
                    const { AnalyticsDebugStrip } = await import('./analytics-debug-strip.js');
                    if (e.target.checked) AnalyticsDebugStrip.mount();
                    else AnalyticsDebugStrip.unmount();
                } catch (_) { /* non-critical */ }
            };
        }

        // Coaching style selector
        const coachingStyleSelect = overlay.querySelector('[data-setting="coachingStyle"]');
        if (coachingStyleSelect) {
            coachingStyleSelect.onchange = (e) => {
                const style = e.target.value;
                if (!Store.state.coachingProfile) {
                    Store.state.coachingProfile = { responseStyle: 'balanced', knownWeaknesses: [], acknowledgedPatterns: [], interventionHistory: [], adaptiveThresholds: {} };
                }
                Store.state.coachingProfile.responseStyle = style;
                Store.save();
            };
        }

        // Daily loss limit input
        const lossLimitInput = overlay.querySelector('[data-setting="dailyLossLimit"]');
        if (lossLimitInput) {
            lossLimitInput.onchange = (e) => {
                const val = parseFloat(e.target.value);
                Store.state.settings.dailyLossLimitSol = (val > 0) ? val : null;
                Store.save();
            };
            lossLimitInput.onkeydown = (e) => e.stopPropagation();
        }

        // Tilt lock toggle
        const tiltLockToggle = overlay.querySelector('[data-setting="tiltLock"]');
        if (tiltLockToggle) {
            tiltLockToggle.onchange = (e) => {
                Store.state.settings.tiltLockEnabled = e.target.checked;
                Store.save();
            };
        }

        // Action buttons
        overlay.addEventListener('click', async (e) => {
            const act = e.target.getAttribute('data-setting-act');
            if (!act) {
                // Check for elite locked card click
                const eliteCard = e.target.closest('[data-act="elite-upgrade"]');
                if (eliteCard) {
                    Paywall.showUpgradeModal('settings_feature_card');
                    return;
                }
                // Check for feature card click
                const card = e.target.closest('.feature-card.locked');
                if (card) {
                    const featureId = card.getAttribute('data-feature');
                    this._logFeatureClick(featureId);
                    this._showComingSoonModal(overlay, featureId);
                }
                return;
            }

            if (act === 'viewPayload') {
                this._showSamplePayload(overlay);
            }
            if (act === 'replayWalkthrough') {
                overlay.remove(); // Close settings to show walkthrough
                Professor.startWalkthrough(true);
            }
            if (act === 'deleteQueue') {
                await DiagnosticsStore.clearUploadQueue();
                this._refreshDiagStatus(overlay, DiagnosticsStore.isAutoSendEnabled());
            }
            if (act === 'deleteLocal') {
                this._showDeleteConfirm(overlay);
            }
            if (act === 'exportAllData') {
                import('../data-manager.js').then(({ DataManager }) => {
                    DataManager.exportAllData();
                }).catch(err => console.warn('[Settings] Export failed:', err));
            }
            if (act === 'clearHistory') {
                if (confirm('Clear ALL session history (paper + shadow)? Current session is not affected.')) {
                    import('../data-manager.js').then(({ DataManager }) => {
                        DataManager.clearSessionHistory('both');
                    }).catch(err => console.warn('[Settings] Clear failed:', err));
                }
            }
            if (act === 'openWebDashboard') {
                chrome.runtime.sendMessage({ type: 'OPEN_WEB_DASHBOARD' });
            }
        });
    },

    _refreshDiagStatus(overlay, isEnabled) {
        const statusEl = overlay.querySelector('.diag-status');
        if (!statusEl) return;
        const diagState = DiagnosticsStore.state || {};
        const lastUpload = diagState.settings?.diagnostics?.lastUploadedEventTs || 0;
        const lastError = diagState.upload?.lastError || null;
        const queueLen = (diagState.upload?.queue || []).length;

        statusEl.innerHTML = `
            <div class="diag-status-row">
                <span class="diag-label">Uploads</span>
                <span class="diag-value ${isEnabled ? 'enabled' : 'disabled'}">${isEnabled ? 'Enabled' : 'Disabled'}</span>
            </div>
            ${lastUpload > 0 ? `<div class="diag-status-row"><span class="diag-label">Last upload</span><span class="diag-value">${new Date(lastUpload).toLocaleString()}</span></div>` : ''}
            ${lastError ? `<div class="diag-status-row"><span class="diag-label">Last error</span><span class="diag-value error">${lastError}</span></div>` : ''}
            ${queueLen > 0 ? `<div class="diag-status-row"><span class="diag-label">Queued packets</span><span class="diag-value">${queueLen}</span></div>` : ''}
        `;
    },

    _showConsentModal(parent, onAccept, onDecline) {
        const modal = document.createElement('div');
        modal.className = 'confirm-modal-overlay';
        modal.style.zIndex = '2147483648';
        modal.innerHTML = `
            <div class="confirm-modal" style="max-width:420px;">
                <h3>Help improve ZERØ (optional)</h3>
                <p style="font-size:13px; line-height:1.6;">
                    By enabling diagnostics, ZERØ will automatically send anonymized session logs, simulated trades, and feature interaction events to help improve accuracy, performance, and future features.
                </p>
                <p style="font-size:13px; line-height:1.6; margin-top:8px;">
                    This is optional, off by default, and can be disabled at any time.
                </p>
                <div class="confirm-modal-buttons">
                    <button class="confirm-modal-btn cancel">Cancel</button>
                    <button class="confirm-modal-btn confirm" style="background:rgba(20,184,166,0.8);">Enable diagnostics</button>
                </div>
            </div>
        `;
        parent.appendChild(modal);

        modal.querySelector('.cancel').onclick = () => { modal.remove(); onDecline(); };
        modal.querySelector('.confirm').onclick = () => { modal.remove(); onAccept(); };
        modal.addEventListener('click', (e) => { if (e.target === modal) { modal.remove(); onDecline(); } });
    },

    _showComingSoonModal(parent, featureId) {
        const feat = TEASED_FEATURES.ELITE.find(f => f.id === featureId);

        const modal = document.createElement('div');
        modal.className = 'confirm-modal-overlay';
        modal.style.zIndex = '2147483648';
        modal.innerHTML = `
            <div class="confirm-modal" style="max-width:380px; text-align:center;">
                <h3 style="color:#8b5cf6;">Available in Elite</h3>
                <p style="font-size:14px; font-weight:600; color:#f8fafc; margin-bottom:6px;">
                    ${feat ? feat.name : featureId}
                </p>
                <p style="font-size:13px; color:#94a3b8; margin-bottom:16px;">
                    ${feat ? feat.desc : ''} This feature is part of <strong style="color:#8b5cf6;">Elite</strong>.
                </p>
                <div class="confirm-modal-buttons" style="justify-content:center; flex-direction:column; gap:8px;">
                    <button class="confirm-modal-btn confirm" data-act="coming-soon-get-elite" style="background:rgba(234,179,8,0.15);border-color:rgba(234,179,8,0.3);color:#facc15;">Get Elite on Whop →</button>
                    <button class="confirm-modal-btn cancel">Maybe Later</button>
                </div>
            </div>
        `;
        parent.appendChild(modal);

        modal.querySelector('[data-act="coming-soon-get-elite"]').onclick = () => {
            modal.remove();
            License.openPurchasePage();
        };
        modal.querySelector('.cancel').onclick = () => modal.remove();
        modal.addEventListener('click', (e) => { if (e.target === modal) modal.remove(); });
    },

    _showSamplePayload(parent) {
        const sample = {
            uploadId: 'sample-xxxxx',
            clientId: '<redacted>',
            createdAt: Date.now(),
            schemaVersion: 3,
            extensionVersion: Store.state.version || '2.0.0',
            eventsDelta: [
                { eventId: 'evt_sample1', ts: Date.now() - 60000, type: 'SESSION_STARTED', platform: 'AXIOM', payload: {} },
                { eventId: 'evt_sample2', ts: Date.now() - 30000, type: 'TRADE_OPENED', platform: 'AXIOM', payload: { side: 'BUY', symbol: 'TOKEN' } },
                { eventId: 'evt_sample3', ts: Date.now(), type: 'TRADE_CLOSED', platform: 'AXIOM', payload: { side: 'SELL', pnl: 0.05 } },
            ],
        };

        const modal = document.createElement('div');
        modal.className = 'confirm-modal-overlay';
        modal.style.zIndex = '2147483648';
        modal.innerHTML = `
            <div class="confirm-modal" style="max-width:500px;">
                <h3>Sample upload payload</h3>
                <pre style="background:#0d1117; border:1px solid rgba(20,184,166,0.15); border-radius:8px; padding:12px; font-size:11px; color:#94a3b8; overflow-x:auto; max-height:300px; white-space:pre-wrap; word-break:break-all;">${JSON.stringify(sample, null, 2)}</pre>
                <p style="font-size:11px; color:#64748b; margin-top:8px;">
                    This is a sample of what would be sent. Real payloads contain only event IDs, timestamps, types, and small scalar values. No DOM content, keystrokes, wallet data, or personal information.
                </p>
                <div class="confirm-modal-buttons">
                    <button class="confirm-modal-btn cancel">Close</button>
                </div>
            </div>
        `;
        parent.appendChild(modal);
        modal.querySelector('.cancel').onclick = () => modal.remove();
        modal.addEventListener('click', (e) => { if (e.target === modal) modal.remove(); });
    },

    _showDeleteConfirm(parent) {
        const modal = document.createElement('div');
        modal.className = 'confirm-modal-overlay';
        modal.style.zIndex = '2147483648';
        modal.innerHTML = `
            <div class="confirm-modal">
                <h3>Delete all local data?</h3>
                <p>This will permanently delete all ZERØ diagnostics data, event logs, and upload queue from your browser. Your trading session data (stored under a separate key) is unaffected.</p>
                <div class="confirm-modal-buttons">
                    <button class="confirm-modal-btn cancel">Cancel</button>
                    <button class="confirm-modal-btn confirm">Delete</button>
                </div>
            </div>
        `;
        parent.appendChild(modal);
        modal.querySelector('.cancel').onclick = () => modal.remove();
        modal.querySelector('.confirm').onclick = async () => {
            await DiagnosticsStore.clearAllData();
            modal.remove();
        };
        modal.addEventListener('click', (e) => { if (e.target === modal) modal.remove(); });
    },

    _logFeatureClick(featureId) {
        DiagnosticsStore.logEvent('UI_LOCKED_FEATURE_CLICKED', { featureId });
    },
};
