/**
 * ZERO Quests Page — Standalone quest tracker
 *
 * Shows all available quests, completion state, and referral section.
 * Communicates with the API via background script message passing.
 */

const EXT_KEY = "sol_paper_trader_v1";
const DISCORD_INVITE = "https://discord.gg/aKdzEh3Epd";

let instanceId = null;

async function init() {
  // Load instanceId
  const data = await chrome.storage.local.get(EXT_KEY);
  instanceId = data?.[EXT_KEY]?.instanceId || null;

  if (!instanceId) {
    document.getElementById("questList").innerHTML =
      '<div class="quest-loading">Install and use the extension first to unlock quests.</div>';
    return;
  }

  await loadQuests();
  await loadReferral();
}

async function sendMessage(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, resolve);
  });
}

async function loadQuests() {
  const response = await sendMessage({
    type: "GET_QUEST_PROGRESS",
    instanceId,
  });

  if (!response?.ok) {
    document.getElementById("questList").innerHTML =
      '<div class="quest-loading">Failed to load quests. Try again later.</div>';
    return;
  }

  const { quests, completed, totalDaysEarned } = response;

  // Update days earned
  document.getElementById("daysCount").textContent = String(totalDaysEarned || 0);

  // Render quest list
  const listEl = document.getElementById("questList");
  listEl.innerHTML = quests
    .map((q) => {
      const done = q.completed;
      const actionHtml = done
        ? '<span class="quest-action-btn completed-label">Earned</span>'
        : getQuestActionButton(q);

      return `
      <div class="quest-item ${done ? "completed" : ""}" data-quest="${q.id}">
        <div class="quest-check">
          <svg viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="20 6 9 17 4 12"></polyline>
          </svg>
        </div>
        <div class="quest-info">
          <div class="quest-label">${q.label}</div>
          <div class="quest-reward">${done ? `+${q.rewardDays} day${q.rewardDays > 1 ? "s" : ""} earned` : `+${q.rewardDays} day${q.rewardDays > 1 ? "s" : ""} Elite`}</div>
        </div>
        <div class="quest-action">
          ${actionHtml}
        </div>
      </div>
    `;
    })
    .join("");

  // Attach action handlers
  listEl.querySelectorAll("[data-action]").forEach((btn) => {
    btn.addEventListener("click", () => handleQuestAction(btn.dataset.action, btn));
  });
}

function getQuestActionButton(quest) {
  switch (quest.id) {
    case "first-trade":
    case "five-trades":
    case "ten-sessions":
      // Auto-detect quests — show claim button if eligible
      return `<button class="quest-action-btn" data-action="claim-${quest.id}">Claim</button>`;
    case "give-email":
      return `<button class="quest-action-btn" data-action="give-email">Enter Email</button>`;
    case "join-discord":
      return `<button class="quest-action-btn" data-action="join-discord">Join</button>`;
    case "share-trade":
      return `<button class="quest-action-btn" data-action="share-trade">Share</button>`;
    case "invite-friend":
      return '<span class="quest-action-btn completed-label" style="color: var(--muted);">Via referral</span>';
    case "chrome-review":
      return `<button class="quest-action-btn" data-action="chrome-review">Review</button>`;
    default:
      return `<button class="quest-action-btn" data-action="complete-${quest.id}">Complete</button>`;
  }
}

async function handleQuestAction(action, btn) {
  if (action === "join-discord") {
    window.open(DISCORD_INVITE, "_blank");
    await completeQuest("join-discord", btn);
    return;
  }

  if (action === "give-email") {
    // Prompt for email inline
    const email = prompt("Enter your email to earn 1 day of Elite:");
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) return;

    btn.textContent = "Sending...";
    btn.disabled = true;
    await sendMessage({ type: "SUBMIT_EMAIL", email: email.trim(), source: "quest" });
    await completeQuest("give-email", btn);
    return;
  }

  if (action === "share-trade") {
    // Open Twitter intent for sharing
    const text = encodeURIComponent(
      "I'm tracking my Solana paper trades with ZERO. Discipline scoring, tilt detection, and behavioral coaching — all free.\n\nhttps://get-zero.xyz\n\n#Solana #ZERO"
    );
    window.open(`https://twitter.com/intent/tweet?text=${text}`, "_blank");
    await completeQuest("share-trade", btn);
    return;
  }

  if (action === "chrome-review") {
    window.open(
      "https://chromewebstore.google.com/detail/zer%C3%B8-solana-paper-trading/bjmenjedgdajikfkkgojkfbmnednkphg",
      "_blank"
    );
    await completeQuest("chrome-review", btn);
    return;
  }

  // Auto-detect quests (claim)
  if (action.startsWith("claim-")) {
    const questId = action.replace("claim-", "");
    await completeQuest(questId, btn);
  }
}

async function completeQuest(questId, btn) {
  if (btn) {
    btn.textContent = "Claiming...";
    btn.disabled = true;
  }

  const response = await sendMessage({
    type: "COMPLETE_QUEST",
    instanceId,
    questId,
  });

  if (response?.ok) {
    // Reload the quest list to show updated state
    await loadQuests();
  } else {
    if (btn) {
      btn.textContent = response?.error === "already_completed" ? "Already done" : "Try again";
      btn.disabled = false;
    }
  }
}

async function loadReferral() {
  const section = document.getElementById("referralSection");

  // Generate or fetch referral code
  const genResponse = await sendMessage({
    type: "GENERATE_REFERRAL",
    instanceId,
  });

  if (!genResponse?.ok) return;

  section.style.display = "";
  document.getElementById("referralCode").textContent = genResponse.code;

  // Copy button
  document.getElementById("referralCopy").addEventListener("click", async () => {
    const shareUrl = genResponse.shareUrl || `https://get-zero.xyz/ref/${genResponse.code}`;
    try {
      await navigator.clipboard.writeText(shareUrl);
      document.getElementById("referralCopy").textContent = "Copied!";
      setTimeout(() => {
        document.getElementById("referralCopy").textContent = "Copy Link";
      }, 2000);
    } catch (_) {
      // Fallback
      prompt("Copy this link:", shareUrl);
    }
  });

  // Load stats
  const statsResponse = await sendMessage({
    type: "GET_REFERRAL_STATS",
    instanceId,
  });

  if (statsResponse?.ok && statsResponse.totalReferrals > 0) {
    document.getElementById("referralStats").textContent =
      `${statsResponse.totalReferrals} friend${statsResponse.totalReferrals !== 1 ? "s" : ""} referred | ${statsResponse.daysEarned} days earned`;
  }
}

// Initialize
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}
