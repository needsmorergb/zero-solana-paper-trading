import { Store } from '../store.js';
import { OverlayManager } from './overlay.js';
import { Trading } from '../core/trading.js';
import { TokenDetector } from './token-detector.js';
import { IDS } from './ids.js';
import { FeatureManager } from '../featureManager.js';
import { Paywall } from './paywall.js';
import { Market } from '../core/market.js';
import { ICONS } from './icons.js';
import { NarrativeTrust } from '../core/narrative-trust.js';
import { MarketContextRenderer } from './market-context-renderer.js';
import { CoachingEvaluator } from '../core/coaching-evaluator.js';
import { CoachingBanner } from './coaching-banner.js';
import { CoachingFeedback } from '../core/coaching-feedback.js';
import { Analytics } from '../core/analytics.js';

function px(n) { return n + 'px'; }
function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }

export const BuyHud = {
    // UI State
    buyHudTab: 'buy',
    buyHudEdit: false,
    tradePlanExpanded: false,
    lastEmotionTradeId: null, // Debounce: one prompt per trade

    // Market Context state (Elite Paper Mode)
    marketContextExpanded: false,
    marketContextTab: 'summary',
    _ntSubscribed: false,

    // State for reuse
    makeDraggableRef: null,

    mountBuyHud(makeDraggable, force = false) {
        if (makeDraggable) this.makeDraggableRef = makeDraggable;
        const dragger = makeDraggable || this.makeDraggableRef;

        // Subscribe to NarrativeTrust updates whenever Market Context is visible (once).
        // Phase 38 acquisition strategy (2026-05-04): MARKET_CONTEXT moved from elite → free,
        // so free users get live Trust Score updates in-DEX. The subscription used to gate on
        // isEliteModeActive — that's now incorrect because the panel renders for all tiers.
        if (!this._ntSubscribed && FeatureManager.resolveFlags(Store.state, 'MARKET_CONTEXT').visible) {
            NarrativeTrust.subscribe(() => this._refreshFullMarketContext());
            this._ntSubscribed = true;
        }

        const container = OverlayManager.getContainer();
        const rootId = IDS.buyHud;
        let root = container.querySelector('#' + rootId);

        if (!Store.state.settings.enabled) {
            if (root) root.style.display = 'none';
            return;
        }
        if (root) root.style.display = '';

        if (!root) {
            root = document.createElement('div');
            root.id = rootId;
            root.setAttribute('data-testid', 'buy-hud');
            root.className = Store.state.settings.buyHudDocked ? 'docked' : 'floating';
            if (!Store.state.settings.buyHudDocked) {
                const safeX = window.innerWidth - 340;
                root.style.left = px(safeX > 0 ? safeX : 20);
                root.style.top = '100px';
                root.style.right = 'auto';
            }
            container.appendChild(root);
            this.renderBuyHudContent(root, dragger);
            this.setupBuyHudInteractions(root);
            // Pre-session contracting (BEHV-10) — fire on FIRST HUD mount, not on
            // first BUY click. Asking mid-trade-attempt interrupts entry timing.
            this._maybePromptSessionContract(root);
        } else if (force) {
            // Full re-render requested (e.g. tab switch)
            this.renderBuyHudContent(root, dragger);
        } else {
            // Just update dynamic data (price tick)
            this.refreshMarketContext(root);
        }
    },

    refreshMarketContext(root) {
        // Whenever Market Context is visible (free OR elite per Phase 38 reframe),
        // partial updates land via _refreshFullMarketContext through the NarrativeTrust
        // subscription wired in mountBuyHud. Skip the heavy innerHTML re-render here.
        const mcFlags = FeatureManager.resolveFlags(Store.state, 'MARKET_CONTEXT');
        if (mcFlags.visible && !mcFlags.gated) {
            // Subscription handles the data refresh; still apply env/risk overlays below
        } else {
            const container = root.querySelector('.market-context-container');
            if (container) {
                container.innerHTML = this.renderMarketContext().replace('<div class="market-context-container" style="margin-bottom:12px;">', '').replace(/<\/div>\s*$/, '');
            }
        }
        // Environmental cues + risk state (BEHV-12, UI-02)
        this._applyEnvironmentalCues(root);
        this._applyRiskState(root);
        this._updateRiskIndicator(root);
    },

    _refreshFullMarketContext() {
        const container = OverlayManager.getContainer();
        if (!container) return;
        const root = container.querySelector('#' + IDS.buyHud);
        if (!root) return;

        const summaryEl = root.querySelector('.sh-trust-summary');
        if (summaryEl) summaryEl.outerHTML = MarketContextRenderer.renderTrustSummary();

        const signalsEl = root.querySelector('.sh-signals');
        if (signalsEl) signalsEl.outerHTML = MarketContextRenderer.renderSignals();

        if (this.marketContextExpanded) {
            const tabContent = root.querySelector('[data-tab-content]');
            if (tabContent) tabContent.innerHTML = MarketContextRenderer.renderTabContent(this.marketContextTab);
        }
    },

    renderBuyHudContent(root, makeDraggable) {
        // Re-render inner HTML based on active tab
        const isBuy = this.buyHudTab === 'buy';
        const actionText = isBuy ? "ZERØ BUY" : "ZERØ SELL";
        const actionClass = isBuy ? "action" : "action sell";
        const label = isBuy ? "Amount (SOL)" : "Amount (%)";

        // PRESERVE INPUT VALUES
        const oldField = root.querySelector('input[data-k="field"]');
        const oldVal = oldField ? oldField.value : '';

        root.innerHTML = `
            <div class="panel" data-testid="buy-hud-panel">
                <div class="panelHeader" data-testid="buy-hud-header">
                    <div class="panelTitle" data-testid="buy-hud-title"><span class="dot"></span> ZERØ TRADE</div>
                    <div class="panelBtns" data-testid="buy-hud-header-btns">
                        <button class="btn" data-act="edit" data-testid="buy-hud-btn-edit">${this.buyHudEdit ? 'Done' : 'Edit'}</button>
                        <button class="btn" data-act="dock" data-testid="buy-hud-btn-dock">${Store.state.settings.buyHudDocked ? 'Float' : 'Dock'}</button>
                    </div>
                </div>
                <div class="tabs" data-testid="buy-hud-tabs">
                    <div class="tab ${isBuy ? 'active' : ''}" data-act="tab-buy" data-testid="buy-hud-tab-buy">Buy</div>
                    <div class="tab ${!isBuy ? 'active' : ''}" data-act="tab-sell" data-testid="buy-hud-tab-sell">Sell</div>
                </div>
                <div class="body" data-testid="buy-hud-body">
                    ${this.renderMarketContext()}
                    <div class="fieldLabel">${label}</div>
                    <input class="field" type="text" inputmode="decimal" data-k="field" placeholder="0.0" value="${oldVal}" data-testid="buy-hud-input-amount">

                    <div class="quickRow" data-testid="buy-hud-quick-row">
                        ${this.renderQuickButtons(isBuy)}
                    </div>

                    ${isBuy ? `
                    <div class="strategyRow">
                         <div class="fieldLabel">Context / Strategy</div>
                         <select class="strategySelect" data-k="strategy" data-testid="buy-hud-strategy-select">
                            ${(Store.state.settings.strategies || ["Trend"]).map(s => `<option value="${s}">${s}</option>`).join('')}
                         </select>
                    </div>
                    ${this.renderTradePlanFields()}
                    ` : ''}

                    ${this.renderPreTradeZone()}
                    <div class="alert-slot" data-testid="alert-slot"></div>
                    <button class="${actionClass}" data-act="action" data-testid="buy-hud-btn-action">${actionText}</button>
                    <div class="status" data-k="status" data-testid="buy-hud-status">Ready to trade</div>
                </div>
            </div>
        `;

        // Re-bind drag listeners since we replaced the DOM
        this.bindHeaderDrag(root, makeDraggable);
    },

    renderQuickButtons(isBuy) {
        const values = isBuy
            ? Store.state.settings.quickBuySols
            : Store.state.settings.quickSellPcts;

        if (this.buyHudEdit) {
            return values.map((v, i) => `
                <input class="qbtn-edit" type="text" inputmode="decimal"
                       data-idx="${i}" data-edit="quick"
                       value="${v}" placeholder="${v}" data-testid="buy-hud-quick-edit-${i}">
            `).join('');
        }

        return values.map(v => `
            <button class="qbtn" data-act="quick" data-val="${v}" data-testid="buy-hud-quick-btn-${v}">${v}${isBuy ? ' SOL' : '%'}</button>
        `).join('');
    },

    _saveQuickButtonEdits(root) {
        const isBuy = this.buyHudTab === 'buy';
        const inputs = root.querySelectorAll('input[data-edit="quick"]');
        const newValues = [];

        inputs.forEach(input => {
            let val = parseFloat(input.value);
            if (!isNaN(val) && val > 0) {
                if (!isBuy) val = Math.min(Math.max(val, 1), 100);
                newValues.push(val);
            }
        });

        if (newValues.length > 0) {
            if (isBuy) {
                Store.state.settings.quickBuySols = newValues;
            } else {
                Store.state.settings.quickSellPcts = newValues;
            }
            Store.save();
        }
    },

    bindHeaderDrag(root, makeDraggable) {
        const header = root.querySelector('.panelHeader');
        if (!header || !makeDraggable) return;

        makeDraggable(header, (dx, dy) => {
            if (Store.state.settings.buyHudDocked) return;
            const s = Store.state.settings;

            // Initialize pos if it doesn't exist yet (first drag)
            if (!s.buyHudPos) {
                const rect = root.getBoundingClientRect();
                s.buyHudPos = { x: rect.left, y: rect.top };
            }

            s.buyHudPos.x = clamp(s.buyHudPos.x + dx, 0, window.innerWidth - 300);
            s.buyHudPos.y = clamp(s.buyHudPos.y + dy, 34, window.innerHeight - 300);

            root.style.setProperty('left', px(s.buyHudPos.x), 'important');
            root.style.setProperty('top', px(s.buyHudPos.y), 'important');
            root.style.setProperty('right', 'auto', 'important');
        }, async () => {
            if (!Store.state.settings.buyHudDocked) await Store.save();
        });
    },

    setupBuyHudInteractions(root) {
        // Prevent key events from bubbling to the host page (e.g. platform hotkeys)
        root.addEventListener('keydown', (e) => {
            if (e.target.matches('input, select, textarea')) {
                e.stopPropagation();
            }
        });

        // Persist trade-plan fields on every keystroke so values survive any
        // re-render (collapse, tab switch, market tick). Delegation is bound
        // once to `root`, which is reused across mountBuyHud calls.
        root.addEventListener('input', (e) => {
            if (e.target.matches('[data-k="target"], [data-k="stopLoss"], [data-k="thesis"]')) {
                this.savePendingPlan(root);
            }
        });

        root.addEventListener('click', async (e) => {
            const t = e.target;
            if (t.matches('input') || t.matches('select')) return;

            const actEl = t.closest('[data-act]');
            if (!actEl) return;
            const act = actEl.getAttribute('data-act');

            e.preventDefault();

            if (act === 'dock') {
                Store.state.settings.buyHudDocked = !Store.state.settings.buyHudDocked;
                await Store.save();
                this.updateBuyHud();
            }
            if (act === 'tab-buy') {
                if (this.buyHudEdit) { this._saveQuickButtonEdits(root); this.buyHudEdit = false; }
                this.buyHudTab = 'buy';
                this.mountBuyHud(null, true);
            }
            if (act === 'tab-sell') {
                if (this.buyHudEdit) { this._saveQuickButtonEdits(root); this.buyHudEdit = false; }
                this.buyHudTab = 'sell';
                this.mountBuyHud(null, true);
            }
            if (act === 'quick') {
                if (this.buyHudEdit) return; // Don't execute during edit mode
                const val = actEl.getAttribute('data-val');
                const field = root.querySelector('input[data-k="field"]');
                if (field) {
                    field.value = val;
                    await this.executeTrade(root);
                }
            }
            if (act === 'action') {
                await this.executeTrade(root);
            }
            if (act === 'upgrade-plan') {
                Paywall.showUpgradeModal('TRADE_PLAN');
            }
            if (act === 'upgrade-market-context') {
                Paywall.showUpgradeModal('MARKET_CONTEXT');
            }
            if (act === 'edit') {
                if (this.buyHudEdit) this._saveQuickButtonEdits(root);
                this.buyHudEdit = !this.buyHudEdit;
                this.mountBuyHud(null, true);
            }
            if (act === 'toggle-plan') {
                // Persist any in-progress plan input before collapsing — otherwise
                // typed values vanish on re-render and the trade is mis-scored as
                // "No stop loss" because pendingPlan is still empty at execute time.
                if (this.tradePlanExpanded) this.savePendingPlan(root);
                this.tradePlanExpanded = !this.tradePlanExpanded;
                this.mountBuyHud(null, true);
            }
            if (act === 'toggle-market-context') {
                this.marketContextExpanded = !this.marketContextExpanded;
                const body = root.querySelector('[data-body="marketContext"]');
                if (body) body.classList.toggle('collapsed');
                const chevron = actEl.querySelector('.sh-section-chevron');
                if (chevron) chevron.classList.toggle('expanded');
                // Re-render tab content on expand so stale "Fetching context data..."
                // is replaced with whatever data has loaded since the panel was collapsed.
                if (this.marketContextExpanded) {
                    const tabContent = root.querySelector('.zero-market-context [data-tab-content]');
                    if (tabContent) tabContent.innerHTML = MarketContextRenderer.renderTabContent(this.marketContextTab);
                }
            }
            if (act === 'mc-tab') {
                const tab = actEl.getAttribute('data-tab');
                this.marketContextTab = tab;
                root.querySelectorAll('.zero-market-context .sh-tab').forEach(el => {
                    el.classList.toggle('active', el.getAttribute('data-tab') === tab);
                });
                const tabContent = root.querySelector('.zero-market-context [data-tab-content]');
                if (tabContent) tabContent.innerHTML = MarketContextRenderer.renderTabContent(tab);
            }
        });

        // Signal dot tooltips
        MarketContextRenderer.bindSignalTooltips(root);
    },

    showEmotionSelector(tradeId) {
        const emoFlags = FeatureManager.resolveFlags(Store.state, 'EMOTION_TRACKING');
        if (!emoFlags.enabled || Store.state.settings.showJournal === false) return;

        // Debounce: one prompt per trade ID
        if (!tradeId || tradeId === this.lastEmotionTradeId) return;
        this.lastEmotionTradeId = tradeId;

        const container = OverlayManager.getContainer();
        const existing = container.querySelector('.emotion-modal-overlay');
        if (existing) existing.remove();

        const overlay = document.createElement('div');
        overlay.className = 'emotion-modal-overlay';

        // Override styles for non-intrusive look
        overlay.style.position = 'fixed';
        overlay.style.zIndex = '2147483647';
        overlay.style.background = 'transparent'; // No dimming
        overlay.style.width = '100vw';
        overlay.style.height = '100vh';
        overlay.style.pointerEvents = 'none'; // Background doesn't block clicks
        overlay.style.display = 'flex';
        overlay.style.flexDirection = 'column';
        overlay.style.fontFamily = "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";

        const emotions = [
            { id: 'calm', label: 'Calm', icon: ICONS.EMO_CALM },
            { id: 'anxious', label: 'Anxious', icon: ICONS.EMO_ANXIOUS },
            { id: 'excited', label: 'Excited', icon: ICONS.EMO_EXCITED },
            { id: 'angry', label: 'Angry/Rev', icon: ICONS.EMO_ANGRY },
            { id: 'bored', label: 'Bored', icon: ICONS.EMO_BORED },
            { id: 'confident', label: 'Confident', icon: ICONS.EMO_CONFIDENT }
        ];

        overlay.innerHTML = `
            <div class="emotion-modal" style="position:absolute; pointer-events:auto; box-shadow: 0 10px 25px rgba(0,0,0,0.5); border: 1px solid rgba(20,184,166,0.2); width:320px;">
                <div class="emotion-title">POST-TRADE CHECK</div>
                <div class="emotion-subtitle">How are you feeling right now?</div>
                <div class="emotion-grid">
                    ${emotions.map(e => `
                        <button class="emotion-btn" data-emo="${e.id}" data-testid="emotion-btn-${e.id}">
                            <span class="emotion-icon">${e.icon}</span> ${e.label}
                        </button>
                    `).join('')}
                </div>
                <div style="margin-top:12px; display:flex; align-items:center; justify-content:space-between; gap:10px; border-top:1px solid rgba(255,255,255,0.05); padding-top:8px;">
                     <label style="display:flex; align-items:center; gap:6px; font-size:10px; color:#64748b; cursor:pointer;">
                        <input type="checkbox" class="journal-opt-out"> Don't show again
                    </label>
                    <button class="emotion-skip" style="font-size:11px; padding:4px 8px; background:transparent; border:none; color:#94a3b8; cursor:pointer;" data-testid="emotion-skip-btn">Skip</button>
                </div>
            </div>
        `;

        // Position under Buy HUD, clamped to viewport
        const buyHud = container.querySelector('#' + IDS.buyHud);
        const modal = overlay.querySelector('.emotion-modal');
        const MODAL_W = 320;
        const MODAL_H = 260; // approx
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        if (buyHud) {
            const rect = buyHud.getBoundingClientRect();
            const left = Math.max(8, Math.min(vw - MODAL_W - 8, rect.left));
            const top = Math.max(8, Math.min(vh - MODAL_H - 8, rect.bottom + 12));
            modal.style.top = top + 'px';
            modal.style.left = left + 'px';
        } else {
            modal.style.top = Math.max(8, vh - MODAL_H - 60) + 'px';
            modal.style.left = Math.max(8, vw - MODAL_W - 24) + 'px';
        }

        // Make draggable — header area
        const titleEl = modal.querySelector('.emotion-title') || modal;
        titleEl.style.cursor = 'grab';
        titleEl.style.userSelect = 'none';
        const doc = document;
        let dragging = false, sx, sy, sl, st;
        const onMove = (e) => {
            if (!dragging) return;
            const w = modal.offsetWidth || MODAL_W;
            const h = modal.offsetHeight || MODAL_H;
            modal.style.left = Math.max(0, Math.min(vw - w, sl + e.clientX - sx)) + 'px';
            modal.style.top  = Math.max(0, Math.min(vh - h, st + e.clientY - sy)) + 'px';
        };
        const onUp = () => {
            dragging = false;
            titleEl.style.cursor = 'grab';
            doc.removeEventListener('mousemove', onMove);
            doc.removeEventListener('mouseup', onUp);
        };
        titleEl.addEventListener('mousedown', (e) => {
            if (e.target.tagName === 'BUTTON' || e.target.tagName === 'INPUT') return;
            e.preventDefault();
            dragging = true;
            titleEl.style.cursor = 'grabbing';
            sx = e.clientX; sy = e.clientY;
            sl = parseInt(modal.style.left, 10) || modal.getBoundingClientRect().left;
            st = parseInt(modal.style.top,  10) || modal.getBoundingClientRect().top;
            modal.style.transform = '';
            doc.addEventListener('mousemove', onMove);
            doc.addEventListener('mouseup', onUp);
        });

        container.appendChild(overlay);

        const close = async () => {
            if (overlay.querySelector('.journal-opt-out').checked) {
                Store.state.settings.showJournal = false;
                await Store.save();
            }
            overlay.remove();
        };

        // Auto-dismiss after 15 seconds
        const autoDismissTimeout = setTimeout(() => {
            if (overlay.isConnected) {
                overlay.remove();
            }
        }, 15000);

        overlay.querySelectorAll('.emotion-btn').forEach(btn => {
            btn.onclick = async () => {
                const emo = btn.getAttribute('data-emo');
                await Trading.tagTrade(tradeId, { emotion: emo });
                clearTimeout(autoDismissTimeout);
                close();
            };
        });

        overlay.querySelector('.emotion-skip').onclick = () => {
            clearTimeout(autoDismissTimeout);
            close();
        };
    },

    updateBuyHud() {
        const root = OverlayManager.getContainer().querySelector('#' + IDS.buyHud);
        if (!root || !Store.state) return;

        // Visibility Toggle
        if (!Store.state.settings.enabled) {
            root.style.display = 'none';
            return;
        }
        root.style.display = '';

        root.className = Store.state.settings.buyHudDocked ? "docked" : "floating";
        if (!Store.state.settings.buyHudDocked) {
            // If we have pos, use it
            const p = Store.state.settings.buyHudPos;
            if (p) {
                const maxX = window.innerWidth - 300;
                const safeX = clamp(p.x, 0, maxX > 0 ? maxX : 0);
                root.style.setProperty('left', px(safeX), 'important');
                root.style.setProperty('top', px(p.y), 'important');
                root.style.setProperty('right', 'auto', 'important');
            } else {
                // No saved pos? Keep it safe on the right edge dynamically
                const safeX = window.innerWidth - 340;
                root.style.setProperty('left', px(safeX > 0 ? safeX : 20), 'important');
                root.style.setProperty('top', '100px', 'important');
                root.style.setProperty('right', 'auto', 'important');
            }
        } else {
            root.style.left = "";
            root.style.top = "";
            root.style.right = ""; // CSS class handles docked pos
        }
    },

    renderMarketContext() {
        if (!Store.state) return '';
        const flags = FeatureManager.resolveFlags(Store.state, 'MARKET_CONTEXT');
        if (!flags.visible) return '';

        const isGated = flags.gated;

        // Free tier: show locked badge
        if (isGated) {
            return `
                <div class="market-context-container" style="margin-bottom:12px;">
                    <div class="market-badge gated" style="cursor:pointer;" data-act="upgrade-market-context">
                        ${ICONS.LOCK} MARKET CONTEXT (ELITE)
                    </div>
                </div>
            `;
        }

        // Elite tier: full market context with trust, signals, and tabbed drawer
        return `
            <div class="market-context-container zero-market-context" style="margin-bottom:12px;">
                <div class="sh-section-header" data-act="toggle-market-context">
                    <div class="sh-section-header-left">
                        <div class="sh-section-icon">${ICONS.TRUST_SHIELD}</div>
                        <div class="sh-section-title">Market Context</div>
                    </div>
                    <div class="sh-section-chevron ${this.marketContextExpanded ? 'expanded' : ''}">${ICONS.CHEVRON_DOWN}</div>
                </div>
                ${MarketContextRenderer.renderTrustSummary()}
                ${MarketContextRenderer.renderSignals()}
                <div class="sh-section-body ${this.marketContextExpanded ? '' : 'collapsed'}" data-body="marketContext">
                    ${MarketContextRenderer.renderTabs(this.marketContextTab, 'mc-tab')}
                    <div class="sh-tab-content" data-tab-content>
                        ${MarketContextRenderer.renderTabContent(this.marketContextTab)}
                    </div>
                </div>
            </div>
        `;
    },

    renderTradePlanFields() {
        if (!Store.state) return '';
        const flags = FeatureManager.resolveFlags(Store.state, 'TRADE_PLAN');
        if (!flags.visible) return '';

        const isGated = flags.gated;
        const isExpanded = this.tradePlanExpanded;
        const plan = Store.state.pendingPlan || {};

        if (!isExpanded) {
            return `
                <div class="plan-toggle" data-act="toggle-plan" data-testid="buy-hud-plan-toggle" style="display:flex; justify-content:space-between; align-items:center;">
                    <span style="display:flex; align-items:center; gap:6px;">
                        ${ICONS.TARGET} ${isGated ? 'TRADE PLAN (ELITE)' : 'ADD TRADE PLAN'}
                    </span>
                    ${ICONS.CHEVRON_DOWN}
                </div>
            `;
        }

        if (isGated) {
            return `
                <div class="trade-plan-section gated">
                    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
                        <span class="plan-title">${ICONS.TARGET} Trade Plan</span>
                        <div class="plan-collapse-arrow" data-act="toggle-plan" data-testid="buy-hud-plan-collapse">${ICONS.CHEVRON_UP}</div>
                    </div>
                    <div data-act="upgrade-plan">
                        <div class="plan-gated-badge">
                            ${ICONS.LOCK}
                            <span>TRADE PLAN (ELITE)</span>
                        </div>
                        <div class="plan-gated-hint">Define stop loss, targets & thesis</div>
                    </div>
                </div>
            `;
        }

        return `
            <div class="trade-plan-section">
                <div class="plan-header">
                    <span class="plan-title">${ICONS.TARGET} Trade Plan</span>
                    <div style="display:flex; align-items:center; gap:8px;">
                        <span class="plan-tag">ELITE</span>
                        <div class="plan-collapse-arrow" data-act="toggle-plan" data-testid="buy-hud-plan-collapse">${ICONS.CHEVRON_UP}</div>
                    </div>
                </div>
                <div class="plan-field full">
                    <label class="plan-label">Target</label>
                    <div class="plan-input-wrap">
                        <input type="text" class="plan-input" data-k="target" placeholder="50K" value="${plan.target || ''}" data-testid="buy-hud-plan-target">
                        <span class="plan-unit">MC</span>
                    </div>
                </div>
                <div class="plan-field full">
                    <label class="plan-label">Stop Loss</label>
                    <div class="plan-input-wrap">
                        <input type="text" class="plan-input" data-k="stopLoss" inputmode="decimal" placeholder="-0.05" value="${plan.stopLoss || ''}" data-testid="buy-hud-plan-stop">
                        <span class="plan-unit">SOL</span>
                    </div>
                </div>
                <div class="plan-field full">
                    <label class="plan-label">Entry Thesis <span class="optional">(optional)</span></label>
                    <textarea class="plan-textarea" data-k="thesis" placeholder="Why are you taking this trade?" rows="2" data-testid="buy-hud-plan-thesis">${plan.thesis || ''}</textarea>
                </div>
            </div>
        `;
    },

    /**
     * Render the pre-trade warning zone.
     * Shows tilt warnings and CBT checklist ABOVE the execute button
     * when the trader is in a tilt state or has high-risk conditions.
     * Only visible for Elite users.
     */
    renderPreTradeZone() {
        if (!Store.state) return '';
        // Use FeatureManager.isEliteModeActive so the pre-trade tilt warning
        // is suppressed for tier-elite users in Paper Free / Analysis modes,
        // not just true free users. Bare tier checks bypass mode-aware gating.
        // the project conventions regression audit 2026-05-24.
        const isElite = FeatureManager.isEliteModeActive(Store.state);
        if (!isElite) return '';

        const tiltState = Analytics.isTiltState(Store.state);
        if (!tiltState.tilted) return '';

        const checklist = Store.state.settings?.preTradeChecklist ||
            ["Is this my strategy?", "Am I chasing?", "Do I have a stop?"];

        const reasonsHtml = tiltState.reasons
            .map(r => `<div class="ptz-reason">${r}</div>`)
            .join('');

        const checklistHtml = checklist
            .map((item, i) => `
                <label class="ptz-check" data-testid="ptz-check-${i}" style="
                    display: flex;
                    align-items: center;
                    gap: 8px;
                    color: #e2e8f0;
                    font-weight: 500;
                    font-size: 12px;
                    line-height: 1.4;
                ">
                    <span style="
                        width: 14px;
                        height: 14px;
                        border: 1.5px solid rgba(239, 68, 68, 0.5);
                        border-radius: 3px;
                        flex-shrink: 0;
                    "></span>
                    <span class="ptz-check-text">${item}</span>
                </label>
            `).join('');

        return `
            <div class="pre-trade-zone" data-testid="pre-trade-zone" style="
                margin: 8px 0;
                padding: 12px 14px;
                background: rgba(239, 68, 68, 0.10);
                border: 1px solid rgba(239, 68, 68, 0.35);
                border-radius: 8px;
                font-size: 12px;
                line-height: 1.45;
            ">
                <div style="
                    color: #ef4444;
                    font-weight: 700;
                    font-size: 13px;
                    letter-spacing: 0.4px;
                    margin-bottom: 8px;
                    display: flex;
                    align-items: center;
                    gap: 6px;
                ">
                    ${ICONS.ALERT || '!'} TILT WARNING
                </div>
                <div style="color: #cbd5e1; font-weight: 500; margin-bottom: 10px;">
                    ${reasonsHtml}
                </div>
                <div style="
                    color: #f8fafc;
                    font-weight: 600;
                    margin-bottom: 8px;
                ">Before you trade, ask yourself:</div>
                <div style="display: flex; flex-direction: column; gap: 8px;">
                    ${checklistHtml}
                </div>
            </div>
        `;
    },

    // Save pending plan values as user types
    savePendingPlan(root) {
        if (!Store.state.pendingPlan) {
            Store.state.pendingPlan = { target: null, stopLoss: null, thesis: '' };
        }

        const targetEl = root.querySelector('[data-k="target"]');
        const stopLossEl = root.querySelector('[data-k="stopLoss"]');
        const thesisEl = root.querySelector('[data-k="thesis"]');

        if (targetEl) {
            const val = parseFloat(targetEl.value);
            Store.state.pendingPlan.target = isNaN(val) ? null : val;
        }
        if (stopLossEl) {
            const val = parseFloat(stopLossEl.value);
            Store.state.pendingPlan.stopLoss = isNaN(val) ? null : val;
        }
        if (thesisEl) {
            Store.state.pendingPlan.thesis = thesisEl.value.trim();
        }
    },

    // Get and clear pending plan for trade execution
    consumePendingPlan() {
        const plan = Store.state.pendingPlan || {};
        // Reset after consuming
        Store.state.pendingPlan = { target: null, stopLoss: null, thesis: '' };
        return {
            plannedTarget: plan.target || null,
            plannedStop: plan.stopLoss || null,
            riskDefined: !!plan.stopLoss,
            entryThesis: plan.thesis || '',
        };
    },

    // Clear plan input fields in the UI
    clearPlanFields(root) {
        const targetEl = root.querySelector('[data-k="target"]');
        const stopLossEl = root.querySelector('[data-k="stopLoss"]');
        const thesisEl = root.querySelector('[data-k="thesis"]');

        if (targetEl) targetEl.value = '';
        if (stopLossEl) stopLossEl.value = '';
        if (thesisEl) thesisEl.value = '';
    },

    async executeTrade(root) {
        // CRITICAL: Capture timestamp at button click, not after async processing
        const clickTs = Date.now();

        // CRITICAL (D1): Snapshot price/MC/symbol/mint at click time, before any
        // pre-trade gate runs. Paper-trade fidelity demands that the fill price
        // match the price the user clicked at — gates must NOT be able to drift
        // the fill via execution-time price reads. Snapshot is passed through to
        // Trading.buy/sell so OrderExecution uses it instead of Market.* at exec.
        let priceSnapshot = null;
        const snapPrice = Market.getExecutionPrice();
        if (snapPrice > 0) {
            priceSnapshot = {
                priceUsd: snapPrice,
                marketCap: Market.marketCap || 0,
                source: Market.lastSource || 'unknown',
                mint: Market.currentMint || null,
                symbol: Market.currentSymbol || null,
                capturedAt: clickTs,
            };
        }

        const field = root.querySelector('input[data-k="field"]');
        const val = parseFloat(field?.value || '0');
        const status = root.querySelector('[data-k="status"]');
        const strategyEl = root.querySelector('select[data-k="strategy"]');
        const strategy = strategyEl ? strategyEl.value : "Trend";

        if (val <= 0) {
            if (status) status.textContent = "Invalid amount";
            return;
        }

        // Self-exclusion lockout check (BEHV-13)
        try {
            const { SelfExclusion } = await import('../core/self-exclusion.js');
            if (SelfExclusion.isLocked()) {
                this._renderLockoutScreen(root, SelfExclusion);
                return;
            }
        } catch (_) {}

        // D4: Daily loss-limit hard-stop. When dailyLossLimitSol is tripped,
        // session.tiltLocked is set true (and persists for the UTC day via
        // session.tiltLockedAt). BUY is fully blocked until UTC midnight —
        // a Ulysses contract the present-self cannot override (Reilly, 2026:
        // a commitment overridable in 3 seconds is not a commitment).
        // SELL bypasses this check (D2): the user must always be able to exit positions.
        if (this.buyHudTab === 'buy') {
            const session = Store.getActiveSession?.() || Store.state?.session;
            const lockedAt = session?.tiltLockedAt || 0;
            if (session?.tiltLocked && lockedAt > 0) {
                const utcMidnight = (() => {
                    const d = new Date(lockedAt);
                    d.setUTCHours(24, 0, 0, 0);
                    return d.getTime();
                })();
                if (Date.now() < utcMidnight) {
                    this._renderDailyLossLockoutScreen(root, utcMidnight, session);
                    return;
                } else {
                    // UTC rollover passed — clear the lock so a new day starts fresh.
                    session.tiltLocked = false;
                    session.tiltLockedAt = 0;
                    try { await Store.save(); } catch (_) {}
                }
            }
        }

        // D2: Sells bypass blocking pre-trade gates. Clinical guidance is unanimous —
        // gating SELLs under tilt criteria operationalizes loss-chasing via forced
        // holding (Reilly, 2026). A tilted user trying to cut a loser must not be
        // delayed. The CoachingBanner can still appear non-blocking under the button
        // for sells; only TiltOverlay, FrictionManager, and Session-Contract gates
        // are bypassed. Self-Exclusion (whole-app lockout) still applies.
        const isSell = this.buyHudTab !== 'buy';

        // Pre-session contract acceptance is handled at HUD mount (see
        // _maybePromptSessionContract). Here we only enforce violations of
        // the already-accepted contract — never block the buy click on the
        // initial accept/skip prompt. Sells bypass this banner entirely (D2).
        if (!isSell) {
            try {
                const { SessionContract } = await import('../core/session-contract.js');
                const violations = SessionContract.check();
                if (violations && violations.length > 0) {
                    const worst = violations.sort((a, b) => b.severity - a.severity)[0];
                    CoachingBanner.show({
                        triggerId: 'contract_' + worst.type,
                        severity: worst.severity,
                        message: { main: worst.message, footer: null },
                        confidence: 1.0
                    }, null, null);
                }
            } catch (_) {}
        }

        // Tilt Overlay — two-step confirmation when in tilt state (Elite).
        // BUY only (D2): sells must not be delayed when the user is trying to exit.
        if (!isSell) {
            try {
                const { TiltOverlay } = await import('./tilt-overlay.js');
                if (TiltOverlay.shouldShow()) {
                    const body = root.querySelector('.body') || root;
                    const result = await TiltOverlay.show(body);
                    if (!result.proceed) {
                        status.textContent = "Trade cancelled — good call.";
                        status.style.color = "#14b8a6";
                        return;
                    }
                }
            } catch (_) { /* TiltOverlay not available — proceed normally */ }
        }

        status.textContent = "Executing...";

        // Save pending plan before execution (for BUY only)
        if (this.buyHudTab === 'buy') {
            this.savePendingPlan(root);
        }

        // Capture token info
        const tokenInfo = TokenDetector.getCurrentToken();

        // Get trade plan data (BUY only)
        const tradePlan = this.buyHudTab === 'buy' ? this.consumePendingPlan() : null;

        // Live Trade Coaching - evaluate pre-trade signals (non-blocking)
        // Uses AdaptiveCoach for personalized tone/sensitivity when available
        const coachingContext = {
            side: this.buyHudTab === 'buy' ? 'BUY' : 'SELL',
            solAmount: val,
            strategy,
            mint: tokenInfo?.mint
        };
        let coaching;
        try {
            const { AdaptiveCoach } = await import('../core/adaptive-coach.js');
            coaching = AdaptiveCoach.evaluate(coachingContext, Store.state);
        } catch (_) {
            coaching = CoachingEvaluator.evaluate(coachingContext, Store.state);
        }
        if (coaching) {
            CoachingBanner.show(
                coaching,
                (triggerId) => CoachingFeedback.recordDismiss(triggerId),
                (triggerId, duration) => CoachingFeedback.recordPause(triggerId, duration)
            );
            CoachingFeedback.recordShown(coaching.triggerId, coachingContext);
        }

        // Progressive friction gate (BEHV-08). BUY only (D2): sells are never gated
        // by countdowns or type-to-confirm — a tilted user trying to take profit
        // or cut a loser must not be delayed.
        if (!isSell) {
            try {
                const { FrictionManager } = await import('../core/friction-manager.js');
                const proceed = await FrictionManager.applyFriction(root.querySelector('.body') || root);
                if (!proceed) {
                    status.textContent = 'Trade paused.';
                    status.style.color = '#f59e0b';
                    return;
                }
            } catch (_) {}
        }

        let res;
        try {
            if (this.buyHudTab === 'buy') {
                res = await Trading.buy(val, strategy, tokenInfo, tradePlan, clickTs, priceSnapshot);
            } else {
                res = await Trading.sell(val, strategy, tokenInfo, clickTs, priceSnapshot);
            }
        } catch (err) {
            status.textContent = 'Error: ' + err.message;
            status.style.color = "#ef4444";
            return;
        }

        if (res && res.success) {
            status.textContent = "Trade logged!";
            field.value = "";

            // Trigger Marker Draw
            if (res.trade && res.trade.id) {
                const fullTrade = (Store.state.trades && Store.state.trades[res.trade.id])
                    ? Store.state.trades[res.trade.id]
                    : (Store.state.fills ? Store.state.fills.find(f => f.id === res.trade.id) : null);

                if (fullTrade) {
                    // Normalize for Bridge (ENTRY -> BUY, fillPrice -> priceUsd)
                    const bridgeTrade = {
                        ...fullTrade,
                        side: fullTrade.side === 'ENTRY' ? 'BUY' : (fullTrade.side === 'EXIT' ? 'SELL' : fullTrade.side),
                        priceUsd: fullTrade.fillPriceUsd || fullTrade.priceUsd,
                        marketCap: fullTrade.marketCapUsdAtFill || fullTrade.marketCap
                    };
                    window.postMessage({ __paper: true, type: "PAPER_DRAW_MARKER", trade: bridgeTrade }, window.location.origin);
                }
            }

            // Clear plan fields after successful trade
            this.clearPlanFields(root);
            // Trigger update through HUD
            if (window.ZeroHUD && window.ZeroHUD.updateAll) {
                window.ZeroHUD.updateAll();
            }

            // Check onboarding wait steps (non-blocking)
            try {
                const { OnboardingController } = await import('../core/onboarding-controller.js');
                const { OnboardingView } = await import('./onboarding-view.js');
                if (OnboardingController.isWaitingForAction()) {
                    const action = this.buyHudTab === 'buy' ? 'buy' : 'sell';
                    const advanced = await OnboardingController.notifyAction(action);
                    if (advanced) {
                        OnboardingView.renderCurrentStep();
                    }
                }
            } catch (e) { /* Onboarding should not block trade */ }

            // Trigger post-trade check
            setTimeout(() => {
                this.showEmotionSelector(res.trade.id);
            }, 500);
        } else {
            status.textContent = res.error || "Error executing trade";
            status.style.color = "#ef4444";
        }
    },

    // Phase 21: Lockout screen when self-excluded (BEHV-13)
    // D4: Daily loss-limit lockout screen — shown when session.tiltLocked is true
    // and current time < UTC midnight after the lock event. Sells remain available
    // (handled by the BUY-only check in executeTrade); this screen renders only when
    // the user attempts a BUY.
    _renderDailyLossLockoutScreen(root, utcMidnightMs, session) {
        const body = root.querySelector('.body') || root;
        const remainMs = Math.max(0, utcMidnightMs - Date.now());
        const remainH = Math.floor(remainMs / 3600000);
        const remainM = Math.floor((remainMs % 3600000) / 60000);
        const timeStr = remainH > 0 ? `${remainH}h ${remainM}m` : `${remainM}m`;
        const limitSol = Store.state?.settings?.dailyLossLimitSol;
        const realizedSol = Math.abs(session?.realized || 0);

        body.innerHTML = `
            <div style="text-align:center;padding:24px 12px;">
                <div style="font-size:16px;font-weight:800;color:#f8fafc;margin-bottom:8px;">Daily Loss Limit Hit</div>
                <div style="font-size:12px;color:#94a3b8;margin-bottom:6px;">
                    Lost ${realizedSol.toFixed(2)} SOL of your ${limitSol} SOL limit.
                </div>
                <div style="font-size:12px;color:#94a3b8;margin-bottom:16px;">Resets in ${timeStr}</div>
                <div style="font-size:11px;color:#64748b;margin-bottom:16px;line-height:1.5;">
                    You set this limit when you were thinking clearly.<br>Sells are still available.
                </div>
                <div style="font-size:10px;color:#64748b;">
                    Need to override? Change the limit in Settings (60s cooldown).
                </div>
            </div>
        `;
    },

    _renderLockoutScreen(root, SelfExclusion) {
        const body = root.querySelector('.body') || root;
        const remainMs = SelfExclusion.getRemainingMs();
        const remainMin = Math.ceil(remainMs / 60000);
        const remainSec = Math.ceil(remainMs / 1000);
        const timeStr = remainMin > 1 ? `${remainMin} min` : `${remainSec}s`;

        body.innerHTML = `
            <div style="text-align:center;padding:24px 12px;">
                <div style="font-size:16px;font-weight:800;color:#f8fafc;margin-bottom:8px;">Trading Paused</div>
                <div style="font-size:12px;color:#94a3b8;margin-bottom:16px;">Resumes in ${timeStr}</div>
                <div style="font-size:11px;color:#64748b;margin-bottom:16px;">You chose to pause. This is your discipline at work.</div>
                <button class="friction-btn-secondary" data-act="early-unlock" style="font-size:11px;">Unlock Early</button>
            </div>
        `;
        const unlockBtn = body.querySelector('[data-act="early-unlock"]');
        if (unlockBtn) {
            unlockBtn.addEventListener('click', async (e) => {
                e.stopPropagation();
                const unlocked = await SelfExclusion.requestEarlyUnlock(body);
                if (unlocked) {
                    this.mountBuyHud(null, true);
                }
            });
        }
    },

    // Phase 21: Environmental cues — panel border shifts with vulnerability (BEHV-12)
    _applyEnvironmentalCues(root) {
        const panel = root.querySelector('.panel');
        if (!panel) return;
        const score = Store.getActiveBehavior()?.vulnerabilityScore ?? 0;
        if (score >= 80) {
            panel.style.borderColor = 'rgba(239, 68, 68, 0.3)';
            panel.style.boxShadow = '0 0 20px rgba(239, 68, 68, 0.1)';
        } else if (score >= 60) {
            panel.style.borderColor = 'rgba(245, 158, 11, 0.3)';
            panel.style.boxShadow = '0 0 15px rgba(245, 158, 11, 0.08)';
        } else if (score >= 40) {
            panel.style.borderColor = 'rgba(245, 158, 11, 0.2)';
            panel.style.boxShadow = 'none';
        } else {
            panel.style.borderColor = '';
            panel.style.boxShadow = '';
        }
    },

    // Phase 23: Buy button visual risk state (UI-02)
    _applyRiskState(root) {
        const btn = root.querySelector('.action');
        if (!btn) return;
        const score = Store.getActiveBehavior()?.vulnerabilityScore ?? 0;
        btn.classList.remove('risk-advisory', 'risk-warning', 'risk-critical');
        if (score >= 80) btn.classList.add('risk-critical');
        else if (score >= 60) btn.classList.add('risk-warning');
        else if (score >= 40) btn.classList.add('risk-advisory');
    },

    // Risk indicator (PnL + streak + vulnerability dots) removed —
    // duplicated PnL HUD and read like a winstreak indicator that confused users.
    // Market Context (Trust Score + signals) covers token-level behavioral risk;
    // the tilt-detection banner covers session-level tilt risk. The vulnerability
    // score is still computed and feeds those existing surfaces.
    _updateRiskIndicator() {},

    // Pre-session contracting prompt — render inline above the trade controls
    // when the HUD first mounts, so the user commits to limits BEFORE timing
    // an entry. Previously this fired on first BUY click and interrupted the
    // entry workflow. The contract write goes through Store; once accepted or
    // skipped, the prompt won't re-render in the same session.
    async _maybePromptSessionContract(root) {
        try {
            const { SessionContract } = await import('../core/session-contract.js');
            if (SessionContract.isAccepted()) return;
            const body = root.querySelector('.body') || root;
            await SessionContract.renderCard(body);
        } catch (_) {}
    }
};
