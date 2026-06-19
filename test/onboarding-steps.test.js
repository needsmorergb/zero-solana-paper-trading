// Phase 36 — Plan 36-03 — Node smoke for ENTRY-07 + ENTRY-08.
// Verifies STEPS_NEW shape after the in-DEX onboarding tutorial collapse:
//   - ENTRY-07: Step N1 'create-account' + N2 'account-confirm' deleted (paper trading does not require an Axiom account)
//   - ENTRY-08: N3-N6 info-only steps (terminal-intro, wallet-explainer, sol-explainer, memecoin-explainer)
//                collapsed into a single 'What is this?' expandable card on the new pick-token entry step.
//   - Net: STEPS_NEW length 14 -> 8.
// Source-string parsed (no module load) to keep this CI-friendly without ESM/Chrome shims.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const file = resolve(__dirname, '../src/modules/core/onboarding-controller.js');
const src = readFileSync(file, 'utf8');

// Scope all id checks to the STEPS_NEW array body so docstring mentions of the
// deleted step ids (which are intentional historical documentation) do not
// trigger false-positive failures.
const startIdx = src.indexOf('const STEPS_NEW = [');
if (startIdx < 0) {
    console.error('[onboarding-steps] STEPS_NEW declaration not found');
    process.exit(1);
}
let depth = 0;
let endIdx = -1;
for (let i = startIdx + 'const STEPS_NEW = '.length; i < src.length; i++) {
    const ch = src[i];
    if (ch === '[') depth++;
    else if (ch === ']') {
        depth--;
        if (depth === 0) {
            endIdx = i;
            break;
        }
    }
}
if (endIdx < 0) {
    console.error('[onboarding-steps] STEPS_NEW array end not found');
    process.exit(1);
}
const arrayBody = src.slice(startIdx, endIdx + 1);

// Helper: detect a step id used as an actual entry (id: 'foo'), not a comment mention.
const hasStepId = (id) => new RegExp(`\\bid:\\s*'${id}'`).test(arrayBody);

// ENTRY-07: deleted step ids must not appear as entries.
const FORBIDDEN_07 = ['create-account', 'account-confirm'];
const f1 = FORBIDDEN_07.filter((id) => hasStepId(id));
if (f1.length) {
    console.error('[onboarding-steps] ENTRY-07 violation — forbidden step ids still present as entries:', f1);
    process.exit(1);
}

// ENTRY-08: standalone info-only steps must be collapsed (no longer present as entries).
const COLLAPSED = ['terminal-intro', 'wallet-explainer', 'sol-explainer', 'memecoin-explainer'];
const f2 = COLLAPSED.filter((id) => hasStepId(id));
if (f2.length) {
    console.error('[onboarding-steps] ENTRY-08 violation — collapsed steps still standalone:', f2);
    process.exit(1);
}

// ENTRY-08: pick-token must have expandable with the 4 merged section titles.
if (!hasStepId('pick-token')) {
    console.error('[onboarding-steps] pick-token step missing');
    process.exit(1);
}
if (!arrayBody.includes('expandable')) {
    console.error('[onboarding-steps] expandable property missing on pick-token');
    process.exit(1);
}
if (!arrayBody.includes('What is this?')) {
    console.error("[onboarding-steps] expandable title 'What is this?' missing");
    process.exit(1);
}
const TITLES = ['The trading terminal', 'Wallets and Phantom', 'Solana and SOL', 'What is a memecoin'];
const m = TITLES.filter((t) => !arrayBody.includes(t));
if (m.length) {
    console.error('[onboarding-steps] expandable sections missing:', m);
    process.exit(1);
}

// KEEP: action steps must remain (renumbered, not removed).
const KEEP = [
    'pick-token',
    'starting-sol',
    'enter-amount',
    'paper-buy',
    'watch-pnl',
    'paper-sell',
    'after-action',
    'elite-showcase',
];
const km = KEEP.filter((id) => !hasStepId(id));
if (km.length) {
    console.error('[onboarding-steps] kept steps missing:', km);
    process.exit(1);
}

// STEPS_NEW length sanity check: count `id: '...'` occurrences inside the STEPS_NEW array literal.
// Each top-level step entry has exactly one `id: '` occurrence. The expandable's nested sections
// use `title: '...'` (no `id:`), so this count is unambiguous.
const idMatches = arrayBody.match(/\bid:\s*'/g) || [];
if (idMatches.length !== 8) {
    console.error(`[onboarding-steps] STEPS_NEW length mismatch — expected 8 entries (was 14), found ${idMatches.length}`);
    process.exit(1);
}

console.log('[onboarding-steps] OK — STEPS_NEW correctly collapsed (8 entries; ENTRY-07 + ENTRY-08 satisfied)');
