// ENTRY-09: subtle "ZERØ ready — click any token to begin" toast.
// Fires once per supported DEX per browser session.
// Dedup via chrome.storage.session (resets on browser close — per RESEARCH Pitfall 5).
//
// Mount-timing fix (option (a) per planner-revision Warning 5):
// On non-token DEX home pages, OverlayManager often delays mount until a token is
// detected. If we naively fired the toast at boot, _showToast() would return false
// (no shadow root) and the storage key never gets written → toast fires repeatedly
// across visits. Instead we wait for the shadow host to mount via MutationObserver
// (with a hard 10s timeout), and only mark the host as "shown" AFTER successful
// render. This guarantees the dedup key is only written when the user actually
// saw the toast.

import { OverlayManager } from "./overlay.js";

const STORAGE_KEY = "zeroReadyShownDexes";
const TOAST_MESSAGE = "ZERØ ready — click any token to begin";
const DISMISS_MS = 4500;
const READY_TIMEOUT_MS = 10000;

export async function maybeShowZeroReadyToast() {
  try {
    const host = window.location.hostname;
    if (!host) return;

    // Read dedup list from session storage (resets on browser close).
    const result = await chrome.storage.session.get(STORAGE_KEY);
    const shown = Array.isArray(result?.[STORAGE_KEY]) ? result[STORAGE_KEY] : [];
    if (shown.includes(host)) return;

    // Wait for shadow root to mount before rendering. If the wait fails (timeout),
    // do NOT write the storage key — the user never saw the toast.
    const renderedHost = await _waitForShadowRootAndShow(host);
    if (!renderedHost) return;

    const next = [...shown, host];
    await chrome.storage.session.set({ [STORAGE_KEY]: next });
    console.log("[ZeroReadyToast] Shown for host:", host);
  } catch (e) {
    console.warn("[ZeroReadyToast] Failed:", e?.message || e);
  }
}

/**
 * Wait for the OverlayManager shadow root to mount, then render the toast.
 * Resolves with `host` on successful render, or `null` on 10s timeout.
 *
 * Strategy:
 * 1. Try _showToast() immediately.
 * 2. If shadow root not ready, install a MutationObserver on document.body
 *    watching for childList/subtree changes. On each mutation, retry _showToast().
 * 3. Hard timeout after 10s — disconnect observer and resolve null.
 */
function _waitForShadowRootAndShow(host) {
  return new Promise((resolve) => {
    if (_showToast()) { resolve(host); return; }

    const startedAt = Date.now();
    let observer = null;
    let timeoutId = null;
    let settled = false;

    const cleanup = () => {
      if (settled) return;
      settled = true;
      try { observer?.disconnect(); } catch {}
      if (timeoutId !== null) clearTimeout(timeoutId);
    };

    observer = new MutationObserver(() => {
      if (settled) return;
      if (_showToast()) {
        cleanup();
        resolve(host);
      } else if (Date.now() - startedAt > READY_TIMEOUT_MS) {
        cleanup();
        resolve(null);
      }
    });

    try {
      observer.observe(document.body, { childList: true, subtree: true });
    } catch (e) {
      cleanup();
      resolve(null);
      return;
    }

    // Hard timeout: if MutationObserver never fires (or never finds the shadow root),
    // give up after READY_TIMEOUT_MS so we don't leak the observer forever.
    timeoutId = setTimeout(() => {
      if (settled) return;
      cleanup();
      // One last attempt before giving up.
      if (_showToast()) resolve(host);
      else resolve(null);
    }, READY_TIMEOUT_MS);
  });
}

/**
 * Render the toast into the overlay shadow root.
 * Returns true on success, false if shadow root is not yet mounted.
 */
function _showToast() {
  const root = OverlayManager?.getShadowRoot?.();
  if (!root) return false;
  const container = root.getElementById?.("paper-shadow-container") || root;
  if (!container) return false;

  // Inject styles once per shadow root.
  if (!root.getElementById?.("zero-ready-toast-styles")) {
    const style = document.createElement("style");
    style.id = "zero-ready-toast-styles";
    style.textContent = `
      .zero-ready-toast {
        position: fixed; bottom: 24px; right: 24px;
        background: rgba(11, 16, 32, 0.95); color: rgba(255,255,255,0.92);
        border: 1px solid rgba(255,255,255,0.15); border-radius: 8px;
        padding: 12px 18px; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
        font-size: 13px; z-index: 999999; max-width: 320px;
        box-shadow: 0 8px 32px rgba(0,0,0,0.4);
        opacity: 0; transition: opacity 0.25s;
        display: flex; align-items: center; gap: 8px;
      }
      .zero-ready-toast.visible { opacity: 1; }
      .zero-ready-toast .msg { flex: 1; }
      .zero-ready-toast .close {
        background: none; border: none; color: rgba(255,255,255,0.5);
        cursor: pointer; margin-left: 12px; font-size: 16px;
        padding: 0 4px; line-height: 1;
      }
      .zero-ready-toast .close:hover { color: rgba(255,255,255,0.9); }
    `;
    container.appendChild(style);
  }

  const toast = document.createElement("div");
  toast.className = "zero-ready-toast";
  toast.setAttribute("data-testid", "zero-ready-toast");
  toast.innerHTML = `
    <span class="msg">${TOAST_MESSAGE}</span>
    <button class="close" type="button" aria-label="Dismiss">&times;</button>
  `;
  container.appendChild(toast);

  // Trigger fade-in.
  requestAnimationFrame(() => toast.classList.add("visible"));

  const dismiss = () => {
    toast.classList.remove("visible");
    setTimeout(() => toast.remove(), 300);
  };
  toast.querySelector(".close")?.addEventListener("click", dismiss);
  setTimeout(dismiss, DISMISS_MS);
  return true;
}
