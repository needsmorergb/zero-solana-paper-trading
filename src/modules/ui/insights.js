import { Store } from "../store.js";
import { OverlayManager } from "./overlay.js";
import { FeatureManager, TEASED_FEATURES } from "../featureManager.js";
import { renderEliteLockedCard } from "./elite-helpers.js";
import { ICONS } from "./icons.js";
import { Analytics } from "../core/analytics.js";
import { SessionReplay } from "./session-replay.js";
import { License } from "../license.js";
import { Paywall } from "./paywall.js";
import { Trial } from "../trial.js";
import { CoachingFeedback } from "../core/coaching-feedback.js";
import { CorrelationEngine } from "../core/correlation-engine.js";

const INSIGHTS_CSS = `
.insights-overlay {
    position: fixed;
    top: 0; left: 0; right: 0; bottom: 0;
    background: rgba(0, 0, 0, 0.75);
    backdrop-filter: blur(8px);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 2147483647;
    font-family: 'Inter', -apple-system, BlinkMacSystemFont, sans-serif;
    color: #f8fafc;
    pointer-events: auto;
}

.insights-modal {
    width: 520px;
    max-width: 95vw;
    max-height: 85vh;
    background: #0f1218;
    border: 1px solid rgba(139, 92, 246, 0.12);
    border-radius: 16px;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    box-shadow: 0 24px 64px -16px rgba(0, 0, 0, 0.7);
}

.insights-header {
    padding: 18px 24px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.05);
    display: flex;
    justify-content: space-between;
    align-items: center;
    flex-shrink: 0;
}

.insights-header-left {
    display: flex;
    align-items: center;
    gap: 10px;
}

.insights-header-icon {
    color: #8b5cf6;
    display: flex;
    align-items: center;
}

.insights-title {
    font-size: 15px;
    font-weight: 700;
    color: #f1f5f9;
}

.insights-subtitle {
    font-size: 11px;
    color: #475569;
    margin-top: 2px;
    font-weight: 500;
}

.insights-close {
    background: transparent;
    border: 1px solid rgba(255, 255, 255, 0.06);
    color: #64748b;
    font-size: 13px;
    cursor: pointer;
    width: 30px;
    height: 30px;
    border-radius: 8px;
    display: flex;
    align-items: center;
    justify-content: center;
    transition: all 0.15s;
    line-height: 1;
}

.insights-close:hover {
    color: #f8fafc;
    border-color: rgba(255, 255, 255, 0.12);
    background: rgba(255, 255, 255, 0.03);
}

.insights-scroll {
    flex: 1;
    overflow-y: auto;
    padding: 20px 24px 24px;
}

.insights-scroll::-webkit-scrollbar { width: 4px; }
.insights-scroll::-webkit-scrollbar-track { background: transparent; }
.insights-scroll::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, 0.08); border-radius: 2px; }

.insights-intro {
    font-size: 12px;
    color: #64748b;
    line-height: 1.6;
    margin-bottom: 20px;
    padding: 14px 16px;
    background: rgba(139, 92, 246, 0.04);
    border: 1px solid rgba(139, 92, 246, 0.08);
    border-radius: 10px;
}

.insights-grid {
    display: flex;
    flex-direction: column;
    gap: 10px;
}

.insights-section-label {
    font-size: 9px;
    font-weight: 700;
    color: #3f4a5a;
    letter-spacing: 1.2px;
    margin-bottom: 8px;
    margin-top: 16px;
}

.insights-section-label:first-child {
    margin-top: 0;
}

.insights-elite-card {
    background: #161b22;
    border: 1px solid rgba(255, 255, 255, 0.025);
    border-radius: 10px;
    padding: 14px 16px;
}

.insights-elite-card-title {
    font-size: 12px;
    font-weight: 700;
    color: #e2e8f0;
    margin-bottom: 4px;
}

.insights-elite-card-value {
    font-size: 20px;
    font-weight: 800;
    color: #8b5cf6;
}

.insights-elite-card-desc {
    font-size: 11px;
    color: #64748b;
    margin-top: 4px;
}

.insights-mode-filters {
    display: flex;
    gap: 6px;
    padding: 0 0 16px;
}

.insights-mode-btn {
    padding: 5px 12px;
    border-radius: 16px;
    font-size: 11px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.15s;
    border: 1px solid rgba(255, 255, 255, 0.08);
    background: transparent;
    color: #64748b;
}

.insights-mode-btn:hover {
    background: rgba(255, 255, 255, 0.04);
}

.insights-mode-btn.active {
    background: rgba(139, 92, 246, 0.15);
    border-color: rgba(139, 92, 246, 0.4);
    color: #a78bfa;
}

.insights-tod-grid {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 8px;
    margin-top: 8px;
}

.insights-tod-card {
    background: #161b22;
    border: 1px solid rgba(255, 255, 255, 0.025);
    border-radius: 8px;
    padding: 10px 12px;
}

.insights-tod-hour {
    font-size: 12px;
    font-weight: 700;
    color: #e2e8f0;
    margin-bottom: 4px;
}

.insights-tod-stat {
    font-size: 11px;
    color: #64748b;
}

.insights-mc-table {
    width: 100%;
    border-collapse: collapse;
    margin-top: 8px;
}

.insights-mc-table th {
    font-size: 9px;
    font-weight: 700;
    color: #475569;
    letter-spacing: 0.8px;
    text-transform: uppercase;
    text-align: left;
    padding: 6px 8px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.04);
}

.insights-mc-table td {
    font-size: 11px;
    color: #cbd5e1;
    padding: 6px 8px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.02);
}

.insights-mc-table .win { color: #10b981; }
.insights-mc-table .loss { color: #ef4444; }

.insights-note {
    font-size: 11px;
    color: #475569;
    font-style: italic;
    padding: 8px 0;
}

.insights-disclaimer {
    font-size: 10px;
    color: #334155;
    margin-top: 8px;
    font-style: italic;
}

.insights-replay-btn {
    width: 100%;
    background: rgba(139, 92, 246, 0.08);
    border: 1px solid rgba(139, 92, 246, 0.2);
    color: #a78bfa;
    padding: 11px;
    border-radius: 10px;
    font-weight: 700;
    font-size: 13px;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    transition: all 0.15s;
    font-family: inherit;
}

.insights-replay-btn:hover {
    background: rgba(139, 92, 246, 0.15);
    border-color: rgba(139, 92, 246, 0.35);
}
`;

