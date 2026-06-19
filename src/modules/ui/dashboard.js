import { Store } from "../store.js";
import { OverlayManager } from "./overlay.js";
import { Analytics } from "../core/analytics.js";
import { FeatureManager } from "../featureManager.js";
import { DASHBOARD_CSS } from "./dashboard-styles.js";
import { Market } from "../core/market.js";
import { renderEliteLockedCard } from "./elite-helpers.js";
import { SessionReplay } from "./session-replay.js";
import { Paywall } from "./paywall.js";
import { Trial } from "../trial.js";
import { escapeHtml } from "../../utils/sanitize.js";
import { License } from "../license.js";
import { computeSessionStats as computeSessionStatsCore } from "../core/session-stats.js";

export const Dashboard = {
  isOpen: false,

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
    // Mark final Dashboard view as seen after Elite Preview completion
    const ep = Store.state?.settings?.elitePreview;
    if (ep?.completedAt && ep.dashboardViewed === false) {
      ep.dashboardViewed = true;
      Store.save();
    }
    const overlay = OverlayManager.getShadowRoot().querySelector(".paper-dashboard-overlay");
    if (overlay) overlay.remove();
  },

  computeSessionStats(state) {
    return computeSessionStatsCore(state);
  },

  render() {
    const root = OverlayManager.getShadowRoot();
    let overlay = root.querySelector(".paper-dashboard-overlay");

    if (!overlay) {
      overlay = document.createElement("div");
      overlay.className = "paper-dashboard-overlay";
      overlay.setAttribute("data-testid", "dashboard-overlay");

      if (!root.getElementById("paper-dashboard-styles")) {
        const style = document.createElement("style");
        style.id = "paper-dashboard-styles";
        style.textContent = DASHBOARD_CSS;
        (root.getElementById("paper-shadow-container") || root).appendChild(style);
      }

      (root.getElementById("paper-shadow-container") || root).appendChild(overlay);
    }

    const state = Store.state;
    const session = Store.getActiveSession();
    const behavior = Store.getActiveBehavior();
    const stats = this.computeSessionStats(state);
    const hasEquityData = (session.equityHistory || []).length >= 2;

    // Formatting helpers
    const pnlSign = stats.sessionPnl >= 0 ? "+" : "";
    const pnlClass = stats.sessionPnl >= 0 ? "win" : "loss";
    const pnlPctStr = `${stats.sessionPnlPct >= 0 ? "+" : ""}${stats.sessionPnlPct.toFixed(1)}%`;

    const fmtPnl = (v) => {
      if (!Number.isFinite(v) || v === 0) return "\u2014";
      return `${v >= 0 ? "+" : ""}${v.toFixed(4)} SOL`;
    };

    const fmtPf = (v) => {
      if (v === 0) return "\u2014";
      if (v === Infinity) return "\u221E";
      return v.toFixed(2);
    };

    const isEmpty = stats.totalTrades === 0;
    const isElite = FeatureManager.isElite(state);
    const ep = state.settings?.elitePreview || {};
    const isPreviewFinalView = ep.completedAt && ep.dashboardViewed === false;
    const isPreviewLocked = ep.completedAt && ep.dashboardViewed === true;
    const showAdvancedInsights = FeatureManager.isEliteModeActive(state) || isPreviewFinalView;

    // Subtext based on trading mode
    const subtext =
      state.settings.tradingMode === "shadow" ? "Real trades analyzed" : "Paper session results";

    overlay.innerHTML = `
            <div class="paper-dashboard-modal" data-testid="dashboard-modal">
                <div class="dash-header" data-testid="dashboard-header">
                    <div>
                        <div class="dash-title" data-testid="dashboard-title">Session Summary</div>
                        <div class="dash-subtitle" data-testid="dashboard-subtitle">${escapeHtml(subtext)}</div>
                    </div>
                    <button class="dash-close" id="dashboard-close-btn" data-testid="dashboard-btn-close">\u2715</button>
                </div>
                ${isPreviewFinalView ? `
                <div style="
                  background: linear-gradient(135deg, rgba(139,92,246,0.15), rgba(99,102,241,0.1));
                  border: 1px solid rgba(139,92,246,0.3);
                  border-radius: 10px; margin: 0 20px 12px; padding: 12px 16px;
                  display: flex; align-items: center; justify-content: space-between; gap: 12px;
                  flex-shrink: 0;
                ">
                  <div style="font-size: 12px; color: #c4b5fd; line-height: 1.4;">
                    Your Elite Preview has ended. These insights lock when you close this view.
                  </div>
                  <button data-act="elite-upgrade" style="
                    background: linear-gradient(135deg, #8b5cf6, #6366f1);
                    border: none; border-radius: 6px; color: white;
                    font-size: 11px; font-weight: 600; padding: 6px 12px;
                    cursor: pointer; white-space: nowrap;
                  ">Upgrade</button>
                </div>
                ` : ''}
                ${isPreviewLocked && ep.finalTradeCount ? `
                <div style="
                  background: rgba(139,92,246,0.06);
                  border: 1px solid rgba(139,92,246,0.15);
                  border-radius: 10px; margin: 0 20px 12px; padding: 14px 16px 16px;
                  position: relative; flex-shrink: 0;
                ">
                  <div style="font-size: 10px; color: #8b5cf6; text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 10px; font-weight: 600;">
                    From your ${ep.finalTradeCount}-trade preview
                  </div>
                  <div style="display: flex; gap: 16px; justify-content: center;">
                    <div style="text-align: center;">
                      <div style="color: #64748b; font-size: 10px; text-transform: uppercase;">Trades</div>
                      <div style="color: #94a3b8; font-size: 16px; font-weight: 700;">${ep.finalTradeCount}</div>
                    </div>
                    <div style="text-align: center;">
                      <div style="color: #64748b; font-size: 10px; text-transform: uppercase;">P&amp;L</div>
                      <div style="color: ${(ep.finalPnl || 0) >= 0 ? '#10b981' : '#ef4444'}; font-size: 16px; font-weight: 700;">
                        ${(ep.finalPnl || 0) >= 0 ? '+' : ''}${(ep.finalPnl || 0).toFixed(4)} SOL
                      </div>
                    </div>
                    ${ep.finalDisciplineScore !== null ? `
                    <div style="text-align: center;">
                      <div style="color: #64748b; font-size: 10px; text-transform: uppercase;">Discipline</div>
                      <div style="color: #8b5cf6; font-size: 16px; font-weight: 700;">${Math.round(ep.finalDisciplineScore)}</div>
                    </div>` : ''}
                  </div>
                  <div style="text-align: center; margin-top: 10px;">
                    <button data-act="elite-upgrade" style="
                      background: transparent; border: 1px solid rgba(139,92,246,0.3);
                      border-radius: 6px; color: #a78bfa;
                      font-size: 11px; font-weight: 600; padding: 5px 14px;
                      cursor: pointer;
                    ">Unlock Full Dashboard</button>
                  </div>
                </div>
                ` : ''}
                <div class="dash-scroll" data-testid="dashboard-scroll">
                    <div class="dash-hero ${isEmpty ? "" : pnlClass + "-bg"}">
                        <div class="dash-hero-label" data-testid="dashboard-hero-label">SESSION RESULT</div>
                        ${
                          isEmpty
                            ? `<div class="dash-hero-value" style="color:#64748b;">No trades in this session</div>
                               <div class="dash-hero-meta">Duration ${stats.durationStr}</div>`
                            : `<div class="dash-hero-value ${pnlClass}">${pnlSign}${stats.sessionPnl.toFixed(4)} SOL</div>
                               <div class="dash-hero-pct ${pnlClass}">${pnlPctStr}</div>
                               <div class="dash-hero-meta">Duration ${stats.durationStr} \u00B7 ${stats.endTimeStr}</div>`
                        }
                    </div>

                    ${
                      !isEmpty
                        ? `
                    <div class="dash-metrics-row">
                        <div>
                            <div class="dash-group-label">TRADE QUALITY</div>
                            <div class="dash-metric-pair">
                                <div class="dash-metric-card">
                                    <div class="dash-metric-k">Win Rate</div>
                                    <div class="dash-metric-v ${stats.hasExits && stats.winRate >= 50 ? "win" : stats.hasExits && stats.winRate < 50 ? "loss" : ""}">${stats.hasExits ? stats.winRate.toFixed(1) + "%" : "\u2014"}</div>
                                </div>
                                <div class="dash-metric-card">
                                    <div class="dash-metric-k">Profit Factor</div>
                                    <div class="dash-metric-v" style="color:#818cf8;">${stats.hasExits ? fmtPf(stats.profitFactor) : "\u2014"}</div>
                                </div>
                            </div>
                        </div>
                        <div>
                            <div class="dash-group-label">RISK EXPOSURE</div>
                            <div class="dash-metric-pair">
                                <div class="dash-metric-card">
                                    <div class="dash-metric-k">Max Drawdown</div>
                                    <div class="dash-metric-v loss">${stats.maxDrawdown > 0 ? "-" + stats.maxDrawdown.toFixed(4) + " SOL" : "\u2014"}</div>
                                </div>
                                <div class="dash-metric-card">
                                    <div class="dash-metric-k">Worst Trade</div>
                                    <div class="dash-metric-v loss">${stats.worstTradePnl < 0 ? stats.worstTradePnl.toFixed(4) + " SOL" : "\u2014"}</div>
                                </div>
                            </div>
                        </div>
                    </div>
                    `
                        : ""
                    }

                    ${
                      hasEquityData
                        ? `
                    <div class="dash-card dash-equity-section">
                        <div class="dash-section-label">EQUITY CURVE</div>
                        <canvas id="equity-canvas"></canvas>
                    </div>
                    `
                        : ""
                    }

                    <div class="dash-bottom-row">
                        <div class="dash-card dash-facts">
                            <div class="dash-section-label">SESSION FACTS</div>
                            <div class="dash-facts-grid">
                                <div class="dash-fact"><span class="dash-fact-k">Trades taken</span><span class="dash-fact-v">${stats.totalTrades}</span></div>
                                ${
                                  stats.hasExits
                                    ? `
                                <div class="dash-fact"><span class="dash-fact-k">Wins / Losses</span><span class="dash-fact-v">${stats.wins} / ${stats.losses}</span></div>
                                ${stats.maxWinStreak > 0 ? `<div class="dash-fact"><span class="dash-fact-k">Best win streak</span><span class="dash-fact-v win">${stats.maxWinStreak}</span></div>` : ""}
                                ${stats.maxLossStreak > 0 ? `<div class="dash-fact"><span class="dash-fact-k">Worst loss streak</span><span class="dash-fact-v loss">${stats.maxLossStreak}</span></div>` : ""}
                                <div class="dash-fact"><span class="dash-fact-k">Avg trade P&L</span><span class="dash-fact-v ${stats.avgPnl >= 0 ? "win" : "loss"}">${fmtPnl(stats.avgPnl)}</span></div>
                                `
                                    : ""
                                }
                            </div>
                        </div>
                        <div class="dash-card dash-notes">
                            <div class="dash-section-label">SESSION NOTES</div>
                            <textarea class="dash-notes-input" id="dash-session-notes" maxlength="280" placeholder="Add a note about this session...">${session.notes || ""}</textarea>
                            <div class="dash-notes-footer">
                                <span class="dash-notes-count" id="dash-notes-count">${(session.notes || "").length}/280</span>
                                <button class="dash-notes-save" id="dash-notes-save">Save note</button>
                            </div>
                        </div>
                    </div>

                    <div class="dash-share-section">
                        <button class="dash-share-btn" id="dashboard-share-btn">
                            <span style="font-size:16px;">\uD835\uDD4F</span>
                            <span>Share session summary</span>
                        </button>
                        <div class="dash-share-sub">Includes paper session stats only</div>
                    </div>

                    <div class="dash-session-actions" data-testid="dashboard-session-actions">
                        <button class="dash-action-btn elite" id="dashboard-insights-btn" data-testid="dashboard-btn-insights">
                            <span>\u2728</span><span>Insights</span>
                        </button>
                        <button class="dash-action-btn" id="dashboard-export-btn" data-testid="dashboard-btn-export">
                            <span>\u2913</span><span>Export Report Card</span>
                        </button>
                        <button class="dash-action-btn danger" id="dashboard-reset-btn" data-testid="dashboard-btn-reset">
                            <span>\u21BB</span><span>Reset Session</span>
                        </button>
                    </div>

                    ${stats.totalTrades > 0 && FeatureManager.isEliteModeActive(Store.state) ? `
                    <div style="padding:0 20px 12px;">
                        <button class="dash-share-btn" id="dashboard-replay-btn" style="background:rgba(139,92,246,0.1);border-color:rgba(139,92,246,0.25);color:#c4b5fd;">
                            <span style="font-size:14px;">&#9654;</span>
                            <span>Replay session</span>
                        </button>
                    </div>
                    ` : ''}

                    <div class="dash-card" style="margin:0 20px 12px;">
                        <div class="dash-section-label">SESSION HISTORY</div>
                        <div id="dash-session-history-list">
                            ${this.renderSessionHistory()}
                        </div>
                    </div>

                    ${showAdvancedInsights ? `
                    <div class="dash-elite-section">
                        <div class="dash-elite-toggle" id="dash-elite-toggle">
                            <div class="dash-elite-toggle-left">
                                <span class="dash-section-label" style="margin-bottom:0;">ADVANCED INSIGHTS</span>
                                <span class="dash-elite-badge">Elite</span>
                            </div>
                            <span class="dash-elite-chevron" id="dash-elite-chevron">\u25B8</span>
                        </div>
                        <div class="dash-elite-content" id="dash-elite-content" style="display:none;">
                            ${
                              isElite
                                ? `
                            <div class="dash-elite-grid">
                                <div class="dash-metric-card" style="cursor:pointer;" id="dash-discipline-card">
                                    <div class="dash-metric-k">Discipline Score</div>
                                    <div class="dash-metric-v" style="color:${(session.disciplineScore || 100) >= 80 ? '#10b981' : (session.disciplineScore || 100) >= 50 ? '#eab308' : '#ef4444'};">${session.disciplineScore || 100}<span style="color:#64748b;font-size:10px;font-weight:400;">/100</span></div>
                                    <div id="dash-discipline-details" style="display:none; margin-top:8px; border-top:1px solid rgba(255,255,255,0.06); padding-top:8px;">
                                        ${(() => {
                                            const penalties = session.disciplinePenalties || [];
                                            if (penalties.length === 0) return '<div style="color:#64748b;font-size:10px;">No penalties. Perfect discipline!</div>';
                                            const rules = [
                                                { label: "FOMO (rapid entry)", pts: 10 },
                                                { label: "No strategy tagged", pts: 5 },
                                                { label: "Oversized position", pts: 20 },
                                                { label: "No stop loss", pts: 5 },
                                                { label: "Stop loss violated", pts: 15 },
                                            ];
                                            let html = penalties.map(p => {
                                                const reasonStr = p.reasons.map(r => {
                                                    if (r.startsWith("FOMO")) return "FOMO";
                                                    if (r.startsWith("Oversizing")) return "Oversized";
                                                    if (r === "No Strategy") return "No strategy";
                                                    if (r === "No Stop Loss Defined") return "No stop loss";
                                                    if (r.startsWith("Stop Violated")) return "Stop violated";
                                                    if (r.startsWith("Early Exit")) return "Early exit";
                                                    return r;
                                                }).join(", ");
                                                return '<div style="display:flex;justify-content:space-between;font-size:10px;padding:2px 0;"><span style="color:#94a3b8;">' + reasonStr + '</span><span style="color:#ef4444;font-weight:600;">-' + p.penalty + '</span></div>';
                                            }).join("");
                                            html += '<div style="margin-top:6px;padding-top:4px;border-top:1px solid rgba(255,255,255,0.04);font-size:9px;color:#64748b;">Scoring: FOMO -10 | No strategy -5 | Oversize -20 | No stop -5 | Stop violated -15</div>';
                                            return html;
                                        })()}
                                    </div>
                                </div>
                                <div class="dash-metric-card">
                                    <div class="dash-metric-k">Consistency</div>
                                    <div class="dash-metric-v" style="color:#8b5cf6;">${(() => { const c = Analytics.calculateConsistencyScore(state); return c.score !== null ? c.score : '\u2014'; })()}</div>
                                </div>
                                <div class="dash-metric-card">
                                    <div class="dash-metric-k">Max Drawdown</div>
                                    <div class="dash-metric-v loss">${stats.maxDrawdown > 0 ? '-' + stats.maxDrawdown.toFixed(4) + ' SOL' : '\u2014'}</div>
                                </div>
                                <div class="dash-metric-card">
                                    <div class="dash-metric-k">Behavior Profile</div>
                                    <div class="dash-metric-v" style="color:#8b5cf6;">${behavior?.profile || "Disciplined"}</div>
                                </div>
                                <div class="dash-metric-card">
                                    <div class="dash-metric-k">Trade Pacing</div>
                                    <div class="dash-metric-v" style="color:#8b5cf6;">${(() => { const dur = (Date.now() - (session.startTime || Date.now())) / 3600000; return dur > 0 && stats.totalTrades > 0 ? (stats.totalTrades / dur).toFixed(1) + '/hr' : '\u2014'; })()}</div>
                                </div>
                                <div class="dash-metric-card">
                                    <div class="dash-metric-k">Plan Adherence</div>
                                    <div class="dash-metric-v" style="color:#8b5cf6;">${(() => { const pa = Analytics.analyzePlanAdherence(state); return pa.totalStops > 0 ? pa.stopsRespected + '/' + pa.totalStops + ' stops' : '\u2014'; })()}</div>
                                </div>
                            </div>
                            `
                                : `
                            <div class="dash-elite-grid">
                                ${renderEliteLockedCard("Discipline Scoring", "Track how well you stick to your trading rules with an objective score.")}
                                ${renderEliteLockedCard("Risk Metrics", "Advanced risk-adjusted performance metrics for serious traders.")}
                                ${renderEliteLockedCard("Behavioral Patterns", "Understand how your emotional state affects your trading outcomes.")}
                            </div>
                            ${!FeatureManager.isElite(Store.state) ? `
                            <div style="text-align:center; padding:12px 0 4px;">
                                <button data-act="start-trial" style="padding:10px 24px; background:linear-gradient(135deg,#8b5cf6,#6366f1); border:none; border-radius:10px; color:#fff; font-size:13px; font-weight:700; cursor:pointer; letter-spacing:0.3px;">Unlock Elite</button>
                            </div>
                            ` : `
                            <div style="text-align:center; padding:12px 0 4px;">
                                <button data-act="elite-upgrade" style="padding:10px 24px; background:linear-gradient(135deg,#f59e0b,#d97706); border:none; border-radius:10px; color:#fff; font-size:13px; font-weight:700; cursor:pointer; letter-spacing:0.3px;">Get Elite on Whop</button>
                            </div>
                            `}
                            `
                            }
                        </div>
                    </div>
                    ` : ''}
                </div>
            </div>
        `;

    // Event bindings
    const self = this;

    const closeBtn = overlay.querySelector("#dashboard-close-btn");
    if (closeBtn) {
      closeBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        self.close();
      });
    }

    overlay.onclick = (e) => {
      if (e.target === overlay) self.close();
    };

    // Discipline card expand/collapse
    const discCard = overlay.querySelector("#dash-discipline-card");
    if (discCard) {
      discCard.onclick = (e) => {
        e.stopPropagation();
        const details = overlay.querySelector("#dash-discipline-details");
        if (details) details.style.display = details.style.display === "none" ? "block" : "none";
      };
    }

    // Share button — Phase 39 VIRAL-06: route through ShareCardModal (canonical path)
    const shareBtn = overlay.querySelector("#dashboard-share-btn");
    if (shareBtn) {
      shareBtn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        import('./share-card-modal.js').then(({ ShareCardModal }) => {
          ShareCardModal.open({
            trigger: 'end_of_session',
            session: Store.getActiveSession(),
            tradesMap: Store.getActiveTrades(),
            isShadow: Store.isShadowMode(),
            // eslint-disable-next-line no-restricted-syntax -- preview-ok: analytics tag for share-card
            isElite: Store.isElite ? Store.isElite() : false,
            solUsdPrice: Store.state?.solUsdPrice || 0,
          });
        }).catch(err => console.warn('[Dashboard] ShareCardModal load failed:', err));
      };
    }

    // Insights button (relocated from PnL HUD header)
    const insightsBtn = overlay.querySelector("#dashboard-insights-btn");
    if (insightsBtn) {
      insightsBtn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        self.close();
        import('./insights.js').then(({ Insights }) => {
          Insights.toggle();
        }).catch(err => console.warn('[Dashboard] Insights load failed:', err));
      };
    }

    // Export Report Card button (relocated from PnL HUD header)
    const exportBtn = overlay.querySelector("#dashboard-export-btn");
    if (exportBtn) {
      exportBtn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        import('./report-card-modal.js').then(({ ReportCardModal }) => {
          const session = Store.getActiveSession();
          const tradesMap = Store.getActiveTrades();
          const isShadow = Store.isShadowMode();
          ReportCardModal.open({ session, tradesMap, isShadow });
        }).catch(err => console.warn('[Dashboard] ReportCardModal load failed:', err));
      };
    }

    // Reset Session button (relocated from PnL HUD header)
    const resetBtn = overlay.querySelector("#dashboard-reset-btn");
    if (resetBtn) {
      resetBtn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        self.close();
        import('./pnl-hud.js').then(({ PnlHud }) => {
          PnlHud.showResetModal();
        }).catch(err => console.warn('[Dashboard] PnlHud load failed:', err));
      };
    }

    // Replay button (current session)
    const replayBtn = overlay.querySelector('#dashboard-replay-btn');
    if (replayBtn) {
      replayBtn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        self.close();
        SessionReplay.open();
      };
    }

    // Session history replay buttons
    overlay.querySelectorAll('[data-act="replay-history"]').forEach(btn => {
      btn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const sessionId = btn.getAttribute('data-session-id');
        self.close();
        if (sessionId) SessionReplay.open(sessionId);
      };
    });

    // Session history export buttons (Elite-gated, past sessions)
    overlay.querySelectorAll('[data-act="export-history"]').forEach(btn => {
      btn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const sessionId = btn.getAttribute('data-session-id');
        const history = Store.getActiveSessionHistory() || [];
        const archived = history.find(h => h.id === sessionId);
        if (!archived) {
          console.warn('[Dashboard] Export: session not found', sessionId);
          return;
        }
        // archived.trades is an array of trade IDs — look each up in the active trades map.
        // Do NOT filter by trade.sessionId — paper trades have no sessionId field, so
        // that filter always returns empty for paper sessions.
        const archivedTradesArr = Array.isArray(archived.trades) ? archived.trades : [];
        const allTrades = Store.getActiveTrades() || {};
        const tradesMap = {};
        for (const id of archivedTradesArr) {
          const t = allTrades[id];
          if (t) tradesMap[id] = t;
        }
        // Mode for an archived session: read archived.mode if present, else default to current mode
        const isShadow = archived.mode === 'shadow' || (archived.mode == null && Store.isShadowMode());
        import('./report-card-modal.js').then(({ ReportCardModal }) => {
          ReportCardModal.open({ session: archived, tradesMap, isShadow });
        }).catch(err => console.warn('[Dashboard] ReportCardModal load failed:', err));
      };
    });

    // Elite locked cards → open paywall
    overlay.querySelectorAll('[data-act="elite-upgrade"]').forEach(card => {
      card.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        Paywall.showUpgradeModal('dashboard_stats');
      };
    });

    // "Start 7-Day Free Trial" button → open paywall with promo focus
    overlay.querySelectorAll('[data-act="start-trial"]').forEach(btn => {
      btn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        Paywall.showUpgradeModal('dashboard_start_trial');
      };
    });

    // Session notes
    const notesInput = overlay.querySelector("#dash-session-notes");
    const notesCount = overlay.querySelector("#dash-notes-count");
    const notesSave = overlay.querySelector("#dash-notes-save");

    if (notesInput) {
      // Prevent key events from bubbling to the host page (e.g. platform hotkeys)
      notesInput.addEventListener("keydown", (e) => {
        e.stopPropagation();
      });

      notesInput.addEventListener("input", () => {
        if (notesCount) notesCount.textContent = `${notesInput.value.length}/280`;
      });

      notesInput.addEventListener("blur", async () => {
        session.notes = notesInput.value.slice(0, 280);
        await Store.save();
      });
    }

    if (notesSave) {
      notesSave.addEventListener("click", async (e) => {
        e.preventDefault();
        e.stopPropagation();
        session.notes = notesInput.value.slice(0, 280);
        await Store.save();
        notesSave.textContent = "Saved";
        notesSave.style.color = "#10b981";
        setTimeout(() => {
          notesSave.textContent = "Save note";
          notesSave.style.color = "";
        }, 1500);
      });
    }

    // Elite insights toggle
    const eliteToggle = overlay.querySelector("#dash-elite-toggle");
    const eliteContent = overlay.querySelector("#dash-elite-content");
    const eliteChevron = overlay.querySelector("#dash-elite-chevron");
    if (eliteToggle && eliteContent) {
      eliteToggle.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const open = eliteContent.style.display !== "none";
        eliteContent.style.display = open ? "none" : "block";
        if (eliteChevron) eliteChevron.textContent = open ? "\u25B8" : "\u25BE";
      });
    }

    // Prevent key events from bubbling to the host page (e.g. platform hotkeys)
    overlay.addEventListener('keydown', (e) => {
      if (e.target.matches('input, select, textarea')) {
        e.stopPropagation();
      }
    });

    // Draw equity curve if data exists
    if (hasEquityData) {
      setTimeout(() => this.drawEquityCurve(overlay, state), 100);
    }
  },

  drawEquityCurve(root, state) {
    const canvas = root.querySelector("#equity-canvas");
    if (!canvas) return;

    const ctx = canvas.getContext("2d");
    const session = Store.getActiveSession();
    const history = session.equityHistory || [];
    if (history.length < 2) return;

    // Resize for DPI
    const dpr = window.devicePixelRatio || 1;
    canvas.width = canvas.clientWidth * dpr;
    canvas.height = canvas.clientHeight * dpr;
    ctx.scale(dpr, dpr);

    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    const padding = 16;

    const points = history.map((e) => e.equity);
    const min = Math.min(...points) * 0.99;
    const max = Math.max(...points) * 1.01;
    const range = max - min;

    ctx.clearRect(0, 0, w, h);

    // Line
    ctx.beginPath();
    ctx.strokeStyle = "#14b8a6";
    ctx.lineWidth = 1.5;
    ctx.lineJoin = "round";

    history.forEach((entry, i) => {
      const x = padding + (i / (history.length - 1)) * (w - padding * 2);
      const y = h - padding - ((entry.equity - min) / range) * (h - padding * 2);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();

    // Fill gradient
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, "rgba(20, 184, 166, 0.15)");
    grad.addColorStop(1, "rgba(20, 184, 166, 0)");
    ctx.lineTo(w - padding, h - padding);
    ctx.lineTo(padding, h - padding);
    ctx.fillStyle = grad;
    ctx.fill();
  },

  renderSessionHistory() {
    const history = Store.getActiveSessionHistory() || [];
    const recent = history.slice(-10).reverse();

    if (recent.length === 0) {
        return '<div class="dash-history-empty">No past sessions</div>';
    }

    const isEliteModeActive = FeatureManager.isEliteModeActive(Store.state);
    return recent.map(s => {
        const date = new Date(s.startTime || s.ts || 0);
        const dateStr = date.toLocaleDateString([], { month: 'short', day: 'numeric' });
        const timeStr = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        const pnl = s.realized || 0;
        const tradeCount = (s.trades || []).length;
        const pnlColor = pnl >= 0 ? '#10b981' : '#ef4444';
        const pnlStr = (pnl >= 0 ? '+' : '') + pnl.toFixed(4);
        const showReplay = isEliteModeActive;
        const showExport = isEliteModeActive && tradeCount > 0;
        return `
            <div class="dash-history-row">
                <div>
                    <div class="dash-history-date">${dateStr} ${timeStr}</div>
                    <div class="dash-history-trades">${tradeCount} trades</div>
                </div>
                <div class="dash-history-pnl" style="color:${pnlColor};">${pnlStr} SOL</div>
                ${showReplay ? `<button class="dash-history-replay" data-act="replay-history" data-session-id="${s.id}">Replay</button>` : ''}
                ${showExport ? `<button class="dash-history-export" data-act="export-history" data-session-id="${s.id}" data-testid="dash-history-export-${s.id}">Export</button>` : ''}
            </div>
        `;
    }).join('');
  },
};
