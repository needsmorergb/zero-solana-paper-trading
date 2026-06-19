(() => {
  const EXT_KEY = "sol_paper_trader_v1";

  // Popup runs as a plain script (not bundled), so it can't import from
  // src/modules/upgrade-url.js. Inline the same buildExtensionUrl semantics:
  // append ?instance= to every get-zero.xyz/* URL we open. See Phase 30 D-01..D-03.
  async function buildExtensionUrl(path) {
    const normalized = path.startsWith("/") ? path : `/${path}`;
    const base = `https://get-zero.xyz${normalized}`;
    try {
      const data = await chrome.storage.local.get(EXT_KEY);
      const instanceId = data?.[EXT_KEY]?.instanceId;
      if (!instanceId) {
        console.warn("[popup] instanceId missing — opening URL without ?instance=", base);
        return base;
      }
      const sep = base.includes("?") ? "&" : "?";
      return `${base}${sep}instance=${encodeURIComponent(instanceId)}`;
    } catch (e) {
      console.warn("[popup] failed to read instanceId:", e?.message);
      return base;
    }
  }

  const CONFIG = {
    SUPPORT_URL: "https://t.me/ZERO_SupportBot",
    X_URL: "https://x.com/get_zero_xyz",
    DISCORD_URL: "https://discord.gg/aKdzEh3Epd",
  };

  const DEX_HOSTS = [
    "axiom.trade",
    "trade.padre.gg",
    "trojan.com",
    "trojanonsolana.com",
    "dexscreener.com",
    "photon-sol.tinyastro.io",
    "bullx.io",
    "neo.bullx.io",
    "gmgn.ai",
    "birdeye.so",
  ];

  // QA controls
  const QA_PANEL_ENABLED = false;
  const QA_TAB_URLS = DEX_HOSTS.map(h => `https://${h}/*`);
  const QA_KEYS = {
    forceElite: "qa_force_elite",
    lightDom: "qa_light_dom",
    forceBanner: "qa_force_banner",
    autoReload: "qa_auto_reload",
    autoReloadMin: "qa_auto_reload_interval",
  };

  const $ = (id) => document.getElementById(id);

  // Email gate removed — users get 5 Elite preview trades on install instead

  // Clear toolbar badge on popup open — user has seen the urgency signal.
  // Fire-and-forget; background.js re-evaluates on the next LIVE_SYNC_ALARM
  // tick if conditions still hold.
  try { chrome.runtime.sendMessage({ type: "EXTENSION_OPENED" }); } catch (_) {}

  // --- Set assets ---
  $("zeroIcon").src = chrome.runtime.getURL("assets/zero-48.png");
  const manifest = chrome.runtime.getManifest();
  $("ver").textContent = manifest.version;

  // --- Event handlers ---
  $("btnDashboard").addEventListener("click", async () => {
    // Mark dashboard as visited, hide badge
    try {
      const data = await chrome.storage.local.get(EXT_KEY);
      const state = data?.[EXT_KEY];
      if (state?.settings) {
        state.settings.dashboardVisited = true;
        await chrome.storage.local.set({ [EXT_KEY]: state });
      }
      const badge = $("dashboardBadge");
      if (badge) badge.style.display = "none";
    } catch (_) { /* non-critical */ }
    chrome.runtime.sendMessage({ type: "OPEN_WEB_DASHBOARD" });
  });

  $("btnWalkthrough").addEventListener("click", async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const isOnDex = DEX_HOSTS.some(h => tab?.url?.includes(h));
    if (!isOnDex) {
      // ENTRY-11: was an error banner; now opens Axiom directly.
      chrome.tabs.create({ url: "https://axiom.trade/@takep" });
      window.close();
      return;
    }
    chrome.tabs.sendMessage(tab.id, { type: "START_WALKTHROUGH" });
    window.close();
  });

  $("btnQuests").addEventListener("click", () => {
    chrome.tabs.create({ url: chrome.runtime.getURL("src/quests/quests.html") });
    window.close();
  });

  $("supportLink").addEventListener("click", (e) => {
    e.preventDefault();
    chrome.tabs.create({ url: CONFIG.SUPPORT_URL });
  });

  $("discordLink").addEventListener("click", (e) => {
    e.preventDefault();
    chrome.tabs.create({ url: CONFIG.DISCORD_URL });
  });

  $("xLink").addEventListener("click", (e) => {
    e.preventDefault();
    chrome.tabs.create({ url: CONFIG.X_URL });
  });

  $("websiteLink").addEventListener("click", async (e) => {
    e.preventDefault();
    const url = await buildExtensionUrl("/");
    chrome.tabs.create({ url });
  });

  // --- Dashboard NEW badge ---
  async function loadDashboardBadge() {
    try {
      const data = await chrome.storage.local.get(EXT_KEY);
      const state = data?.[EXT_KEY];
      if (!state?.settings?.dashboardVisited) {
        const badge = $("dashboardBadge");
        if (badge) badge.style.display = "";
      }
    } catch (_) { /* silent */ }
  }
  loadDashboardBadge();

  // --- Quest badge ---
  async function loadQuestBadge() {
    try {
      const data = await chrome.storage.local.get(EXT_KEY);
      const instanceId = data?.[EXT_KEY]?.instanceId;
      if (!instanceId) return;

      const response = await new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: "GET_QUEST_PROGRESS", instanceId }, resolve);
      });

      if (response?.ok) {
        const totalQuests = response.quests?.length || 0;
        const completedQuests = response.completed?.length || 0;
        const available = totalQuests - completedQuests;
        const badge = $("questBadge");
        if (available > 0) {
          badge.textContent = String(available);
          badge.style.display = "";
        }
      }
    } catch (_) { /* silent */ }
  }
  loadQuestBadge();

  // Derive tier from facts — keep in lockstep with Store._derivedTier (store.js).
  // settings.tier was removed in Phase 50; the popup must compute, not read it.
  function derivePopupTier(settings) {
    const lic = settings?.license;
    const GRACE_MS = 24 * 60 * 60 * 1000;
    if (lic?.valid === true && lic?.lastVerified && (Date.now() - lic.lastVerified) < GRACE_MS) return "elite";
    const trial = settings?.trial;
    if (trial?.activated && trial?.expiresAt && Date.now() < trial.expiresAt) return "elite";
    const ep = settings?.elitePreview;
    if (ep?.active === true && (ep.tradesUsed ?? 0) < (ep.tradesLimit ?? 10)) return "elite";
    return "free";
  }

  // Paid-elite = a VALID LICENSE only (not trial, not preview). The license-entry
  // row must stay reachable for trial/preview/free users — a paying customer can be
  // inside their 7-day trial window (derived elite) yet still need to enter their
  // license. Gating entry on derivePopupTier()==='elite' hid it from exactly those
  // users (the trial-blocks-activation hole). Mirror Store.isPaidElite().
  function derivePopupPaidElite(settings) {
    const lic = settings?.license;
    const GRACE_MS = 24 * 60 * 60 * 1000;
    return lic?.valid === true && !!lic?.lastVerified && (Date.now() - lic.lastVerified) < GRACE_MS;
  }

  // --- Status card ---
  async function loadStatusCard() {
    const res = await chrome.storage.local.get([EXT_KEY]);
    const state = res[EXT_KEY];
    if (!state) return;

    const mode = state.settings?.tradingMode ?? "paper";
    // Tier is DERIVED from facts (Phase 50) — settings.tier no longer exists in
    // storage, so reading it always yielded "free" and the popup never reflected
    // an activated license. Mirror Store._derivedTier (license 24h grace, trial
    // window, preview budget) so the popup status card matches the in-app HUD.
    const tier = derivePopupTier(state.settings);

    const modeEl = $("statusMode");
    const modeLabels = { paper: "PAPER", shadow: "SHADOW", analysis: "ANALYSIS" };
    modeEl.textContent = modeLabels[mode] ?? mode.toUpperCase();
    modeEl.setAttribute("data-mode", mode);

    const tierEl = $("statusTier");
    tierEl.textContent = tier.toUpperCase();
    tierEl.setAttribute("data-tier", tier);

    const isShadow = mode === "shadow";
    const sessionObj = isShadow ? state.shadowSession : state.session;
    const realized = sessionObj?.realized ?? 0;
    const pnlEl = $("statusPnl");
    if (pnlEl) {
      // ENTRY-10: zero-state branch — gate on sessionHistory.length === 0 (first install),
      // NOT on realized === 0. Mid-session users with break-even net PnL but >0 trades
      // should still see their actual session value, not the install message.
      const history = isShadow ? state.shadowSessionHistory : state.sessionHistory;
      const isFirstInstall = !Array.isArray(history) || history.length === 0;
      if (isFirstInstall && (realized === 0 || realized == null)) {
        pnlEl.textContent = "0 SOL · waiting for first trade";
        pnlEl.className = "zero-state";
      } else {
        const sign = realized >= 0 ? "+" : "";
        pnlEl.textContent = `${sign}${(realized || 0).toFixed(4)} SOL`;
        pnlEl.className = realized >= 0 ? "positive" : "negative";
      }
    }

    // Show the upgrade + "Enter license key" row to anyone who is NOT paid-elite.
    // Trial/preview users are derived-elite but may have paid — they still need the
    // license-entry path. Only a valid license hides it.
    const isPaidElite = derivePopupPaidElite(state.settings);
    if (!isPaidElite) {
      $("upgradeRow").style.display = "";
      // If they're currently elite via TRIAL (not license), reframe the row from
      // "UPGRADE" to "already paid? enter your key" so the entry point is obvious.
      if (tier === "elite") {
        const main = document.querySelector("#upgradeLink .upgrade-main");
        const sub = document.querySelector("#upgradeLink .upgrade-sub");
        if (main) main.textContent = "MANAGE ELITE";
        if (sub) sub.textContent = "Trial active · enter your license key below";
      }
    }
  }

  loadStatusCard();

  $("upgradeLink").addEventListener("click", async () => {
    const url = await buildExtensionUrl("/pricing");
    chrome.tabs.create({ url });
  });

  // --- Promo code modal ---
  $("promoLink").addEventListener("click", () => {
    $("promoModal").style.display = "flex";
    $("promoInput").value = "";
    $("promoStatus").textContent = "";
    setTimeout(() => $("promoInput").focus(), 100);
  });

  $("promoClose").addEventListener("click", () => {
    $("promoModal").style.display = "none";
  });

  $("promoModal").addEventListener("click", (e) => {
    if (e.target === $("promoModal")) $("promoModal").style.display = "none";
  });

  $("promoRedeem").addEventListener("click", redeemPromo);
  $("promoInput").addEventListener("keydown", (e) => { if (e.key === "Enter") redeemPromo(); });

  async function redeemPromo() {
    const input = $("promoInput");
    const btn = $("promoRedeem");
    const status = $("promoStatus");
    const raw = (input.value || "").trim();

    if (!raw) {
      status.textContent = "Enter a license key or promo code";
      status.style.color = "#f59e0b";
      return;
    }

    btn.textContent = "Validating...";
    btn.disabled = true;

    // Route: license keys -> ACTIVATE_LICENSE, promo codes -> REDEEM_PROMO.
    // ROOT CAUSE FIX (license-activate-persist): the old heuristic
    // /^(mem_|lk_)/i.test(raw) || raw.length > 32 MISROUTED every real customer
    // key to the promo path, so activateLicenseKey() never ran and the license
    // stayed at pristine DEFAULTS (status:"none"). Real key shapes:
    //   - Whop license key: hyphenated XXXXXX-XXXXXX-XXXXXX-XXXXXX (~24-31 chars,
    //     NO mem_/lk_ prefix, length usually <= 32) -> was wrongly sent to REDEEM_PROMO
    //   - Crypto key: ck_... prefix (worker resolves via crypto_key KV) -> wrongly REDEEM_PROMO
    //   - mem_/lk_: rare; were the only shapes the old gate caught
    // Promo codes are short (worker caps at 3-20 chars, [a-z0-9_-]) with no hyphen
    // structure. Discriminator: a known license prefix, OR a hyphen (Whop format),
    // OR length > the 20-char promo cap => license key; else promo code. Never
    // uppercase a license key (only promo codes are case-insensitive on the worker).
    const isLicenseKey = /^(mem_|lk_|ck_)/i.test(raw) || raw.includes("-") || raw.length > 20;
    const msgType = isLicenseKey ? "ACTIVATE_LICENSE" : "REDEEM_PROMO";
    const payload = isLicenseKey ? { type: msgType, key: raw } : { type: msgType, code: raw.toUpperCase() };

    try {
      const response = await new Promise((resolve) => {
        chrome.runtime.sendMessage(payload, resolve);
      });

      if (response?.ok) {
        status.textContent = isLicenseKey ? "Elite activated!" : "Elite activated! 7-day trial started.";
        status.style.color = "#10b981";
        btn.textContent = "Activated";

        // Animate the tier badge
        setTimeout(() => {
          const tierEl = $("statusTier");
          tierEl.textContent = "ELITE";
          tierEl.setAttribute("data-tier", "elite");
          tierEl.classList.add("tier-upgraded");

          // Hide upgrade row
          $("upgradeRow").style.display = "none";

          // Close modal after showing success
          setTimeout(() => {
            $("promoModal").style.display = "none";
          }, 1500);
        }, 500);
      } else {
        const errorMsgs = {
          invalid_code: "Invalid promo code",
          invalid_key: "Invalid license key",
          invalid_product: "Key not for this product",
          membership_inactive: "Membership is not active",
          code_expired: "This code has expired",
          code_exhausted: "This code has reached its limit",
          already_used: "You've already used a promo code",
          rate_limited: "Too many attempts — try again later",
        };
        status.textContent = errorMsgs[response?.error] || "Activation failed — try again";
        status.style.color = "#ef4444";
        btn.textContent = "Redeem";
        btn.disabled = false;
      }
    } catch (_) {
      status.textContent = "Network error — try again";
      status.style.color = "#ef4444";
      btn.textContent = "Redeem";
      btn.disabled = false;
    }
  }

  // --- QA panel ---
  if (!QA_PANEL_ENABLED) {
    const card = $("qaCard");
    if (card) card.style.display = "none";
    return;
  }

  const qaForceElite = $("qaForceElite");
  const qaLightDom = $("qaLightDom");
  const qaForceBanner = $("qaForceBanner");
  const qaAutoReload = $("qaAutoReload");
  const qaAutoReloadMin = $("qaAutoReloadMin");
  const qaReloadExt = $("qaReloadExt");
  const qaReloadTabs = $("qaReloadTabs");

  async function broadcastQaUpdate() {
    const tabs = await chrome.tabs.query({ url: QA_TAB_URLS });
    for (const tab of tabs) {
      if (!tab.id) continue;
      try {
        await chrome.tabs.sendMessage(tab.id, { type: "QA_APPLY_FLAGS" });
      } catch (error) { /* ignore */ }
    }
  }

  async function loadQaState() {
    const res = await chrome.storage.local.get([
      QA_KEYS.forceElite, QA_KEYS.lightDom, QA_KEYS.forceBanner,
      QA_KEYS.autoReload, QA_KEYS.autoReloadMin,
    ]);
    qaForceElite.checked = !!res[QA_KEYS.forceElite];
    qaLightDom.checked = !!res[QA_KEYS.lightDom];
    qaForceBanner.checked = !!res[QA_KEYS.forceBanner];
    qaAutoReload.checked = !!res[QA_KEYS.autoReload];
    qaAutoReloadMin.value = res[QA_KEYS.autoReloadMin] || "10";
  }
  loadQaState();

  qaForceElite.addEventListener("change", async (e) => { await chrome.storage.local.set({ [QA_KEYS.forceElite]: e.target.checked }); broadcastQaUpdate(); });
  qaLightDom.addEventListener("change", async (e) => { await chrome.storage.local.set({ [QA_KEYS.lightDom]: e.target.checked }); broadcastQaUpdate(); });
  qaForceBanner.addEventListener("change", async (e) => { await chrome.storage.local.set({ [QA_KEYS.forceBanner]: e.target.checked }); broadcastQaUpdate(); });
  qaAutoReload.addEventListener("change", async (e) => { await chrome.storage.local.set({ [QA_KEYS.autoReload]: e.target.checked }); });
  qaAutoReloadMin.addEventListener("change", async (e) => { await chrome.storage.local.set({ [QA_KEYS.autoReloadMin]: Number(e.target.value) || 10 }); });
  qaReloadExt.addEventListener("click", async () => { await chrome.storage.local.set({ qa_reload_tabs_on_start: true }); chrome.runtime.reload(); });
  qaReloadTabs.addEventListener("click", async () => { const tabs = await chrome.tabs.query({ url: QA_TAB_URLS }); for (const tab of tabs) { if (tab.id) chrome.tabs.reload(tab.id); } });
})();
