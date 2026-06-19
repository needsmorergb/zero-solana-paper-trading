// Smoke: CoachingBanner.injectStyles must append a <style> to a shadow-root-like target
// (or fall back to OverlayManager). Was previously appending to document.head — wrong target
// for shadow-DOM-rendered banners.

globalThis.window = globalThis;
globalThis.document = {
  createElement: (tag) => {
    const el = { tagName: tag, id: '', textContent: '', appendChild() {} };
    return el;
  },
  getElementById: () => null,
  head: { appendChild: () => { throw new Error('coaching-banner injected into document.head — bug'); } },
};
globalThis.chrome = {
  storage: { local: { get: (_, cb) => cb({}), set: (_, cb) => cb && cb(), onChanged: { addListener: () => {} } }, session: { get: () => Promise.resolve({}), set: () => Promise.resolve() } },
  runtime: { id: 'test', sendMessage: () => {}, onMessage: { addListener: () => {} }, getURL: (p) => p },
  alarms: { create: () => {}, onAlarm: { addListener: () => {} }, clear: () => {}, get: () => Promise.resolve(null) },
};

const { CoachingBanner } = await import('../src/modules/ui/coaching-banner.js');

// Build a minimal shadow-root-like target that records appendChild
let appendedNode = null;
const fakeShadowRoot = {
  getElementById: () => null,
  appendChild: (node) => { appendedNode = node; },
};

CoachingBanner.injectStyles(fakeShadowRoot);

if (!appendedNode) {
  console.error('FAIL: injectStyles did not append a style node to the provided shadow root');
  process.exit(1);
}
if (appendedNode.id !== 'zero-coaching-styles') {
  console.error(`FAIL: appended node has wrong id "${appendedNode.id}"`);
  process.exit(1);
}
if (!appendedNode.textContent || !appendedNode.textContent.includes('.zero-coaching-banner')) {
  console.error('FAIL: appended style has no .zero-coaching-banner CSS');
  process.exit(1);
}
console.log('OK: CoachingBanner.injectStyles(shadowRoot) appends <style> into the provided target');

// Idempotency: second call with a target that returns truthy from getElementById should noop
let appendedAgain = false;
const idempotentTarget = {
  getElementById: () => ({}),
  appendChild: () => { appendedAgain = true; },
};
CoachingBanner.injectStyles(idempotentTarget);
if (appendedAgain) {
  console.error('FAIL: injectStyles re-injected when stylesheet already present');
  process.exit(1);
}
console.log('OK: idempotent — does not re-inject when stylesheet already present');

console.log('\n=== ALL TESTS PASS ===');
process.exit(0);
