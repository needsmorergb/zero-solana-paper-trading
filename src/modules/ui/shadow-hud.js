/**
 * ZERO Shadow HUD
 * Dedicated HUD for Shadow Mode (Elite).
 * Renders ONLY when mode === 'shadow'. Completely removed from DOM otherwise.
 *
 * Three sections:
 * 1. Market Context (Narrative Trust) — collapsed/expanded with tabbed drawer
 * 2. Strategy (Declared) — editable dropdown
 * 3. Trade Notes — timestamped free-text notes
 *
 * Rules: Never auto-opens, never interrupts, never flashes, never suggests actions.
 */

import { Store } from '../store.js';
import { OverlayManager } from './overlay.js';
import { IDS } from './ids.js';
import { ICONS } from './icons.js';
import { NarrativeTrust } from '../core/narrative-trust.js';
import { TradeNotes } from '../core/trade-notes.js';
import { Market } from '../core/market.js';
import { ModeManager } from '../mode-manager.js';
import { MarketContextRenderer } from './market-context-renderer.js';

function px(n) { return n + 'px'; }
function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }

export const ShadowHud = {
    // UI state (not persisted — resets each page load)
    marketContextExpanded: false,
    strategyExpanded: true,
    notesExpanded: false,
    activeTab: 'summary', // 'summary' | 'xAccount' | 'website' | 'developer'

    makeDraggableRef: null,

    // ==================== Lifecycle ====================

    mountShadowHud(makeDraggable) {
        if (makeDraggable) this.makeDraggableRef = makeDraggable;
        const dragger = makeDraggable || this.makeDraggableRef;

        const container = OverlayManager.getContainer();
        if (!container) return;

        const rootId = IDS.shadowHud;
        let root = container.querySelector('#' + rootId);

        if (!Store.state?.settings?.enabled) {
            if (root) root.style.display = 'none';
            return;
        }
        if (root) {
            root.style.display = '';
            return; // Already mounted
        }

        // Create new root element
        root = document.createElement('div');
        root.id = rootId;
        root.setAttribute('data-testid', 'shadow-hud');

        const shadow = Store.state.shadow || {};
        root.className = shadow.hudDocked ? 'docked' : 'floating';
        if (!shadow.hudDocked) {
            const pos = shadow.hudPos || { x: 20, y: 400 };
            root.style.left = px(pos.x);
            root.style.top = px(pos.y);
        }

        container.appendChild(root);
        this.renderContent(root, dragger);
        this.bindEvents(root);

        // Subscribe to Narrative Trust updates
        NarrativeTrust.subscribe(() => {
            this._updateMarketContext(root);
        });

    },

    removeShadowHud() {
        const container = OverlayManager.getContainer();
        if (!container) return;
        const root = container.querySelector('#' + IDS.shadowHud);
        if (root) root.remove();
    },

    updateShadowHud() {
        const container = OverlayManager.getContainer();
        if (!container) return;
        const root = container.querySelector('#' + IDS.shadowHud);
        if (!root || !Store.state) return;

        if (!Store.state.settings.enabled) {
            root.style.display = 'none';
            return;
        }
        root.style.display = '';

        const shadow = Store.state.shadow || {};
        root.className = shadow.hudDocked ? 'docked' : 'floating';
        if (!shadow.hudDocked) {
            const pos = shadow.hudPos || { x: 20, y: 400 };
            root.style.left = px(pos.x);
            root.style.top = px(pos.y);
        }

        this._updateMarketContext(root);
        this._updateNotesList(root);
    },

    // ==================== Rendering ====================

    renderContent(root, makeDraggable) {
        const shadow = Store.state?.shadow || {};
        const strategies = Store.state?.settings?.strategies || ['Trend', 'Breakout', 'Reversal', 'Scalp', 'News', 'Other'];
        const currentStrategy = shadow.declaredStrategy || strategies[0];
        const modeLabel = ModeManager.isRealTrading() ? 'Shadow Mode' : 'Elite Mode';
        const subtitle = ModeManager.isRealTrading()
            ? 'Real trade analysis · Observation only'
            : 'Market context · Elite analytics';

        root.innerHTML = `
            <div class="sh-card" data-testid="shadow-hud-card">
                <!-- Header -->
                <div class="sh-header" data-testid="shadow-hud-header">
                    <div class="sh-header-left" data-testid="shadow-hud-header-left">
                        <div class="sh-header-icon">${ICONS.SHADOW_HUD_ICON}</div>
                        <div class="sh-header-title" data-testid="shadow-hud-title">ZERØ — ${modeLabel}</div>
                    </div>
                    <div class="sh-header-btns" data-testid="shadow-hud-header-btns">
                        <button class="sh-btn" data-act="dock" data-testid="shadow-hud-btn-dock">${shadow.hudDocked ? 'Float' : 'Dock'}</button>
                    </div>
                </div>
                <div class="sh-subtitle" data-testid="shadow-hud-subtitle">${subtitle}</div>

                <!-- Section 1: Market Context -->
                <div class="sh-section zero-market-context" data-section="marketContext" data-testid="shadow-section-market-context">
                    <div class="sh-section-header" data-act="toggle-section" data-target="marketContext" data-testid="shadow-toggle-market-context">
                        <div class="sh-section-header-left">
                            <div class="sh-section-icon">${ICONS.TRUST_SHIELD}</div>
                            <div class="sh-section-title">Market Context</div>
                        </div>
                        <div class="sh-section-chevron ${this.marketContextExpanded ? 'expanded' : ''}">${ICONS.CHEVRON_DOWN}</div>
                    </div>
                    ${MarketContextRenderer.renderTrustSummary()}
                    ${MarketContextRenderer.renderSignals()}
                    <div class="sh-section-body ${this.marketContextExpanded ? '' : 'collapsed'}" data-body="marketContext">
                        ${MarketContextRenderer.renderTabs(this.activeTab, 'tab')}
                        <div class="sh-tab-content" data-tab-content>
                            ${MarketContextRenderer.renderTabContent(this.activeTab)}
                        </div>
                    </div>
                </div>

                <!-- Section 2: Strategy (Declared) -->
                <div class="sh-section" data-section="strategy" data-testid="shadow-section-strategy">
                    <div class="sh-section-header" data-act="toggle-section" data-target="strategy" data-testid="shadow-toggle-strategy">
                        <div class="sh-section-header-left">
                            <div class="sh-section-icon">${ICONS.STRATEGY_COMPASS}</div>
                            <div class="sh-section-title">Strategy (declared)</div>
                        </div>
                        <div class="sh-section-chevron ${this.strategyExpanded ? 'expanded' : ''}">${ICONS.CHEVRON_DOWN}</div>
                    </div>
                    <div class="sh-section-body ${this.strategyExpanded ? '' : 'collapsed'}" data-body="strategy">
                        <div class="sh-strategy-label">Current strategy</div>
                        <select class="sh-strategy-select" data-act="strategy-change" data-testid="shadow-strategy-select">
                            ${strategies.map(s => `<option value="${s}" ${s === currentStrategy ? 'selected' : ''}>${s}</option>`).join('')}
                        </select>
                    </div>
                </div>

                <!-- Section 3: Trade Notes -->
                <div class="sh-section" data-section="notes" data-testid="shadow-section-notes">
                    <div class="sh-section-header" data-act="toggle-section" data-target="notes" data-testid="shadow-toggle-notes">
                        <div class="sh-section-header-left">
                            <div class="sh-section-icon">${ICONS.NOTES_DOC}</div>
                            <div class="sh-section-title">Trade Notes</div>
                        </div>
                        <div class="sh-section-chevron ${this.notesExpanded ? 'expanded' : ''}">${ICONS.CHEVRON_DOWN}</div>
                    </div>
                    <div class="sh-section-body ${this.notesExpanded ? '' : 'collapsed'}" data-body="notes">
                        <div class="sh-notes-input" data-testid="shadow-notes-input-wrap">
                            <textarea class="sh-notes-textarea" data-act="note-input" placeholder="Add a note..." maxlength="280" rows="1" data-testid="shadow-notes-textarea"></textarea>
                            <button class="sh-notes-add" data-act="add-note" data-testid="shadow-notes-add-btn">Add</button>
                        </div>
                        <div class="sh-note-char-count" data-char-count data-testid="shadow-notes-char-count"></div>
                        <div class="sh-notes-list" data-notes-list data-testid="shadow-notes-list">
                            ${this._renderNotesList()}
                        </div>
                    </div>
                </div>
            </div>
        `;

        this.bindDrag(root, makeDraggable);
    },

    // ==================== Market Context Rendering (delegated) ====================

    _renderTrustSummary() { return MarketContextRenderer.renderTrustSummary(); },
    _renderSignals() { return MarketContextRenderer.renderSignals(); },
    _renderTabs() { return MarketContextRenderer.renderTabs(this.activeTab, 'tab'); },
    _renderTabContent() { return MarketContextRenderer.renderTabContent(this.activeTab); },

    // ==================== Notes Rendering ====================

    _escapeHtml(str) {
        const d = document.createElement('div');
        d.textContent = String(str || '');
        return d.innerHTML;
    },

    _renderNotesList() {
        const notes = TradeNotes.getSessionNotes();
        if (notes.length === 0) {
            return '<div class="sh-empty">No notes this session</div>';
        }

        return notes.map(note => {
            const time = new Date(note.ts);
            const timeStr = `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`;
            return `
                <div class="sh-note" data-note-id="${note.id}" data-testid="shadow-note-item">
                    <div class="sh-note-time">${timeStr}</div>
                    <div class="sh-note-text">${this._escapeHtml(note.text)}</div>
                    <div class="sh-note-actions">
                        <button class="sh-note-action" data-act="delete-note" data-note-id="${note.id}" title="Delete" data-testid="shadow-note-delete-btn">${ICONS.X}</button>
                    </div>
                </div>
            `;
        }).join('');
    },

    // ==================== Partial Updates ====================

    _updateMarketContext(root) {
        if (!root) return;

        const summaryEl = root.querySelector('.sh-trust-summary');
        if (summaryEl) {
            summaryEl.outerHTML = MarketContextRenderer.renderTrustSummary();
        }

        const signalsEl = root.querySelector('.sh-signals');
        if (signalsEl) {
            signalsEl.outerHTML = MarketContextRenderer.renderSignals();
        }

        if (this.marketContextExpanded) {
            const tabContent = root.querySelector('[data-tab-content]');
            if (tabContent) {
                tabContent.innerHTML = MarketContextRenderer.renderTabContent(this.activeTab);
            }
        }
    },

    _updateNotesList(root) {
        if (!root) return;
        const listEl = root.querySelector('[data-notes-list]');
        if (listEl) {
            listEl.innerHTML = this._renderNotesList();
        }
    },

    // ==================== Event Binding ====================

    bindEvents(root) {
        // Click delegation
        root.addEventListener('click', async (e) => {
            const t = e.target;

            // Allow inputs/selects
            if (t.matches('input, select, textarea, option')) return;

            const actEl = t.closest('[data-act]');
            if (!actEl) return;

            const act = actEl.getAttribute('data-act');
            e.preventDefault();
            e.stopPropagation();

            if (act === 'toggle-section') {
                const target = actEl.getAttribute('data-target');
                this._toggleSection(root, target);
            }

            if (act === 'tab') {
                const tab = actEl.getAttribute('data-tab');
                this._switchTab(root, tab);
            }

            if (act === 'dock') {
                const shadow = Store.state.shadow || {};
                shadow.hudDocked = !shadow.hudDocked;
                Store.state.shadow = shadow;
                await Store.save();
                root.className = shadow.hudDocked ? 'docked' : 'floating';
                actEl.textContent = shadow.hudDocked ? 'Float' : 'Dock';
                if (!shadow.hudDocked) {
                    const pos = shadow.hudPos || { x: 20, y: 400 };
                    root.style.left = px(pos.x);
                    root.style.top = px(pos.y);
                }
            }

            if (act === 'add-note') {
                const textarea = root.querySelector('.sh-notes-textarea');
                if (textarea && textarea.value.trim()) {
                    await TradeNotes.addNote(textarea.value);
                    textarea.value = '';
                    this._updateNotesList(root);
                    const charCount = root.querySelector('[data-char-count]');
                    if (charCount) charCount.textContent = '';
                }
            }

            if (act === 'delete-note') {
                const noteId = actEl.getAttribute('data-note-id');
                if (noteId) {
                    await TradeNotes.deleteNote(noteId);
                    this._updateNotesList(root);
                }
            }
        });

        // Strategy change
        root.addEventListener('change', async (e) => {
            if (e.target.matches('.sh-strategy-select')) {
                if (!Store.state.shadow) Store.state.shadow = {};
                Store.state.shadow.declaredStrategy = e.target.value;
                await Store.save();
            }
        });

        // Prevent key events from bubbling to the host page (e.g. platform hotkeys)
        root.addEventListener('keydown', (e) => {
            if (e.target.matches('input, select, textarea')) {
                e.stopPropagation();
            }
        });

        // Textarea char count
        root.addEventListener('input', (e) => {
            if (e.target.matches('.sh-notes-textarea')) {
                const charCount = root.querySelector('[data-char-count]');
                if (charCount) {
                    const len = e.target.value.length;
                    charCount.textContent = len > 0 ? `${len}/280` : '';
                }
            }
        });

        // Signal dot tooltips
        MarketContextRenderer.bindSignalTooltips(root);
    },

    _toggleSection(root, section) {
        if (section === 'marketContext') this.marketContextExpanded = !this.marketContextExpanded;
        if (section === 'strategy') this.strategyExpanded = !this.strategyExpanded;
        if (section === 'notes') this.notesExpanded = !this.notesExpanded;

        const body = root.querySelector(`[data-body="${section}"]`);
        if (body) {
            body.classList.toggle('collapsed');
        }

        const header = root.querySelector(`[data-target="${section}"]`);
        if (header) {
            const chevron = header.querySelector('.sh-section-chevron');
            if (chevron) chevron.classList.toggle('expanded');
        }

        // Re-render market context tab content on expand so stale "Fetching context data..."
        // is replaced with whatever data has loaded since the panel was collapsed.
        if (section === 'marketContext' && this.marketContextExpanded) {
            const tabContent = root.querySelector('[data-tab-content]');
            if (tabContent) {
                tabContent.innerHTML = MarketContextRenderer.renderTabContent(this.activeTab);
            }
        }
    },

    _switchTab(root, tab) {
        this.activeTab = tab;

        root.querySelectorAll('.sh-tab').forEach(el => {
            el.classList.toggle('active', el.getAttribute('data-tab') === tab);
        });

        const tabContent = root.querySelector('[data-tab-content]');
        if (tabContent) {
            tabContent.innerHTML = MarketContextRenderer.renderTabContent(this.activeTab);
        }
    },

    // ==================== Drag ====================

    bindDrag(root, makeDraggable) {
        const header = root.querySelector('.sh-header');
        if (!header || !makeDraggable) return;

        makeDraggable(header, (dx, dy) => {
            if (!Store.state.shadow || Store.state.shadow.hudDocked) return;
            const pos = Store.state.shadow.hudPos || { x: 20, y: 400 };
            pos.x = clamp(pos.x + dx, 0, window.innerWidth - 40);
            pos.y = clamp(pos.y + dy, 34, window.innerHeight - 40);
            Store.state.shadow.hudPos = pos;
            root.style.left = px(pos.x);
            root.style.top = px(pos.y);
        }, async () => {
            if (Store.state.shadow && !Store.state.shadow.hudDocked) {
                await Store.save();
            }
        });
    }
};
