/**
 * Smoke: Phase 37-03 — Recap-trigger dispatcher + showFirstSwapOffer rewire.
 *
 * Grep-based regression guard. Project is "type": "module" — use ESM imports.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const r = (p) => path.resolve(__dirname, p);

const trigger = fs.readFileSync(r('../src/modules/core/recap-trigger.js'), 'utf8');
const sti     = fs.readFileSync(r('../src/modules/core/shadow-trade-ingestion.js'), 'utf8');
const store   = fs.readFileSync(r('../src/modules/store.js'), 'utf8');
const paywall = fs.readFileSync(r('../src/modules/ui/paywall.js'), 'utf8');

const fail = (m) => { console.error('[recap-trigger] FAIL:', m); process.exit(1); };

// --- recap-trigger.js exports ---
if (!trigger.includes('export function evaluateFlaggedLossTrigger')) fail('missing evaluateFlaggedLossTrigger export');
if (!trigger.includes('export async function evaluateSessionMilestoneTrigger')) fail('missing evaluateSessionMilestoneTrigger export');
if (!trigger.includes('export async function evaluateGraduationTrigger')) fail('missing evaluateGraduationTrigger export');
if (!trigger.includes('export async function markRecapTriggerFired')) fail('missing markRecapTriggerFired export');
if (!trigger.includes('export const TRIGGER_COHORTS')) fail('missing TRIGGER_COHORTS export');
if (!trigger.includes('FLAG_SCORE_THRESHOLD = 40')) fail('missing FLAG_SCORE_THRESHOLD = 40');

// Cohort key kebab-case (matches recap-modal.js COPY map)
if (!trigger.match(/['"]flagged-loss['"]/)) fail('missing flagged-loss cohort key (kebab-case)');
if (!trigger.match(/['"]paper-session3['"]/)) fail('missing paper-session3 cohort key');
if (!trigger.match(/['"]paper-week2['"]/)) fail('missing paper-week2 cohort key');
if (!trigger.match(/['"]graduating['"]/)) fail('missing graduating cohort key');

// Mutual exclusion gate
if (!trigger.includes('recapTriggerFiredAt')) fail('missing recapTriggerFiredAt gate');
// Elite bypass
if (!trigger.match(/Store\.isElite/)) fail('missing Store.isElite() gate');

// --- shadow-trade-ingestion.js wiring ---
if (!sti.includes('trustScoreAtBuy')) fail('shadow-trade-ingestion missing trustScoreAtBuy snapshot');
if (!sti.includes('evaluateFlaggedLossTrigger')) fail('shadow-trade-ingestion missing evaluateFlaggedLossTrigger import/use');
if (!sti.includes('firstSwapOfferShownAt')) fail('shadow-trade-ingestion missing firstSwapOfferShownAt gate');
if (!sti.match(/tier !==\s*['"]elite['"]/)) fail('shadow-trade-ingestion missing tier !== elite gate');
if (!sti.includes('evaluateGraduationTrigger')) fail('shadow-trade-ingestion missing evaluateGraduationTrigger import/use');

// Regression guards: production console.log lines preserved verbatim
if (!sti.includes('[ShadowIngestion] BUY recorded:')) fail('regression: BUY recorded log missing');
if (!sti.includes('[ShadowIngestion] SELL recorded:')) fail('regression: SELL recorded log missing');

// --- store.js wiring ---
if (!store.includes('evaluateSessionMilestoneTrigger')) fail('store.js missing evaluateSessionMilestoneTrigger import');
if (!store.includes('markRecapTriggerFired')) fail('store.js missing markRecapTriggerFired import');

// --- paywall.js rewire ---
if (!paywall.includes('RecapModal')) fail('paywall.js missing RecapModal import');
if (!paywall.includes("cohort: 'flagged-loss'")) fail('paywall.js showFirstSwapOffer must pass cohort kebab-case');

console.log('[recap-trigger] PASS — all 5 exports + wiring + regression guards verified');
