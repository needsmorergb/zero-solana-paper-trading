/**
 * Behavioral-alerts guard — BUILD-GATED (npm run test:alerts-guard -> prebuild).
 *
 * Regression coverage for the "+4 SOL -> 0" round-trip the PROTECT_GAINS / win-onset system was
 * built to catch. Exercises the REAL pure decision logic from core/alert-logic.js (the same code
 * analytics.js fires from), with NO chrome/DOM graph required.
 *
 * Asserts:
 *  - PROTECT_GAINS fires at each give-back band (40/60/80%) WHILE STILL GREEN
 *  - it does NOT fire once the session crosses back below flat (loss-side owns it)
 *  - it does NOT fire for a too-small session (absolute OR relative peak floor)
 *  - EUPHORIA fires on a real 3x but NOT on a "3x of dust" (absolute + session-relative floors)
 *
 * Run: node --test src/modules/alerts-guard.test.js
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeGivebackBand, euphoriaQualifies } from './core/alert-logic.js';

// Defaults mirror BEHAVIORAL_DEFAULTS in analytics.js (server can override via remoteConfig).
const PG = { minPeakSol: 0.5, minPeakPct: 20, bands: [40, 60, 80] };
const EU = { roiX: 3.0, absSol: 0.5, sessionPct: 25 };

const bandAt = (start, peak, equityNow) =>
  computeGivebackBand({ start, peak, equityNow, ...PG }).band;

test('the founder 4->0: bands fire at 40/60/80% give-back while still green', () => {
  const start = 1.0, peak = 5.0; // peaked +4 SOL on a 1 SOL start
  assert.equal(bandAt(start, peak, 5.0), 0, 'at the peak, nothing fires');
  assert.equal(bandAt(start, peak, 4.6), 0, '10% given back — below the first band');
  assert.equal(bandAt(start, peak, 3.4), 40, 'gave back 40% (down to +2.4) — band 40');
  assert.equal(bandAt(start, peak, 2.6), 60, 'gave back 60% (down to +1.6) — band 60');
  assert.equal(bandAt(start, peak, 1.8), 80, 'gave back 80% (down to +0.8) — band 80');
});

test('never fires once net-negative — loss-side alerts own that zone', () => {
  const start = 1.0, peak = 5.0;
  assert.equal(bandAt(start, peak, 1.0), 0, 'back to flat — not net green');
  assert.equal(bandAt(start, peak, 0.5), 0, 'underwater — silent (TILT/LOSS_LIMIT take over)');
  const d = computeGivebackBand({ start, peak, equityNow: 0.5, ...PG });
  assert.equal(d.reason, 'not-net-green');
});

test('too-small sessions do not nag (absolute + relative peak floors)', () => {
  // Absolute floor: peaked only +0.3 SOL.
  assert.equal(bandAt(1.0, 1.3, 1.05), 0, 'peak gain < 0.5 SOL — below absolute floor');
  assert.equal(computeGivebackBand({ start: 1.0, peak: 1.3, equityNow: 1.05, ...PG }).reason, 'below-min-peak-sol');
  // Relative floor: big absolute (1.5 SOL) but only 15% of a 10 SOL stack.
  assert.equal(bandAt(10.0, 11.5, 10.3), 0, 'peak gain < 20% of start — below relative floor');
  assert.equal(computeGivebackBand({ start: 10.0, peak: 11.5, equityNow: 10.3, ...PG }).reason, 'below-min-peak-pct');
});

test('a recovering session re-evaluates honestly (new peak resets the math)', () => {
  // If equity climbs to a new peak, give-back is measured from that new peak.
  assert.equal(bandAt(1.0, 6.0, 3.0), 60, 'from a +5 peak, +2 net is 60% given back');
});

test('EUPHORIA fires on a real 3x+, not on a 3x of dust', () => {
  // Real: 0.3 SOL cost -> +1.0 SOL (4.33x), >= 0.5 abs, >= 25% of a +4 day.
  const real = euphoriaQualifies({ pnlSol: 1.0, costSol: 0.3, startBal: 4.0, ...EU });
  assert.equal(real.qualifies, true);
  assert.ok(real.multiple > 4 && real.multiple < 5);

  // 3x of dust: 4x multiple but only +0.03 SOL absolute -> below the absolute floor.
  assert.equal(euphoriaQualifies({ pnlSol: 0.03, costSol: 0.01, startBal: 4.0, ...EU }).qualifies, false);

  // Session-relative floor: a real +1 SOL 4x, but on a 100 SOL stack it's < 25% of start.
  assert.equal(euphoriaQualifies({ pnlSol: 1.0, costSol: 0.3, startBal: 100.0, ...EU }).qualifies, false);

  // No cost basis -> cannot compute a multiple -> never fires.
  assert.equal(euphoriaQualifies({ pnlSol: 1.0, costSol: 0, startBal: 4.0, ...EU }).qualifies, false);
});
