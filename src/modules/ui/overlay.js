import { IDS, CSS } from "./styles.js";

// Re-export IDS for other modules that need element ID constants
export { IDS };

export const OverlayManager = {
  shadowHost: null,
  shadowRoot: null,
  initialized: false,

  platformName: null,

  init(platformName) {
    if (this.initialized) return;
    if (!document.documentElement && !document.body) {
      document.addEventListener("DOMContentLoaded", () => this.init(platformName), { once: true });
      return;
    }

    this.initialized = true;
    this.platformName = platformName;
    console.log(`[ZERØ] OverlayManager.init() called with platform: "${platformName}"`);

    try {
      this.createShadowRoot();
    } catch (e) {
      console.warn("[ZERØ] Shadow root creation failed:", e);
    }

    try {
      this.injectStyles();
    } catch (e) {
      console.warn("[ZERØ] Style injection failed:", e);
    }
  },

  destroy() {
    try {
      if (this._backdropStyleEl) { this._backdropStyleEl.remove(); this._backdropStyleEl = null; }
      if (this._dialogEl) { this._dialogEl.remove(); this._dialogEl = null; }
      if (this.shadowHost) { this.shadowHost.remove(); this.shadowHost = null; }
      this.shadowRoot = null;
    } catch {}
  },

  getShadowRoot() {
    if (this.shadowRoot && this.shadowHost && this.shadowHost.isConnected) {
      return this.shadowRoot;
    }
    return this.createShadowRoot();
  },

  getContainer() {
    const root = this.getShadowRoot();
    return root.getElementById("paper-shadow-container") || root;
  },

  createShadowRoot() {
    const existingHost = document.querySelector("paper-trader-host");
    if (existingHost?.shadowRoot) {
      this.shadowHost = existingHost;
      this.shadowRoot = existingHost.shadowRoot;
      return this.shadowRoot;
    }

    // Use <dialog> top-layer mount — immune to CSS transforms on <html>/<body>.
    // showModal() renders in the browser top layer (above all stacking contexts).
    // Falls back to documentElement fixed mount if dialog is unavailable.
    const mountEl = document.body || document.documentElement;
    if (!mountEl) throw new Error("No mount target available for overlay");

    // Top-layer mount strategy (priority order):
    //
    // 1. Popover API (Chrome 114+): top-layer without modal blocking.
    //    showModal() marks all non-dialog elements as "blocked" at the browser level
    //    which prevents pointer events on the host page regardless of CSS.
    //    popover="manual" + showPopover() enters the top layer without that restriction.
    //
    // 2. <dialog>.showModal() fallback: top-layer but blocks host page clicks.
    //    Kept as fallback for browsers without Popover API support.
    //
    // 3. position:fixed documentElement fallback: no top-layer, may clip under
    //    CSS transforms, but always works.

    const testEl = document.createElement("div");
    const usePopover =
      "popover" in testEl && typeof testEl.showPopover === "function";

    let useDialog = false;
    if (!usePopover) {
      try {
        const testDialog = document.createElement("dialog");
        useDialog = typeof testDialog.showModal === "function";
      } catch {}
    }

    if (usePopover) {
      // Popover path: top-layer, no modal blocking.
      this._dialogEl = document.createElement("div");
      this._dialogEl.id = "zero-overlay-dialog";
      this._dialogEl.setAttribute("popover", "manual");
      this._dialogEl.style.cssText =
        "background:transparent;border:none;padding:0;margin:0;" +
        "width:0;height:0;overflow:visible;outline:none;pointer-events:none;" +
        "position:fixed;top:0;left:0;";
      this.shadowHost = document.createElement("paper-trader-host");
      this.shadowHost.style.cssText = "width:0;height:0;overflow:visible;display:block;";
      this._dialogEl.appendChild(this.shadowHost);
    } else if (useDialog) {
      // Dialog fallback: top-layer but blocks host page clicks via modal inert behavior.
      this._dialogEl = document.createElement("dialog");
      this._dialogEl.id = "zero-overlay-dialog";
      this._dialogEl.style.cssText =
        "background:transparent;border:none;padding:0;margin:0;" +
        "max-width:100vw;max-height:100vh;width:0;height:0;overflow:visible;" +
        "outline:none;pointer-events:none;";
      this.shadowHost = document.createElement("paper-trader-host");
      this.shadowHost.style.cssText = "width:0;height:0;overflow:visible;display:block;";
      this._dialogEl.appendChild(this.shadowHost);
    } else {
      this.shadowHost = document.createElement("paper-trader-host");
      this.shadowHost.style.cssText =
        "position:fixed;top:0;left:0;width:0;height:0;overflow:visible;" +
        "z-index:2147483647;pointer-events:none;";
    }

    try {
      this.shadowRoot = this.shadowHost.attachShadow({ mode: "open" });

      // Backdrop reset only needed for dialog fallback (popover has no backdrop).
      if (!usePopover && useDialog) {
        const backdropStyle = document.createElement("style");
        backdropStyle.id = "zero-backdrop-style";
        backdropStyle.textContent = "#zero-overlay-dialog::backdrop { display: none; pointer-events: none; }";
        document.head?.appendChild(backdropStyle);
        this._backdropStyleEl = backdropStyle; // store ref for teardown
      }

      const container = document.createElement("div");
      container.id = "paper-shadow-container";
      // Interactive children set pointer-events:auto on themselves.
      // Container must NOT set pointer-events:none (inherited, breaks all clicks).
      container.style.cssText =
        "position:fixed;top:0;left:0;width:0;height:0;overflow:visible;z-index:2147483647;";

      this.shadowRoot.appendChild(container);
      if (usePopover) {
        mountEl.appendChild(this._dialogEl);
        try { this._dialogEl.showPopover(); } catch (e) {
          console.warn("[ZERØ] popover.showPopover() failed:", e);
        }
      } else if (useDialog) {
        mountEl.appendChild(this._dialogEl);
        try { this._dialogEl.showModal(); } catch (e) {
          console.warn("[ZERØ] dialog.showModal() failed:", e);
        }
      } else {
        mountEl.appendChild(this.shadowHost);
      }

      return this.shadowRoot;
    } catch (e) {
      console.warn("[ZERØ] Shadow DOM unavailable, using DOM fallback", e);
      const container = document.createElement("div");
      container.id = "paper-shadow-container";
      container.style.cssText =
        "position: fixed; top: 0; left: 0; width: 100vw; height: 100vh; pointer-events: none; z-index: 2147483647;";
      mountTarget.appendChild(container);
      this.shadowHost = container;
      this.shadowRoot = document;
      return this.shadowRoot;
    }
  },

  injectStyles() {
    const root = this.getShadowRoot();
    if (root.getElementById(IDS.style)) return;

    const s = document.createElement("style");
    s.id = IDS.style;
    s.textContent = CSS;
    root.appendChild(s);
  },

  injectPadreOffset() {
    const styleId = "paper-padre-offset-style";
    if (document.getElementById(styleId)) return;

    const style = document.createElement("style");
    style.id = styleId;
    style.textContent = `
          html, body {
            scroll-padding-top: 28px;
          }
          body {
            padding-top: 28px !important;
            box-sizing: border-box;
            min-height: calc(100vh + 28px);
          }
          header, nav, [class*="Header"], [class*="Nav"], .MuiAppBar-root, [style*="sticky"], [style*="fixed"], [data-testid="top-bar"] {
            top: 28px !important;
            margin-top: 28px !important;
          }
          .MuiBox-root[style*="top: 0"], .MuiBox-root[style*="top:0"] {
            top: 28px !important;
          }
        `;
    document.head.appendChild(style);
  },
};
