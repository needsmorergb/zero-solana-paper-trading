/**
 * Smoke: Phase 37-01 — Elite Preview trial bump (5 -> 10 + 5 earned, max 15)
 * + paper -> real phase transition wiring (D-17 trial reset on first shadow trade).
 *
 * Project is "type": "module" — use ESM imports.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const r = (p) => path.resolve(__dirname, p);

const bg    = fs.readFileSync(r('../src/background.js'), 'utf8');
const store = fs.readFileSync(r('../src/modules/store.js'), 'utf8');
const ep    = fs.readFileSync(r('../src/modules/core/elite-preview.js'), 'utf8');
const sti   = fs.readFileSync(r('../src/modules/core/shadow-trade-ingestion.js'), 'utf8');

const fail = (m) => { console.error('[trial-bump] FAIL:', m); process.exit(1); };

// --- background.js install handler ---
if (!bg.includes('tradesLimit: 10')) fail('background.js tradesLimit not 10');
if (bg.includes('tradesLimit: 5')) fail('background.js still has stale tradesLimit: 5');
if (!bg.includes('milestonesEarned: []')) fail('background.js missing milestonesEarned: []');
if (!bg.match(/phase:\s*['"]paper['"]/)) fail('background.js missing phase: paper');
if (!bg.includes('phaseStartedAt')) fail('background.js missing phaseStartedAt');

// --- store.js schema bump + v9 migration ---
if (!store.includes('schemaVersion: 9')) fail('store.js schemaVersion not 9');
if (!store.match(/this\.state\.schemaVersion\s*<\s*9/)) fail('store.js missing v9 migration block');
if (!store.match(/phase:\s*['"]paper['"]/)) fail('store.js v9 migration missing phase: paper backfill');
if (!store.includes('milestonesEarned')) fail('store.js missing milestonesEarned reference');

// Sanity — prior migrations preserved (the project conventions "Preserve Working Code")
for (const v of [2, 3, 4, 5, 6, 7, 8]) {
    const re = new RegExp(`schemaVersion\\s*<\\s*${v}\\b`);
    if (!re.test(store)) fail(`store.js missing prior v${v} migration block — DO NOT remove forward-only history`);
}

// --- elite-preview.js helpers ---
if (!ep.includes('export async function awardMilestone')) fail('elite-preview.js missing awardMilestone export');
if (!ep.includes('share_pnl_to_x')) fail('elite-preview.js missing share_pnl_to_x milestone');
if (!ep.includes('import_real_wallet')) fail('elite-preview.js missing import_real_wallet milestone');
if (!ep.includes('MAX_TOTAL_TRADES = 15')) fail('elite-preview.js missing MAX_TOTAL_TRADES = 15 cap');
if (!ep.includes('export async function transitionToRealPhase')) fail('elite-preview.js missing transitionToRealPhase export');
if (!ep.includes('REAL_PHASE_TRADE_LIMIT = 10')) fail('elite-preview.js missing REAL_PHASE_TRADE_LIMIT = 10');
// One-way transition guard:
if (!ep.match(/phase\s*===\s*['"]real['"]/)) fail('elite-preview.js missing one-way "already_real" guard');

// --- shadow-trade-ingestion wiring ---
if (!sti.includes('transitionToRealPhase')) fail('shadow-trade-ingestion.js does not call transitionToRealPhase');
if (!sti.match(/phase\s*===\s*['"]paper['"]/)) fail('shadow-trade-ingestion.js missing phase===paper gate');

console.log('[trial-bump] OK — bump (10 + 5 earned, cap 15) + phase-transition wiring verified');
