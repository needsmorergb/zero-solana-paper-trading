// Smoke: Phase 37-04 — CheckoutModal routes to website /pricing only.
//
// Per operator directive: extension never opens Whop / Helio iframes directly.
// All upgrade CTAs go through buildExtensionUrl('/pricing') which lands on the
// website's /pricing page where buyers pick Card (Whop) or Crypto (Helio).
//
// Usage:  node test/checkout-modal.smoke.js
// Exit 0 → invariants hold. Exit 1 → at least one regression.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const r = (p) => path.resolve(__dirname, p);

let failures = 0;
const fail = (m) => { console.error("  FAIL:", m); failures += 1; };
const pass = (m) => { console.log("  PASS:", m); };

const checkoutModal = fs.readFileSync(r("../src/modules/ui/checkout-modal.js"), "utf8");

console.log("\n[37-04] CheckoutModal contract");

if (/export const CheckoutModal\b/.test(checkoutModal)) pass("exports CheckoutModal");
else fail("does not export CheckoutModal");

if (/CheckoutModal\s*=\s*\{[\s\S]*open\s*\(/.test(checkoutModal)) pass("CheckoutModal.open exists");
else fail("CheckoutModal.open not defined");

if (/import\s*\{[^}]*buildExtensionUrl[^}]*\}\s*from\s*['"]\.\.\/upgrade-url\.js['"]/.test(checkoutModal)) pass("imports buildExtensionUrl from upgrade-url");
else fail("missing import of buildExtensionUrl");

if (/chrome\.tabs\.create|OPEN_PRICING/.test(checkoutModal)) pass("opens via chrome.tabs.create or OPEN_PRICING message");
else fail("no chrome.tabs.create or OPEN_PRICING dispatch");

console.log("\n[37-04] No direct payment-gateway URL literals (pre-build guard owns the deep check)");

// Scope to non-comment lines only. The doc comment at the top legitimately
// mentions whop.com and hel.io as the gateways the website routes to —
// that's documentation, not a clickable link in code.
const nonCommentLines = checkoutModal
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");

if (!/https?:\/\/[^\s'"]*whop\.com/.test(nonCommentLines)) pass("no whop.com URL literal in code");
else fail("checkout-modal.js code contains whop.com URL literal");

if (!/https?:\/\/[^\s'"]*hel\.io/.test(nonCommentLines)) pass("no hel.io URL literal in code");
else fail("checkout-modal.js code contains hel.io URL literal");

console.log("\n[37-04] Background OPEN_PRICING handler");

const background = fs.readFileSync(r("../src/background.js"), "utf8");
if (/OPEN_PRICING/.test(background)) pass("background.js handles OPEN_PRICING message");
else fail("background.js does not handle OPEN_PRICING");

if (failures === 0) {
    console.log("\n[37-04] ALL INVARIANTS PASSED");
    process.exit(0);
} else {
    console.error(`\n[37-04] ${failures} INVARIANT FAILURE(S)`);
    process.exit(1);
}
