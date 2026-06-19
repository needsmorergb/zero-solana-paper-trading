/**
 * Popup license-vs-promo router guard — BUILD-GATED (npm run test:popup-router -> prebuild).
 *
 * Regression coverage for the v3.5.1 "activation blocker" (commit 90d10b7): the popup router
 *   const isLicenseKey = /^(mem_|lk_)/i.test(raw) || raw.length > 32;
 * MISROUTED real hyphenated Whop keys (XXXXXX-XXXXXX-XXXXXX-XXXXXX, ~24-31 chars, no prefix) to the
 * PROMO path, so activateLicenseKey() never ran and paid users were stranded on Free.
 *
 * This reads the LIVE predicate out of src/popup/popup.js (popup.js is a classic script, not a
 * module, so we can't import it) and evaluates the real expression — if anyone edits the rule and
 * re-breaks real-key classification, the build fails.
 *
 * Run: node --test src/modules/popup-router.test.js
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Extract `const isLicenseKey = <expr>;` from the shipped popup source and build (raw) => <expr>.
const src = readFileSync('src/popup/popup.js', 'utf8');
const m = src.match(/const\s+isLicenseKey\s*=\s*([^;]+);/);
assert.ok(m, 'could not find the isLicenseKey predicate in src/popup/popup.js — did it move/rename?');
// eslint-disable-next-line no-new-func -- guard test evaluates the real shipped predicate string
const isLicenseKey = new Function('raw', `return (${m[1]});`);

test('real customer license keys route to ACTIVATE_LICENSE (the bug)', () => {
  assert.equal(isLicenseKey('ABC123-DEF456-GHI789-JKL012'), true, 'hyphenated Whop key — the exact key shape the old rule dropped');
  assert.equal(isLicenseKey('A1B2C3-D4E5F6-G7H8I9'), true, 'shorter hyphenated Whop key (<32 chars, no prefix)');
  assert.equal(isLicenseKey('ck_live_9f3a2b7c8d1e'), true, 'crypto (ck_) key');
  assert.equal(isLicenseKey('mem_7R3PoJ3zWHamGi'), true, 'legacy mem_ key');
  assert.equal(isLicenseKey('lk_abcdef123456'), true, 'legacy lk_ key');
  assert.equal(isLicenseKey('ABCDEFGHIJKLMNOPQRSTUVWX'), true, 'long unprefixed key (>20 chars)');
});

test('promo codes route to REDEEM_PROMO (must NOT be treated as license keys)', () => {
  assert.equal(isLicenseKey('LAUNCH5'), false, 'short promo code');
  assert.equal(isLicenseKey('AUTOTRIAL_WELCOME'), false, 'auto-trial promo (underscore, no hyphen, <=20)');
  assert.equal(isLicenseKey('FREE10'), false);
  assert.equal(isLicenseKey('GM'), false, 'tiny promo');
});
