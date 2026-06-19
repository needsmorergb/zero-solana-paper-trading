const DASHBOARD_ID = "zero-elite-dashboard";
const STYLE_ID = "zero-elite-dashboard-styles";

const ENDPOINTS = {
  summary: "/elite/summary",
  pillars: "/elite/pillars",
  playbook: "/elite/playbook",
  journal: "/elite/journal",
  timeline: "/elite/timeline",
  guardrails: "/elite/guardrails",
};

const SECTION_DELAYS = {
  hero: "0.00s",
  coaching: "0.10s",
  guardrails: "0.20s",
  journalTimeline: "0.30s",
};

function escapeHtml(str) {
  const d = document.createElement("div");
  d.textContent = String(str);
  return d.innerHTML;
}

function resolveApiBaseUrl(options) {
  if (options && options.apiBaseUrl) return options.apiBaseUrl;
  if (typeof window !== "undefined" && window.ZERO_API_BASE_URL) return window.ZERO_API_BASE_URL;
  return "https://zero-context-api.zerodata1.workers.dev";
}

function ensureStyles() {
  if (document.getElementById(STYLE_ID)) return;

  const link = document.createElement("link");
  link.id = STYLE_ID;
  link.rel = "stylesheet";

  if (typeof chrome !== "undefined" && chrome.runtime && typeof chrome.runtime.getURL === "function") {
    link.href = chrome.runtime.getURL("src/ui/elite/elite-dashboard.css");
  } else {
    link.href = "src/ui/elite/elite-dashboard.css";
  }

  document.head.appendChild(link);
}

function formatPercent(value) {
  const pct = Number(value || 0) * 100;
  return `${Math.round(pct)}%`;
}

function normalizePercent(value) {
  const num = Number(value);
  if (Number.isNaN(num)) return 0;
  if (num >= 0 && num <= 1) return Math.round(num * 100);
  return Math.max(0, Math.min(100, Math.round(num)));
}

function parseCurrency(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;

  const cleaned = value.replace(/,/g, "").match(/-?\$?\d+(?:\.\d+)?/);
  if (!cleaned) return null;

  const numeric = Number(cleaned[0].replace("$", ""));
  return Number.isFinite(numeric) ? numeric : null;
}

function formatUsd(value) {
  const abs = Math.abs(Number(value || 0));
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  return `${sign}$${abs.toLocaleString(undefined, { maximumFractionDigits: abs < 100 ? 2 : 0 })}`;
}

function formatUsdUnsigned(value) {
  const abs = Math.abs(Number(value || 0));
  return `$${abs.toLocaleString(undefined, { maximumFractionDigits: abs < 100 ? 2 : 0 })}`;
}

