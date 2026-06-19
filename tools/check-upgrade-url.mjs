// Pre-build guard: forbid hardcoded payment/dashboard URL patterns in src/.
//
// Two patterns enforced:
//   1. whop.com/crowd-ctrl/zero-elite — bypasses /pricing's crypto payment path
//   2. https://get-zero.xyz/* literals outside the upgrade-url.js builder —
//      bypasses ?instance= cross-surface PostHog stitching (Phase 30)
//
// All upgrade/dashboard URLs must go through:
//   - src/modules/upgrade-url.js → buildExtensionUrl(path)  (regular modules)
//   - src/popup/popup.js          → inline buildExtensionUrl helper
//   - src/background.js           → inline buildDashboardUrl helper
//
// To bypass for a legitimate one-off, add to the relevant ALLOWLIST below —
// but pause and confirm with a human before doing so.
//
// Run: node tools/check-upgrade-url.mjs
// Wired into npm run build via the prebuild hook.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, "");
const SRC = join(ROOT, "src");

// Pattern 1: Whop direct-checkout literal (skips /pricing crypto path)
const FORBIDDEN_WHOP = /https?:\/\/(?:www\.)?whop\.com\/crowd-ctrl\/zero-elite/i;

// Pattern 2: raw get-zero.xyz literal that bypasses the builder.
// Negative lookaheads exempt the api.get-zero.xyz and pilot.get-zero.xyz subdomains
// (those are API hosts, not user-facing dashboard URLs).
const FORBIDDEN_RAW_DASHBOARD = /https?:\/\/(?:www\.)?get-zero\.xyz(?!\/api)/i;

// Files where the Whop literal is allowed (none today).
const WHOP_ALLOWLIST = new Set([
  // e.g. "src/modules/some-special-case.js",
]);

// Files where raw https://get-zero.xyz literals are allowed because they
// contain the canonical builder (or host-allowlist arrays that are NOT
// URL openers — they're checking origins).
const RAW_DASHBOARD_ALLOWLIST = new Set([
  "src/modules/upgrade-url.js",     // exports buildExtensionUrl + UPGRADE_URL constant
  "src/popup/popup.js",             // inline buildExtensionUrl helper (popup is unbundled)
  "src/background.js",              // inline buildDashboardUrl helper + host-origin arrays
  // These contain shared/public URLs that MUST NOT carry the user's instanceId
  // (the URL is given to other people — adding ?instance=X would let everyone
  // identify as the sharing user in PostHog). Referral codes serve attribution.
  "src/modules/core/analytics.js",  // share-tweet template ends with https://get-zero.xyz
  "src/modules/referral.js",        // referral share URL: /ref/{code}
  "src/modules/core/referral-fallback.js", // exports buildShareUrl for /r/{code} (Plan 39-05)
  "src/quests/quests.js",           // share-tweet template + referral URL fallback
]);

// Skip generated bundles — they re-bundle source we already check.
// Matches platform bundles (content.bundle.axiom.js, bridge.bundle.padre.js, ...)
// AND the welcome bundle (welcome.bundle.js — single suffix, no platform name).
const SKIP_PATTERN = /\.bundle(?:\.[a-z]+)?\.js$/i;

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walk(full));
    } else if (st.isFile() && full.endsWith(".js") && !SKIP_PATTERN.test(full)) {
      out.push(full);
    }
  }
  return out;
}

const violations = [];
for (const file of walk(SRC)) {
  const rel = relative(ROOT, file).replace(/\\/g, "/");

  const text = readFileSync(file, "utf8");
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (!WHOP_ALLOWLIST.has(rel) && FORBIDDEN_WHOP.test(line)) {
      violations.push({ file: rel, line: i + 1, content: line.trim(), rule: "whop-direct" });
    }

    if (!RAW_DASHBOARD_ALLOWLIST.has(rel) && FORBIDDEN_RAW_DASHBOARD.test(line)) {
      violations.push({ file: rel, line: i + 1, content: line.trim(), rule: "raw-dashboard-url" });
    }
  }
}

if (violations.length > 0) {
  console.error("\n[check-upgrade-url] FORBIDDEN URL pattern detected.");
  console.error("Use the canonical helpers:");
  console.error("  - src/modules/* → import { buildExtensionUrl } from './upgrade-url.js'");
  console.error("  - src/popup/popup.js → inline buildExtensionUrl helper");
  console.error("  - src/background.js → inline buildDashboardUrl helper\n");
  for (const v of violations) {
    if (v.rule === "raw-dashboard-url") {
      console.error(`  ${v.file}:${v.line} — raw get-zero.xyz literal (use buildExtensionUrl)`);
    } else {
      console.error(`  ${v.file}:${v.line} — whop.com/crowd-ctrl literal (skips /pricing crypto path)`);
    }
    console.error(`    ${v.content}`);
  }
  console.error();
  process.exit(1);
}

console.log("[check-upgrade-url] OK — no forbidden URL literals outside allowlists.");
