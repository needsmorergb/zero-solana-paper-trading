// Smoke test for HI-01 fix in bridge-utils.js: marker generation guard prevents
// cross-token contamination when consecutive PAPER_DRAW_ALL fire and only the
// first subscription's onDataLoaded callback runs.
//
// Run with: node test/bridge-utils.markers.test.js
//
// Exits 0 on pass, non-zero on failure.

// Stub the page-context globals that bridge-utils.js touches at module load.
const messageListeners = [];
const fakeWindow = {
  origin: "https://test.local",
  location: { origin: "https://test.local" },
  addEventListener(event, handler) {
    if (event === "message") messageListeners.push(handler);
  },
  removeEventListener() {},
  setInterval: () => 0,
  clearInterval: () => {},
  setTimeout: () => 0,
  postMessage(data) {
    // Synchronously dispatch to registered listeners (good enough for this test)
    const evt = { source: fakeWindow, data };
    for (const h of messageListeners) h(evt);
  },
  document: { createElement: () => ({}) },
};

// Wire up globals before importing the module under test.
globalThis.window = fakeWindow;
globalThis.document = fakeWindow.document;
globalThis.setInterval = () => 0;
globalThis.clearInterval = () => {};
globalThis.setTimeout = () => 0;

// --- TradingView fake ---
// We need a chart that:
// - Captures the redrawOnLoad callback registered via chart.onDataLoaded().subscribe()
// - Records calls to chart.removeAllShapes()
let capturedRedrawCallback = null;
let unsubscribed = false;
let redrawCallCount = 0;
let removeAllShapesCount = 0;
const fakeChart = {
  onDataLoaded() {
    return {
      subscribe(_, cb) {
        capturedRedrawCallback = cb;
      },
      unsubscribe() {
        unsubscribed = true;
      },
    };
  },
  removeAllShapes() {
    removeAllShapesCount++;
  },
  getAllShapes() { return []; },
  removeEntity() {},
  createShape() { return "shape-id"; },
  exportData() { return Promise.resolve([]); },
  getVisibleRange() { return { from: 0, to: 0 }; },
};
fakeWindow.tvWidget = {
  activeChart: () => fakeChart,
};

// Import the module under test.
const { setupMessageListener, drawMarker } = await import(
  "../src/platforms/shared/bridge-utils.js"
);

// Wrap drawMarker to count actual draw attempts (so we can detect when the
// redraw callback proceeds past the generation guard).
const originalDrawMarker = drawMarker;
let drawMarkerCalls = [];
const wrappedDraw = (trade) => {
  drawMarkerCalls.push(trade);
  // Don't call the real drawMarker — it triggers async polling we don't care about.
};
// Monkey-patch isn't possible on an ESM frozen export, so we observe via
// removeAllShapes() count instead. The redraw path calls removeAllShapes()
// BEFORE re-running tradesToDraw.forEach(drawMarker). If the guard works,
// removeAllShapes() should NOT be called for a stale generation.

// Boot up the listener.
const ctx = { mint: null, symbol: null, refPrice: 0, refMCap: 0 };
setupMessageListener(ctx);

console.log("=== Test 1: HI-01 — stale subscription must not draw stale trades ===");

// Step 1: PAPER_DRAW_ALL for TokenA. This registers redrawOnLoad capturing tradesA.
const tradesA = [{ side: "BUY", symbol: "TOKA", priceUsd: 1, ts: 1000 }];
fakeWindow.postMessage({
  __paper: true,
  type: "PAPER_DRAW_ALL",
  trades: tradesA,
});
const subA = capturedRedrawCallback;
if (!subA) {
  console.error("FAIL: expected redrawOnLoad callback to be registered after first DRAW_ALL");
  process.exit(1);
}
console.log("  OK: TokenA registered subscription");

// Step 2: PAPER_DRAW_ALL for TokenB. With the OLD (markersActive) code, the
// previous subscription's unsub would have fired but a stale callback could
// still execute. The fix advances markerGeneration so the callback's captured
// myGeneration mismatches.
const tradesB = [{ side: "SELL", symbol: "TOKB", priceUsd: 2, ts: 2000 }];
const removeAllShapesBefore = removeAllShapesCount;
fakeWindow.postMessage({
  __paper: true,
  type: "PAPER_DRAW_ALL",
  trades: tradesB,
});
const subB = capturedRedrawCallback;
if (subB === subA) {
  console.error("FAIL: expected new callback for TokenB; got same reference as TokenA");
  process.exit(1);
}
console.log("  OK: TokenB registered new subscription");

// Step 3: Now invoke TokenA's old callback. This simulates TradingView firing
// onDataLoaded on a stale subscription that wasn't unsubscribed in time.
removeAllShapesCount = 0;
subA();

// With the fix, subA's myGeneration (captured at step 1) is now stale relative
// to markerGeneration (advanced at step 2). The guard at line 983 should make
// the callback bail BEFORE calling removeAllShapes().
if (removeAllShapesCount > 0) {
  console.error(
    `FAIL: stale subA callback called removeAllShapes() ${removeAllShapesCount} times — guard failed`
  );
  process.exit(1);
}
console.log("  OK: stale subA callback bailed at generation guard (removeAllShapes not called)");

console.log();
console.log("=== Test 2: live subscription must still redraw ===");

// Step 4: Verify the LIVE subscription (subB) still works. Invoking it should
// trigger the redraw path including removeAllShapes.
removeAllShapesCount = 0;
subB();

if (removeAllShapesCount === 0) {
  console.error("FAIL: live subB callback did not call removeAllShapes — fix broke happy path");
  process.exit(1);
}
console.log(`  OK: live subB callback redrew (removeAllShapes called ${removeAllShapesCount}x)`);

console.log();
console.log("=== Test 3: PAPER_CLEAR_MARKERS must invalidate live subscription ===");

// Step 5: Send CLEAR. Then re-fire subB. The fix advances markerGeneration on
// CLEAR too, so subB should now be stale.
removeAllShapesCount = 0;
fakeWindow.postMessage({
  __paper: true,
  type: "PAPER_CLEAR_MARKERS",
});
// The CLEAR handler itself calls removeAllShapes() — record then reset.
const removeAllOnClear = removeAllShapesCount;
console.log(`  (CLEAR itself called removeAllShapes ${removeAllOnClear}x — expected, ignoring)`);
removeAllShapesCount = 0;
subB();
if (removeAllShapesCount > 0) {
  console.error(
    `FAIL: subB callback after CLEAR called removeAllShapes() ${removeAllShapesCount}x — guard failed on CLEAR`
  );
  process.exit(1);
}
console.log("  OK: subB bailed after PAPER_CLEAR_MARKERS (RESET / mode-switch path works)");

console.log();
console.log("=== ALL TESTS PASS ===");
process.exit(0);
