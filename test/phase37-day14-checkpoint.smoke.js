/**
 * Smoke: Phase 37-12 — Day-14 ship-gate checkpoint.
 *
 * Verifies all Sprint 1 invariants for Phase 37 conversion plumbing are
 * in place before paid-spend cap raises. Grep + bundle-content based.
 *
 * Project is "type": "module" — ESM imports.
 *
 * Usage:
 *   node test/phase37-day14-checkpoint.smoke.js
 *
 * Exit 0 → all required invariants pass (operator may grant GREEN verdict).
 * Exit 1 → at least one required invariant failed (YELLOW or RED verdict).
 *
 * Sprint scope (per COMPRESSED_TIMELINE.md):
 *   Shipped — 37-01, 37-03, 37-05 minimum (2/6 cohorts).
 *   Sprint 2 (Day 5-7) — 37-04 (in-modal Helio + Whop checkout). TODOs commented.
 *   Sprint 3 — 37-02 banner trial badge, 37-06, 37-05 full (4 paper cohorts). TODOs commented.
 *
 * To re-enable a deferred invariant: uncomment the line in the
 * SPRINT_2_TODO / SPRINT_3_TODO blocks below.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const r = (p) => path.resolve(__dirname, p);

let failures = 0;
const fail = (m) => { console.error('  FAIL:', m); failures += 1; };
const pass = (m) => { console.log('  PASS:', m); };
const section = (m) => { console.log('\n[37-12] ' + m); };

// ---------------------------------------------------------------------------
// File reads (lazy — skip a section if a critical file is missing)
// ---------------------------------------------------------------------------
const readOrFail = (relPath, label) => {
    const abs = r(relPath);
    if (!fs.existsSync(abs)) {
        fail(`${label}: file not found at ${relPath}`);
        return null;
    }
    return fs.readFileSync(abs, 'utf8');
};

const background     = readOrFail('../src/background.js',                       'background.js');
const store          = readOrFail('../src/modules/store.js',                    'store.js');
const elitePreview   = readOrFail('../src/modules/core/elite-preview.js',       'elite-preview.js');
const sti            = readOrFail('../src/modules/core/shadow-trade-ingestion.js', 'shadow-trade-ingestion.js');
const recapTrigger   = readOrFail('../src/modules/core/recap-trigger.js',       'recap-trigger.js');
const recapModal     = readOrFail('../src/modules/core/recap-modal.js',         'recap-modal.js');
const paywall        = readOrFail('../src/modules/ui/paywall.js',               'paywall.js');
const featureManager = readOrFail('../src/modules/featureManager.js',           'featureManager.js');
const buyHud         = readOrFail('../src/modules/ui/buy-hud.js',               'buy-hud.js');

// ---------------------------------------------------------------------------
// 37-01 — Trial bump (10 trades) + paper→real phase + milestones
// ---------------------------------------------------------------------------
section('37-01: trial bump + paper→real phase');
if (background) {
    if (background.includes('tradesLimit: 10'))      pass('background.js sets tradesLimit: 10');
    else                                              fail('background.js missing tradesLimit: 10');
    if (background.includes('milestonesEarned: []')) pass('background.js initializes milestonesEarned: []');
    else                                              fail('background.js missing milestonesEarned: []');
}
if (store) {
    if (store.match(/schemaVersion:\s*9/))           pass('store.js DEFAULTS.schemaVersion = 9');
    else                                              fail('store.js missing schemaVersion: 9');
    // v8→v9 migration backfills phase: 'paper'
    if (store.includes('schemaVersion < 9') && store.match(/phase\s*=\s*['"]paper['"]/))
        pass('store.js v8→v9 migration backfills phase: \'paper\'');
    else
        fail('store.js missing v8→v9 migration backfill for phase: \'paper\'');
}
if (elitePreview) {
    if (elitePreview.includes('export const MILESTONES'))         pass('elite-preview.js exports MILESTONES');
    else                                                           fail('elite-preview.js missing MILESTONES export');
    if (elitePreview.includes('export async function awardMilestone') ||
        elitePreview.includes('export function awardMilestone'))   pass('elite-preview.js exports awardMilestone');
    else                                                           fail('elite-preview.js missing awardMilestone export');
    if (elitePreview.includes('export async function transitionToRealPhase') ||
        elitePreview.includes('export function transitionToRealPhase')) pass('elite-preview.js exports transitionToRealPhase');
    else                                                           fail('elite-preview.js missing transitionToRealPhase export');
}

// ---------------------------------------------------------------------------
// 37-03 — Cohort triggers + dispatcher
// ---------------------------------------------------------------------------
section('37-03: cohort triggers + dispatcher');
if (recapTrigger) {
    const exports = [
        ['evaluateFlaggedLossTrigger',     /export\s+(async\s+)?function\s+evaluateFlaggedLossTrigger/],
        ['evaluateSessionMilestoneTrigger', /export\s+(async\s+)?function\s+evaluateSessionMilestoneTrigger/],
        ['evaluateGraduationTrigger',      /export\s+(async\s+)?function\s+evaluateGraduationTrigger/],
        ['markRecapTriggerFired',          /export\s+(async\s+)?function\s+markRecapTriggerFired/],
        ['TRIGGER_COHORTS',                /export\s+const\s+TRIGGER_COHORTS/],
        ['wasFlaggedAtBuy',                /export\s+(async\s+)?function\s+wasFlaggedAtBuy/],
    ];
    for (const [name, re] of exports) {
        if (re.test(recapTrigger)) pass(`recap-trigger.js exports ${name}`);
        else                       fail(`recap-trigger.js missing ${name} export`);
    }
    if (recapTrigger.includes('FLAG_SCORE_THRESHOLD = 40')) pass('recap-trigger.js FLAG_SCORE_THRESHOLD = 40');
    else                                                     fail('recap-trigger.js missing FLAG_SCORE_THRESHOLD = 40');
}
if (sti) {
    if (sti.includes("from \"./recap-trigger.js\"") || sti.includes("from './recap-trigger.js'")) {
        if (sti.includes('evaluateFlaggedLossTrigger')) pass('shadow-trade-ingestion.js imports evaluateFlaggedLossTrigger');
        else                                             fail('shadow-trade-ingestion.js missing evaluateFlaggedLossTrigger import');
        if (sti.includes('evaluateGraduationTrigger'))  pass('shadow-trade-ingestion.js imports evaluateGraduationTrigger');
        else                                             fail('shadow-trade-ingestion.js missing evaluateGraduationTrigger import');
    } else {
        fail('shadow-trade-ingestion.js does not import from ./recap-trigger.js');
    }
    if (sti.includes('trustScoreAtBuy'))               pass('shadow-trade-ingestion.js snapshots trustScoreAtBuy on BUY');
    else                                                fail('shadow-trade-ingestion.js missing trustScoreAtBuy snapshot');
    if (sti.match(/tier\s*!==\s*['"]elite['"]/))       pass('shadow-trade-ingestion.js paywall gate (tier !== \'elite\')');
    else                                                fail('shadow-trade-ingestion.js missing tier !== \'elite\' gate');
    if (sti.includes('firstSwapOfferShownAt'))         pass('shadow-trade-ingestion.js firstSwapOfferShownAt idempotency gate');
    else                                                fail('shadow-trade-ingestion.js missing firstSwapOfferShownAt gate');
    // Regression guards from the project conventions mandate (Shadow Mode smoke test)
    if (sti.includes('[ShadowIngestion] BUY recorded:'))  pass('shadow-trade-ingestion.js preserves BUY recorded log (the project conventions mandate)');
    else                                                   fail('shadow-trade-ingestion.js missing [ShadowIngestion] BUY recorded: log');
    if (sti.includes('[ShadowIngestion] SELL recorded:')) pass('shadow-trade-ingestion.js preserves SELL recorded log');
    else                                                   fail('shadow-trade-ingestion.js missing [ShadowIngestion] SELL recorded: log');
}
if (store && store.includes('evaluateSessionMilestoneTrigger')) pass('store.js imports evaluateSessionMilestoneTrigger');
else if (store)                                                  fail('store.js missing evaluateSessionMilestoneTrigger import');

// ---------------------------------------------------------------------------
// 37-05 minimum — Recap modal (2/6 cohort COPY variants)
// ---------------------------------------------------------------------------
section('37-05 minimum: recap-modal 2/6 cohorts');
if (recapModal) {
    if (recapModal.includes('export const RecapModal'))   pass('recap-modal.js exports RecapModal');
    else                                                   fail('recap-modal.js missing RecapModal export');
    if (recapModal.match(/['"]flagged-loss['"]\s*:/))      pass('recap-modal.js COPY map has \'flagged-loss\' (Sprint 1)');
    else                                                   fail('recap-modal.js missing \'flagged-loss\' cohort copy');
    if (recapModal.match(/['"]trial-exhausted['"]\s*:/))   pass('recap-modal.js COPY map has \'trial-exhausted\' (Sprint 1)');
    else                                                   fail('recap-modal.js missing \'trial-exhausted\' cohort copy');
    if (recapModal.includes('showRecapModal'))             pass('recap-modal.js has showRecapModal alias');
    else                                                   fail('recap-modal.js missing showRecapModal alias');
    if (recapModal.includes('shadowDebriefsCompleted'))    pass('recap-modal.js D-10 lifetime gate (shadowDebriefsCompleted)');
    else                                                   fail('recap-modal.js missing shadowDebriefsCompleted gate');
}
// paywall.showFirstSwapOffer — scope to function body only (avoids matching unrelated comments later in file)
if (paywall) {
    const fnStart = paywall.indexOf('showFirstSwapOffer(');
    if (fnStart === -1) {
        fail('paywall.js missing showFirstSwapOffer function');
    } else {
        // Find the matching closing brace by tracking depth from first '{' after signature
        const sigEnd = paywall.indexOf('{', fnStart);
        let depth = 0, fnEnd = sigEnd;
        for (let i = sigEnd; i < paywall.length; i++) {
            if (paywall[i] === '{') depth += 1;
            else if (paywall[i] === '}') { depth -= 1; if (depth === 0) { fnEnd = i; break; } }
        }
        const fnBody = paywall.slice(sigEnd, fnEnd + 1);
        if (fnBody.includes('recap-modal.js')) pass('paywall.showFirstSwapOffer imports recap-modal.js');
        else                                    fail('paywall.showFirstSwapOffer body does not import recap-modal.js');
        // Regression: legacy license-paste must NOT appear in this function body
        if (!fnBody.includes('license-paste')) pass('paywall.showFirstSwapOffer body does NOT contain license-paste (regression guard)');
        else                                    fail('paywall.showFirstSwapOffer body still references legacy license-paste');
    }
}

// ---------------------------------------------------------------------------
// 37-04 stub presence — checkout-modal.js exists (full implementation deferred)
// ---------------------------------------------------------------------------
section('37-04 stub: checkout-modal.js file exists');
const checkoutPath = r('../src/modules/ui/checkout-modal.js');
if (fs.existsSync(checkoutPath)) pass('src/modules/ui/checkout-modal.js exists (Sprint 2 will fill it in)');
else                              fail('src/modules/ui/checkout-modal.js missing — 37-05 stub absent');

// ---------------------------------------------------------------------------
// 37-pre — Trust Score free-tier flip (Marketing Director mandate)
// ---------------------------------------------------------------------------
section('37-pre: Trust Score free-tier flip');
if (featureManager) {
    if (featureManager.match(/MARKET_CONTEXT:\s*['"]free['"]/))   pass('featureManager.js MARKET_CONTEXT: "free"');
    else                                                           fail('featureManager.js missing MARKET_CONTEXT: "free"');
    if (featureManager.match(/NARRATIVE_TRUST:\s*['"]free['"]/))  pass('featureManager.js NARRATIVE_TRUST: "free"');
    else                                                           fail('featureManager.js missing NARRATIVE_TRUST: "free"');
}
if (buyHud) {
    // Regression guard: Trust Score subscription must not be gated on isEliteModeActive
    // (the only acceptable mention is the comment that documents the flip)
    const lines = buyHud.split('\n');
    let badGate = null;
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (line.includes('isEliteModeActive') && !line.trim().startsWith('//') && !line.trim().startsWith('*')) {
            // Allow function definition / unrelated checks, but flag if same line gates trust subscribe
            if (/trust|subscrib|narrative/i.test(line)) { badGate = `line ${i + 1}: ${line.trim()}`; break; }
        }
    }
    if (!badGate) pass('buy-hud.js does NOT gate Trust Score subscription on isEliteModeActive (regression guard)');
    else          fail(`buy-hud.js suspicious isEliteModeActive gate near trust/subscribe — ${badGate}`);
}

// ---------------------------------------------------------------------------
// Bundle-content invariants — RecapModal must be present in built bundles
// (operator runs `npm run build` separately; smoke just verifies last build)
// ---------------------------------------------------------------------------
section('built bundles: RecapModal symbol present');
const bundles = [
    'src/content.bundle.padre.js',
    'src/content.bundle.axiom.js',
];
for (const b of bundles) {
    const abs = r(`../${b}`);
    if (!fs.existsSync(abs)) { fail(`${b} not found — run npm run build`); continue; }
    const txt = fs.readFileSync(abs, 'utf8');
    if (txt.includes('RecapModal')) pass(`${b} contains RecapModal`);
    else                              fail(`${b} missing RecapModal — bundles stale, run npm run build`);
}

// ---------------------------------------------------------------------------
// SPRINT_2_TODO — uncomment after 37-04 in-modal checkout ships
// ---------------------------------------------------------------------------
// section('37-04 (Sprint 2): in-modal Helio + Whop checkout');
// const checkoutModal = readOrFail('../src/modules/ui/checkout-modal.js', 'checkout-modal.js');
// if (checkoutModal) {
//     if (checkoutModal.match(/CheckoutModal\s*=/) && checkoutModal.includes('open'))
//         pass('checkout-modal.js exports CheckoutModal.open');
//     else
//         fail('checkout-modal.js missing CheckoutModal.open implementation');
//     if (/Helio|helio/.test(checkoutModal) && /SOL/.test(checkoutModal))
//         pass('checkout-modal.js handles SOL tab (Helio iframe)');
//     else
//         fail('checkout-modal.js missing SOL/Helio tab');
//     if (/Whop|whop/.test(checkoutModal) && /Card|card/.test(checkoutModal))
//         pass('checkout-modal.js handles Card tab (Whop iframe)');
//     else
//         fail('checkout-modal.js missing Card/Whop tab');
//     if (/Promo|promo/.test(checkoutModal))
//         pass('checkout-modal.js handles Promo tab');
//     else
//         fail('checkout-modal.js missing Promo tab');
//     if (checkoutModal.includes('chrome.tabs.create'))
//         pass('checkout-modal.js has chrome.tabs.create fallback');
//     else
//         fail('checkout-modal.js missing chrome.tabs.create fallback');
//     if (/License\.revalidate|revalidate\(/.test(checkoutModal))
//         pass('checkout-modal.js calls License.revalidate on success postMessage');
//     else
//         fail('checkout-modal.js missing License.revalidate on success');
// }

// ---------------------------------------------------------------------------
// SPRINT_3_TODO — uncomment after 37-02 banner trial badge + full 37-05 ship
// ---------------------------------------------------------------------------
// section('37-05 full (Sprint 3): 4 deferred paper-cohort COPY variants');
// if (recapModal) {
//     if (recapModal.match(/['"]paper-session3['"]\s*:/))   pass('recap-modal.js \'paper-session3\' COPY');
//     else                                                   fail('recap-modal.js missing \'paper-session3\' COPY');
//     if (recapModal.match(/['"]paper-week2['"]\s*:/))      pass('recap-modal.js \'paper-week2\' COPY');
//     else                                                   fail('recap-modal.js missing \'paper-week2\' COPY');
//     if (recapModal.match(/['"]graduating['"]\s*:/))       pass('recap-modal.js \'graduating\' COPY');
//     else                                                   fail('recap-modal.js missing \'graduating\' COPY');
//     if (recapModal.match(/['"]shadow-debrief['"]\s*:/))   pass('recap-modal.js \'shadow-debrief\' COPY');
//     else                                                   fail('recap-modal.js missing \'shadow-debrief\' COPY');
// }
// section('37-02 (Sprint 3): banner trial badge');
// const banner = readOrFail('../src/modules/ui/banner.js', 'banner.js');
// if (banner) {
//     if (banner.includes('ELITE PREVIEW')) pass('banner.js renders \'ELITE PREVIEW\' badge');
//     else                                   fail('banner.js missing \'ELITE PREVIEW\' badge');
//     if (banner.includes('renderTrialBadge')) pass('banner.js exports renderTrialBadge');
//     else                                      fail('banner.js missing renderTrialBadge');
// }

// ---------------------------------------------------------------------------
// Result
// ---------------------------------------------------------------------------
console.log('');
if (failures === 0) {
    console.log('[37-12] ALL REQUIRED INVARIANTS PASSED — operator may grant GREEN verdict.');
    console.log('[37-12] Next: run manual smokes per test/phase37-shadow-capture.smoke.md');
    process.exit(0);
} else {
    console.error(`[37-12] ${failures} INVARIANT FAILURE(S) — verdict YELLOW or RED. Block paid-spend cap raise.`);
    process.exit(1);
}
