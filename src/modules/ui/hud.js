import { Store } from "../store.js";
import { OverlayManager } from "./overlay.js";
import { Market } from "../core/market.js";
import { Banner } from "./banner.js";
import { PnlHud } from "./pnl-hud.js";
import { BuyHud } from "./buy-hud.js";
import { ModeManager, MODES } from "../mode-manager.js";
import { FeatureManager } from "../featureManager.js";
import { ModesUI } from "./modes-ui.js";
import { IDS } from "./ids.js";
import { ShadowHud } from "./shadow-hud.js";
import { NarrativeTrust } from "../core/narrative-trust.js";
import { ShadowTradeIngestion } from "../core/shadow-trade-ingestion.js";
import { OnboardingController } from "../core/onboarding-controller.js";
import { OnboardingView } from "./onboarding-view.js";
import { EliteNudge } from "./elite-nudge.js";
import { ElitePreviewCallout } from "./elite-preview-callout.js";
import { Professor } from "./professor.js";

export const HUD = {
  renderScheduled: false,
  lastRenderAt: 0,
  lastMarkersDrawnForMint: null, // Track which token's markers are displayed
  pendingMarkersDrawTimeout: null,

  // Redraw markers for the currently-active token. Used after mode switches into Paper.
  redrawMarkersForCurrentToken() {
    const mint = Market.currentMint;
    if (!mint) return;
    this.drawMarkersForToken(mint);
  },

  // Draw chart markers for a specific token (filtered by mint)
  // Only draws in Paper Mode — Shadow Mode trades are real and don't need chart markers
  drawMarkersForToken(mint) {
    if (!mint) return;
    if (!Store.state?.settings?.enabled) return;
    if (Store.isShadowMode()) return;

    // Use mode-aware accessor (Paper vs Shadow mode)
    const allTrades = Store.getActiveTrades() || {};

    // Filter trades to only this token
    const trades = Object.values(allTrades)
      .filter((t) => t.mint === mint)
      .map((t) => ({
        ...t,
        side: t.side === "ENTRY" ? "BUY" : t.side === "EXIT" ? "SELL" : t.side,
        priceUsd: t.fillPriceUsd || t.priceUsd,
        marketCap: t.marketCapUsdAtFill || t.marketCap,
      }));

    if (trades.length > 0) {
      console.log(`[HUD] Drawing ${trades.length} markers for ${mint.slice(0, 8)}...`);
      window.postMessage({ __paper: true, type: "PAPER_DRAW_ALL", trades }, window.location.origin);
    }

    this.lastMarkersDrawnForMint = mint;
  },

  // Shared Market.subscribe callback — used in both onboarding early-return and normal paths
  _onMarketUpdate() {
    this.scheduleRender();

    const currentMint = Market.currentMint;
    if (currentMint !== this.lastMarkersDrawnForMint) {
      // Stop orphaned gate-polling intervals when the active token changes mid-onboarding.
      // Both OnboardingController and OnboardingView have independent polling intervals;
      // cleanup('navigation') stops both in one call and fires the onAbandoned hook.
      const wasOnboardingActive = OnboardingController.isInProgress();
      if (wasOnboardingActive) {
        try {
          OnboardingView.cleanup('navigation');
        } catch (e) {
          console.warn('[ZERØ HUD] Onboarding cleanup on navigation failed', e);
        }
      }

      if (this.pendingMarkersDrawTimeout) {
        clearTimeout(this.pendingMarkersDrawTimeout);
        this.pendingMarkersDrawTimeout = null;
      }
      this.lastMarkersDrawnForMint = currentMint || null;
      if (!currentMint) return;

      window.postMessage({ __paper: true, type: "PAPER_CLEAR_MARKERS" }, window.location.origin);
      this.pendingMarkersDrawTimeout = setTimeout(() => {
        this.pendingMarkersDrawTimeout = null;
        if (Market.currentMint !== currentMint) return;
        this.drawMarkersForToken(currentMint);
      }, 1500);

      // Re-render the current onboarding step on the new token if still in progress.
      if (wasOnboardingActive && OnboardingController.isInProgress()) {
        setTimeout(() => {
          try { OnboardingView.renderCurrentStep(); } catch (e) {
            console.warn('[ZERØ HUD] Onboarding re-render on navigation failed', e);
          }
        }, 100);
      }
    }
  },

  async init() {
    // Make HUD globally accessible for callbacks
    window.ZeroHUD = this;

    // Initialize Professor (sets up global reference and restores posture)
    Professor.init();

    // Draw markers for current token (filtered by mint, not all trades)
    // Delayed to wait for TradingView chart to load
    if (Market.currentMint) {
      setTimeout(() => {
        this.drawMarkersForToken(Market.currentMint);
      }, 2000);
    }

    // Always render HUD first
    this.renderAll();

    // Show first-open callout if elite preview is active and not yet seen
    ElitePreviewCallout.maybeShow();

    // If onboarding is in progress, show spotlight on top of rendered HUD
    if (OnboardingController.isInProgress()) {
      // Small delay to ensure HUD elements are in DOM
      setTimeout(() => {
        OnboardingView.renderCurrentStep();
      }, 100);
    }
    window.addEventListener("resize", () => this.scheduleRender());

    // Layer 5 (license-persistence): re-render the HUD when facts change in
    // another context. store.js's chrome.storage.onChanged listener merges a
    // license/trial/preview change (e.g. activated via the popup or website
    // while this DEX tab is open) into the in-memory Store.state and dispatches
    // `zero:state-changed`. Previously NOTHING subscribed, so the tier badge /
    // "UNLOCK ELITE" strip only updated after a manual refresh. Re-render here so
    // activation flips Free→Elite live. Guarded to wire exactly once.
    if (!this._stateChangeWired) {
      this._stateChangeWired = true;
      window.addEventListener("zero:state-changed", () => {
        try { this.renderAll(); } catch (_) { /* non-fatal */ }
      });
    }

    // Listen for price/context updates to update HUDs
    Market.subscribe(async () => this._onMarketUpdate());

    // Always init swap listener — it self-gates on shadow mode inside handleDetectedTrade()
    ShadowTradeIngestion.init();

    // Listen for popup walkthrough trigger
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.type === "START_WALKTHROUGH") {
        Professor.startWalkthrough(true);
      }
    });

    // Initialize Narrative Trust service for elite modes only
    if (FeatureManager.isEliteModeActive(Store.state)) {
      NarrativeTrust.init();
    }

    // Show mode session banner (once per session for Analysis/Shadow)
    ModesUI.showSessionBanner();

    // Track all sessions for re-engagement nudges (19-02)
    try { EliteNudge.incrementSessionCount(); } catch (_) {}

    // Re-surface upgrade modal for post-preview free users at sessions 3, 7, 14
    // Store is already loaded by content.boot.js before HUD.init() is called
    try {
      const ep = Store.state?.settings?.elitePreview;
      // eslint-disable-next-line no-restricted-syntax -- preview-ok: post-preview nudge — preview users excluded by ep.completedAt check
      if (ep?.completedAt && !Store.isElite()) {
        const count = (Store.state.settings._postPreviewSessionCount || 0) + 1;
        Store.state.settings._postPreviewSessionCount = count;
        Store.save().catch(() => {});
        if (count === 3 || count === 7 || count === 14) {
          setTimeout(() => {
            import('./elite-preview-end.js').then(m => m.ElitePreviewEnd.show()).catch(() => {});
          }, 2000);
        }
      }
    } catch (_) {}
  },

  scheduleRender() {
    if (this.renderScheduled) return;
    this.renderScheduled = true;
    requestAnimationFrame(() => {
      this.renderAll();
      this.renderScheduled = false;
      this.lastRenderAt = Date.now();
    });
  },

  renderAll() {
    if (!Store.state) return; // Wait for state load

    const onTokenPage = !!Market.currentMint;

    // Banner: always visible (ZERO MODE STATUS HEADER)
    Banner.mountBanner();

    // PnL HUD: only on token pages
    if (onTokenPage) {
      PnlHud.mountPnlHud(this.makeDraggable.bind(this));
    } else {
      PnlHud.removePnlHud();
    }

    // BUY/SELL HUD: only mount in Paper Mode + on token page
    if (onTokenPage && ModeManager.shouldShowBuyHud()) {
      BuyHud.mountBuyHud(this.makeDraggable.bind(this));
      // Lazy-init NarrativeTrust whenever Market Context is visible.
      // hud.init() has an early-return path (onboarding first-time setup) that skips
      // the explicit NarrativeTrust.init() at the bottom. Without this, free users
      // in Paper Mode never get NarrativeTrust initialized and see "NO DATA".
      // Phase 38 (2026-05-04): MARKET_CONTEXT moved elite → free, so the gate must
      // be MARKET_CONTEXT visibility, not elite-mode active.
      if (FeatureManager.resolveFlags(Store.state, 'MARKET_CONTEXT').visible && !NarrativeTrust.initialized) {
        NarrativeTrust.init();
      }
    } else {
      const container = OverlayManager.getContainer();
      const buyRoot = container?.querySelector("#" + IDS.buyHud);
      if (buyRoot) buyRoot.remove();
    }

    // SHADOW HUD: mount for Elite users + on token page
    if (onTokenPage && ModeManager.shouldShowShadowHud()) {
      ShadowHud.mountShadowHud(this.makeDraggable.bind(this));
      // Lazy-init NarrativeTrust for mid-session tier upgrades
      if (!NarrativeTrust.initialized) {
        NarrativeTrust.init();
      }
    } else {
      ShadowHud.removeShadowHud();
    }

    this.updateAll();
  },

  async updateAll() {
    // Apply correct mode class to container
    ModesUI.applyContainerClass();

    const onTokenPage = !!Market.currentMint;

    // Banner: always update
    Banner.updateBanner();

    // PnL HUD: only update on token pages
    if (onTokenPage) {
      await PnlHud.updatePnlHud();
    }

    // Only update BuyHud if it should be visible
    if (onTokenPage && ModeManager.shouldShowBuyHud()) {
      BuyHud.updateBuyHud();
    }

    // Only update ShadowHud if it should be visible
    if (onTokenPage && ModeManager.shouldShowShadowHud()) {
      ShadowHud.updateShadowHud();
    }
  },

  // Shared utility for making elements draggable
  makeDraggable(handle, onMove, onStop) {
    if (!handle) return;
    let dragging = false;
    let startX = 0,
      startY = 0;

    const down = (e) => {
      if (e.button !== 0) return;
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      e.preventDefault();
      window.addEventListener("mousemove", move);
      window.addEventListener("mouseup", up);
    };

    const move = (e) => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      startX = e.clientX; // Incremental
      startY = e.clientY;
      onMove(dx, dy);
      e.preventDefault();
    };

    const up = () => {
      dragging = false;
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      if (onStop) onStop();
    };

    handle.addEventListener("mousedown", down);
  },
};
