// Smoke tests for src/modules/upgrade-url.js:
//
// 1. UPGRADE_URL constant points at the /pricing page (not Whop direct)
// 2. buildExtensionUrl appends ?instance= when Store has instanceId
// 3. buildExtensionUrl gracefully omits ?instance= when missing (with console.warn)
// 4. URL-encodes special chars in instanceId
// 5. Uses & separator when path already has ?

// Stub minimal chrome globals so Store imports cleanly.
globalThis.chrome = {
  storage: {
    local: {
      get: (_, cb) => cb && cb({}),
      set: (_, cb) => cb && cb(),
      remove: (_, cb) => cb && cb(),
      onChanged: { addListener: () => {} },
    },
    session: {
      get: () => Promise.resolve({}),
      set: () => Promise.resolve(),
    },
    onChanged: { addListener: () => {} },
  },
  runtime: {
    id: "test",
    sendMessage: () => Promise.resolve({}),
    onMessage: { addListener: () => {} },
    getURL: (p) => p,
    lastError: null,
  },
  alarms: {
    create: () => {},
    clear: () => {},
    get: () => Promise.resolve(null),
    onAlarm: { addListener: () => {} },
  },
};

const { UPGRADE_URL, buildExtensionUrl } = await import("../src/modules/upgrade-url.js");
const { Store } = await import("../src/modules/store.js");

// --- Test 1: UPGRADE_URL constant ---
if (typeof UPGRADE_URL !== "string" || UPGRADE_URL.length === 0) {
  console.error("FAIL: UPGRADE_URL is not a non-empty string");
  process.exit(1);
}
if (!UPGRADE_URL.includes("get-zero.xyz/pricing")) {
  console.error(`FAIL: UPGRADE_URL must include "get-zero.xyz/pricing" — got: ${UPGRADE_URL}`);
  process.exit(1);
}
if (UPGRADE_URL.includes("whop.com/crowd-ctrl")) {
  console.error(`FAIL: UPGRADE_URL must not link to Whop directly — got: ${UPGRADE_URL}`);
  process.exit(1);
}
console.log(`OK: UPGRADE_URL = ${UPGRADE_URL}`);

// --- Test 2: instanceId missing → URL without ?instance=, console.warn fires ---
let warned = false;
const origWarn = console.warn;
console.warn = () => { warned = true; };

if (!Store.state) Store.state = { settings: {} };
if (!Store.state.settings) Store.state.settings = {};
Store.state.settings.instanceId = null;
const urlNoInstance = buildExtensionUrl("/pricing");
console.warn = origWarn;

if (urlNoInstance !== "https://get-zero.xyz/pricing") {
  console.error(`FAIL: expected "https://get-zero.xyz/pricing", got "${urlNoInstance}"`);
  process.exit(1);
}
if (!warned) {
  console.error("FAIL: expected console.warn when instanceId missing");
  process.exit(1);
}
console.log("OK: buildExtensionUrl returns base URL + console.warn when instanceId missing");

// --- Test 3: instanceId present → ?instance=<id> appended ---
Store.state.settings.instanceId = "inst_1234567890_abcd1234";
const urlWithInstance = buildExtensionUrl("/pricing");
const expected = "https://get-zero.xyz/pricing?instance=inst_1234567890_abcd1234";
if (urlWithInstance !== expected) {
  console.error(`FAIL: expected "${expected}", got "${urlWithInstance}"`);
  process.exit(1);
}
console.log("OK: buildExtensionUrl appends ?instance= when instanceId present");

// --- Test 4: special chars in instanceId are URL-encoded ---
Store.state.settings.instanceId = "inst with spaces&special";
const urlSpecial = buildExtensionUrl("/pricing");
const expectedSpecial = "https://get-zero.xyz/pricing?instance=inst%20with%20spaces%26special";
if (urlSpecial !== expectedSpecial) {
  console.error(`FAIL: expected "${expectedSpecial}", got "${urlSpecial}"`);
  process.exit(1);
}
console.log("OK: buildExtensionUrl URL-encodes instanceId");

// --- Test 5: existing query param in path → uses & separator ---
Store.state.settings.instanceId = "inst_xyz";
const urlWithExistingQuery = buildExtensionUrl("/pricing?utm_source=twitter");
const expectedWithExisting = "https://get-zero.xyz/pricing?utm_source=twitter&instance=inst_xyz";
if (urlWithExistingQuery !== expectedWithExisting) {
  console.error(`FAIL: expected "${expectedWithExisting}", got "${urlWithExistingQuery}"`);
  process.exit(1);
}
console.log("OK: buildExtensionUrl uses & separator when path already has ?");

// --- Test 6: path without leading slash → normalized ---
Store.state.settings.instanceId = "inst_norm";
const urlNoSlash = buildExtensionUrl("dashboard");
const expectedNorm = "https://get-zero.xyz/dashboard?instance=inst_norm";
if (urlNoSlash !== expectedNorm) {
  console.error(`FAIL: expected "${expectedNorm}", got "${urlNoSlash}"`);
  process.exit(1);
}
console.log("OK: buildExtensionUrl normalizes path missing leading slash");

console.log("\n=== ALL TESTS PASS ===");
process.exit(0);
