// Node smoke: ENTRY-10 + ENTRY-11 — popup zero-state and walkthrough fix.
// Phase 36-04. No runtime; pure source-string assertions.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const html = fs.readFileSync(path.resolve(__dirname, '../src/popup/popup.html'), 'utf8');
const js = fs.readFileSync(path.resolve(__dirname, '../src/popup/popup.js'), 'utf8');
const css = fs.readFileSync(path.resolve(__dirname, '../src/popup/popup.css'), 'utf8');

// ──── ENTRY-10: no &mdash; placeholder for status badges ────
if (html.match(/id="statusMode">&mdash;</)) {
    console.error('[popup-status] ENTRY-10 violation — statusMode em-dash placeholder still present');
    process.exit(1);
}
if (html.match(/id="statusTier">&mdash;</)) {
    console.error('[popup-status] ENTRY-10 violation — statusTier em-dash placeholder still present');
    process.exit(1);
}

// ──── ENTRY-10: status spans still exist (we replaced contents, not the elements) ────
if (!html.match(/id="statusMode"/)) {
    console.error('[popup-status] ENTRY-10 violation — statusMode element accidentally removed');
    process.exit(1);
}
if (!html.match(/id="statusTier"/)) {
    console.error('[popup-status] ENTRY-10 violation — statusTier element accidentally removed');
    process.exit(1);
}

// ──── ENTRY-10: zero-state copy + CSS class ────
if (!js.includes('0 SOL · waiting for first trade')) {
    console.error('[popup-status] ENTRY-10 violation — zero-state copy missing from popup.js');
    process.exit(1);
}
if (!css.includes('zero-state')) {
    console.error('[popup-status] ENTRY-10 violation — .zero-state CSS class missing from popup.css');
    process.exit(1);
}

// ──── ENTRY-11: error banner removed ────
if (html.includes('walkthroughErr')) {
    console.error('[popup-status] ENTRY-11 violation — walkthroughErr div still present in popup.html');
    process.exit(1);
}
if (js.includes('walkthroughErr')) {
    console.error('[popup-status] ENTRY-11 violation — walkthroughErr reference still in popup.js');
    process.exit(1);
}

// ──── ENTRY-11: Axiom fallback URL ────
if (!js.includes('axiom.trade/@takep')) {
    console.error('[popup-status] ENTRY-11 violation — Axiom fallback URL missing from popup.js');
    process.exit(1);
}

// ──── ENTRY-11: on-DEX behavior preserved ────
if (!js.includes('START_WALKTHROUGH')) {
    console.error('[popup-status] ENTRY-11 violation — on-DEX START_WALKTHROUGH branch accidentally removed');
    process.exit(1);
}
if (!js.includes('btnWalkthrough')) {
    console.error('[popup-status] ENTRY-11 violation — Walkthrough button handler removed');
    process.exit(1);
}

console.log('[popup-status] OK');
