// Smoke test: confirm modules that previously imported Printr code still
// load cleanly after the removal in fb351b0.
//
// Run with: node test/printr-removal.smoke.js

// Stub minimal page globals these modules might touch at module-evaluation time.
globalThis.window = globalThis;
globalThis.document = {
  createElement: () => ({ style: {}, classList: { add: () => {}, remove: () => {} } }),
  addEventListener: () => {},
  body: { appendChild: () => {} },
};
globalThis.chrome = {
  storage: {
    local: {
      get: (_, cb) => cb({}),
      set: (_, cb) => cb && cb(),
      onChanged: { addListener: () => {} },
    },
    session: { get: () => Promise.resolve({}), set: () => Promise.resolve() },
  },
  runtime: { id: "test", sendMessage: () => {}, onMessage: { addListener: () => {} }, getURL: (p) => p },
  alarms: { create: () => {}, onAlarm: { addListener: () => {} }, clear: () => {}, get: () => Promise.resolve(null) },
};

const modules = [
  "../src/modules/core/narrative-trust.js",
  "../src/modules/ui/buy-hud.js",
  "../src/modules/ui/shadow-hud.js",
  "../src/modules/ui/market-context-renderer.js",
  "../src/modules/ui/icons.js",
  "../src/modules/ui/session-replay.js",
  "../src/modules/core/shadow-trade-ingestion.js",
];

let failures = 0;
for (const m of modules) {
  try {
    await import(m);
    console.log(`  OK: ${m}`);
  } catch (e) {
    console.error(`  FAIL: ${m}`);
    console.error(`        ${e.message}`);
    failures++;
  }
}

if (failures > 0) {
  console.error(`\n${failures} module(s) failed to load`);
  process.exit(1);
}
console.log("\n=== ALL MODULES LOAD CLEAN ===");
process.exit(0);
