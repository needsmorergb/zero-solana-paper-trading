/**
 * Shadow Trade Ingestion
 * Listens for SHADOW_TRADE_DETECTED messages from bridge scripts and records
 * real trades into shadow state using identical PnL logic as OrderExecution.
 *
 * Primary detection: RPC polling (via worker router: Helius + QuickNode + Alchemy) (background.js parses on-chain transactions)
 * Secondary detection: Bridge-level fetch interception (fast path for some platforms)
 */
import { Store } from "../store.js";
import { PnlCalculator } from "./pnl-calculator.js";
import { Analytics } from "./analytics.js";
import { Market } from "./market.js";
import { NarrativeTrust } from "./narrative-trust.js";
import { CoachTips } from "../ui/coach-tips.js";
import { AfterActionReview } from "../ui/after-action-review.js";
import { EliteNudge } from "../ui/elite-nudge.js";
import { SessionCloseUploader } from "../session-close-uploader.js";
import { evaluateFlaggedLossTrigger, evaluateGraduationTrigger, markRecapTriggerFired } from "./recap-trigger.js";

const POLL_INTERVAL_MS = 5_000; // 5 seconds - faster backup detection

export const ShadowTradeIngestion = {
  initialized: false,
  walletBalanceFetched: false,
  _pollTimer: null,
  _lastSignature: null,
  _polling: false,
  _backfillDone: false,
  _closePushDone: false,
  _beforeUnloadHandler: null,
  _visibilityHandler: null,
  _bridgeCooldownUntil: 0,
  _activeWalletAddress: null,
  _pollStartedAt: 0,

  init() {
    if (this.initialized) return;
    this.initialized = true;

    const isShadow = Store.isShadowMode();
    console.log(`[ShadowIngestion] Mode: ${isShadow ? "SHADOW" : Store.state?.settings?.tradingMode || "unknown"}`);

    // Listen for bridge-level swap detection (fast secondary path)
    window.addEventListener("message", (e) => {
      if (e.source !== window) return;
      if (!e.data?.__paper) return;

      if (e.data.type === "SHADOW_TRADE_DETECTED") {
        console.log(`[ShadowIngestion] Bridge swap event received: ${e.data.side} ${e.data.mint?.slice(0, 8) || "?"}`);
        this.handleDetectedTrade(e.data);
      }

      if (e.data.type === "SHADOW_TX_SUBMITTED") {
        console.log(`[ShadowIngestion] TX submitted (RPC intercept): sig=${e.data.signature?.slice(0, 16)}...`);
        this.handleSubmittedTransaction(e.data.signature);
      }

      if (e.data.type === "WALLET_ADDRESS_DETECTED") {
        console.log(`[ShadowIngestion] Wallet address message received: ${e.data.walletAddress?.slice(0, 8) || "none"}${e.data.accountChanged ? " (account changed)" : ""}`);
        this.handleWalletAddress(e.data.walletAddress, e.data.accountChanged);
      }
    });

    // If wallet address already known from a previous session, start polling immediately
    const storedAddr = Store.state?.shadow?.walletAddress;
    if (storedAddr) {
      console.log(`[ShadowIngestion] Stored wallet found: ${storedAddr.slice(0, 8)}...`);
      // Load cursor before starting polling to avoid reprocessing old trades after SW idle.
      // If no cursor is found, _loadCursorFromSession is a no-op and startRpcPolling runs
      // its cursor-only poll to seed _lastSignature — this is correct and intentional.
      this._loadCursorFromSession().then(() => {
        this.startRpcPolling(storedAddr);
        this.proactiveFetchBalance();
      });
    } else {
      console.log("[ShadowIngestion] No stored wallet — waiting for bridge detection");
      console.log(`[ShadowIngestion] Store.state.shadow exists: ${!!Store.state?.shadow}`);
    }

    console.log("[ShadowIngestion] Initialized — listening for swap events + RPC polling");

    if (!this._beforeUnloadHandler) {
      this._beforeUnloadHandler = () => {
        this.pushTradesOnClose();

        // Phase 9: best-effort session-close queue on tab unload (fire-and-forget)
        try {
          const activeSession = Store.getActiveSession();
          if (activeSession && activeSession.id && (activeSession.trades?.length > 0)) {
            const mode = Store.isShadowMode() ? 'shadow' : 'paper';
            const tradesMap = Store.isShadowMode() ? Store.state.shadowTrades : Store.state.trades;
            const behavior = Store.getActiveBehavior();
            // Fire-and-forget — may not complete before unload
            SessionCloseUploader.captureSessionSnapshot(activeSession, tradesMap, behavior, mode);
          }
        } catch (_) { /* ignore — best effort */ }
      };
      window.addEventListener("beforeunload", this._beforeUnloadHandler);
    }

    // Backfill existing trades to backend
    setTimeout(() => this.backfillTrades(), 2000);
  },

  // --- RPC Polling (via worker RPC router: Helius + QuickNode + Alchemy) ---

  startRpcPolling(walletAddress) {
    if (this._pollTimer) return; // Already polling
    if (!walletAddress) return;

    this._activeWalletAddress = walletAddress;
    console.log(`[ShadowIngestion] Starting RPC polling for wallet: ${walletAddress}`);
    console.log(`[ShadowIngestion] Poll interval: ${POLL_INTERVAL_MS}ms`);

    // First poll: just capture the cursor (don't replay old trades)
    this._polling = false;
    this.pollWalletSwaps(walletAddress, true);

    // Subsequent polls every 5 seconds (only when tab is visible)
    if (!document.hidden) {
      this._pollTimer = setInterval(() => {
        this.pollWalletSwaps(walletAddress, false);
      }, POLL_INTERVAL_MS);
    }

    // Pause polling when tab is hidden, resume when visible
    if (!this._visibilityHandler) {
      this._visibilityHandler = () => {
        if (document.hidden) {
          if (this._pollTimer) {
            clearInterval(this._pollTimer);
            this._pollTimer = null;
            console.log('[ShadowIngestion] Tab hidden — RPC polling paused');
          }
        } else if (this._activeWalletAddress && !this._pollTimer) {
          this._pollTimer = setInterval(() => {
            this.pollWalletSwaps(this._activeWalletAddress, false);
          }, POLL_INTERVAL_MS);
          console.log('[ShadowIngestion] Tab visible — RPC polling resumed');
        }
      };
      document.addEventListener('visibilitychange', this._visibilityHandler);
    }
  },

  // Alias for backward compat (some callers may still use old name)
  startHeliusPolling(walletAddress) { return this.startRpcPolling(walletAddress); },

  stopRpcPolling() {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
    this._lastSignature = null;
    // Clear persisted cursor so fresh sessions start clean (fire-and-forget, no await needed)
    chrome.storage.session.remove('shadowCursor');
    this._polling = false;
    this._activeWalletAddress = null;
    if (this._visibilityHandler) {
      document.removeEventListener('visibilitychange', this._visibilityHandler);
      this._visibilityHandler = null;
    }
  },

  stopHeliusPolling() { return this.stopRpcPolling(); },

  async _saveCursorToSession(sig) {
    if (!sig) return;
    try {
      await chrome.storage.session.set({ shadowCursor: sig });
    } catch (e) {
      console.warn('[ShadowIngestion] Cursor session save failed:', e?.message || e);
    }
  },

  async _loadCursorFromSession() {
    try {
      const result = await chrome.storage.session.get('shadowCursor');
      if (result?.shadowCursor) {
        this._lastSignature = result.shadowCursor;
        console.log(`[ShadowIngestion] Cursor restored from session: ${this._lastSignature.slice(0, 12)}...`);
      } else {
        // No stored cursor — correct behavior. startRpcPolling() will run a cursor-only poll
        // that fetches the most recent signature and seeds _lastSignature. This is intentional.
        console.log('[ShadowIngestion] No stored cursor — cursor-only poll will seed _lastSignature on first run');
      }
    } catch (e) {
      console.warn('[ShadowIngestion] Could not load cursor from session:', e?.message || e);
    }
  },

  _pollCycleCount: 0,

  async pollWalletSwaps(walletAddress, cursorOnly) {
    // Reset stuck _polling flag if it has been true for >30s (service worker suspend edge case)
    if (this._polling && this._pollStartedAt && Date.now() - this._pollStartedAt > 30_000) {
      console.warn('[ShadowIngestion] Resetting stuck _polling flag (>30s)');
      this._polling = false;
    }
    if (this._polling) return; // Prevent overlapping polls
    // Skip poll if bridge just detected a trade — it already recorded it, no need to confirm via RPC
    if (!cursorOnly && Date.now() < this._bridgeCooldownUntil) return;
    this._polling = true;
    this._pollStartedAt = Date.now();
    this._pollCycleCount++;

    try {
      // More verbose logging for debugging
      if (this._pollCycleCount <= 3 || this._pollCycleCount % 4 === 0) {
        console.log(`[ShadowIngestion] RPC poll #${this._pollCycleCount} — wallet=${walletAddress.slice(0, 8)}... cursor=${this._lastSignature?.slice(0, 12) || "none"}`);
      }

      const response = await new Promise((resolve, reject) => {
        chrome.runtime.sendMessage(
          {
            type: "POLL_WALLET_SWAPS",
            walletAddress,
            lastSignature: this._lastSignature,
          },
          (resp) => {
            if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
            else resolve(resp);
          },
        );
      });

      if (!response?.ok) {
        console.warn("[ShadowIngestion] Poll error:", response?.error || "no response");
        return;
      }

      // Update cursor and persist to session storage (survives SW idle termination)
      if (response.lastSignature) {
        this._lastSignature = response.lastSignature;
        this._saveCursorToSession(this._lastSignature);
        // Mark that the polled wallet has been observed on-chain at least once.
        // Reconcile uses this flag to refuse synthesizing SELLs against wallets
        // that have never returned a signature (likely wrong/truncated address).
        this._swapFetchEverSucceeded = true;
      }

      // On first poll, just save cursor — don't process old trades
      if (cursorOnly) {
        console.log(
          `[ShadowIngestion] RPC cursor initialized: ${this._lastSignature || "none"}`,
        );
        console.log(`[ShadowIngestion] Future trades AFTER this signature will be detected`);
        return;
      }

      // Process new swaps
      const swaps = response.swaps || [];
      if (swaps.length > 0) {
        console.log(`[ShadowIngestion] RPC found ${swaps.length} new swap(s)`);
        // Log each swap for debugging
        for (const s of swaps) {
          console.log(`[ShadowIngestion] RPC swap: ${s.side} ${s.mint?.slice(0, 8) || "?"} ${s.solAmount?.toFixed(4) || "?"} SOL sig=${s.signature?.slice(0, 12) || "?"}`);
        }
      } else if (this._pollCycleCount % 4 === 0) {
        // Every 60s, log that polling is active but found nothing (confirms polling is working)
        console.log(`[ShadowIngestion] RPC poll: no new swaps (cursor: ${this._lastSignature?.slice(0, 12) || "none"})`);
      }

      for (const swap of swaps) {
        await this.handleDetectedTrade(swap);
      }

      // Position reconciliation — run every 6th cycle (~30s) regardless of
      // swap activity. Belt-and-suspenders for the case where a SELL was
      // missed by both bridge interception AND RPC swap parsing (e.g. small
      // sell falling under the SOL-delta threshold, or a versioned-tx with
      // lookup tables that hides the wallet from accountKeys). The
      // _reconciling flag prevents overlap if a previous run is still
      // in flight, so this is safe to fire alongside busy swap activity.
      if (this._pollCycleCount % 6 === 0) {
        this.reconcileOpenPositions(walletAddress).catch(e => {
          console.warn("[ShadowIngestion] Reconcile failed:", e?.message || e);
        });
      }
    } catch (e) {
      console.warn("[ShadowIngestion] RPC poll failed:", e?.message || e);
    } finally {
      this._polling = false;
    }
  },

  /**
   * Reconcile open shadow positions against on-chain wallet balances.
   *
   * For each open position, query the worker for the current SPL token balance.
   * If balance is effectively zero (< 1% of position qty, dust tolerance) but
   * the client thinks the position is open, synthesize a SELL event using the
   * last-known market price. This catches sells that slip past both detection
   * paths.
   *
   * Throttled: only one reconciliation in flight at a time. Skipped if no open
   * positions exist (cheap early return).
   */
  async reconcileOpenPositions(walletAddress) {
    if (this._reconciling) return;
    if (!walletAddress) return;

    // Guard: refuse to synthesize SELLs if we've never had a successful swap-poll
    // response for this wallet. The polled address might be wrong (e.g. a 32-char
    // truncated/UI string emitted by some DEX bridges). Without this guard the
    // FETCH_TOKEN_BALANCE call returns 0 for every mint and reconcile would close
    // every open position at $0.
    if (!this._swapFetchEverSucceeded) {
      console.log("[ShadowIngestion] RECONCILE skipped: swap polling has not succeeded yet for this wallet");
      return;
    }

    const positions = Store.getActivePositions ? Store.getActivePositions() : null;
    if (!positions || typeof positions !== 'object') return;

    const openMints = Object.keys(positions).filter(mint => {
      const p = positions[mint];
      return p && (p.qtyTokens || 0) > 0;
    });
    if (openMints.length === 0) return;

    this._reconciling = true;
    try {
      for (const mint of openMints) {
        const position = positions[mint];
        const expectedQty = position.qtyTokens || 0;
        if (expectedQty <= 0) continue;

        // Worker token-balance lookup via background (avoids CORS).
        const resp = await new Promise((resolve) => {
          chrome.runtime.sendMessage(
            { type: "FETCH_TOKEN_BALANCE", walletAddress, mint },
            (r) => {
              if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
              else resolve(r);
            },
          );
        });

        if (!resp?.ok) {
          console.warn(`[ShadowIngestion] reconcile: balance fetch failed for ${mint.slice(0, 8)}: ${resp?.error || "no response"}`);
          continue;
        }

        const onChainBalance = resp.balance || 0;
        const dustThreshold = expectedQty * 0.01; // 1% — handles fees / dust leftover

        if (onChainBalance < dustThreshold) {
          // Race guard: re-read live position qty after the awaited balance
          // fetch. A real RPC/bridge SELL may have closed it during the await
          // — abort so we don't double-close (synthetic + real).
          const livePos = positions[mint];
          const liveQty = livePos?.qtyTokens || 0;
          if (liveQty <= 0) {
            console.log(`[ShadowIngestion] RECONCILE skipped: ${mint.slice(0, 8)} already closed during balance fetch`);
            continue;
          }

          console.log(`[ShadowIngestion] RECONCILE: ${mint.slice(0, 8)} on-chain=${onChainBalance.toFixed(4)} live-qty=${liveQty.toFixed(4)} → synthesizing missed SELL`);

          // Synthesize the SELL using the position's last-known price.
          // Fallback chain matches pnl-hud.js / pnl-calculator.js precedence:
          // PositionPriceManager-fed lastPriceUsd (15s polled, freshest) →
          // lastMarkPriceUsd (set on BUY/SELL) → avgCostUsdPerToken (entry).
          // We don't have the real signature, so use a synthetic marker the
          // dedup logic recognizes as "reconciliation" (won't conflict with
          // bridge or RPC events).
          const priceUsd = livePos.lastPriceUsd || livePos.lastMarkPriceUsd || livePos.avgCostUsdPerToken || 0;
          const tokenAmount = liveQty - onChainBalance;
          const solUsd = (typeof Market?.solUsd === 'number' ? Market.solUsd : 100);
          const proceedsUsd = tokenAmount * priceUsd;
          const solAmount = solUsd > 0 ? proceedsUsd / solUsd : 0;

          await this.handleDetectedTrade({
            side: "SELL",
            mint,
            symbol: livePos.symbol || null,
            solAmount,
            tokenAmount,
            priceUsd,
            signature: `reconcile_${Date.now()}_${mint.slice(0, 8)}`,
            source: "reconcile",
          });
        }
      }
    } finally {
      this._reconciling = false;
    }
  },

  /**
   * MANUAL RECOVERY UTILITY — undo the false synthetic SELLs caused by the
   * 2026-05-09 truncated-wallet bug. Call from the extension service-worker
   * console with:
   *
   *     ShadowTradeIngestion.recoverFromFalseReconcileSells({ dryRun: true })
   *
   * to preview what would be reverted. Pass `{ dryRun: false }` to apply.
   *
   * Detects shadow SELL fills with `source === "reconcile"` AND `signature`
   * matching `reconcile_*`. For each one, restores the position quantity
   * (and cost basis if the position was fully closed by the fake SELL),
   * subtracts the fake proceeds from session balance, undoes the realized
   * PnL contribution, and deletes the fill record.
   *
   * Safe to run multiple times (idempotent — once a reconcile fill is
   * deleted it won't be re-detected). Does NOT re-fire analytics, streaks,
   * or coaching triggers — those need manual cleanup if you want them
   * re-derived from the true session history.
   */
  async recoverFromFalseReconcileSells({ dryRun = true } = {}) {
    const state = Store.state;
    if (!state || !state.shadowTrades) {
      console.log("[Recover] No shadow trades found");
      return { found: 0, reverted: 0 };
    }
    const fakeFills = Object.entries(state.shadowTrades).filter(([_, t]) => {
      return t && t.source === "reconcile" && typeof t.signature === "string" && t.signature.startsWith("reconcile_");
    });
    if (fakeFills.length === 0) {
      console.log("[Recover] No reconcile-flagged SELLs found");
      return { found: 0, reverted: 0 };
    }

    console.log(`[Recover] Found ${fakeFills.length} reconcile SELL(s):`);
    for (const [id, t] of fakeFills) {
      console.log(`  - ${t.symbol || t.mint?.slice(0, 8)} qty=${Math.abs(t.qtyTokensDelta || 0).toFixed(2)} pnl=${(t.realizedPnlSol || 0).toFixed(4)} SOL signature=${t.signature}`);
    }
    if (dryRun) {
      console.log("[Recover] dryRun=true — no changes applied. Re-run with { dryRun: false } to apply.");
      return { found: fakeFills.length, reverted: 0, fakeFills };
    }

    const positions = state.shadowPositions || {};
    const session = state.shadowSession || {};
    let reverted = 0;
    for (const [id, t] of fakeFills) {
      const mint = t.mint;
      if (!mint) continue;
      const qtyToRestore = Math.abs(t.qtyTokensDelta || 0);
      const proceedsSol = t.solAmount || 0;
      const pnlSol = t.realizedPnlSol || 0;
      const fillPriceUsd = t.fillPriceUsd || 0;

      // Restore the position. If position was zeroed by the fake SELL, recreate it
      // from the trade record. If it still exists with reduced qty, just add back.
      let pos = positions[mint];
      if (!pos || (pos.qtyTokens || 0) === 0) {
        // Position was fully closed by the fake SELL — recreate from trade record.
        pos = pos || {
          mint,
          symbol: t.symbol,
          ts: Date.now(),
          realizedPnlUsd: 0,
        };
        // We don't have entry price/MC any more — best-effort restore using fill price as cost basis.
        // This means the user may see slightly skewed avgCost going forward; advise them in console.
        const restoredCostUsd = qtyToRestore * fillPriceUsd;
        pos.qtyTokens = qtyToRestore;
        pos.costBasisUsd = restoredCostUsd;
        pos.avgCostUsdPerToken = fillPriceUsd;
        pos.totalSolSpent = (pos.totalSolSpent || 0) + (restoredCostUsd / (Market?.solUsd || 100));
        positions[mint] = pos;
        console.warn(`[Recover] ${pos.symbol}: position fully closed by fake SELL — recreated using fill price ${fillPriceUsd} as cost basis (real entry price unknown). Verify avgCost manually.`);
      } else {
        pos.qtyTokens += qtyToRestore;
        // Don't change cost basis — the fake SELL didn't add tokens, just removed them.
      }
      // Undo realized PnL contribution.
      pos.realizedPnlUsd = (pos.realizedPnlUsd || 0) - (pnlSol * (Market?.solUsd || 100));

      // Undo session-level effects.
      session.balance = (session.balance || 0) - proceedsSol;
      session.realized = (session.realized || 0) - pnlSol;

      // Remove the fill record.
      delete state.shadowTrades[id];
      // Remove from session.trades array if present.
      if (Array.isArray(session.trades)) {
        const idx = session.trades.indexOf(id);
        if (idx >= 0) session.trades.splice(idx, 1);
      }
      reverted += 1;
    }
    await Store.save();
    console.log(`[Recover] Reverted ${reverted} false SELL(s). Reload the page to refresh the HUD.`);
    return { found: fakeFills.length, reverted };
  },

  // --- Wallet Address Detection ---

  // When true, wallet was confirmed from a real on-chain transaction.
  // Generic wallet capture (window.solana.publicKey) must NOT overwrite it.
  _walletConfirmedFromTx: false,

  // Counter of successful swap-fetch responses (any swaps OR an empty list IS NOT enough —
  // we need at least one positive observation that the wallet exists on chain).
  // Used by reconcileOpenPositions to refuse synthesizing SELLs when we have no evidence
  // the polled wallet is actually correct (defense against truncated/UI wallet addresses
  // emitted by some platforms — Trojan emits a 32-char display string that is NOT a valid
  // 44-char Solana address; without this guard, polling silently fails and reconcile
  // synthesizes false SELLs at $0).
  _swapFetchEverSucceeded: false,

  async handleWalletAddress(addr, accountChanged = false) {
    if (!addr || typeof addr !== "string") return;

    // Validate Solana address shape: 32-44 chars, base58 alphabet (no 0/O/I/l).
    // Trojan and possibly other DEX UIs emit truncated/display strings via WALLET_ADDRESS_DETECTED
    // (e.g. 32-char Trojan UI ID). Storing these as the wallet would make RPC polling silently
    // fail and reconcile synthesize false SELLs at last-known price.
    const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]+$/;
    const isValidSolanaAddress = (s) => typeof s === "string" && s.length >= 32 && s.length <= 44 && BASE58_RE.test(s);
    if (!isValidSolanaAddress(addr)) {
      console.warn(`[ShadowIngestion] Rejected non-Solana wallet address: "${addr}" (len=${addr.length})`);
      return;
    }

    const shadow = Store.state?.shadow;
    if (!shadow) return;

    // If wallet was confirmed from a real tx, ignore generic provider capture
    // (providers like window.solana may report a different wallet than the trading one)
    if (this._walletConfirmedFromTx && !accountChanged && shadow.walletAddress && shadow.walletAddress !== addr) {
      return; // Don't overwrite tx-confirmed wallet with provider wallet
    }

    // Skip if same address unless explicitly flagged as account change
    if (shadow.walletAddress === addr && !accountChanged) return;

    const wasChanged = shadow.walletAddress && shadow.walletAddress !== addr;
    shadow.walletAddress = addr;
    await Store.save();
    console.log(`[ShadowIngestion] Wallet address ${wasChanged ? 'CHANGED' : 'stored'}: ${addr.slice(0, 8)}...`);

    // Deferred real-trader detection: if welcome page set pendingTraderCheck, fire CHECK_WALLET_HISTORY
    // to determine if user should be routed to Shadow path instead of the paper tutorial.
    try {
      const onboarding = Store.state?.settings?.onboarding;
      if (onboarding?.pendingTraderCheck && !onboarding.completed && !onboarding.hardDismissed) {
        console.log('[ShadowIngestion] pendingTraderCheck → calling CHECK_WALLET_HISTORY');
        chrome.runtime.sendMessage(
          { type: 'CHECK_WALLET_HISTORY', walletAddress: addr },
          async (res) => {
            if (chrome.runtime.lastError) {
              console.warn('[ShadowIngestion] CHECK_WALLET_HISTORY runtime error:', chrome.runtime.lastError.message);
              // Clear flag on error so we don't retry indefinitely
              if (Store.state?.settings?.onboarding) {
                Store.state.settings.onboarding.pendingTraderCheck = false;
                await Store.save();
              }
              return;
            }
            console.log('[ShadowIngestion] CHECK_WALLET_HISTORY result:', res);
            if (res?.ok && res.isRealTrader) {
              // Dynamic import to avoid circular dependency at module load time
              const { OnboardingController } = await import('./onboarding-controller.js');
              await OnboardingController.routeToShadowPath();
            } else {
              // Not a real trader or detection failed — clear flag and stay on paper path
              if (Store.state?.settings?.onboarding) {
                Store.state.settings.onboarding.pendingTraderCheck = false;
                await Store.save();
              }
            }
          }
        );
      }
    } catch (e) {
      console.warn('[ShadowIngestion] Trader detection error (failing soft):', e);
    }

    // Restart RPC polling with new wallet (reset cursor for fresh start)
    if (wasChanged) {
      this.stopRpcPolling();
    }
    this.startRpcPolling(addr);

    // Proactively fetch balance when in shadow mode
    this.proactiveFetchBalance();
  },

  // --- RPC sendTransaction Interception ---

  _pendingTxSignatures: new Set(),

  async handleSubmittedTransaction(signature) {
    if (!signature || typeof signature !== 'string') return;
    if (!Store.isShadowMode()) return;
    if (this._pendingTxSignatures.has(signature)) return; // Deduplicate
    this._pendingTxSignatures.add(signature);

    // Brief delay to let the tx confirm on-chain
    await new Promise(r => setTimeout(r, 3000));

    try {
      const response = await new Promise((resolve, reject) => {
        chrome.runtime.sendMessage(
          { type: "PARSE_TRANSACTION", signature },
          (resp) => {
            if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
            else resolve(resp);
          },
        );
      });

      if (!response?.ok || !response.swap) {
        console.log(`[ShadowIngestion] TX ${signature.slice(0, 12)}... not a swap or parse failed`);
        return;
      }

      const swap = response.swap;
      console.log(`[ShadowIngestion] TX parsed: ${swap.side} ${swap.mint?.slice(0, 8)} ${swap.solAmount?.toFixed(4)} SOL wallet=${swap.walletAddress?.slice(0, 8)}`);

      // Update wallet if different from what we're polling
      if (swap.walletAddress && swap.walletAddress !== Store.state?.shadow?.walletAddress) {
        console.log(`[ShadowIngestion] Wallet auto-updated from tx: ${swap.walletAddress.slice(0, 8)}...`);
        this._walletConfirmedFromTx = true; // Lock wallet — don't let generic capture overwrite
        await this.handleWalletAddress(swap.walletAddress, true);
      }

      // Set bridge cooldown to suppress redundant RPC poll detections
      this._bridgeCooldownUntil = Date.now() + 15000;

      // Record the trade
      await this.handleDetectedTrade({
        type: "SHADOW_TRADE_DETECTED",
        ...swap,
        source: "rpc-intercept",
        ts: Date.now(),
      });
    } catch (e) {
      console.warn(`[ShadowIngestion] TX parse failed for ${signature.slice(0, 12)}:`, e?.message || e);
    } finally {
      this._pendingTxSignatures.delete(signature);
    }
  },

  async proactiveFetchBalance() {
    if (this.walletBalanceFetched) return;
    if (!Store.isShadowMode()) return;

    const session = Store.state?.shadowSession;
    if (!session) return;

    // Don't overwrite user-specified start balance
    // Auto-fetch only if user hasn't set a budget (balance = 0)
    if (session.balance > 0) {
      console.log(`[ShadowIngestion] User-defined start balance: ${session.balance.toFixed(4)} SOL — skipping wallet auto-detect`);
      this.walletBalanceFetched = true;
      return;
    }

    const walletAddress = Store.state?.shadow?.walletAddress;
    if (!walletAddress) return;

    this.walletBalanceFetched = true;
    console.log(`[ShadowIngestion] No start balance set — auto-detecting from wallet...`);

    try {
      const response = await new Promise((resolve, reject) => {
        chrome.runtime.sendMessage(
          { type: "GET_WALLET_BALANCE", walletAddress },
          (resp) => {
            if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
            else resolve(resp);
          },
        );
      });

      if (response && response.ok && response.balance > 0) {
        session.balance = response.balance;
        session.equity = response.balance;
        await Store.save();
        console.log(
          `[ShadowIngestion] Wallet balance: ${response.balance.toFixed(4)} SOL`,
        );
        if (window.ZeroHUD && window.ZeroHUD.updateAll) {
          window.ZeroHUD.updateAll();
        }
      }
    } catch (e) {
      console.warn("[ShadowIngestion] Proactive balance fetch failed:", e);
      this.walletBalanceFetched = false; // Allow retry
    }
  },

  // --- Trade Processing ---

  /**
   * CONV-01: Check whether to show the first-swap Shadow Mode trial offer to a Free user.
   * Called from handleDetectedTrade before the shadow-mode early return so we intercept
   * the highest-intent moment in the funnel (real trade detected, user not yet in shadow mode).
   *
   * All 6 eligibility conditions must pass; dynamically imports Paywall to respect core/ui boundary.
   */
  maybeShowFirstSwapOffer(data) {
    try {
      // Condition 1: BUY only (strongest intent signal; SELLs are often exits)
      if (data?.side !== 'BUY') return;

      // Condition 2: Not already in shadow mode (no point offering what they have)
      if (Store.isShadowMode()) return;

      // Condition 3: Not already elite (license or active elite preview)
      // eslint-disable-next-line no-restricted-syntax -- preview-ok: preview users have Shadow Mode access, no need to offer trial
      if (Store.isElite()) return;

      // Condition 4: Trial never used (activated, active, or expired all count as "used")
      const trialStatus = Store.getTrialStatus?.() || {};
      if (trialStatus.activated || trialStatus.active || trialStatus.expired) return;

      // Condition 5: One-time flag not set
      if (Store.state?.settings?._shadowTrialOfferShown) return;

      // Condition 6: ZERØ is enabled (respect the master toggle)
      if (!Store.state?.settings?.enabled) return;

      // All conditions pass — show the offer via dynamic import (core → ui boundary).
      import('../ui/paywall.js').then(({ Paywall }) => {
        Paywall.showFirstSwapOffer({
          side: data.side,
          mint: data.mint,
          symbol: data.symbol,
          solAmount: data.solAmount,
          priceUsd: data.priceUsd,
        });
      }).catch((e) => {
        console.warn('[ShadowIngestion] Failed to load Paywall for first-swap offer:', e);
      });

      console.log('[ShadowIngestion] First-swap offer triggered for', data?.symbol || data?.mint?.slice(0, 8));
    } catch (e) {
      console.warn('[ShadowIngestion] maybeShowFirstSwapOffer error:', e);
    }
  },

  async handleDetectedTrade(data) {
    // CONV-01: intercept before the shadow-mode gate drops the trade silently.
    // Eligibility is fully gated inside maybeShowFirstSwapOffer — this call is safe to run always.
    this.maybeShowFirstSwapOffer(data);

    if (!Store.isShadowMode()) {
      console.log(`[ShadowIngestion] Trade ignored — not in shadow mode (current: ${Store.state?.settings?.tradingMode || "?"})`);
      return;
    }

    const state = Store.state;
    if (!state) return;

    if (!state.settings?.enabled) {
      console.log("[ShadowIngestion] Trade ignored — ZERØ is disabled");
      return;
    }

    let { side, mint, symbol, solAmount, tokenAmount, priceUsd, signature, source } = data;
    source = source || "bridge";

    // Helius confirmed this trade on-chain — suppress redundant RPC polls for 15s.
    // CONTEXT.md locked decision: cooldown only fires when source === "helius" (on-chain confirmed).
    // Helius events always carry a confirmed signature (signature.length > 30); the length guard
    // is belt-and-suspenders only — source check is the authoritative condition.
    // Snackbar-immediate events (no confirmed signature) must NOT suppress RPC backup polling.
    if (source === "helius" && signature && signature.length > 30) {
      this._bridgeCooldownUntil = Date.now() + 15_000;
    }

    // TradingView and snackbar trades may have limited data — handle specially
    const isTvTrade = source === "tradingview";
    const isSnackbarTrade = source === "snackbar" || source === "snackbar-immediate";
    const needsEstimates = isTvTrade || isSnackbarTrade;

    if (!mint) {
      console.warn("[ShadowIngestion] Invalid swap data — missing mint");
      return;
    }

    // For trades that need estimates, we can work with partial data
    if (!needsEstimates && (!solAmount || solAmount <= 0)) {
      console.warn("[ShadowIngestion] Invalid swap data — missing solAmount:", {
        side,
        mint: mint?.slice(0, 12) || "null",
        solAmount,
        tokenAmount,
        signature: signature?.slice(0, 12) || "null",
        source,
      });
      return;
    }

    // For snackbar trades: we have solAmount but no tokenAmount/price
    // Record it anyway — RPC polling will provide accurate data later if needed
    if (isSnackbarTrade) {
      console.log(`[ShadowIngestion] Snackbar ${side}: ${solAmount} SOL — tokenAmount=${tokenAmount || 0}, priceUsd=${priceUsd || 0}`);
      // We'll estimate token amount from price if available, otherwise from position history
    }

    // For TV trades, estimate missing amounts
    if (isTvTrade) {
      if (side === "BUY") {
        // Estimate small SOL amount — RPC will correct later
        solAmount = solAmount || 0.1;  // Default 0.1 SOL buy
        console.log(`[ShadowIngestion] TV BUY: using estimated solAmount=${solAmount}`);
      } else if (side === "SELL") {
        // For SELL: close entire position (most common case for meme coins)
        const pos = state.shadowPositions?.[mint];
        if (pos && pos.qtyTokens > 0) {
          tokenAmount = pos.qtyTokens;
          // Estimate SOL from price if available
          if (priceUsd > 0) {
            const solUsd = PnlCalculator.getSolPrice();
            solAmount = (tokenAmount * priceUsd) / solUsd;
          } else {
            solAmount = 0.1; // Fallback
          }
          console.log(`[ShadowIngestion] TV SELL: closing position, tokenAmount=${tokenAmount.toFixed(2)}, estimated solAmount=${solAmount.toFixed(4)}`);
        } else {
          console.warn(`[ShadowIngestion] TV SELL: no position to close for ${mint.slice(0, 8)}`);
          return;
        }
      }
    }

    // Deduplicate: check if we've already recorded this tx
    const existingTrade = Object.values(state.shadowTrades || {}).find(
      (t) => t.signature === signature,
    );
    if (existingTrade) {
      // For TV trades, check if RPC later provides better data (matching time+side+mint)
      if (isTvTrade) {
        return; // TV trades are placeholders — skip silently
      }
      // For RPC trades that match a TV pseudo-signature, we could enrich here
      // For now, just skip duplicates
      return;
    }

    const srcLabel = source === "helius" ? "RPC" : source === "tradingview" ? "TradingView" : "Bridge";
    console.log(
      `[ShadowIngestion] Processing ${side} via ${srcLabel} — ${symbol || mint.slice(0, 8)}, ${solAmount?.toFixed(4) || "?"} SOL`,
    );

    // Update data with estimated values for TV trades
    data.solAmount = solAmount;
    data.tokenAmount = tokenAmount;

    if (side === "BUY") {
      await this.recordShadowBuy(state, data);
    } else if (side === "SELL") {
      await this.recordShadowSell(state, data);
    }

    // v3.4.4 (single-budget): All shadow BUYs tick the unified preview budget,
    // regardless of phase. The phase==='paper' branch still flips the phase
    // marker on the first shadow trade so the graduation-cohort recap fires
    // exactly once (Phase 37-03 Task 4). The marker no longer resets counters.
    try {
      const ep = state.settings?.elitePreview;
      if (ep) {
        if (ep.phase === 'paper') {
          const { transitionToRealPhase } = await import('./elite-preview.js');
          await transitionToRealPhase();
          // Plan 37-03 Task 4: graduation cohort modal — fires once on first
          // shadow trade (paper→real phase marker flip). Mutual-exclusion gate
          // via recapTriggerFiredAt.
          try {
            const cohort = await evaluateGraduationTrigger();
            if (cohort) {
              await markRecapTriggerFired(cohort);
              import('./recap-modal.js').then(({ RecapModal }) => {
                RecapModal.open({ cohort });
              }).catch((e) => {
                console.warn('[ShadowIngestion] graduation RecapModal load failed:', e?.message || e);
              });
              console.log('[ShadowIngestion] Graduation recap trigger fired');
            }
          } catch (e) {
            console.warn('[ShadowIngestion] graduation trigger error (non-fatal):', e?.message || e);
          }
        }
        // Single-budget tick: every shadow BUY counts, paper or real phase.
        // Mirrors order-execution.js semantics (SELLs don't tick the clock).
        if (side === 'BUY') {
          ep.tradesUsed = (ep.tradesUsed || 0) + 1;
          if (ep.active && ep.tradesUsed >= (ep.tradesLimit || 10) && !ep.completedAt) {
            ep.active = false;
            ep.completedAt = Date.now();

            // Plan 37-05 Task 3 — recap modal on preview exhaustion. Mirrors
            // the paper-side exhaustion trigger in order-execution.js. Safety-
            // net trigger per D-13 — always fires regardless of 37-03's
            // mutual-exclusion gate.
            import('./recap-modal.js').then(({ RecapModal }) => {
              RecapModal.open({ cohort: 'trial-exhausted' });
            }).catch((e) => {
              console.warn('[ShadowIngestion] RecapModal load failed:', e?.message || e);
            });
          }
        }
      }
    } catch (e) {
      console.warn('[ShadowIngestion] elitePreview phase tick failed (non-fatal):', e?.message || e);
    }

    await Store.save();

    // After SELL: check if last shadow position just closed — fire deferred expiry modal if pending
    if (side === "SELL") {
      this._maybeFirePendingExpiry();
    }

    // Trigger HUD update
    if (window.ZeroHUD && window.ZeroHUD.updateAll) {
      window.ZeroHUD.updateAll();
    }
  },

  _maybeFirePendingExpiry() {
    try {
      if (!Store.state?.settings?._pendingTrialExpiredModal) return;

      // Shadow path: check shadow positions directly (not mode-aware getActivePositions)
      // because the user may have switched modes since the deferral.
      const positions = Store.state?.shadowPositions || {};
      const hasOpen = Object.values(positions).some(
        (p) => p && Number(p.qtyTokens) > 0
      );
      if (hasOpen) return;

      // Clear flag BEFORE firing to guarantee single-fire semantics.
      Store.state.settings._pendingTrialExpiredModal = false;
      Store.save();

      import('../ui/paywall.js').then(({ Paywall }) => {
        Paywall.showTrialExpiredModal();
        console.log('[Trial] Deferred expiry modal fired after final shadow position closed');
      }).catch((e) => {
        console.warn('[ShadowIngestion] Failed to load Paywall for deferred expiry:', e);
      });
    } catch (e) {
      console.warn('[ShadowIngestion] _maybeFirePendingExpiry error:', e);
    }
  },

  async recordShadowBuy(state, data) {
    const { mint, symbol, solAmount, tokenAmount, priceUsd, signature, source } = data;
    const session = state.shadowSession;

    // On first BUY: auto-detect wallet balance
    if (!this.walletBalanceFetched && session.balance === 0) {
      await this.fetchWalletBalance(session, solAmount);
    }

    const solUsd = PnlCalculator.getSolPrice();
    const buyUsd = solAmount * solUsd;

    // PRIORITY 1: Calculate execution price from on-chain amounts (most accurate)
    let tokenPriceUsd = priceUsd;
    if ((!tokenPriceUsd || tokenPriceUsd <= 0) && tokenAmount > 0 && buyUsd > 0) {
      // Derive from actual trade amounts: price = buyUsd / tokens
      tokenPriceUsd = buyUsd / tokenAmount;
      console.log(`[ShadowIngestion] BUY price derived from amounts: $${tokenPriceUsd.toFixed(10)}`);
    }
    // PRIORITY 2: Fall back to market price if amounts unavailable
    if (!tokenPriceUsd || tokenPriceUsd <= 0) {
      tokenPriceUsd = Market.price || 0;
      if (tokenPriceUsd > 0) {
        console.log(`[ShadowIngestion] BUY price fallback to Market: $${tokenPriceUsd.toFixed(10)}`);
      }
    }

    // Calculate qty: prefer on-chain amount, then derive from price
    let qtyDelta;
    let qtyEstimated = false;
    if (tokenAmount > 0) {
      qtyDelta = tokenAmount;  // Use on-chain amount directly (most accurate)
    } else if (tokenPriceUsd > 0) {
      qtyDelta = buyUsd / tokenPriceUsd;  // Derive from price
    } else {
      // FALLBACK: For snackbar trades without price, use a placeholder quantity
      // This creates a position that RPC polling will update with accurate data
      // Better to track imprecisely than to miss trades entirely
      const source = data.source || "bridge";
      if (source === "snackbar") {
        // Use a nominal qty based on SOL amount — will be corrected by RPC
        qtyDelta = buyUsd * 1000000; // Assume very cheap meme coin price ($0.000001)
        qtyEstimated = true;
        console.warn(`[ShadowIngestion] BUY: No price available — using estimated qty=${qtyDelta.toFixed(0)} (will be corrected by RPC)`);
      } else {
        console.warn("[ShadowIngestion] Cannot determine token quantity — no amount or price");
        return;
      }
    }

    // Init position if new
    if (!state.shadowPositions[mint]) {
      state.shadowPositions[mint] = {
        mint,
        symbol: symbol || Market.currentSymbol || "UNKNOWN",
        qtyTokens: 0,
        costBasisUsd: 0,
        avgCostUsdPerToken: 0,
        realizedPnlUsd: 0,
        totalSolSpent: 0,
        entryMarketCapUsdReference: null,
        lastMarkPriceUsd: tokenPriceUsd,
        ts: Date.now(),
      };
    }

    const pos = state.shadowPositions[mint];

    // Update WAC (identical to OrderExecution.buy)
    pos.qtyTokens += qtyDelta;
    pos.costBasisUsd += buyUsd;
    pos.totalSolSpent += solAmount;
    pos.avgCostUsdPerToken = pos.qtyTokens > 0 ? pos.costBasisUsd / pos.qtyTokens : 0;
    pos.lastMarkPriceUsd = tokenPriceUsd;

    // Plan 37-03 Task 1: Snapshot Trust Score at buy time so a future SELL evaluator
    // can determine whether the entry was on a flagged token. Only set on first BUY
    // for this position (don't overwrite a clean original entry score with a later
    // re-add). Race-safe: undefined → trigger treats as "not flagged" (conservative).
    try {
      const ntData = (typeof NarrativeTrust !== 'undefined' && NarrativeTrust && typeof NarrativeTrust.getData === 'function')
        ? NarrativeTrust.getData()
        : null;
      const ntMint = NarrativeTrust?.currentMint;
      if (ntData && typeof ntData.score === 'number' && ntMint === mint && pos.trustScoreAtBuy === undefined) {
        pos.trustScoreAtBuy = ntData.score;
      }
    } catch (e) { /* never block trade ingestion */ }

    // Weighted average entry MC (matches order-execution.js pattern)
    if (Market.marketCap > 0) {
      const oldSolSpent = pos.totalSolSpent - solAmount;
      if (pos.entryMarketCapUsdReference === null || oldSolSpent <= 0) {
        pos.entryMarketCapUsdReference = Market.marketCap;
      } else {
        pos.entryMarketCapUsdReference =
          (oldSolSpent * pos.entryMarketCapUsdReference + solAmount * Market.marketCap) / pos.totalSolSpent;
      }
    }

    // Record fill
    const fillId = this.recordShadowFill(state, {
      side: "BUY",
      mint,
      symbol: pos.symbol,
      solAmount,
      usdNotional: buyUsd,
      qtyTokensDelta: qtyDelta,
      fillPriceUsd: tokenPriceUsd,
      marketCapUsdAtFill: Market.marketCap || 0,
      priceSource: "shadow_swap",
      strategy: state.shadow?.declaredStrategy || "Unknown",
      signature,
      source,
      mode: "shadow",
    });

    // Deduct from session balance
    session.balance -= solAmount;

    // Discipline scoring
    try {
      const trade = state.shadowTrades[fillId];
      if (trade) {
        Analytics.calculateDiscipline(trade, state);
        Analytics.logTradeEvent(state, trade);
        Analytics.detectBuyPatterns(trade, state); // FOMO + SUNK_COST (BUY-side)
      }
    } catch (e) {
      console.warn("[ShadowIngestion] Analytics error:", e);
    }

    console.log(
      `[ShadowIngestion] BUY recorded: ${pos.symbol} +${qtyDelta.toFixed(2)} tokens, ${solAmount.toFixed(4)} SOL`,
    );

    // Check behavioral triggers for Coach Tips
    try {
      CoachTips.checkTriggers({ side: 'BUY', solAmount });
    } catch (e) { /* Coach tips should not block trade */ }
  },

  async recordShadowSell(state, data) {
    const { mint, symbol, solAmount, tokenAmount, priceUsd, signature, source } = data;
    const session = state.shadowSession;
    const pos = state.shadowPositions[mint];

    if (!pos || pos.qtyTokens <= 0) {
      console.warn(`[ShadowIngestion] SELL for unknown/empty position: ${mint.slice(0, 8)}`);
      return;
    }

    const solUsd = PnlCalculator.getSolPrice();

    // PRIORITY 1: Calculate execution price from on-chain amounts (most accurate)
    // This is critical for correct PnL — Market.price is current price, not execution price
    let tokenPriceUsd = priceUsd;
    if ((!tokenPriceUsd || tokenPriceUsd <= 0) && tokenAmount > 0 && solAmount > 0) {
      // Derive from actual trade amounts: price = (SOL × SOL_USD) / tokens
      tokenPriceUsd = (solAmount * solUsd) / tokenAmount;
      console.log(`[ShadowIngestion] SELL price derived from amounts: $${tokenPriceUsd.toFixed(10)}`);
    }
    // PRIORITY 2: Fall back to market price if amounts unavailable
    if (!tokenPriceUsd || tokenPriceUsd <= 0) {
      tokenPriceUsd = Market.price || pos.lastMarkPriceUsd || 0;
      if (tokenPriceUsd > 0) {
        console.log(`[ShadowIngestion] SELL price fallback to Market: $${tokenPriceUsd.toFixed(10)}`);
      }
    }

    // Calculate qty sold: prefer on-chain amount, then derive from price
    let qtyDelta;
    if (tokenAmount > 0) {
      // Use on-chain token amount, clamped to tracked position qty
      qtyDelta = Math.min(tokenAmount, pos.qtyTokens);
    } else if (solAmount > 0 && tokenPriceUsd > 0) {
      // Derive from SOL proceeds / price
      const sellUsd = solAmount * solUsd;
      qtyDelta = sellUsd / tokenPriceUsd;
      qtyDelta = Math.min(qtyDelta, pos.qtyTokens);
    } else if (solAmount > 0) {
      // Real sell with known SOL but unknown price — close full position
      console.warn("[ShadowIngestion] Cannot determine exact sell qty — closing full position");
      qtyDelta = pos.qtyTokens;
    } else if (source === "snackbar" || source === "snackbar-immediate") {
      // Padre percent-based sell: snackbar carries no SOL/token amount.
      // Close the entire position at current market price; RPC parse-tx
      // will overwrite with exact amounts when the on-chain confirmation lands.
      qtyDelta = pos.qtyTokens;
      if (!tokenPriceUsd || tokenPriceUsd <= 0) {
        tokenPriceUsd = Market.price || pos.lastMarkPriceUsd || pos.avgCostUsdPerToken || 0;
      }
      console.log(`[ShadowIngestion] Snackbar SELL: closing full position ${pos.qtyTokens.toFixed(2)} tokens @ $${tokenPriceUsd.toFixed(10)} (RPC will reconcile)`);
    } else {
      console.warn("[ShadowIngestion] Cannot determine sell quantity");
      return;
    }

    if (qtyDelta <= 0) return;

    const proceedsUsd = qtyDelta * tokenPriceUsd;

    // WAC Close Math (identical to OrderExecution.sell)
    const costRemovedUsd = qtyDelta * pos.avgCostUsdPerToken;
    const pnlEventUsd = proceedsUsd - costRemovedUsd;

    pos.realizedPnlUsd += pnlEventUsd;
    pos.qtyTokens -= qtyDelta;
    pos.costBasisUsd -= costRemovedUsd;
    pos.totalSolSpent -= costRemovedUsd / solUsd;

    // Track if position is fully closed for AAR
    const positionFullyClosed = pos.qtyTokens < 0.000001;
    const holdTime = positionFullyClosed ? Date.now() - pos.ts : 0;
    const entryPrice = pos.avgCostUsdPerToken; // Capture before reset
    const positionCostSol = costRemovedUsd / solUsd; // SOL cost basis for AAR

    if (positionFullyClosed) {
      pos.qtyTokens = 0;
      pos.costBasisUsd = 0;
      pos.avgCostUsdPerToken = 0;
      pos.totalSolSpent = 0;
      pos.entryMarketCapUsdReference = null;
    }

    // Convert to SOL
    const proceedsSol = proceedsUsd / solUsd;
    const pnlEventSol = pnlEventUsd / solUsd;

    // Record fill
    const fillId = this.recordShadowFill(state, {
      side: "SELL",
      mint,
      symbol: pos.symbol,
      solAmount: proceedsSol,
      qtyTokensDelta: -qtyDelta,
      proceedsUsd,
      fillPriceUsd: tokenPriceUsd,
      marketCapUsdAtFill: Market.marketCap || 0,
      priceSource: "shadow_swap",
      strategy: state.shadow?.declaredStrategy || "Unknown",
      signature,
      realizedPnlSol: pnlEventSol,
      source,
      mode: "shadow",
    });

    // Update session
    session.balance += proceedsSol;
    session.realized = (session.realized || 0) + pnlEventSol;

    // Update streaks + behavioral analytics. Thread cost basis / ROI / entry time for the
    // win-onset (EUPHORIA) and PANIC detectors (identical to OrderExecution.sell).
    try {
      const _costSol = solUsd > 0 ? costRemovedUsd / solUsd : 0;
      const _roiPct = costRemovedUsd > 0 ? (pnlEventUsd / costRemovedUsd) * 100 : null;
      Analytics.updateStreaks(
        {
          side: "SELL",
          realizedPnlSol: pnlEventSol,
          mint,
          symbol: pos.symbol,
          costSol: _costSol,
          roiPct: _roiPct,
          entryTs: pos.ts || null,
          ts: Date.now(),
        },
        state
      );
      const trade = state.shadowTrades[fillId];
      if (trade) {
        Analytics.calculateDiscipline(trade, state);
        Analytics.logTradeEvent(state, trade);
      }
    } catch (e) {
      console.warn("[ShadowIngestion] Analytics error:", e);
    }

    console.log(
      `[ShadowIngestion] SELL recorded: ${pos.symbol} -${qtyDelta.toFixed(2)} tokens, PnL: ${pnlEventSol.toFixed(4)} SOL`,
    );

    // Check behavioral triggers for Coach Tips
    try {
      CoachTips.checkTriggers({ side: 'SELL', solAmount: proceedsSol, realizedPnlSol: pnlEventSol });
    } catch (e) { /* Coach tips should not block trade */ }

    // Plan 37-03 Task 3: flagged-loss recap trigger (cohort G).
    // Fires once per install on the first shadow SELL with negative PnL where
    // the BUY was on a Trust-Score-flagged token (score < 40). Non-elite only.
    // Mutual-exclusion gate via settings.firstSwapOfferShownAt.
    try {
      // D3 (Phase 50): settings.tier stripped — derive from facts. Faithful to the
      // prior `tier !== 'elite'` gate (pre-strip, trial/preview also read 'elite').
      // eslint-disable-next-line no-restricted-syntax -- preview-ok: matches the pre-Phase-50 tier==='elite' semantics for this non-elite recap nudge
      if (!Store.isElite()) {
        const recordedTrade = state.shadowTrades?.[fillId] || null;
        // Snapshot position fields BEFORE we hand off — close-reset above leaves
        // trustScoreAtBuy intact, but defensively copy for the evaluator.
        const positionAtSell = {
          mint: pos.mint,
          symbol: pos.symbol,
          trustScoreAtBuy: pos.trustScoreAtBuy,
        };
        const verdict = evaluateFlaggedLossTrigger({
          trade: recordedTrade,
          position: positionAtSell,
          settings: Store.state?.settings,
        });
        if (verdict.fire) {
          if (Store.state?.settings) {
            Store.state.settings.firstSwapOfferShownAt = Date.now();
          }
          await Store.save();
          // Dynamic import respects core/ui boundary.
          import('../ui/paywall.js').then(({ Paywall }) => {
            Paywall.showFirstSwapOffer({
              trade: recordedTrade,
              position: positionAtSell,
              reason: 'flagged_loss',
            });
          }).catch((e) => {
            console.warn('[ShadowIngestion] flagged-loss Paywall load failed:', e?.message || e);
          });
          console.log('[ShadowIngestion] Flagged-loss recap trigger fired for', positionAtSell.symbol);
        }
      }
    } catch (e) {
      console.warn('[ShadowIngestion] flagged-loss trigger error (non-fatal):', e?.message || e);
    }

    // Show After Action Review if position fully closed (Elite only)
    if (positionFullyClosed) {
      try {
        AfterActionReview.show({
          symbol: pos.symbol,
          entryPrice,
          exitPrice: tokenPriceUsd,
          size: positionCostSol,
          holdTime,
          realizedPnl: pnlEventSol
        });
      } catch (e) { /* AAR should not block trade */ }

      // Check for Elite Nudge (one-time for skipped users)
      try {
        EliteNudge.checkAndShow();
      } catch (e) { /* Elite nudge should not block trade */ }
    }

    // Push this trade to backend
    const tradeToPush = {
      mint,
      symbol: pos.symbol,
      side: "SELL",
      amountSol: proceedsSol,
      realizedPnlSol: pnlEventSol,
      holdTimeMs: positionFullyClosed ? holdTime : null,
      trustScore: state.shadowSession?.disciplineScore,
      sessionId: state.shadowSession?.id,
      disciplineScore: state.shadowSession?.disciplineScore,
      txSig: signature,
      source: source || "shadow",
      ts: Date.now(),
    };
    this.pushTradesToBackend([tradeToPush]).catch(() => {});
  },

  recordShadowFill(state, fillData) {
    if (!state.shadowTrades) state.shadowTrades = {};
    const id = "sh_" + Date.now().toString(36) + Math.random().toString(36).substr(2, 5);

    // Capture market snapshot at trade time for behavioral-market correlation
    const marketCtx = Market.context;
    const marketSnapshot = marketCtx ? {
      volume24h: marketCtx.vol24h || 0,
      priceChange24h: marketCtx.priceChange24h || 0,
      marketCap: Market.marketCap || 0,
      liquidity: marketCtx.liquidityUsd || 0,
    } : null;

    const fill = {
      id,
      ts: Date.now(),
      ...fillData,
      marketSnapshot,
    };
    state.shadowTrades[id] = fill;

    // Track in shadow session
    if (state.shadowSession) {
      if (!state.shadowSession.trades) state.shadowSession.trades = [];
      state.shadowSession.trades.push(id);
      state.shadowSession.tradeCount = (state.shadowSession.tradeCount || 0) + 1;
      // Update activity timestamp
      state.shadowSession.lastActivityTs = Date.now();
    }

    // Sync to D1 (fire-and-forget)
    const walletAddr = state?.shadow?.walletAddress;
    if (walletAddr) this._syncTradeToCloud(fill, walletAddr);

    return id;
  },

  async fetchWalletBalance(session, firstTradeAmount) {
    this.walletBalanceFetched = true;

    const walletAddress = Store.state?.shadow?.walletAddress;

    try {
      const response = await new Promise((resolve, reject) => {
        chrome.runtime.sendMessage(
          { type: "GET_WALLET_BALANCE", walletAddress },
          (resp) => {
            if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
            else resolve(resp);
          },
        );
      });

      if (response && response.ok && response.balance > 0) {
        session.balance = response.balance;
        console.log(
          `[ShadowIngestion] Wallet balance detected: ${response.balance.toFixed(4)} SOL`,
        );
        return;
      }
    } catch (e) {
      console.warn("[ShadowIngestion] Wallet balance fetch failed:", e);
    }

    // Fallback: estimate as 10x first trade size
    session.balance = firstTradeAmount * 10;
    console.log(
      `[ShadowIngestion] Wallet balance estimated: ~${session.balance.toFixed(4)} SOL`,
    );
  },


  /**
   * Fire-and-forget sync of a shadow trade to D1 via the worker.
   * Reads license key from chrome.storage — no-op if unavailable.
   */
  async _syncTradeToCloud(fill, walletAddress) {
    try {
      const data = await chrome.storage.local.get('settings');
      const licenseKey = data?.settings?.license?.key;
      if (!licenseKey || !walletAddress) return;

      fetch('https://zero-context-api.zerodata1.workers.dev/trades/sync', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${licenseKey}`,
        },
        body: JSON.stringify({
          id: fill.id,
          wallet: walletAddress,
          mint: fill.mint,
          symbol: fill.symbol || '',
          side: fill.side,
          amountSol: fill.solAmount || 0,
          realizedPnlSol: fill.realizedPnlSol ?? null,
          holdTimeMs: fill.holdTimeMs ?? null,
          trustScore: fill.trustScore ?? null,
          ts: fill.ts,
        }),
      })
        .then(res => {
          if (!res.ok) console.warn('[ShadowIngestion] Sync rejected:', res.status, res.statusText);
        })
        .catch(e => console.warn('[ShadowIngestion] Cloud sync failed:', e));
    } catch (e) {
      console.warn('[ShadowIngestion] _syncTradeToCloud error:', e);
    }
  },

  cleanup() {
    this.stopRpcPolling();
    this.initialized = false;
    this.walletBalanceFetched = false;
    if (this._beforeUnloadHandler) {
      window.removeEventListener("beforeunload", this._beforeUnloadHandler);
      this._beforeUnloadHandler = null;
    }
    console.log("[ShadowIngestion] Cleanup complete");
  },

  collectTradesForPush() {
    const state = Store?.state;
    if (!state?.shadowTrades) return [];

    const trades = Object.values(state.shadowTrades || {});
    const localTrades = [];
    const onChainTrades = [];

    for (const t of trades) {
      const base = {
        mint: t.mint,
        symbol: t.symbol,
        side: t.side,
        amountSol: t.solAmount,
        realizedPnlSol: t.realizedPnlSol,
        holdTimeMs: t.side === "SELL" ? (Date.now() - t.ts) : null,
        trustScore: t.trustScore ?? state.shadowSession?.disciplineScore,
        sessionId: state.shadowSession?.id,
        disciplineScore: state.shadowSession?.disciplineScore ?? state.disciplineScore,
        txSig: t.signature,
        ts: t.ts,
        source: t.source || "local",
      };

      if (t.source === "helius" || t.source === "onchain") {
        onChainTrades.push(base);
      } else {
        localTrades.push(base);
      }
    }

    return this.mergeAndDedup(localTrades, onChainTrades);
  },

  pushTradesOnClose() {
    if (this._closePushDone) return;
    this._closePushDone = true;

    const trades = this.collectTradesForPush();
    if (!trades.length) return;

    console.log(`[ShadowIngestion] Pushing ${trades.length} trades on close`);
    this.pushTradesToBackend(trades, { keepalive: true }).catch(() => {});
  },

  /**
   * Merge Chrome storage trades with on-chain trades, applying dedup + merge rules:
   * - On-chain wins for transaction facts (tx_sig, amount_sol, ts)
   * - ZERO wins for behavioral data (realized_pnl_sol, trust_score, session_id, discipline_score)
   */
  mergeAndDedup(localTrades, onChainTrades) {
    const map = new Map();

    // Add local trades first (lower priority)
    for (const trade of localTrades) {
      const key = trade.txSig || trade.signature || `${trade.mint}:${trade.side}:${Math.floor(trade.ts / 5000)}`;
      map.set(key, { ...trade, source: trade.source || "local" });
    }

    // On-chain trades overwrite local — on-chain ALWAYS wins for transaction facts
    for (const trade of onChainTrades) {
      const key = trade.txSig || trade.signature || `${trade.mint}:${trade.side}:${Math.floor(trade.ts / 5000)}`;
      const existing = map.get(key);

      if (existing) {
        // On-chain wins for transaction facts, ZERO wins for behavioral data
        map.set(key, {
          // On-chain transaction facts (on-chain wins)
          ...trade,

          // ZERO behavioral data (local wins — preserve from existing)
          realizedPnlSol: existing.realizedPnlSol ?? trade.realizedPnlSol,
          holdTimeMs: existing.holdTimeMs ?? trade.holdTimeMs,
          trustScore: existing.trustScore ?? trade.trustScore,
          sessionId: existing.sessionId, // always keep ZERO's session context
          disciplineScore: existing.disciplineScore ?? trade.disciplineScore,

          source: "onchain",
        });
      } else {
        map.set(key, { ...trade, source: "onchain" });
      }
    }

    return Array.from(map.values());
  },

  /**
   * Push trades to backend API.
   * Call this after closing a trade OR on session start (backfill).
   */
  async pushTradesToBackend(trades, options = {}) {
    const state = Store?.state;
    const wallet = state?.shadow?.walletAddress;
    const licenseKey = state?.settings?.license?.key;
    const keepalive = !!options.keepalive;

    if (!wallet || !licenseKey || !trades?.length) {
      console.log('[ShadowIngestion] Skipping push — missing wallet, license, or no trades');
      return;
    }

    try {
      const response = await fetch('https://zero-context-api.zerodata1.workers.dev/trades', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${licenseKey}`
        },
        body: JSON.stringify({ wallet, trades }),
        keepalive,
      });

      if (!response.ok) {
        console.warn('[ShadowIngestion] Backend push failed:', response.status);
        return;
      }

      const result = await response.json();
      console.log(`[ShadowIngestion] Pushed ${result.inserted} new trades, updated ${result.updated}`);
    } catch (e) {
      // Silent fail — never block the extension
      console.warn('[ShadowIngestion] Backend push error:', e?.message);
    }
  },

  /**
   * Backfill: push all existing Shadow Mode trades on first load.
   * Only runs once per session to avoid redundant pushes.
   */
  async backfillTrades() {
    if (this._backfillDone) return;
    this._backfillDone = true;

    const trades = this.collectTradesForPush();
    if (trades.length === 0) return;

    console.log(`[ShadowIngestion] Backfilling ${trades.length} trades to backend`);
    await this.pushTradesToBackend(trades);
  },
};