function toTitleCase(value) {
  return String(value || "").replace(/[_-]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function toneFromStatus(status) {
  const normalized = String(status || "").toLowerCase();
  if (normalized.includes("red") || normalized.includes("halt") || normalized.includes("breach")) return "red";
  if (normalized.includes("yellow") || normalized.includes("warn") || normalized.includes("watch")) return "yellow";
  return "green";
}

function trendMeta(trend) {
  const normalized = String(trend || "").toLowerCase();
  if (normalized === "down") return { label: "down", glyph: "▼", cls: "down" };
  if (normalized === "stable") return { label: "stable", glyph: "▬", cls: "stable" };
  return { label: "up", glyph: "▲", cls: "up" };
}

function createSection(title, className, delay) {
  const section = document.createElement("section");
  section.className = `zero-elite-section ${className || ""}`.trim();
  section.style.setProperty("--delay", delay || "0s");

  if (title) {
    const heading = document.createElement("h2");
    heading.className = "zero-elite-section-title";
    heading.textContent = title;
    section.appendChild(heading);
  }

  return section;
}

async function fetchJson(url, licenseKey = "") {
  const headers = {};
  if (licenseKey) {
    headers.Authorization = `Bearer ${licenseKey}`;
  }

  const response = await fetch(url, { method: "GET", headers });
  if (!response.ok) {
    throw new Error(`Elite API failed: ${response.status}`);
  }
  return response.json();
}

function renderHero(summary = {}) {
  const card = document.createElement("div");
  card.className = "zero-elite-card zero-elite-hero";

  const statusTone = toneFromStatus(summary.status);
  const pnlRaw = summary.todayPnl;
  const pnlNumeric = parseCurrency(pnlRaw);
  const pnlClass = pnlNumeric > 0 ? "positive" : pnlNumeric < 0 ? "negative" : "neutral";

  const streak = Number(summary.streakDays || 0);
  const tradesToday = Number(summary.todayTrades ?? summary.tradeCount ?? summary.trades ?? 0);
  const winRatePct = normalizePercent(summary.winRate);
  const tierLabel = summary.tier || "Elite";
  const statusLabel = summary.status || "Active";

  const pnlValue =
    pnlNumeric === null
      ? `<span class="zero-elite-pnl-value ${pnlClass}">${escapeHtml(String(pnlRaw || "$0"))}</span>`
      : `<span class="zero-elite-pnl-value ${pnlClass}" data-pnl-target="${pnlNumeric}">$0</span>`;

  card.innerHTML = `
    <div class="zero-elite-hero-left">
      <div class="zero-elite-tier-badge">${escapeHtml(tierLabel)}</div>
      <div class="zero-elite-status-pill zero-elite-status-${statusTone} ${statusTone === "green" ? "is-pulsing" : ""}">
        <span class="zero-elite-dot"></span>
        ${escapeHtml(statusLabel)}
      </div>
      <div class="zero-elite-stat-chip">
        <label>Streak</label>
        <strong data-count-target="${Number.isFinite(streak) ? streak : 0}" data-count-suffix=" days">0 days</strong>
      </div>
    </div>
    <div class="zero-elite-hero-center">
      <label>Today PnL</label>
      ${pnlValue}
    </div>
    <div class="zero-elite-hero-right">
      <div class="zero-elite-win-ring" style="--win:${Math.max(0, Math.min(100, winRatePct))}">
        <div class="zero-elite-win-ring-inner">
          <strong data-count-target="${Math.max(0, Math.min(100, winRatePct))}" data-count-suffix="%">0%</strong>
          <span>Win Rate</span>
        </div>
      </div>
      <div class="zero-elite-stat-chip">
        <label>Today Trades</label>
        <strong data-count-target="${Number.isFinite(tradesToday) ? tradesToday : 0}">0</strong>
      </div>
    </div>
  `;

  return card;
}

function findFocusPillarIndex(pillars) {
  if (!pillars.length) return -1;

  let focusIndex = -1;
  let focusScore = Number.POSITIVE_INFINITY;

  pillars.forEach((pillar, index) => {
    const score = normalizePercent(pillar.score);
    const isDown = String(pillar.trend || "").toLowerCase() === "down";

    if (isDown && score < focusScore) {
      focusScore = score;
      focusIndex = index;
    }
  });

  if (focusIndex !== -1) return focusIndex;

  pillars.forEach((pillar, index) => {
    const score = normalizePercent(pillar.score);
    if (score < focusScore) {
      focusScore = score;
      focusIndex = index;
    }
  });

  return focusIndex;
}

function renderPillars(pillars = []) {
  const card = document.createElement("div");
  card.className = "zero-elite-card zero-elite-card-hover";

  const list = document.createElement("div");
  list.className = "zero-elite-pillars";

  const safePillars = Array.isArray(pillars) ? pillars.slice(0, 5) : [];
  const focusIndex = findFocusPillarIndex(safePillars);

  safePillars.forEach((pillar, index) => {
    const trend = trendMeta(pillar.trend);
    const score = normalizePercent(pillar.score);

    const row = document.createElement("div");
    row.className = `zero-elite-pillar ${index === focusIndex ? "is-focus" : ""}`.trim();
    row.innerHTML = `
      <div class="zero-elite-pillar-top">
        <strong>${escapeHtml(pillar.name || "Pillar")}</strong>
        <span class="zero-elite-trend zero-elite-trend-${trend.cls}">${trend.glyph}</span>
      </div>
      <div class="zero-elite-progress">
        <span class="zero-elite-progress-fill" style="--target:${score}%;"></span>
      </div>
      <div class="zero-elite-pillar-meta">
        <span>${escapeHtml(toTitleCase(pillar.id || ""))}</span>
        <span>${score}</span>
      </div>
    `;
    list.appendChild(row);
  });

  if (!safePillars.length) {
    list.innerHTML = '<div class="zero-elite-empty">No behavioral pillars available.</div>';
  }

  card.appendChild(list);
  return card;
}

function renderPlaybook(playbook = {}) {
  const card = document.createElement("div");
  card.className = "zero-elite-card zero-elite-card-hover";

  const rules = Array.isArray(playbook.rules) ? playbook.rules.slice(0, 3) : [];
  const ruleMarkup = rules.length
    ? rules.map((rule) => `<li>${escapeHtml(rule)}</li>`).join("")
    : "<li>No active rules configured.</li>";

  card.innerHTML = `
    <div class="zero-elite-playbook-head">
      <span class="zero-elite-kicker">Active Strategy</span>
      <strong>${escapeHtml(playbook.active || "No active playbook")}</strong>
      <span class="zero-elite-meta">${escapeHtml(formatPercent(playbook.winRate))} win rate · ${escapeHtml(
    String(playbook.totalTrades || 0)
  )} trades</span>
    </div>
    <ol class="zero-elite-rules">${ruleMarkup}</ol>
  `;

  return card;
}

function renderGuardrails(guardrails = {}) {
  const card = document.createElement("div");
  card.className = "zero-elite-card zero-elite-guardrails";

  const limit = parseCurrency(guardrails.dailyLossLimit);
  const currentLoss = parseCurrency(guardrails.currentLoss ?? guardrails.todayLoss ?? guardrails.dailyLossUsed);
  const remainingFromApi = parseCurrency(guardrails.remainingDailyLimit ?? guardrails.distanceToLimit);

  const remaining =
    remainingFromApi !== null
      ? remainingFromApi
      : limit !== null && currentLoss !== null
        ? Math.max(0, limit - Math.max(0, currentLoss))
        : null;

  const ratio =
    limit !== null && remaining !== null && limit > 0
      ? Math.max(0, Math.min(1, 1 - remaining / limit))
      : limit !== null && currentLoss !== null && limit > 0
        ? Math.max(0, Math.min(1, currentLoss / limit))
        : 0;

  const statusTone = toneFromStatus(guardrails.currentStatus);
  const distanceText =
    remaining !== null && limit !== null
      ? `${formatUsdUnsigned(remaining)} remaining of ${escapeHtml(
          String(guardrails.dailyLossLimit || formatUsdUnsigned(limit))
        )} daily limit`
      : "Distance to limit unavailable";

  card.innerHTML = `
    <div class="zero-elite-guardrail-head">
      <div>
        <span class="zero-elite-kicker">Risk Status</span>
        <strong>${escapeHtml(guardrails.currentStatus || "Monitoring")}</strong>
      </div>
      <span class="zero-elite-distance">${escapeHtml(distanceText)}</span>
    </div>
    <div class="zero-elite-guardrail-track zero-elite-status-${statusTone} ${
    statusTone !== "green" ? "is-alerting" : ""
  }">
      <span class="zero-elite-guardrail-fill" style="--target:${Math.round(ratio * 100)}%;"></span>
    </div>
    <div class="zero-elite-guardrail-grid">
      <div><label>Daily Loss Limit</label><strong>${escapeHtml(String(guardrails.dailyLossLimit ?? "n/a"))}</strong></div>
      <div><label>Max Position Size</label><strong>${escapeHtml(String(guardrails.maxPositionSize ?? "n/a"))}</strong></div>
      <div><label>Max Open Trades</label><strong>${escapeHtml(String(guardrails.maxOpenTrades ?? "n/a"))}</strong></div>
      <div><label>Cooldown</label><strong>${escapeHtml(String(guardrails.cooldownMinutes ?? 0))}m</strong></div>
    </div>
  `;

  return card;
}

function pnlClassFromText(value) {
  const numeric = parseCurrency(value);
  if (numeric > 0) return "positive";
  if (numeric < 0) return "negative";
  return "neutral";
}

function renderJournal(entries = []) {
  const card = document.createElement("div");
  card.className = "zero-elite-card zero-elite-card-hover";

  const list = document.createElement("div");
  list.className = "zero-elite-journal-list";

  const safeEntries = Array.isArray(entries) ? entries.slice(0, 3) : [];

  safeEntries.forEach((entry) => {
    const row = document.createElement("article");
    row.className = "zero-elite-journal-item";
    row.innerHTML = `
      <div class="zero-elite-journal-top">
        <strong>${escapeHtml(entry.date || "Unknown date")}</strong>
        <span class="zero-elite-journal-mood">${escapeHtml(entry.mood || "😐")}</span>
      </div>
      <div class="zero-elite-journal-sub">
        <span class="${pnlClassFromText(entry.pnl)}">${escapeHtml(String(entry.pnl ?? "$0"))}</span>
        <span>${escapeHtml(String(entry.trades ?? 0))} trades</span>
      </div>
      <p>${escapeHtml(entry.note || "No notes recorded.")}</p>
    `;
    list.appendChild(row);
  });

  if (!safeEntries.length) {
    list.innerHTML = '<div class="zero-elite-empty">No journal entries available.</div>';
  }

  card.appendChild(list);
  return card;
}

function eventIcon(type) {
  const normalized = String(type || "").toLowerCase();
  if (normalized.includes("risk")) return "⚠";
  if (normalized.includes("execution") || normalized.includes("trade")) return "⟡";
  if (normalized.includes("coach") || normalized.includes("rule")) return "✦";
  return "•";
}

function renderTimeline(events = []) {
  const card = document.createElement("div");
  card.className = "zero-elite-card zero-elite-card-hover";

  const list = document.createElement("div");
  list.className = "zero-elite-timeline";

  const safeEvents = Array.isArray(events) ? events.slice(0, 5) : [];

  safeEvents.forEach((event, index) => {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "zero-elite-timeline-item";
    item.setAttribute("aria-expanded", index === 0 ? "true" : "false");
    if (index === 0) item.classList.add("is-open");

    const ts = event.ts ? new Date(event.ts).toLocaleString() : "Unknown time";
    item.innerHTML = `
      <div class="zero-elite-timeline-head">
        <span class="zero-elite-timeline-icon">${escapeHtml(eventIcon(event.type))}</span>
        <div>
          <strong>${escapeHtml(toTitleCase(event.type || "Event"))}</strong>
          <span>${escapeHtml(ts)}</span>
        </div>
      </div>
      <p class="zero-elite-timeline-detail">${escapeHtml(event.detail || "No details available.")}</p>
    `;
    list.appendChild(item);
  });

  if (!safeEvents.length) {
    list.innerHTML = '<div class="zero-elite-empty">No timeline events available.</div>';
  }

  list.addEventListener("click", (event) => {
    const item = event.target.closest(".zero-elite-timeline-item");
    if (!item) return;

    const nextOpenState = !item.classList.contains("is-open");
    item.classList.toggle("is-open", nextOpenState);
    item.setAttribute("aria-expanded", nextOpenState ? "true" : "false");
  });

  card.appendChild(list);
  return card;
}

function renderErrorCard(message) {
  const card = document.createElement("div");
  card.className = "zero-elite-card";
  card.innerHTML = `<div class="zero-elite-error">${escapeHtml(message)}</div>`;
  return card;
}

function animateNumber(element, target, options = {}) {
  if (!element || !Number.isFinite(target)) return;

  const {
    duration = 850,
    prefix = element.dataset.countPrefix || "",
    suffix = element.dataset.countSuffix || "",
    decimals = 0,
  } = options;

  const start = performance.now();

  function frame(now) {
    const progress = Math.min(1, (now - start) / duration);
    const eased = 1 - Math.pow(1 - progress, 3);
    const current = target * eased;
    const value = decimals > 0 ? current.toFixed(decimals) : Math.round(current).toString();
    element.textContent = `${prefix}${value}${suffix}`;

    if (progress < 1) {
      requestAnimationFrame(frame);
    } else {
      const finalValue = decimals > 0 ? target.toFixed(decimals) : Math.round(target).toString();
      element.textContent = `${prefix}${finalValue}${suffix}`;
    }
  }

  requestAnimationFrame(frame);
}

function animatePnl(element, target) {
  if (!element || !Number.isFinite(target)) return;

  const start = performance.now();
  const duration = 1050;

  function frame(now) {
    const progress = Math.min(1, (now - start) / duration);
    const eased = 1 - Math.pow(1 - progress, 3);
    const current = target * eased;
    element.textContent = formatUsd(current);

    if (progress < 1) {
      requestAnimationFrame(frame);
    } else {
      element.textContent = formatUsd(target);
    }
  }

  requestAnimationFrame(frame);
}

function triggerAnimations(root) {
  requestAnimationFrame(() => {
    root.classList.add("is-ready");

    root.querySelectorAll("[data-count-target]").forEach((node) => {
      const target = Number(node.dataset.countTarget || 0);
      animateNumber(node, target);
    });

    const pnlNode = root.querySelector("[data-pnl-target]");
    if (pnlNode) {
      animatePnl(pnlNode, Number(pnlNode.dataset.pnlTarget || 0));
    }
  });
}

function closeDashboard(root) {
  root.classList.add("is-closing");

  const cleanup = () => {
    root.removeEventListener("animationend", cleanup);
    root.remove();
  };

  root.addEventListener("animationend", cleanup);
  setTimeout(cleanup, 340);
}

export async function mountEliteDashboard(options = {}) {
  ensureStyles();

  const existing = document.getElementById(DASHBOARD_ID);
  if (existing) return existing;

  const root = document.createElement("div");
  root.id = DASHBOARD_ID;
  root.className = "zero-elite-dashboard";
  root.innerHTML = `
    <div class="zero-elite-shell">
      <header class="zero-elite-header">
        <div>
          <h1>Elite Dashboard</h1>
          <p>Performance, behavior, and risk controls</p>
        </div>
        <button type="button" class="zero-elite-close" aria-label="Close Elite Dashboard">Close</button>
      </header>
      <div class="zero-elite-content">
        <div class="zero-elite-loading">Loading Elite dashboard...</div>
      </div>
    </div>
  `;

  root.querySelector(".zero-elite-close").addEventListener("click", () => {
    closeDashboard(root);
  });

  document.documentElement.appendChild(root);

  const apiBaseUrl = resolveApiBaseUrl(options).replace(/\/$/, "");
  const content = root.querySelector(".zero-elite-content");

  try {
    const state = await new Promise((resolve) => {
      chrome.storage.local.get(["zero_state"], (r) => resolve(r?.zero_state));
    });
    const licenseKey = state?.settings?.license?.key || "";

    const results = await Promise.allSettled([
      fetchJson(`${apiBaseUrl}${ENDPOINTS.summary}`, licenseKey),
      fetchJson(`${apiBaseUrl}${ENDPOINTS.pillars}`, licenseKey),
      fetchJson(`${apiBaseUrl}${ENDPOINTS.playbook}`, licenseKey),
      fetchJson(`${apiBaseUrl}${ENDPOINTS.journal}`, licenseKey),
      fetchJson(`${apiBaseUrl}${ENDPOINTS.timeline}`, licenseKey),
      fetchJson(`${apiBaseUrl}${ENDPOINTS.guardrails}`, licenseKey),
    ]);
    const [summary, pillars, playbook, journal, timeline, guardrails] = results.map((r) =>
      r.status === "fulfilled" ? r.value : null
    );

    content.textContent = "";

    const heroSection = createSection("", "zero-elite-hero-section", SECTION_DELAYS.hero);
    try {
      heroSection.appendChild(summary ? renderHero(summary) : renderErrorCard("Failed to load summary"));
    } catch (e) {
      heroSection.appendChild(renderErrorCard("Error rendering summary"));
    }

    const coachingSection = createSection("Coaching Core", "zero-elite-coaching-section", SECTION_DELAYS.coaching);
    const coachingGrid = document.createElement("div");
    coachingGrid.className = "zero-elite-two-col";

    const pillarsPane = document.createElement("div");
    const pillarsTitle = document.createElement("h3");
    pillarsTitle.className = "zero-elite-subtitle";
    pillarsTitle.textContent = "Behavioral Pillars";
    pillarsPane.appendChild(pillarsTitle);
    try {
      pillarsPane.appendChild(pillars ? renderPillars(pillars) : renderErrorCard("Failed to load pillars"));
    } catch (e) {
      pillarsPane.appendChild(renderErrorCard("Error rendering pillars"));
    }

    const playbookPane = document.createElement("div");
    const playbookTitle = document.createElement("h3");
    playbookTitle.className = "zero-elite-subtitle";
    playbookTitle.textContent = "Playbook";
    playbookPane.appendChild(playbookTitle);
    try {
      playbookPane.appendChild(playbook ? renderPlaybook(playbook) : renderErrorCard("Failed to load playbook"));
    } catch (e) {
      playbookPane.appendChild(renderErrorCard("Error rendering playbook"));
    }

    coachingGrid.appendChild(pillarsPane);
    coachingGrid.appendChild(playbookPane);
    coachingSection.appendChild(coachingGrid);

    const guardrailsSection = createSection(
      "Guardrails + Risk Status",
      "zero-elite-guardrails-section",
      SECTION_DELAYS.guardrails
    );
    try {
      guardrailsSection.appendChild(
        guardrails ? renderGuardrails(guardrails) : renderErrorCard("Failed to load guardrails")
      );
    } catch (e) {
      guardrailsSection.appendChild(renderErrorCard("Error rendering guardrails"));
    }

    const lowerSection = createSection("Journal + Timeline", "zero-elite-journal-timeline", SECTION_DELAYS.journalTimeline);
    const lowerGrid = document.createElement("div");
    lowerGrid.className = "zero-elite-two-col";

    const journalPane = document.createElement("div");
    const journalTitle = document.createElement("h3");
    journalTitle.className = "zero-elite-subtitle";
    journalTitle.textContent = "Journal";
    journalPane.appendChild(journalTitle);
    try {
      journalPane.appendChild(journal ? renderJournal(journal) : renderErrorCard("Failed to load journal"));
    } catch (e) {
      journalPane.appendChild(renderErrorCard("Error rendering journal"));
    }

    const timelinePane = document.createElement("div");
    const timelineTitle = document.createElement("h3");
    timelineTitle.className = "zero-elite-subtitle";
    timelineTitle.textContent = "Timeline";
    timelinePane.appendChild(timelineTitle);
    try {
      timelinePane.appendChild(timeline ? renderTimeline(timeline) : renderErrorCard("Failed to load timeline"));
    } catch (e) {
      timelinePane.appendChild(renderErrorCard("Error rendering timeline"));
    }

    lowerGrid.appendChild(journalPane);
    lowerGrid.appendChild(timelinePane);
    lowerSection.appendChild(lowerGrid);

    content.appendChild(heroSection);
    content.appendChild(coachingSection);
    content.appendChild(guardrailsSection);
    content.appendChild(lowerSection);

    triggerAnimations(root);
  } catch (error) {
    content.innerHTML = `<div class="zero-elite-error">Failed to load Elite dashboard: ${escapeHtml(error.message)}</div>`;
  }

  return root;
}
