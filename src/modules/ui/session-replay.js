import { Store } from "../store.js";
import { OverlayManager } from "./overlay.js";
import { Analytics, EVENT_CATEGORIES } from "../core/analytics.js";
import { FeatureManager } from "../featureManager.js";
import { Paywall } from "./paywall.js";
import { ICONS } from "./icons.js";

export const SESSION_REPLAY_CSS = `
.replay-overlay {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    bottom: 0;
    background: rgba(0, 0, 0, 0.9);
    z-index: 2147483647;
    display: flex;
    align-items: center;
    justify-content: center;
    font-family: 'Inter', -apple-system, BlinkMacSystemFont, sans-serif;
    pointer-events: auto;
}

.replay-modal {
    background: linear-gradient(145deg, #0d1117, #161b22);
    border: 1px solid rgba(139, 92, 246, 0.3);
    border-radius: 16px;
    width: 800px;
    max-width: 95vw;
    max-height: 85vh;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    box-shadow: 0 25px 60px rgba(0, 0, 0, 0.5);
}

.replay-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 16px 20px;
    border-bottom: 1px solid rgba(139, 92, 246, 0.2);
    background: rgba(139, 92, 246, 0.05);
}

.replay-title {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 14px;
    font-weight: 800;
    color: #a78bfa;
    text-transform: uppercase;
    letter-spacing: 0.5px;
}

.replay-title svg {
    width: 20px;
    height: 20px;
}

.replay-close {
    background: transparent;
    border: 1px solid rgba(255, 255, 255, 0.1);
    color: #94a3b8;
    width: 32px;
    height: 32px;
    border-radius: 8px;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    transition: all 0.2s;
}

.replay-close:hover {
    background: rgba(239, 68, 68, 0.1);
    border-color: rgba(239, 68, 68, 0.3);
    color: #ef4444;
}

.replay-stats {
    display: flex;
    gap: 20px;
    padding: 12px 20px;
    background: rgba(0, 0, 0, 0.3);
    border-bottom: 1px solid rgba(255, 255, 255, 0.05);
}

.replay-stat {
    text-align: center;
}

.replay-stat .k {
    font-size: 10px;
    color: #64748b;
    text-transform: uppercase;
    letter-spacing: 0.5px;
    margin-bottom: 4px;
}

.replay-stat .v {
    font-size: 16px;
    font-weight: 700;
    color: #f8fafc;
}

.replay-filters {
    display: flex;
    gap: 8px;
    padding: 12px 20px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.05);
    flex-wrap: wrap;
}

.filter-btn {
    padding: 6px 12px;
    border-radius: 20px;
    font-size: 11px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.2s;
    border: 1px solid rgba(255, 255, 255, 0.1);
    background: transparent;
    color: #64748b;
}

.filter-btn:hover {
    background: rgba(255, 255, 255, 0.05);
}

.filter-btn.active {
    background: rgba(139, 92, 246, 0.2);
    border-color: rgba(139, 92, 246, 0.5);
    color: #a78bfa;
}

.filter-btn.trade { --accent: #14b8a6; }
.filter-btn.alert { --accent: #ef4444; }
.filter-btn.discipline { --accent: #f59e0b; }
.filter-btn.milestone { --accent: #10b981; }

.filter-btn.active.trade { background: rgba(20, 184, 166, 0.2); border-color: rgba(20, 184, 166, 0.5); color: #14b8a6; }
.filter-btn.active.alert { background: rgba(239, 68, 68, 0.2); border-color: rgba(239, 68, 68, 0.5); color: #ef4444; }
.filter-btn.active.discipline { background: rgba(245, 158, 11, 0.2); border-color: rgba(245, 158, 11, 0.5); color: #f59e0b; }
.filter-btn.active.milestone { background: rgba(16, 185, 129, 0.2); border-color: rgba(16, 185, 129, 0.5); color: #10b981; }

.replay-timeline {
    flex: 1;
    overflow-y: auto;
    padding: 16px 20px;
}

.timeline-empty {
    text-align: center;
    padding: 40px 20px;
    color: #64748b;
}

.timeline-empty svg {
    width: 48px;
    height: 48px;
    margin-bottom: 12px;
    opacity: 0.5;
}

.timeline-event {
    display: flex;
    gap: 12px;
    padding: 12px 0;
    border-bottom: 1px solid rgba(255, 255, 255, 0.03);
    transition: background 0.2s;
}

.timeline-event:hover {
    background: rgba(255, 255, 255, 0.02);
    margin: 0 -20px;
    padding: 12px 20px;
}

.timeline-event:last-child {
    border-bottom: none;
}

.event-time {
    flex-shrink: 0;
    width: 60px;
    font-size: 11px;
    color: #64748b;
    font-weight: 500;
}

.event-icon {
    flex-shrink: 0;
    width: 32px;
    height: 32px;
    border-radius: 8px;
    display: flex;
    align-items: center;
    justify-content: center;
}

.event-icon.trade { background: rgba(20, 184, 166, 0.15); color: #14b8a6; }
.event-icon.alert { background: rgba(239, 68, 68, 0.15); color: #ef4444; }
.event-icon.discipline { background: rgba(245, 158, 11, 0.15); color: #f59e0b; }
.event-icon.milestone { background: rgba(16, 185, 129, 0.15); color: #10b981; }
.event-icon.system { background: rgba(99, 102, 241, 0.15); color: #6366f1; }

.event-content {
    flex: 1;
    min-width: 0;
}

.event-type {
    font-size: 10px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.5px;
    margin-bottom: 4px;
}

.event-type.trade { color: #14b8a6; }
.event-type.alert { color: #ef4444; }
.event-type.discipline { color: #f59e0b; }
.event-type.milestone { color: #10b981; }
.event-type.system { color: #6366f1; }

.event-message {
    font-size: 13px;
    color: #e2e8f0;
    line-height: 1.4;
}

.event-data {
    display: flex;
    gap: 12px;
    margin-top: 8px;
    flex-wrap: wrap;
}

.event-tag {
    font-size: 10px;
    padding: 3px 8px;
    border-radius: 4px;
    background: rgba(255, 255, 255, 0.05);
    color: #94a3b8;
}

.event-tag.win { background: rgba(16, 185, 129, 0.15); color: #10b981; }
.event-tag.loss { background: rgba(239, 68, 68, 0.15); color: #ef4444; }

.replay-footer {
    padding: 12px 20px;
    border-top: 1px solid rgba(255, 255, 255, 0.05);
    display: flex;
    justify-content: space-between;
    align-items: center;
    background: rgba(0, 0, 0, 0.2);
}

.replay-count {
    font-size: 11px;
    color: #64748b;
}

.replay-elite-badge {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 10px;
    color: #a78bfa;
    font-weight: 700;
    text-transform: uppercase;
}

.locked-replay {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 60px 40px;
    text-align: center;
}

.locked-replay svg {
    width: 64px;
    height: 64px;
    color: #a78bfa;
    margin-bottom: 20px;
}

.locked-replay h3 {
    color: #f8fafc;
    font-size: 18px;
    margin: 0 0 8px;
}

.locked-replay p {
    color: #64748b;
    font-size: 13px;
    margin: 0 0 20px;
    max-width: 300px;
}

.unlock-btn {
    background: linear-gradient(135deg, #8b5cf6, #a78bfa);
    color: white;
    border: none;
    padding: 12px 24px;
    border-radius: 8px;
    font-weight: 700;
    font-size: 12px;
    cursor: pointer;
    transition: all 0.2s;
}

.unlock-btn:hover {
    transform: translateY(-2px);
    box-shadow: 0 8px 20px rgba(139, 92, 246, 0.3);
}

`;