export const Insights = {
  isOpen: false,
  _modeFilter: "all",

  toggle() {
    if (this.isOpen) this.close();
    else this.open();
  },

  open() {
    this.isOpen = true;
    this.render();
  },

  close() {
    this.isOpen = false;
    const root = OverlayManager.getShadowRoot();
    const overlay = root.querySelector(".insights-overlay");
    if (overlay) overlay.remove();
  },

  render() {
    const root = OverlayManager.getShadowRoot();
    let overlay = root.querySelector(".insights-overlay");

    if (!overlay) {
      overlay = document.createElement("div");
      overlay.className = "insights-overlay";

      if (!root.getElementById("insights-styles")) {
        const style = document.createElement("style");
        style.id = "insights-styles";
        style.textContent = INSIGHTS_CSS;
        (root.getElementById("paper-shadow-container") || root).appendChild(style);
      }

      (root.getElementById("paper-shadow-container") || root).appendChild(overlay);
    }

    const state = Store.state;
    // Elite content requires both tier=elite AND an elite mode (paper-elite or
    // shadow). isElite() alone is wrong — it lets free users see the modal
    // if tier somehow drifts, and lets Elite users in Paper Free / Analysis
    // see content that the rest of the system has gated off. See dashboard.js
    // line 90 for the reference pattern, and the project conventions regression audit
    // 2026-05-24.
    const isElite = FeatureManager.isEliteModeActive(state);

    overlay.innerHTML = `
            <div class="insights-modal">
                <div class="insights-header">
                    <div class="insights-header-left">
                        <div class="insights-header-icon">${ICONS.BRAIN}</div>
                        <div>
                            <div class="insights-title">Advanced Insights</div>
                            <div class="insights-subtitle">${isElite ? "Behavioral analytics & patterns" : "Available in Elite"}</div>
                        </div>
                    </div>
                    <button class="insights-close" id="insights-close-btn">\u2715</button>
                </div>
                <div class="insights-scroll">
                    ${isElite ? this.renderEliteContent(state) : this.renderFreeContent()}
                </div>
            </div>
        `;

    // Event bindings
    const self = this;
    const closeBtn = overlay.querySelector("#insights-close-btn");
    if (closeBtn) {
      closeBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        self.close();
      });
    }

    // Replay session button (Elite only)
    const replayBtn = overlay.querySelector("#insights-replay-btn");
    if (replayBtn) {
      replayBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        self.close();
        SessionReplay.toggle();
      });
    }

    // Start Trial button (Free tier, never trialed)
    const startTrialBtn = overlay.querySelector("#insights-start-trial-btn");
    if (startTrialBtn) {
      startTrialBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        Paywall.showUpgradeModal('insights_start_trial');
      });
    }

    // Get Elite button (Free tier)
    const getEliteBtn = overlay.querySelector("#insights-get-elite-btn");
    if (getEliteBtn) {
      getEliteBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        License.openPurchasePage();
      });
    }

    overlay.onclick = (e) => {
      if (e.target === overlay) self.close();
    };

    // Elite locked cards → open paywall
    overlay.querySelectorAll('[data-act="elite-upgrade"]').forEach(card => {
      card.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        Paywall.showUpgradeModal('insights_locked_card');
      };
    });

    // Mode filter buttons
    overlay.querySelectorAll('.insights-mode-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        self._modeFilter = btn.getAttribute('data-mode-filter');
        self.render();
      });
    });
  },

  renderFreeContent() {
    const categories = [
      {
        label: "BEHAVIORAL ANALYSIS",
        features: ["ELITE_TILT_DETECTION", "ELITE_EMOTION_ANALYTICS", "ELITE_TRADER_PROFILE"],
      },
      {
        label: "TRADE INTELLIGENCE",
        features: ["ELITE_DISCIPLINE", "ELITE_STRATEGY_ANALYTICS", "ELITE_RISK_METRICS"],
      },
      {
        label: "SESSION & CONTEXT",
        features: [
          "ELITE_SESSION_REPLAY",
          "ELITE_AI_DEBRIEF",
          "ELITE_MARKET_CONTEXT",
          "ELITE_TRADE_PLAN",
        ],
      },
    ];

    const featureMap = {};
    TEASED_FEATURES.ELITE.forEach((f) => {
      featureMap[f.id] = f;
    });

    let html = `
            <div class="insights-intro">
                Advanced Insights reveals why your results happen — not just what happened.
                Behavioral patterns, discipline tracking, and cross-session analytics help you identify
                and break costly habits.
            </div>
        `;

    categories.forEach((cat) => {
      html += `<div class="insights-section-label">${cat.label}</div>`;
      html += `<div class="insights-grid">`;
      cat.features.forEach((fId) => {
        const f = featureMap[fId];
        if (f) html += renderEliteLockedCard(f.name, f.desc);
      });
      html += `</div>`;
    });

    html += `
      <div style="margin-top: 24px; padding-top: 16px; border-top: 1px solid rgba(255, 255, 255, 0.08);">
        <div style="font-size: 11px; color: #64748b; margin-bottom: 12px; line-height: 1.5;">
          Unlock behavioral analysis, discipline tracking, and cross-session pattern recognition to identify and break costly trading habits.
        </div>
        ${
          // Preview users SHOULD still see the upgrade CTA — preview is
          // time-limited and they are conversion targets. Only paid Elite
          // suppresses this. the project conventions "CRITICAL: Store.isElite() includes
          // Elite Preview users" anti-pattern fix.
          !Store.isPaidElite() ? `
        <button id="insights-start-trial-btn" style="width: 100%; padding: 12px; background: linear-gradient(135deg, rgba(139, 92, 246, 0.25), rgba(99, 102, 241, 0.2)); border: 1.5px solid rgba(139, 92, 246, 0.4); color: #a78bfa; border-radius: 8px; font-size: 12px; font-weight: 700; cursor: pointer; text-transform: uppercase; letter-spacing: 0.5px; transition: all 0.2s ease; margin-bottom: 8px;">
          Unlock Elite
        </button>
        ` : ''}
        <button id="insights-get-elite-btn" style="width: 100%; padding: 12px; background: linear-gradient(135deg, rgba(250, 204, 21, 0.2), rgba(251, 191, 36, 0.15)); border: 1.5px solid rgba(250, 204, 21, 0.4); color: #facc15; border-radius: 8px; font-size: 12px; font-weight: 700; cursor: pointer; text-transform: uppercase; letter-spacing: 0.5px; transition: all 0.2s ease;">
          Get Elite on Whop
        </button>
      </div>
    `;

    return html;
  },

  renderEliteContent(state) {
    const session = Store.getActiveSession();
    const behavior = Store.getActiveBehavior();
    const mf = this._modeFilter;

    // Mode filter tabs
    let html = `
            <div class="insights-mode-filters">
                <button class="insights-mode-btn ${mf === 'paper' ? 'active' : ''}" data-mode-filter="paper">Paper</button>
                <button class="insights-mode-btn ${mf === 'real' ? 'active' : ''}" data-mode-filter="real">Real (Observed)</button>
                <button class="insights-mode-btn ${mf === 'all' ? 'active' : ''}" data-mode-filter="all">All</button>
            </div>
        `;

    // Per-card capability gates — respect server-side feature disables so
    // an individual capability can be killed without taking down the whole
    // modal. See FEATURE_TO_CAPABILITY in featureManager.js.
    const canTraderProfile = FeatureManager.hasFeatureCapability(state, "TRADER_PROFILE");
    const canDiscipline = FeatureManager.hasFeatureCapability(state, "DISCIPLINE_SCORING");
    const canTilt = FeatureManager.hasFeatureCapability(state, "TILT_DETECTION");
    const canAiDebrief = FeatureManager.hasFeatureCapability(state, "AI_DEBRIEF");
    const canAdvancedStats = FeatureManager.hasFeatureCapability(state, "ADVANCED_ANALYTICS");
    const canRiskMetrics = FeatureManager.hasFeatureCapability(state, "RISK_ADJUSTED_METRICS");
    const canSessionReplay = FeatureManager.hasFeatureCapability(state, "SESSION_REPLAY");

    // Trader DNA Audit (one-time after 10 trades)
    const isShadow = Store.isShadowMode();
    const auditFlagKey = isShadow ? 'shadowBehaviorAuditShown' : 'behaviorAuditShown';
    const audit = Analytics.generateBehaviorAudit(state);
    if (canTraderProfile && audit.ready) {
      const pnlColor = audit.stats.totalPnlSol >= 0 ? '#10b981' : '#ef4444';
      const tendencyColor = audit.tendency === 'Disciplined' ? '#10b981' : audit.tendency === 'Reactive' ? '#f59e0b' : '#ef4444';

      html += `
            <div class="insights-section-label">YOUR TRADER DNA</div>
            <div style="background: linear-gradient(135deg, rgba(139,92,246,0.08), rgba(20,184,166,0.06)); border: 1px solid rgba(139,92,246,0.2); border-radius: 10px; padding: 14px; margin-bottom: 16px;">
                <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-bottom: 10px;">
                    <div style="text-align: center;">
                        <div style="color: #94a3b8; font-size: 10px; text-transform: uppercase;">Style</div>
                        <div style="color: #f8fafc; font-size: 16px; font-weight: 700;">${audit.style}</div>
                    </div>
                    <div style="text-align: center;">
                        <div style="color: #94a3b8; font-size: 10px; text-transform: uppercase;">Risk Profile</div>
                        <div style="color: #f8fafc; font-size: 16px; font-weight: 700;">${audit.riskProfile}</div>
                    </div>
                    <div style="text-align: center;">
                        <div style="color: #94a3b8; font-size: 10px; text-transform: uppercase;">Tendency</div>
                        <div style="color: ${tendencyColor}; font-size: 16px; font-weight: 700;">${audit.tendency}</div>
                    </div>
                    <div style="text-align: center;">
                        <div style="color: #94a3b8; font-size: 10px; text-transform: uppercase;">Win Rate</div>
                        <div style="color: ${pnlColor}; font-size: 16px; font-weight: 700;">${audit.stats.winRate}%</div>
                    </div>
                </div>
                ${audit.topStrategy ? `
                <div style="color: #94a3b8; font-size: 11px; margin-bottom: 4px;">Best Strategy: <span style="color: #a78bfa; font-weight: 600;">${audit.topStrategy.name}</span> (${audit.topStrategy.winRate}% WR, ${audit.topStrategy.count} trades)</div>
                ` : ''}
                <div style="color: #cbd5e1; font-size: 12px; line-height: 1.5; margin-top: 6px; padding-top: 8px; border-top: 1px solid rgba(148,163,184,0.1);">${audit.insight}</div>
            </div>
        `;

      // Mark as shown (one-time)
      if (!state.settings[auditFlagKey]) {
        state.settings[auditFlagKey] = true;
        Store.save();
      }
    }

    // Session overview
    if (canDiscipline || canTraderProfile) {
      html += `
            <div class="insights-section-label">SESSION OVERVIEW</div>
            <div class="insights-grid">
                ${canDiscipline ? `
                <div class="insights-elite-card">
                    <div class="insights-elite-card-title">Discipline Score</div>
                    <div class="insights-elite-card-value">${session.disciplineScore || 100}</div>
                    <div class="insights-elite-card-desc">How well you followed your trading rules this session.</div>
                </div>` : ''}
                ${canTraderProfile ? `
                <div class="insights-elite-card">
                    <div class="insights-elite-card-title">Behavior Profile</div>
                    <div class="insights-elite-card-value">${behavior.profile || "Disciplined"}</div>
                    <div class="insights-elite-card-desc">Your current trading behavior classification.</div>
                </div>` : ''}
            </div>
        `;
    }

    // Behavioral patterns
    if (canTilt) {
      html += `
            <div class="insights-section-label">BEHAVIORAL PATTERNS</div>
            <div class="insights-grid">
                <div class="insights-elite-card">
                    <div class="insights-elite-card-title">Tilt Events</div>
                    <div class="insights-elite-card-value">${behavior.tiltFrequency || 0}</div>
                </div>
                <div class="insights-elite-card">
                    <div class="insights-elite-card-title">FOMO Trades</div>
                    <div class="insights-elite-card-value">${behavior.fomoTrades || 0}</div>
                </div>
                <div class="insights-elite-card">
                    <div class="insights-elite-card-title">Panic Sells</div>
                    <div class="insights-elite-card-value">${behavior.panicSells || 0}</div>
                </div>
            </div>

        `;
    }

    // Coaching Effectiveness
    const coachStats = CoachingFeedback.getOverallStats();
    if (canAiDebrief && coachStats.totalShown > 0) {
      const heededPct = coachStats.totalShown > 0
        ? ((coachStats.totalCorrect + (coachStats.totalShown - coachStats.totalCorrect - coachStats.totalFalse)) / coachStats.totalShown * 100).toFixed(0)
        : 0;

      html += `
            <div class="insights-section-label">COACHING EFFECTIVENESS</div>
            <div class="insights-grid">
                <div class="insights-elite-card">
                    <div class="insights-elite-card-title">Alerts Shown</div>
                    <div class="insights-elite-card-value">${coachStats.totalShown}</div>
                    <div class="insights-elite-card-desc">Total coaching interventions triggered.</div>
                </div>
                <div class="insights-elite-card">
                    <div class="insights-elite-card-title">Accuracy</div>
                    <div class="insights-elite-card-value">${coachStats.accuracy || 'N/A'}%</div>
                    <div class="insights-elite-card-desc">Warnings confirmed by trade outcome.</div>
                </div>
                <div class="insights-elite-card">
                    <div class="insights-elite-card-title">False Alarms</div>
                    <div class="insights-elite-card-value">${coachStats.totalFalse}</div>
                    <div class="insights-elite-card-desc">Warnings where the trade actually won.</div>
                </div>
            </div>
        `;
    }

    // Peer Benchmarking (requires Worker data — shows placeholder if no data)
    const benchData = Store.state?.benchmarkData;
    if (canAdvancedStats && benchData && benchData.totalTraders > 0) {
      html += `
            <div class="insights-section-label">PEER COMPARISON</div>
            <div class="insights-grid">
                <div class="insights-elite-card">
                    <div class="insights-elite-card-title">Discipline Rank</div>
                    <div class="insights-elite-card-value">Top ${benchData.percentileDiscipline || '?'}%</div>
                    <div class="insights-elite-card-desc">Among ${benchData.totalTraders} ZERO traders.</div>
                </div>
                <div class="insights-elite-card">
                    <div class="insights-elite-card-title">Win Rate Rank</div>
                    <div class="insights-elite-card-value">Top ${benchData.percentileWinRate || '?'}%</div>
                    <div class="insights-elite-card-desc">Based on recent sessions.</div>
                </div>
            </div>
        `;
    }

    if (canSessionReplay) {
      html += `
            <div class="insights-section-label">SESSION TIMELINE</div>
            <button class="insights-replay-btn" id="insights-replay-btn">
                <span style="font-size:14px;">▶</span>
                <span>Replay Session</span>
            </button>
        `;
    }

    // Time-of-day analysis
    if (canAdvancedStats) {
    const tod = Analytics.analyzeTimeOfDay(state, mf);
    html += `<div class="insights-section-label">TIME-OF-DAY PERFORMANCE</div>`;
    if (tod.hasEnoughData && tod.topHours.length > 0) {
      html += `<div class="insights-tod-grid">`;
      tod.topHours.forEach(h => {
        const hour12 = h.hour % 12 || 12;
        const ampm = h.hour < 12 ? 'AM' : 'PM';
        const nextHour = (h.hour + 1) % 12 || 12;
        const nextAmpm = (h.hour + 1) < 12 ? 'AM' : 'PM';
        const pnlColor = h.netPnl >= 0 ? '#10b981' : '#ef4444';
        const winRate = h.count > 0 ? ((h.wins / h.count) * 100).toFixed(0) : 0;
        html += `
                <div class="insights-tod-card">
                    <div class="insights-tod-hour">${hour12}${ampm}-${nextHour}${nextAmpm}</div>
                    <div class="insights-tod-stat" style="color:${pnlColor};font-weight:600;">${h.netPnl >= 0 ? '+' : ''}${h.netPnl.toFixed(4)} SOL</div>
                    <div class="insights-tod-stat">${winRate}% win rate (${h.count} trades)</div>
                </div>
            `;
      });
      html += `</div>`;
      html += `<div class="insights-disclaimer">Based on your recorded sessions. Not financial advice.</div>`;
    } else {
      html += `<div class="insights-note">Not enough data yet \u2014 at least 5 trades per hour needed.</div>`;
    }
    }

    // Market cap buckets
    if (canRiskMetrics) {
    const mc = Analytics.analyzeMarketCapBuckets(state, mf);
    html += `<div class="insights-section-label">MARKET CAP PERFORMANCE</div>`;
    if (mc.hasData) {
      html += `
            <table class="insights-mc-table">
                <thead><tr><th>Bucket</th><th>Trades</th><th>Net PnL</th><th>Win Rate</th></tr></thead>
                <tbody>
            `;
      mc.buckets.filter(b => b.count > 0).forEach(b => {
        const pnlCls = b.netPnl >= 0 ? 'win' : 'loss';
        html += `
                <tr>
                    <td>${b.label}</td>
                    <td>${b.count}</td>
                    <td class="${pnlCls}">${b.netPnl >= 0 ? '+' : ''}${b.netPnl.toFixed(4)}</td>
                    <td>${b.winRate.toFixed(0)}%</td>
                </tr>
            `;
      });
      html += `</tbody></table>`;
      html += `<div class="insights-disclaimer">Based on your recorded sessions. Not financial advice.</div>`;
    } else {
      html += `<div class="insights-note">Market cap insights will appear once market cap data is available.</div>`;
    }
    }

    // Behavioral-Market Correlations
    if (canAdvancedStats) try {
      const correlations = CorrelationEngine.analyze(state);
      if (correlations.length > 0) {
        html += `<div class="insights-section-label">MARKET-BEHAVIOR CORRELATION</div>`;
        html += `<div class="insights-grid">`;
        correlations.forEach(c => {
          const color = c.positive ? '#10b981' : '#ef4444';
          html += `
              <div class="insights-elite-card">
                  <div class="insights-elite-card-title">${c.title}</div>
                  <div class="insights-elite-card-value" style="color:${color};font-size:13px;">${c.stat}</div>
                  <div class="insights-elite-card-desc">${c.detail}</div>
              </div>
          `;
        });
        html += `</div>`;
      }
    } catch (_) { /* CorrelationEngine not available or insufficient data */ }

    return html;
  },
};
