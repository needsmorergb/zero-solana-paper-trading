import { Store } from '../store.js';
import { escapeHtml } from '../../utils/sanitize.js';
import { OverlayManager } from "./overlay.js";
import { FeatureManager } from "../featureManager.js";
import { Trading } from "../core/trading.js";
import { IDS } from "./ids.js";
import { TokenDetector } from "./token-detector.js";
import { Paywall } from "./paywall.js";
import { Analytics } from "../core/analytics.js";
import { Dashboard } from "./dashboard.js";
import { Insights } from "./insights.js";
import { SettingsPanel } from "./settings-panel.js";
import { Market } from "../core/market.js";
import { Trial } from "../trial.js";
import { EliteNudge } from "./elite-nudge.js";
import { analytics } from "../analytics.js";
import { EVENTS } from "../analytics-events.js";

function px(n) {
  return n + "px";
}
function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

// Positions panel state
let positionsExpanded = false;

export const PnlHud = {
  /**
   * Remove PnlHud from the DOM when navigating away from token page.
   */
  removePnlHud() {
    const container = OverlayManager.getContainer();
    const root = container?.querySelector("#" + IDS.pnlHud);
    if (root) root.remove();
  },

  mountPnlHud(makeDraggable) {
    const container = OverlayManager.getContainer();
    const rootId = IDS.pnlHud;
    let root = container.querySelector("#" + rootId);

    if (!Store.state.settings.enabled) {
      if (root) root.style.display = "none";
      return;
    }
    if (root) root.style.display = "";

    let isNew = false;
    if (!root) {
      isNew = true;
      root = document.createElement("div");
      root.id = rootId;
      root.setAttribute("data-testid", "pnl-hud");
      root.className = Store.state.settings.pnlDocked ? "docked" : "floating";
      if (!Store.state.settings.pnlDocked) {
        root.style.left = px(Store.state.settings.pnlPos.x);
        root.style.top = px(Store.state.settings.pnlPos.y);
      }
      container.appendChild(root);

      // Global clicks only need to be bound once on creation
      this.bindPnlEvents(root);
    }

    // Check if we need to re-render
    const CURRENT_UI_VERSION = "1.14.0";
    const renderedVersion = root.dataset.uiVersion;

    if (isNew || renderedVersion !== CURRENT_UI_VERSION) {
      this.renderPnlHudContent(root, makeDraggable);
      root.dataset.uiVersion = CURRENT_UI_VERSION;
    }

    // Apply minimized state
    const card = root.querySelector('.card');
    const minBtn = root.querySelector('[data-act="minimize"]');
    if (Store.state.settings.pnlMinimized) {
      if (card) card.classList.add('minimized');
      if (minBtn) minBtn.textContent = '+';
    }
  },

  renderPnlHudContent(root, makeDraggable) {
    root.innerHTML = `
            <div class="card" data-testid="pnl-card">
              <div class="header" data-testid="pnl-header">
                <div class="title" data-testid="pnl-title"><div><span class="dot"></span> ZERØ PNL</div><span class="muted" data-k="tokenSymbol" data-testid="pnl-token-symbol" style="font-weight:700;color:rgba(148,163,184,0.85);margin-left:10px;">TOKEN</span></div>
                <div class="controls" data-testid="pnl-controls">
                  <div class="startSol" data-testid="pnl-start-sol-wrap">
                    <span style="font-weight:700;color:rgba(203,213,225,0.92);font-size:10px;">Start</span>
                    <input class="startSolInput" type="text" inputmode="decimal" data-testid="pnl-input-start-sol" />
                  </div>
                  <button class="quietBtn" data-act="trades" data-testid="pnl-btn-trades">Trades</button>
                  <button class="heroBtn" data-act="dashboard" data-testid="pnl-btn-stats" title="Open your Trading Dashboard">Stats</button>
                  <div class="iconStrip">
                    <button class="iconBtn" data-act="settings" data-testid="pnl-btn-settings" title="Settings">⚙</button>
                    <button class="iconBtn" data-act="minimize" data-testid="pnl-btn-minimize" title="Minimize">−</button>
                    <button class="iconBtn" data-act="dock" data-testid="pnl-btn-dock" title="Dock / Float">⤢</button>
                  </div>
                </div>
              </div>
              <div class="stats" data-testid="pnl-stats">
                <div class="stat" style="cursor:pointer;" data-act="toggleTokenUnit" data-testid="pnl-stat-unrealized">
                    <div class="k">UNREALIZED P&L <span data-k="tokenUnit" data-testid="pnl-token-unit" style="opacity:0.6;font-size:9px;">SOL</span></div>
                    <div class="v" data-k="tokenValue" data-testid="pnl-token-value">0.0000</div>
                </div>
                <div class="stat" data-testid="pnl-stat-balance">
                    <div class="k">BALANCE</div>
                    <div class="v" data-k="balance" data-testid="pnl-balance">0.0000 SOL</div>
                </div>
                <div class="stat" style="cursor:pointer;" data-act="toggleSessionUnit" data-testid="pnl-stat-session">
                    <div class="k">SESSION P&L <span data-k="pnlUnit" data-testid="pnl-session-unit" style="opacity:0.6;font-size:9px;">SOL</span></div>
                    <div class="v" data-k="pnl" data-testid="pnl-session-value" style="color:#10b981;">+0.0000 SOL</div>
                </div>
                <div class="stat streak" data-testid="pnl-stat-streak">
                    <div class="k">WIN STREAK</div>
                    <div class="v" data-k="streak" data-testid="pnl-streak">0</div>
                </div>
                <div class="stat discipline" data-act="showDiscipline" data-testid="pnl-stat-discipline" style="cursor:pointer;" title="Click for breakdown">
                    <div class="k">DISCIPLINE</div>
                    <div class="v" data-k="discipline" data-testid="pnl-discipline">100</div>
                </div>
              </div>
              ${!FeatureManager.isElite(Store.state) ? `
              <div data-act="upgradeElite" style="display:flex;align-items:center;justify-content:center;gap:6px;padding:5px 8px;margin:0 8px;background:rgba(139,92,246,0.06);border:1px solid rgba(139,92,246,0.12);border-radius:6px;cursor:pointer;transition:background 0.2s,border-color 0.2s;" data-testid="pnl-upgrade-strip" onmouseover="this.style.background='rgba(139,92,246,0.12)';this.style.borderColor='rgba(139,92,246,0.25)';" onmouseout="this.style.background='rgba(139,92,246,0.06)';this.style.borderColor='rgba(139,92,246,0.12)';">
                <span style="font-size:9px;font-weight:700;color:#a78bfa;letter-spacing:0.5px;">UNLOCK ELITE</span>
                <span style="font-size:9px;color:#64748b;">Discipline scoring, tilt detection, AI debrief</span>
                <span style="font-size:10px;color:#a78bfa;margin-left:auto;">&#8594;</span>
              </div>
              ` : ''}
              <div class="positionsPanel" data-testid="pnl-positions-panel">
                <div class="positionsHeader" data-act="togglePositions" data-testid="pnl-positions-header">
                  <div class="positionsTitle" data-testid="pnl-positions-title">
                    <span>POSITIONS</span>
                    <span class="positionCount" data-k="positionCount" data-testid="pnl-position-count">(0)</span>
                  </div>
                  <span class="positionsToggle" data-testid="pnl-positions-toggle">▼</span>
                </div>
                <div class="positionsList" style="display:none;" data-k="positionsList" data-testid="pnl-positions-list"></div>
              </div>
              <div class="tradeList" style="display:none;" data-testid="pnl-trade-list"></div>
            </div>
         `;

    // Re-bind drag because header element is new
    this.bindPnlDrag(root, makeDraggable);

    // Re-bind input change because input is new
    const inp = root.querySelector(".startSolInput");
    if (inp) {
      // Shadow mode: disable start SOL input (auto-detected from wallet)
      if (Store.isShadowMode()) {
        inp.disabled = true;
        inp.style.opacity = "0.4";
        inp.placeholder = "Auto";
      }

      inp.addEventListener("change", async () => {
        if (Store.isShadowMode()) return; // Shadow mode uses auto-detected balance
        const v = parseFloat(inp.value);
        if (v > 0) {
          const session = Store.getActiveSession();
          if ((session.trades || []).length === 0) {
            session.balance = v;
            session.equity = v;
          }
          Store.state.settings.startSol = v;
          await Store.save();
          this.updatePnlHud();
        }
      });
    }

    // Behavioral experiment reminder + results (COACH-04)
    try {
      import('../core/behavioral-experiments.js').then(({ BehavioralExperiments }) => {
        const active = BehavioralExperiments.getActive();
        const comparison = BehavioralExperiments.getComparison();
        const card = root.querySelector('.card');
        if (!card) return;

        if (comparison) {
          const resultDiv = document.createElement('div');
          resultDiv.style.cssText = 'position:relative;padding:8px 28px 8px 12px;margin:6px 8px;border-radius:6px;font-size:11px;border:1px solid rgba(20,184,166,0.2);background:rgba(20,184,166,0.05);';
          const improved = comparison.improved;
          // Mirror getComparison()'s dismiss-key fallback: prefer explicit id, else
          // anchor to assignedAt timestamp so the X button is never a no-op.
          const expRef = comparison.experiment || {};
          const rawDismissKey = expRef.id || (expRef.assignedAt ? `ts:${expRef.assignedAt}` : '');
          const dismissId = escapeHtml(String(rawDismissKey));
          resultDiv.innerHTML = `<button data-act="dismiss-experiment-result" data-experiment-id="${dismissId}" aria-label="Dismiss" style="position:absolute;top:4px;right:6px;background:none;border:none;color:#64748b;font-size:14px;line-height:1;cursor:pointer;padding:2px 4px;">&times;</button>` +
            `<div style="font-weight:700;color:#14b8a6;margin-bottom:2px;">Experiment Results</div>` +
            `<div style="color:#94a3b8;">This session: ${escapeHtml(String(comparison.experimentPnl))} SOL. Your avg: ${escapeHtml(String(comparison.controlAvgPnl))} SOL.</div>` +
            `<div style="color:${improved ? '#10b981' : '#f59e0b'};margin-top:2px;">${improved ? 'The experiment helped! Consider making this a habit.' : 'Results were mixed. Consider adjusting.'}</div>`;
          const dismissBtn = resultDiv.querySelector('[data-act="dismiss-experiment-result"]');
          if (dismissBtn) {
            dismissBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              const id = dismissBtn.dataset.experimentId;
              BehavioralExperiments.dismissComparison(id);
              resultDiv.remove();
            });
          }
          card.appendChild(resultDiv);
        } else if (active) {
          const reminderDiv = document.createElement('div');
          reminderDiv.style.cssText = 'padding:8px 12px;margin:6px 8px;border-radius:6px;font-size:11px;border:1px solid rgba(245,158,11,0.2);background:rgba(245,158,11,0.05);';
          reminderDiv.innerHTML = `<div style="font-weight:700;color:#f59e0b;margin-bottom:2px;">Active Experiment</div>` +
            `<div style="color:#94a3b8;">${escapeHtml(active.description)}</div>`;
          card.appendChild(reminderDiv);
        }
      }).catch(() => {});
    } catch (_) {}
  },

  bindPnlDrag(root, makeDraggable) {
    const header = root.querySelector(".header");
    if (!header || !makeDraggable) return;

    makeDraggable(
      header,
      (dx, dy) => {
        if (Store.state.settings.pnlDocked) return;
        const s = Store.state.settings;
        s.pnlPos.x = clamp(s.pnlPos.x + dx, 0, window.innerWidth - 40);
        s.pnlPos.y = clamp(s.pnlPos.y + dy, 34, window.innerHeight - 40);
        root.style.left = px(s.pnlPos.x);
        root.style.top = px(s.pnlPos.y);
      },
      async () => {
        if (!Store.state.settings.pnlDocked) await Store.save();
      }
    );
  },

  bindPnlEvents(root) {
    root.addEventListener("click", async (e) => {
      const t = e.target;
      // Allow inputs/labels to work normally
      if (t.matches("input, label")) return;

      const actEl = t.closest("[data-act]");
      if (!actEl) return;
      const act = actEl.getAttribute("data-act");

      e.preventDefault();
      e.stopPropagation();

      if (act === "minimize") {
        Store.state.settings.pnlMinimized = !Store.state.settings.pnlMinimized;
        await Store.save();
        const card = root.querySelector('.card');
        if (card) card.classList.toggle('minimized', Store.state.settings.pnlMinimized);
        const btn = root.querySelector('[data-act="minimize"]');
        if (btn) btn.textContent = Store.state.settings.pnlMinimized ? '+' : '−';
      }
      if (act === "dock") {
        Store.state.settings.pnlDocked = !Store.state.settings.pnlDocked;
        await Store.save();
        this.updatePnlHud();
      }
      if (act === "reset") {
        this.showResetModal();
      }
      if (act === "dashboard") {
        Dashboard.toggle();
      }
      if (act === "webDashboard") {
        chrome.runtime.sendMessage({ type: "OPEN_WEB_DASHBOARD" });
      }

      if (act === "insights") {
        Insights.toggle();
      }
      if (act === "trades") {
        const list = root.querySelector(".tradeList");
        if (list) {
          list.style.display = list.style.display === "none" ? "block" : "none";
          this.updateTradeList(list);
        }
      }
      if (act === "toggleTokenUnit") {
        Store.state.settings.tokenDisplayUsd = !Store.state.settings.tokenDisplayUsd;
        await Store.save();
        this.updatePnlHud();
      }
      if (act === "toggleSessionUnit") {
        Store.state.settings.sessionDisplayUsd = !Store.state.settings.sessionDisplayUsd;
        await Store.save();
        this.updatePnlHud();
      }

      if (act === "settings") {
        this.showSettingsModal();
      }
      if (act === "shareX") {
        this.shareToX();
      }
      if (act === "reportCard") {
        import('./report-card-modal.js').then(({ ReportCardModal }) => {
          const session = Store.getActiveSession();
          const tradesMap = Store.getActiveTrades();
          const isShadow = Store.isShadowMode();
          ReportCardModal.open({ session, tradesMap, isShadow });
        }).catch(e => console.warn('[PnlHud] ReportCardModal load failed:', e));
      }
      if (act === "showDiscipline") {
        this.showDisciplineTooltip(root, actEl);
      }
      if (act === "upgradeElite") {
        Paywall.showUpgradeModal('pnl_hud_upgrade');
      }
      if (act === "togglePositions") {
        positionsExpanded = !positionsExpanded;
        this.updatePositionsPanel(root);
      }
      if (act === "quickSell") {
        const mint = actEl.getAttribute("data-mint");
        const pct = parseFloat(actEl.getAttribute("data-pct"));
        await this.executeQuickSell(mint, pct);
      }
    });
  },

  shareToX() {
    // Phase 39 VIRAL-06: route through ShareCardModal (canonical path; replaces text-only intent)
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
    }).catch(err => console.warn('[PNL HUD] ShareCardModal load failed:', err));
    console.log("[PNL HUD] Sharing session to X");
  },

  async updatePnlHud() {
    const root = OverlayManager.getContainer().querySelector("#" + IDS.pnlHud);
    if (!root || !Store.state) return;

    const s = Store.state;
    const shareFlags = FeatureManager.resolveFlags(s, "SHARE_TO_X");

    const shareBtn = root.querySelector("#pnl-share-btn");
    if (shareBtn) shareBtn.style.display = shareFlags.visible && !shareFlags.gated ? "" : "none";

    // Report Card button — visible when Share X is visible and has trades
    const reportBtn = root.querySelector("#pnl-report-btn");
    if (reportBtn) {
      const session = Store.getActiveSession();
      const hasTrades = session?.trades?.length > 0;
      reportBtn.style.display = shareFlags.visible && !shareFlags.gated && hasTrades ? "" : "none";
    }

    // Visibility Toggle
    if (!Store.state.settings.enabled) {
      root.style.display = "none";
      return;
    }
    root.style.display = "";

    root.className = Store.state.settings.pnlDocked ? "docked" : "floating";
    if (!Store.state.settings.pnlDocked) {
      root.style.left = px(Store.state.settings.pnlPos.x);
      root.style.top = px(Store.state.settings.pnlPos.y);
      root.style.transform = "none";
    } else {
      root.style.left = "";
      root.style.top = "";
    }

    const solUsd = Trading.getSolPrice();
    const isShadow = Store.isShadowMode();
    const session = Store.getActiveSession();
    const positions = Store.getActivePositions();

    // Detect current token to update its position price in real-time
    const currentToken = TokenDetector.getCurrentToken();
    const unrealized = Trading.getUnrealizedPnl(s, currentToken.mint);

    const inp = root.querySelector(".startSolInput");
    if (isShadow) {
      inp.disabled = true;
      inp.style.opacity = "0.4";
      inp.placeholder = "Auto";
      inp.value = session.balance > 0 ? Trading.fmtSol(session.balance) : "Auto";
    } else {
      inp.disabled = false;
      inp.style.opacity = "";
      inp.placeholder = "";
      if (document.activeElement !== inp) inp.value = s.settings.startSol;
    }

    root.querySelector('[data-k="balance"]').textContent = `${Trading.fmtSol(session.balance)} SOL`;

    // Calculate unrealized percentage using MC ratio - ONLY for current token's position
    // Using wrong token's MC caused PnL to bleed across different tokens
    const currentMC = Market.marketCap || 0;
    let unrealizedPct = 0;
    for (const p of Object.values(positions || {})) {
      // CRITICAL: Only use MC ratio for the position that matches the current token
      const isCurrentTokenPosition = currentToken?.mint && p.mint === currentToken.mint;
      if (isCurrentTokenPosition && p.qtyTokens > 0 && p.entryMarketCapUsdReference > 0 && currentMC > 0) {
        unrealizedPct = (currentMC / p.entryMarketCapUsdReference - 1) * 100;
        break;
      }
    }
    // Fallback to invested-based percentage if MC not available
    if (unrealizedPct === 0 && unrealized !== 0) {
      const posArr = Object.values(positions || {});
      const totalInvested = posArr.reduce((sum, pos) => sum + (pos.totalSolSpent || 0), 0);
      unrealizedPct = totalInvested > 0 ? (unrealized / totalInvested) * 100 : 0;
    }

    // Update unrealized PNL display with percentage
    const tokenValueEl = root.querySelector('[data-k="tokenValue"]');
    const tokenUnitEl = root.querySelector('[data-k="tokenUnit"]');
    if (tokenValueEl && tokenUnitEl) {
      const showUsd = s.settings.tokenDisplayUsd;
      if (showUsd) {
        const unrealizedUsd = unrealized * solUsd;
        tokenValueEl.textContent =
          (unrealizedUsd >= 0 ? "+" : "") + "$" + Trading.fmtSol(Math.abs(unrealizedUsd));
        tokenUnitEl.textContent = "USD";
      } else {
        tokenValueEl.textContent =
          (unrealized >= 0 ? "+" : "") +
          unrealized.toFixed(3) +
          ` (${unrealizedPct >= 0 ? "+" : ""}${unrealizedPct.toFixed(1)}%)`;
        tokenUnitEl.textContent = "SOL";
      }
      tokenValueEl.style.color = unrealized >= 0 ? "#10b981" : "#ef4444";
    }

    const realized = session.realized || 0;
    const totalPnl = realized + unrealized;
    if (Math.abs(totalPnl) < 0.001) console.log(`[PnlHud] DIAG: realized=${realized}, unrealized=${unrealized}, totalPnl=${totalPnl}, session.id=${session?.id}`);

    // Shadow mode: use total invested as denominator (no startSol). Paper: use startSol.
    const posArr2 = Object.values(positions || {});
    const totalInvestedSol = posArr2.reduce((sum, pos) => sum + (pos.totalSolSpent || 0), 0);
    const startBalance = isShadow
      ? totalInvestedSol || session.balance || 1
      : s.settings.startSol || 10;
    const sessionPct = (totalPnl / startBalance) * 100;

    const pnlEl = root.querySelector('[data-k="pnl"]');
    const pnlUnitEl = root.querySelector('[data-k="pnlUnit"]');
    if (pnlEl && pnlUnitEl) {
      const showUsd = s.settings.sessionDisplayUsd;
      if (showUsd) {
        const totalPnlUsd = totalPnl * solUsd;
        pnlEl.textContent =
          (totalPnlUsd >= 0 ? "+" : "") + "$" + Trading.fmtSol(Math.abs(totalPnlUsd));
        pnlUnitEl.textContent = "USD";
      } else {
        pnlEl.textContent =
          (totalPnl >= 0 ? "+" : "") +
          totalPnl.toFixed(3) +
          ` (${sessionPct >= 0 ? "+" : ""}${sessionPct.toFixed(1)}%)`;
        pnlUnitEl.textContent = "SOL";
      }
      pnlEl.style.color = totalPnl >= 0 ? "#10b981" : "#ef4444";
    }

    const streakEl = root.querySelector('[data-k="streak"]');
    const winStreak = session.winStreak || 0;
    const lossStreak = session.lossStreak || 0;

    if (lossStreak > 0) {
      streakEl.textContent = "-" + lossStreak;
      streakEl.parentElement.className = "stat streak loss";
    } else {
      streakEl.textContent = winStreak;
      streakEl.parentElement.className = winStreak > 0 ? "stat streak win" : "stat streak";
    }

    // Update Discipline visibility — hide for Free users (gated)
    const discFlags = FeatureManager.resolveFlags(s, "DISCIPLINE_SCORING");
    const discStatEl = root.querySelector(".stat.discipline");

    if (discStatEl) {
      if (discFlags.visible && !discFlags.gated) {
        // Elite: show real discipline score, clickable for breakdown
        discStatEl.style.display = "";
        discStatEl.setAttribute("data-act", "showDiscipline");
        discStatEl.style.cursor = "pointer";
        discStatEl.title = "Click for breakdown";
      } else {
        // Free/gated: show locked placeholder instead of hiding
        discStatEl.style.display = "";
        discStatEl.setAttribute("data-act", "upgradeElite");
        discStatEl.style.cursor = "pointer";
        discStatEl.title = "Unlock Discipline scoring with Elite";
        const vEl = discStatEl.querySelector('[data-k="discipline"]');
        if (vEl) {
          vEl.textContent = "\uD83D\uDD12";
          vEl.style.color = "#a78bfa";
          vEl.style.fontSize = "14px";
        }
      }
    }

    // Update Discipline score text + color coding (Elite only — not when gated)
    const discValueEl = root.querySelector('[data-k="discipline"]');
    if (discValueEl && discFlags.visible && !discFlags.gated) {
      const discScore = session.disciplineScore !== undefined ? session.disciplineScore : 100;
      discValueEl.textContent = discScore;
      if (discScore >= 80) {
        discValueEl.style.color = "#10b981"; // green
      } else if (discScore >= 50) {
        discValueEl.style.color = "#eab308"; // yellow
      } else {
        discValueEl.style.color = "#ef4444"; // red
      }
    }

    // Update token symbol in title
    const tokenSymbolEl = root.querySelector('[data-k="tokenSymbol"]');
    if (tokenSymbolEl) {
      const symbol = currentToken?.symbol || "TOKEN";
      tokenSymbolEl.textContent = symbol;
    }

    // Update positions panel
    this.updatePositionsPanel(root);

    // Elite Preview: purple dot on Stats button after trade 3
    const statsBtn = root.querySelector('[data-act="dashboard"]');
    if (statsBtn) {
      const ep = Store.state?.settings?.elitePreview;
      const shouldHighlight = ep?.active && (ep.tradesUsed || 0) >= 3;
      statsBtn.classList.toggle("stats-highlight", !!shouldHighlight);
    }

    // Trader DNA notification (one-time after 10 trades)
    if (s._behaviorAuditPending && !root.querySelector('.trader-dna-banner')) {
      s._behaviorAuditPending = false; // Clear pending flag
      const banner = document.createElement('div');
      banner.className = 'trader-dna-banner';
      banner.setAttribute('data-testid', 'trader-dna-banner');
      banner.setAttribute('style', `
        margin: 8px 12px; padding: 10px 14px;
        background: linear-gradient(135deg, rgba(139,92,246,0.12), rgba(20,184,166,0.08));
        border: 1px solid rgba(139,92,246,0.25);
        border-radius: 8px; cursor: pointer;
        display: flex; align-items: center; gap: 10px;
        transition: opacity 0.3s;
      `);
      banner.innerHTML = `
        <div style="flex:1;">
          <div style="color:#a78bfa; font-weight:600; font-size:12px;">Your Trader DNA is ready</div>
          <div style="color:#94a3b8; font-size:11px;">10+ trades analyzed. See your trading profile.</div>
        </div>
        <div style="color:#a78bfa; font-size:11px; white-space:nowrap;">View ></div>
      `;
      banner.addEventListener('click', () => {
        banner.style.opacity = '0';
        setTimeout(() => banner.remove(), 300);
        Insights.toggle();
      });
      // Auto-dismiss after 15 seconds
      setTimeout(() => {
        if (banner.parentNode) {
          banner.style.opacity = '0';
          setTimeout(() => banner.remove(), 300);
        }
      }, 15000);
      // Insert after stats grid
      const body = root.querySelector('.panelBody') || root.querySelector('.stats');
      if (body) body.after(banner);
      else root.appendChild(banner);
    }

    // Dashboard-ready banner (one-time after first position close)
    if (s._dashboardReadyPending && !s.settings?.dashboardPromptShown && !root.querySelector('.dashboard-ready-banner')) {
      s._dashboardReadyPending = false;
      const dbBanner = document.createElement('div');
      dbBanner.className = 'dashboard-ready-banner';
      dbBanner.setAttribute('data-testid', 'dashboard-ready-banner');
      dbBanner.setAttribute('style', `
        margin: 8px 12px; padding: 10px 14px;
        background: linear-gradient(135deg, rgba(0,212,170,0.08), rgba(91,141,255,0.06));
        border: 1px solid rgba(0,212,170,0.2);
        border-radius: 8px; cursor: pointer;
        display: flex; align-items: center; gap: 10px;
        transition: opacity 0.3s;
      `);
      dbBanner.innerHTML = `
        <div style="flex:1;">
          <div style="color:#00d4aa; font-weight:600; font-size:12px;">Your first trade is in</div>
          <div style="color:#8b9ab0; font-size:11px;">See your behavioral scorecard on the Dashboard.</div>
        </div>
        <div style="color:#00d4aa; font-size:11px; white-space:nowrap;">Open &rsaquo;</div>
      `;
      dbBanner.addEventListener('click', () => {
        dbBanner.style.opacity = '0';
        setTimeout(() => dbBanner.remove(), 300);
        if (Store.state?.settings) {
          Store.state.settings.dashboardPromptShown = true;
          Store.save();
        }
        chrome.runtime.sendMessage({ type: 'OPEN_WEB_DASHBOARD' });
      });
      setTimeout(() => {
        if (dbBanner.parentNode) {
          dbBanner.style.opacity = '0';
          setTimeout(() => dbBanner.remove(), 300);
        }
      }, 20000);
      const dbBody = root.querySelector('.panelBody') || root.querySelector('.stats');
      if (dbBody) dbBody.after(dbBanner);
      else root.appendChild(dbBanner);
    }
  },

  showDisciplineTooltip(hudRoot, anchorEl) {
    // Toggle off if already showing
    const existing = hudRoot.querySelector(".discipline-tooltip");
    if (existing) { existing.remove(); return; }

    const session = Store.getActiveSession();
    const score = session?.disciplineScore ?? 100;
    const penalties = session?.disciplinePenalties || [];

    const tip = document.createElement("div");
    tip.className = "discipline-tooltip";
    tip.style.cssText = `
      position: absolute; top: 100%; right: 0; margin-top: 6px;
      background: #1e293b; border: 1px solid rgba(139,92,246,0.3);
      border-radius: 8px; padding: 12px 14px; width: 240px;
      box-shadow: 0 8px 24px rgba(0,0,0,0.5); z-index: 100;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      pointer-events: auto;
    `;

    let penaltyHtml = "";
    if (penalties.length === 0) {
      penaltyHtml = `<div style="color:#64748b; font-size:11px; padding:4px 0;">No penalties this session. Perfect discipline!</div>`;
    } else {
      penaltyHtml = penalties.map(p => {
        const reasonStr = p.reasons.map(r => {
          if (r.startsWith("FOMO")) return "FOMO (rapid entry)";
          if (r.startsWith("Oversizing")) return "Oversized position";
          if (r === "No Strategy") return "No strategy tagged";
          if (r === "No Stop Loss Defined") return "No stop loss";
          if (r.startsWith("Stop Violated")) return "Stop loss violated";
          if (r.startsWith("Early Exit")) return "Early exit";
          return r;
        }).join(", ");
        return `<div style="display:flex; justify-content:space-between; align-items:center; padding:3px 0;">
          <span style="color:#94a3b8; font-size:11px;">${reasonStr}</span>
          <span style="color:#ef4444; font-size:11px; font-weight:600; white-space:nowrap;">-${p.penalty}</span>
        </div>`;
      }).join("");
    }

    tip.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
        <span style="color:#f8fafc; font-size:12px; font-weight:600;">Discipline Breakdown</span>
        <span style="color:#64748b; font-size:11px;">Started at 100</span>
      </div>
      ${penaltyHtml}
      <div style="border-top:1px solid rgba(255,255,255,0.06); margin-top:6px; padding-top:6px; display:flex; justify-content:space-between;">
        <span style="color:#94a3b8; font-size:11px; font-weight:600;">Current Score</span>
        <span style="color:${score >= 80 ? '#10b981' : score >= 50 ? '#eab308' : '#ef4444'}; font-size:13px; font-weight:700;">${score}</span>
      </div>
    `;

    // Append inside the stat element (position: relative)
    const statParent = anchorEl.closest(".stat.discipline");
    if (statParent) {
      statParent.style.position = "relative";
      statParent.appendChild(tip);
    } else {
      hudRoot.appendChild(tip);
    }

    // Close on outside click (delayed to avoid catching this click)
    setTimeout(() => {
      const closeHandler = (e) => {
        if (!tip.contains(e.target) && !anchorEl.contains(e.target)) {
          tip.remove();
          document.removeEventListener("click", closeHandler, true);
        }
      };
      document.addEventListener("click", closeHandler, true);
    }, 50);
  },

  showResetModal() {
    const overlay = document.createElement("div");
    overlay.className = "confirm-modal-overlay";
    const isShadow = Store.isShadowMode();
    const duration = Store.getSessionDuration();
    const summary = Store.getSessionSummary();

    const title = isShadow ? "Reset Shadow session?" : "Reset current session?";
    const desc = isShadow
      ? "This will clear your shadow session stats and start fresh.<br>Your real trade history and past sessions will not be deleted."
      : "This will clear current session stats and start a fresh run.<br>Your trade history and past sessions will not be deleted.";

    overlay.innerHTML = `
            <div class="confirm-modal">
                <h3>${title}</h3>
                <p>${desc}</p>
                ${
                  summary && summary.tradeCount > 0
                    ? `
                    <div style="background:rgba(20,184,166,0.1); border:1px solid rgba(20,184,166,0.2); border-radius:8px; padding:10px; margin:12px 0; font-size:11px;">
                        <div style="display:flex; justify-content:space-between; margin-bottom:6px;">
                            <span style="color:#64748b;">Duration</span>
                            <span style="color:#f8fafc; font-weight:600;">${duration} min</span>
                        </div>
                        <div style="display:flex; justify-content:space-between; margin-bottom:6px;">
                            <span style="color:#64748b;">Trades</span>
                            <span style="color:#f8fafc; font-weight:600;">${summary.tradeCount}</span>
                        </div>
                        <div style="display:flex; justify-content:space-between; margin-bottom:6px;">
                            <span style="color:#64748b;">Win Rate</span>
                            <span style="color:#10b981; font-weight:600;">${summary.winRate}%</span>
                        </div>
                        <div style="display:flex; justify-content:space-between;">
                            <span style="color:#64748b;">P&L</span>
                            <span style="color:${summary.realized >= 0 ? "#10b981" : "#ef4444"}; font-weight:600;">${summary.realized >= 0 ? "+" : ""}${summary.realized.toFixed(4)} SOL</span>
                        </div>
                    </div>
                `
                    : ""
                }
                ${!FeatureManager.isElite(Store.state) ? `
                <div id="reset-modal-upgrade" style="display:flex;align-items:center;gap:8px;padding:10px 12px;margin:12px 0 0;background:rgba(139,92,246,0.06);border:1px solid rgba(139,92,246,0.15);border-radius:8px;cursor:pointer;transition:background 0.2s;" data-testid="reset-modal-upgrade">
                    <div style="flex:1;">
                        <div style="font-size:11px;font-weight:700;color:#a78bfa;">Want deeper session insights?</div>
                        <div style="font-size:10px;color:#64748b;margin-top:2px;">Elite tracks discipline, tilt patterns, and gives you an AI debrief after every session.</div>
                    </div>
                    <span style="font-size:11px;color:#facc15;font-weight:700;white-space:nowrap;">Get Elite &#8594;</span>
                </div>
                ` : ''}
                <div class="confirm-modal-buttons">
                    <button class="confirm-modal-btn cancel" data-testid="reset-modal-cancel">Cancel</button>
                    <button class="confirm-modal-btn confirm" data-testid="reset-modal-confirm">Reset session</button>
                </div>
            </div>
        `;
    OverlayManager.getContainer().appendChild(overlay);

    overlay.querySelector(".cancel").onclick = () => overlay.remove();
    const upgradeBtn = overlay.querySelector("#reset-modal-upgrade");
    if (upgradeBtn) {
      upgradeBtn.onclick = () => {
        overlay.remove();
        Paywall.showUpgradeModal('session_reset_upgrade');
      };
    }
    overlay.querySelector(".confirm").onclick = async () => {
      // Behavioral experiment assignment at session close (COACH-04)
      try {
        const { BehavioralExperiments } = await import('../core/behavioral-experiments.js');
        const sessionData = Store.getActiveSession();
        const alerts = sessionData?.activeAlerts || [];
        if (alerts.length > 0) {
          const typeCounts = {};
          alerts.forEach(a => { typeCounts[a.type] = (typeCounts[a.type] || 0) + 1; });
          const topType = Object.entries(typeCounts).sort((a, b) => b[1] - a[1])[0]?.[0];
          if (topType) BehavioralExperiments.assign(topType.toLowerCase());
        }
        const pnl = sessionData?.realized ?? sessionData?.realizedPnlSol ?? 0;
        const trades = Store.getActiveTrades();
        const tradeList = Object.values(trades || {});
        const wins = tradeList.filter(t => (t.realizedPnl ?? t.pnl ?? 0) > 0).length;
        const winRate = tradeList.length > 0 ? wins / tradeList.length : 0;
        BehavioralExperiments.recordResult(pnl, winRate);
      } catch (_) {}

      // Pattern naming prompt at session close (COACH-05)
      try {
        const { PatternNamer } = await import('../core/pattern-namer.js');
        const sessionData = Store.getActiveSession();
        const alerts = sessionData?.activeAlerts || [];
        const types = [...new Set(alerts.map(a => a.type?.toLowerCase()).filter(Boolean))];
        const unnamed = types.filter(t => !PatternNamer.getName(t));
        if (unnamed.length > 0 && overlay.querySelector('.confirm-modal')) {
          const namingDiv = document.createElement('div');
          namingDiv.style.cssText = 'text-align:left;padding:10px;margin-top:8px;border:1px solid rgba(245,158,11,0.2);border-radius:8px;background:rgba(245,158,11,0.05);';
          const triggerDisplay = unnamed[0].toUpperCase().replace(/_/g, ' ');
          namingDiv.innerHTML = `
            <div style="font-size:11px;color:#94a3b8;margin-bottom:4px;">Name your pattern: You experienced <strong style="color:#f59e0b;">${triggerDisplay}</strong></div>
            <input type="text" class="pattern-name-input" placeholder="e.g. The Revenge Trade" style="width:100%;padding:6px 8px;background:#161b22;border:1px solid rgba(245,158,11,0.3);border-radius:4px;color:#f8fafc;font-size:11px;outline:none;box-sizing:border-box;">
            <button class="pattern-save-btn" style="margin-top:4px;padding:4px 12px;background:rgba(245,158,11,0.15);border:1px solid rgba(245,158,11,0.3);color:#f59e0b;border-radius:4px;font-size:10px;cursor:pointer;">Save Name</button>
          `;
          const input = namingDiv.querySelector('.pattern-name-input');
          input.addEventListener('keydown', (e) => { e.stopPropagation(); });
          namingDiv.querySelector('.pattern-save-btn').addEventListener('click', () => {
            const name = input.value.trim();
            if (name) { PatternNamer.setName(unnamed[0], name); namingDiv.remove(); }
          });
          overlay.querySelector('.confirm-modal').appendChild(namingDiv);
        }
      } catch (_) {}

      // Capture position state BEFORE session reset (which clears positions)
      const positionsBeforeReset = Store.getActivePositions() || {};
      const hasOpenBeforeReset = Object.values(positionsBeforeReset).some(
        (p) => p && Number(p.qtyTokens) > 0
      );

      // Record trial session if trial is active (BEFORE starting new session)
      let trialExpired = false;
      if (Trial.isActive()) {
        const result = await Trial.recordSessionStart();
        trialExpired = result.expired || false;
      }

      // Use the new session management (mode-aware)
      await Store.startNewSession({ shadow: isShadow });

      // Clear positions for the active mode
      if (isShadow) {
        Store.state.shadowPositions = {};
      } else {
        Store.state.positions = {};
      }
      await Store.save();

      // Clear markers from chart
      window.postMessage({ __paper: true, type: "PAPER_CLEAR_MARKERS" }, window.location.origin);

      // Trigger update through HUD
      if (window.ZeroHUD && window.ZeroHUD.updateAll) {
        window.ZeroHUD.updateAll();
      }
      overlay.remove();

      // Show trial expired modal — position-aware gate
      if (trialExpired) {
        if (hasOpenBeforeReset) {
          Store.state.settings._pendingTrialExpiredModal = true;
          await Store.save();
          console.log('[Trial] Expiry modal deferred — open positions present at reset time');
        } else {
          Paywall.showTrialExpiredModal();
        }
      } else {
        // MANDATORY secondary check — offline-expiry path.
        // The user's trial may have expired BETWEEN sessions (Trial.isActive() returns false
        // so recordSessionStart() was never called, trialExpired stays false — but trial IS expired).
        try {
          const status = Store.getTrialStatus?.() || {};
          if (
            status.expired === true &&
            hasOpenBeforeReset &&
            !Store.state.settings._pendingTrialExpiredModal
          ) {
            Store.state.settings._pendingTrialExpiredModal = true;
            await Store.save();
            console.log('[Trial] Expiry modal deferred (offline-expiry path) — trial already expired, open positions present');
            try { analytics.track(EVENTS.TRIAL_EXPIRED, { days_used: 7 }); } catch (_) {}
          }
        } catch (e) {
          console.warn('[Trial] Offline-expiry secondary check failed:', e);
        }
      }

      // Post-session nudge: free users who have never started a trial and had at least 1 trade
      // eslint-disable-next-line no-restricted-syntax -- preview-ok: post-session nudge for free users (preview users excluded by Trial.hasBeenUsed semantics)
      if (!Store.isElite() && !Trial.hasBeenUsed()) {
        const summary = Store.getSessionSummary();
        if (summary && summary.tradeCount > 0) {
          setTimeout(() => EliteNudge.showPostSessionNudge(), 800);
        }
      }
    };
  },

  showDisciplineInfoModal() {
    const overlay = document.createElement("div");
    overlay.className = "confirm-modal-overlay";
    overlay.style.zIndex = "2147483648";
    overlay.innerHTML = `
                <div class="confirm-modal" style="max-width:380px; text-align:center;">
                    <h3>Discipline scoring</h3>
                    <p style="font-size:13px; line-height:1.6; color:#94a3b8; margin-bottom:16px;">
                        Discipline scoring analyzes how consistently you follow your plan and manage risk. Available in Elite.
                    </p>
                    <div class="confirm-modal-buttons" style="justify-content:center;">
                        <button class="confirm-modal-btn cancel">Close</button>
                    </div>
                </div>
            `;
    OverlayManager.getContainer().appendChild(overlay);
    overlay.querySelector(".cancel").onclick = () => overlay.remove();
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) overlay.remove();
    });
  },

  showSettingsModal() {
    SettingsPanel.show();
  },

  updateTradeList(container) {
    const session = Store.getActiveSession();
    const tradesMap = Store.getActiveTrades();
    const trades = session.trades || [];
    const tradeObjs = trades
      .map((id) => tradesMap[id])
      .filter((t) => t)
      .reverse();

    let html = "";
    tradeObjs.forEach((t) => {
      // Normalize side: ENTRY->BUY, EXIT->SELL
      const side = t.side === "ENTRY" ? "BUY" : t.side === "EXIT" ? "SELL" : t.side;
      const isBuy = side === "BUY";
      let valStr = "";
      let pnlClass = "muted";

      if (isBuy) {
        valStr = `${t.solAmount?.toFixed(3) || "0.1"} SOL`;
      } else {
        const isWin = (t.realizedPnlSol || 0) > 0;
        pnlClass = isWin ? "buy" : t.realizedPnlSol < 0 ? "sell" : "muted";
        valStr =
          (t.realizedPnlSol
            ? (t.realizedPnlSol > 0 ? "+" : "") + t.realizedPnlSol.toFixed(4)
            : "0.00") + " SOL";
      }

      // Format market cap
      const mc = t.marketCapUsdAtFill || t.marketCap || 0;
      let mcStr = "";
      if (mc > 0) {
        if (mc >= 1000000000) {
          mcStr = `$${(mc / 1000000000).toFixed(2)}B`;
        } else if (mc >= 1000000) {
          mcStr = `$${(mc / 1000000).toFixed(2)}M`;
        } else if (mc >= 1000) {
          mcStr = `$${(mc / 1000).toFixed(1)}K`;
        } else {
          mcStr = `$${mc.toFixed(0)}`;
        }
      }

      html += `
                <div class="tradeRow">
                    <div class="muted" style="font-size:9px;">${new Date(t.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</div>
                    <div class="tag ${side.toLowerCase()}">${side}</div>
                    <div style="flex:1;">
                        <div>${t.symbol}</div>
                    </div>
                    <div class="${pnlClass}" style="text-align:right;">
                        ${valStr}${mcStr ? ` <span class="muted" style="font-size:9px;opacity:0.8;">@ ${mcStr}</span>` : ""}
                    </div>
                </div>
            `;
    });
    container.innerHTML =
      html || '<div style="padding:10px;color:#64748b;text-align:center;">No trades yet</div>';
  },

  updatePositionsPanel(root) {
    const activePositions = Store.getActivePositions();
    const positions = Object.values(activePositions || {}).filter((p) => p.qtyTokens > 0);
    const listEl = root.querySelector('[data-k="positionsList"]');
    const toggleIcon = root.querySelector(".positionsToggle");
    const countEl = root.querySelector('[data-k="positionCount"]');

    // Update count badge
    if (countEl) {
      countEl.textContent = `(${positions.length})`;
    }

    // Update toggle icon
    if (toggleIcon) {
      toggleIcon.textContent = positionsExpanded ? "▲" : "▼";
      toggleIcon.classList.toggle("expanded", positionsExpanded);
    }

    // Show/hide list
    if (listEl) {
      listEl.style.display = positionsExpanded ? "block" : "none";
      if (positionsExpanded) {
        listEl.innerHTML = this.renderPositionRows(positions);
      }
    }
  },

  renderPositionRows(positions) {
    if (positions.length === 0) {
      return '<div class="noPositions">No open positions</div>';
    }

    const solUsd = Trading.getSolPrice();
    const currentToken = TokenDetector.getCurrentToken();

    return positions
      .map((pos) => {
        const isCurrentPos = currentToken?.mint && pos.mint === currentToken.mint;
        const currentMC = isCurrentPos ? (Market.marketCap || 0) : (pos.lastMarketCapUsd || 0);
        const entryMC = pos.entryMarketCapUsdReference || 0;
        const totalSolSpent = pos.totalSolSpent || 0;

        // Prefer MC ratio for PnL (more accurate for memecoins)
        let pnl = 0;
        let pnlPct = 0;
        if (entryMC > 0 && currentMC > 0 && totalSolSpent > 0) {
          const mcRatio = currentMC / entryMC;
          const currentValueSol = totalSolSpent * mcRatio;
          pnl = currentValueSol - totalSolSpent;
          pnlPct = (mcRatio - 1) * 100;
        } else {
          const currentPrice = pos.lastPriceUsd || pos.lastMarkPriceUsd || pos.avgCostUsdPerToken || 0;
          const currentValueUsd = pos.qtyTokens * currentPrice;
          const unrealizedPnlUsd = currentValueUsd - (pos.costBasisUsd || 0);
          pnl = solUsd > 0 ? unrealizedPnlUsd / solUsd : 0;
          pnlPct = pos.costBasisUsd > 0 ? (unrealizedPnlUsd / pos.costBasisUsd) * 100 : 0;
        }
        const isPositive = pnl >= 0;

        return `
                <div class="positionRow">
                    <div class="positionInfo">
                        <div class="positionSymbol">${pos.symbol || "UNKNOWN"}</div>
                        <div class="positionDetails">
                            <span class="positionQty">${Trading.fmtSol(totalSolSpent)} SOL invested</span>
                            <span class="positionPrices">MC: ${this.formatMC(entryMC)} → ${this.formatMC(currentMC)}</span>
                        </div>
                    </div>
                    <div class="positionPnl ${isPositive ? "positive" : "negative"}">
                        <div class="pnlValue">${isPositive ? "+" : ""}${Trading.fmtSol(pnl)} SOL</div>
                        <div class="pnlPct">${isPositive ? "+" : ""}${pnlPct.toFixed(1)}%</div>
                    </div>
                    <div class="quickSellBtns">
                        <button class="qSellBtn" data-act="quickSell" data-mint="${pos.mint}" data-pct="25" data-testid="position-sell-25pct">25%</button>
                        <button class="qSellBtn" data-act="quickSell" data-mint="${pos.mint}" data-pct="50" data-testid="position-sell-50pct">50%</button>
                        <button class="qSellBtn" data-act="quickSell" data-mint="${pos.mint}" data-pct="100" data-testid="position-sell-100pct">100%</button>
                    </div>
                </div>
            `;
      })
      .join("");
  },

  formatQty(n) {
    if (!n || n <= 0) return "0";
    if (n >= 1000000000) return (n / 1000000000).toFixed(2) + "B";
    if (n >= 1000000) return (n / 1000000).toFixed(2) + "M";
    if (n >= 1000) return (n / 1000).toFixed(2) + "K";
    if (n >= 1) return n.toFixed(2);
    return n.toFixed(6);
  },

  formatMC(mc) {
    if (!mc || mc <= 0) return "$0";
    if (mc >= 1000000000) return "$" + (mc / 1000000000).toFixed(2) + "B";
    if (mc >= 1000000) return "$" + (mc / 1000000).toFixed(2) + "M";
    if (mc >= 1000) return "$" + (mc / 1000).toFixed(1) + "K";
    return "$" + mc.toFixed(0);
  },

  formatPrice(p) {
    if (!p || p <= 0) return "0.00";
    if (p >= 1) return p.toFixed(4);
    if (p >= 0.0001) return p.toFixed(6);
    // For micro-cap tokens (e.g. $0.0000418), show full decimal instead of scientific notation
    const leadingZeros = Math.floor(-Math.log10(p));
    return p.toFixed(leadingZeros + 3);
  },

  async executeQuickSell(mint, pct) {
    const positions = Store.getActivePositions();
    const pos = positions[mint];
    if (!pos) {
      console.error("[PnlHud] Position not found for mint:", mint);
      return;
    }

    // Find the token info for this position
    const tokenInfo = { symbol: pos.symbol, mint: pos.mint };

    // Execute sell through Trading module
    const result = await Trading.sell(pct, "Quick Sell", tokenInfo);

    if (result.success) {
      console.log(`[PnlHud] Quick sell ${pct}% of ${pos.symbol} successful`);

      // Draw SELL marker on chart
      if (result.trade && result.trade.id) {
        const activeTrades = Store.getActiveTrades();
        const fullTrade =
          activeTrades && activeTrades[result.trade.id]
            ? activeTrades[result.trade.id]
            : Store.state.fills
              ? Store.state.fills.find((f) => f.id === result.trade.id)
              : null;
        if (fullTrade) {
          const bridgeTrade = {
            ...fullTrade,
            side:
              fullTrade.side === "ENTRY"
                ? "BUY"
                : fullTrade.side === "EXIT"
                  ? "SELL"
                  : fullTrade.side,
            priceUsd: fullTrade.fillPriceUsd || fullTrade.priceUsd,
            marketCap: fullTrade.marketCapUsdAtFill || fullTrade.marketCap,
          };
          window.postMessage({ __paper: true, type: "PAPER_DRAW_MARKER", trade: bridgeTrade }, window.location.origin);
        }
      }

      // Update UI
      if (window.ZeroHUD && window.ZeroHUD.updateAll) {
        window.ZeroHUD.updateAll();
      }
    } else {
      console.error("[PnlHud] Quick sell failed:", result.error);
    }
  },
};