export const SessionReplay = {
  isOpen: false,
  activeFilters: ["TRADE", "ALERT", "DISCIPLINE", "MILESTONE"],
  narrativeMode: false,     // Toggle between timeline and narrative view
  targetSession: null,      // Set to replay a specific past session
  targetTradeId: null,      // Set to filter to a specific trade

  open() {
    this.isOpen = true;
    this.render();
  },

  close() {
    this.isOpen = false;
    this.targetSession = null;
    this.targetTradeId = null;
    const overlay = OverlayManager.getShadowRoot().querySelector(".replay-overlay");
    if (overlay) overlay.remove();
  },

  toggle() {
    if (this.isOpen) this.close();
    else this.open();
  },

  /**
   * Open replay for a specific past session
   */
  openForSession(session) {
    this.targetSession = session;
    this.targetTradeId = null;
    this.open();
  },

  /**
   * Open replay filtered to a specific trade
   */
  openForTrade(tradeId) {
    this.targetTradeId = tradeId;
    this.targetSession = null;
    this.open();
  },

  render() {
    const root = OverlayManager.getShadowRoot();
    let overlay = root.querySelector(".replay-overlay");

    if (!overlay) {
      overlay = document.createElement("div");
      overlay.className = "replay-overlay";

      // Inject styles
      if (!root.getElementById("replay-styles")) {
        const style = document.createElement("style");
        style.id = "replay-styles";
        style.textContent = SESSION_REPLAY_CSS;
        (root.getElementById("paper-shadow-container") || root).appendChild(style);
      }

      (root.getElementById("paper-shadow-container") || root).appendChild(overlay);
    }

    const state = Store.state;
    const flags = FeatureManager.resolveFlags(state, "SESSION_REPLAY");

    // Use target session if viewing past session, otherwise current
    const session = this.targetSession || Store.getActiveSession();
    const isPastSession = !!this.targetSession;

    // Calculate event stats for the target session
    const eventStats = this.getEventStatsForSession(state, session);

    // Format session date for title
    const sessionDate = isPastSession
      ? new Date(session.startTime).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })
      : 'Current';

    if (flags.gated) {
      overlay.innerHTML = this.renderLockedState();
      this.bindLockedEvents(overlay);
      return;
    }

    const events = this.getFilteredEvents(state);
    // Unfiltered events for narrative mode
    const allEvents = this.targetSession?.eventLog?.slice(-100) || Analytics.getEventLog(state, { limit: 100 });

    overlay.innerHTML = `
            <div class="replay-modal">
                <div class="replay-header">
                    <div class="replay-title">
                        ${ICONS.BRAIN}
                        <span>Session Replay${isPastSession ? ` \u2022 ${sessionDate}` : ''}${this.targetTradeId ? ' \u2022 Trade View' : ''}</span>
                    </div>
                    <button class="replay-close">${ICONS.X}</button>
                </div>

                <div class="replay-stats">
                    <div class="replay-stat">
                        <div class="k">Session ID</div>
                        <div class="v" style="font-size:11px; color:#a78bfa;">${session.id ? session.id.split("_")[1] : "--"}</div>
                    </div>
                    <div class="replay-stat">
                        <div class="k">Duration</div>
                        <div class="v">${this.getSessionDuration(session)} min</div>
                    </div>
                    <div class="replay-stat">
                        <div class="k">Total Events</div>
                        <div class="v">${eventStats.total}</div>
                    </div>
                    <div class="replay-stat">
                        <div class="k">Trades</div>
                        <div class="v" style="color:#14b8a6;">${eventStats.trades}</div>
                    </div>
                    <div class="replay-stat">
                        <div class="k">Alerts</div>
                        <div class="v" style="color:#ef4444;">${eventStats.alerts}</div>
                    </div>
                    <div class="replay-stat">
                        <div class="k">Discipline</div>
                        <div class="v" style="color:#f59e0b;">${eventStats.disciplineEvents}</div>
                    </div>
                </div>

                <div class="replay-filters">
                    <button class="filter-btn trade ${this.activeFilters.includes("TRADE") ? "active" : ""}" data-filter="TRADE">
                        Trades (${eventStats.trades})
                    </button>
                    <button class="filter-btn alert ${this.activeFilters.includes("ALERT") ? "active" : ""}" data-filter="ALERT">
                        Alerts (${eventStats.alerts})
                    </button>
                    <button class="filter-btn discipline ${this.activeFilters.includes("DISCIPLINE") ? "active" : ""}" data-filter="DISCIPLINE">
                        Discipline (${eventStats.disciplineEvents})
                    </button>
                    <button class="filter-btn milestone ${this.activeFilters.includes("MILESTONE") ? "active" : ""}" data-filter="MILESTONE">
                        Milestones (${eventStats.milestones})
                    </button>
                    <button class="filter-btn narrative ${this.narrativeMode ? "active" : ""}" data-filter="NARRATIVE" style="--accent:#a78bfa;${this.narrativeMode ? 'background:rgba(139,92,246,0.2);border-color:rgba(139,92,246,0.5);color:#a78bfa;' : ''}">
                        Narrative
                    </button>
                </div>

                <div class="replay-timeline">
                    ${this.narrativeMode
                        ? this.renderNarrative(allEvents, session)
                        : (events.length > 0 ? this.renderEvents(events) : this.renderEmpty())
                    }
                </div>

                <div class="replay-footer">
                    <div class="replay-count">Showing ${events.length} of ${eventStats.total} events</div>
                    <button class="whatif-btn" data-act="whatif" style="
                        background:rgba(139,92,246,0.12); color:#a78bfa; border:1px solid rgba(139,92,246,0.3);
                        border-radius:6px; padding:5px 12px; font-size:11px; font-weight:600;
                        cursor:pointer; display:flex; align-items:center; gap:4px;
                    ">${ICONS.BRAIN || ''} What If?</button>
                    <div class="replay-elite-badge">
                        ${ICONS.BRAIN} ELITE FEATURE
                    </div>
                </div>
            </div>
        `;

    this.bindEvents(overlay);
  },

  renderLockedState() {
    return `
            <div class="replay-modal">
                <div class="replay-header">
                    <div class="replay-title">
                        ${ICONS.BRAIN}
                        <span>Session Replay</span>
                    </div>
                    <button class="replay-close">${ICONS.X}</button>
                </div>
                <div class="locked-replay">
                    ${ICONS.LOCK}
                    <h3>Session Replay is Elite</h3>
                    <p>Review your entire trading session with a visual timeline of trades, alerts, discipline events, and milestones.</p>
                    <button class="unlock-btn">Upgrade to Elite</button>
                </div>
            </div>
        `;
  },

  renderEmpty() {
    return `
            <div class="timeline-empty">
                ${ICONS.TARGET}
                <div style="font-size:14px; font-weight:600; margin-bottom:4px;">No events yet</div>
                <div style="font-size:12px;">Start trading to build your session timeline</div>
            </div>
        `;
  },

  renderEvents(events) {
    return events
      .map((event) => {
        const time = new Date(event.ts).toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
        });
        const category = event.category.toLowerCase();
        const icon = this.getEventIcon(event.category);
        const dataTags = this.renderEventData(event);

        return `
                <div class="timeline-event">
                    <div class="event-time">${time}</div>
                    <div class="event-icon ${category}">${icon}</div>
                    <div class="event-content">
                        <div class="event-type ${category}">${event.type}</div>
                        <div class="event-message">${event.message}</div>
                        ${dataTags ? `<div class="event-data">${dataTags}</div>` : ""}
                    </div>
                </div>
            `;
      })
      .join("");
  },

  renderEventData(event) {
    const data = event.data || {};
    const tags = [];

    if (data.symbol) tags.push(`<span class="event-tag">${data.symbol}</span>`);
    if (data.strategy) tags.push(`<span class="event-tag">${data.strategy}</span>`);
    if (data.realizedPnlSol !== undefined && data.realizedPnlSol !== null) {
      const pnl = data.realizedPnlSol;
      const cls = pnl >= 0 ? "win" : "loss";
      tags.push(
        `<span class="event-tag ${cls}">${pnl >= 0 ? "+" : ""}${pnl.toFixed(4)} SOL</span>`
      );
    }
    if (data.penalty) tags.push(`<span class="event-tag">-${data.penalty} pts</span>`);
    if (data.winStreak) tags.push(`<span class="event-tag win">${data.winStreak}W Streak</span>`);
    if (data.tradeCount) tags.push(`<span class="event-tag">${data.tradeCount} trades</span>`);

    return tags.join("");
  },

  getEventIcon(category) {
    switch (category) {
      case "TRADE":
        return ICONS.TARGET;
      case "ALERT":
        return ICONS.TILT;
      case "DISCIPLINE":
        return ICONS.BRAIN;
      case "MILESTONE":
        return ICONS.WIN;
      default:
        return ICONS.ZERO;
    }
  },

  getFilteredEvents(state) {
    let allEvents;

    // If viewing a past session, get events from that session's event log
    if (this.targetSession && this.targetSession.eventLog) {
      allEvents = this.targetSession.eventLog.slice(-100);
    } else {
      allEvents = Analytics.getEventLog(state, { limit: 100 });
    }

    // Filter by category
    let filtered = allEvents.filter((e) => this.activeFilters.includes(e.category));

    // If filtering by trade, only show events related to that trade
    if (this.targetTradeId) {
      filtered = filtered.filter((e) => {
        // Include the trade's own events
        if (e.data && e.data.tradeId === this.targetTradeId) return true;
        // Include alerts/discipline events during the trade
        if (e.data && e.data.relatedTradeId === this.targetTradeId) return true;
        return false;
      });
    }

    return filtered;
  },

  /**
   * Calculate duration for any session
   */
  getSessionDuration(session) {
    const start = session.startTime || Date.now();
    const end = session.endTime || Date.now();
    return Math.floor((end - start) / 60000);
  },

  /**
   * Get event stats for a specific session
   */
  getEventStatsForSession(state, session) {
    let events;

    if (this.targetSession && this.targetSession.eventLog) {
      events = this.targetSession.eventLog;
    } else {
      events = Analytics.getEventLog(state, { limit: 500 });
    }

    const trades = events.filter((e) => e.category === "TRADE").length;
    const alerts = events.filter((e) => e.category === "ALERT").length;
    const disciplineEvents = events.filter((e) => e.category === "DISCIPLINE").length;
    const milestones = events.filter((e) => e.category === "MILESTONE").length;

    return {
      total: events.length,
      trades,
      alerts,
      disciplineEvents,
      milestones,
    };
  },

  toggleFilter(category) {
    // Narrative is a mode toggle, not a category filter
    if (category === 'NARRATIVE') {
      this.narrativeMode = !this.narrativeMode;
      this.render();
      return;
    }
    // Switching to category filter disables narrative mode
    if (this.narrativeMode) this.narrativeMode = false;

    const idx = this.activeFilters.indexOf(category);
    if (idx > -1) {
      this.activeFilters.splice(idx, 1);
    } else {
      this.activeFilters.push(category);
    }
    this.render();
  },

  /**
   * Render session events as a narrative story.
   * Walks the event log chronologically and builds human-readable paragraphs.
   */
  renderNarrative(events, session) {
    if (!events || events.length === 0) {
      return `<div class="replay-empty" style="padding:24px;text-align:center;color:#64748b;">No events to narrate.</div>`;
    }

    const isShadow = Store.isShadowMode();
    const modeLabel = isShadow ? 'real' : 'paper';
    const paragraphs = [];

    // Opening
    const startTime = session?.startTime || events[0]?.ts;
    const startStr = new Date(startTime).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    paragraphs.push(`Session started at ${startStr}.`);

    // Walk events chronologically
    let tradeNum = 0;
    let winStreak = 0;
    let lossStreak = 0;
    let lastTiltTs = 0;
    let fomoCount = 0;

    for (const evt of events) {
      const cat = evt.category;
      const msg = evt.message || '';
      const data = evt.data || {};

      if (cat === 'TRADE') {
        tradeNum++;
        if (msg.includes('BUY')) {
          const symbol = data.symbol || msg.match(/BUY\s+(\S+)/)?.[1] || 'token';
          const sol = data.solAmount ? ` for ${parseFloat(data.solAmount).toFixed(3)} SOL` : '';
          paragraphs.push(`Trade ${tradeNum}: Bought ${symbol}${sol}.`);
        } else if (msg.includes('SELL')) {
          const pnl = data.realizedPnlSol || 0;
          const symbol = data.symbol || msg.match(/SELL\s+(\S+)/)?.[1] || 'token';
          if (pnl > 0) {
            winStreak++;
            lossStreak = 0;
            paragraphs.push(`Sold ${symbol} for +${pnl.toFixed(4)} SOL.${winStreak >= 3 ? ` ${winStreak} wins in a row.` : ''}`);
          } else if (pnl < 0) {
            lossStreak++;
            winStreak = 0;
            paragraphs.push(`Sold ${symbol} for ${pnl.toFixed(4)} SOL.${lossStreak >= 3 ? ' Loss streak building.' : ''}`);
          } else {
            paragraphs.push(`Closed ${symbol} at breakeven.`);
          }
        }
      } else if (cat === 'ALERT') {
        if (msg.includes('TILT')) {
          lastTiltTs = evt.ts;
          paragraphs.push(`**Tilt detected.** ${msg.replace(/TILT[^:]*:?\s*/i, '')}`);
        } else if (msg.includes('FOMO')) {
          fomoCount++;
          paragraphs.push(`**FOMO warning** fired.${fomoCount > 1 ? ` This is the ${fomoCount}${fomoCount === 2 ? 'nd' : fomoCount === 3 ? 'rd' : 'th'} time.` : ''}`);
        } else if (msg.includes('PANIC')) {
          paragraphs.push(`**Panic sell detected.** ${msg.replace(/PANIC[^:]*:?\s*/i, '')}`);
        } else if (msg.includes('LOSS_LIMIT')) {
          paragraphs.push(`**Daily loss limit hit.** Trading paused.`);
        } else {
          paragraphs.push(msg);
        }
      } else if (cat === 'DISCIPLINE') {
        // Only narrate significant discipline events
        if (data.penalty && data.penalty >= 10) {
          paragraphs.push(`Discipline -${data.penalty}: ${(data.reasons || []).join(', ')}.`);
        } else if (data.penalty && data.penalty < 0) {
          paragraphs.push(`Discipline recovered +${Math.abs(data.penalty)} pts.`);
        }
      } else if (cat === 'MILESTONE') {
        paragraphs.push(`Milestone: ${msg}`);
      }
    }

    // Closing summary
    const score = session?.disciplineScore ?? 100;
    const realized = session?.realized || 0;
    const pnlStr = realized >= 0 ? `+${realized.toFixed(3)}` : realized.toFixed(3);
    paragraphs.push(`Session ended. P&L: ${pnlStr} SOL. Discipline: ${score}/100.`);

    if (lastTiltTs > 0 && fomoCount > 0) {
      paragraphs.push(`This session had ${fomoCount} FOMO warning${fomoCount > 1 ? 's' : ''} and a tilt event. Consider reviewing your triggers.`);
    } else if (score >= 90) {
      paragraphs.push(`Strong discipline this session. Keep it up.`);
    }

    // Render paragraphs (escape HTML first to prevent XSS from user-controlled data)
    const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const html = paragraphs.map(p => {
      const escaped = escapeHtml(p);
      const formatted = escaped.replace(/\*\*(.+?)\*\*/g, '<span style="color:#ef4444;font-weight:600;">$1</span>');
      return `<div style="color:#cbd5e1;font-size:12px;line-height:1.6;margin-bottom:8px;padding-left:12px;border-left:2px solid rgba(139,92,246,0.2);">${formatted}</div>`;
    }).join('');

    return `
      <div style="padding:8px 0;">
        <div style="color:#a78bfa;font-size:11px;font-weight:600;text-transform:uppercase;margin-bottom:12px;">Session Narrative (${modeLabel})</div>
        ${html}
      </div>
    `;
  },

  bindEvents(overlay) {
    const closeBtn = overlay.querySelector(".replay-close");
    if (closeBtn) {
      closeBtn.onclick = () => this.close();
    }

    overlay.onclick = (e) => {
      if (e.target === overlay) this.close();
    };

    overlay.querySelectorAll(".filter-btn").forEach((btn) => {
      btn.onclick = () => {
        const filter = btn.getAttribute("data-filter");
        this.toggleFilter(filter);
      };
    });

    // What-If button
    const whatifBtn = overlay.querySelector('.whatif-btn');
    if (whatifBtn) {
      whatifBtn.onclick = () => {
        import('./what-if-modal.js').then(({ WhatIfModal }) => {
          const session = this.targetSession || Store.getActiveSession();
          WhatIfModal.open(session);
        }).catch(e => console.warn('[Replay] WhatIfModal load failed:', e));
      };
    }
  },

  bindLockedEvents(overlay) {
    const closeBtn = overlay.querySelector(".replay-close");
    if (closeBtn) {
      closeBtn.onclick = () => this.close();
    }

    const unlockBtn = overlay.querySelector(".unlock-btn");
    if (unlockBtn) {
      unlockBtn.onclick = (e) => {
        e.stopPropagation();
        this.close();
        Paywall.showUpgradeModal("SESSION_REPLAY");
      };
    }

    overlay.onclick = (e) => {
      if (e.target === overlay) this.close();
    };
  },
};
