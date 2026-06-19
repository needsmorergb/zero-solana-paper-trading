/**
 * Pure decision helpers for the behavioral alert system.
 *
 * Deliberately ZERO imports — no Store, no chrome, no DOM — so they can be unit-tested
 * directly (see src/modules/alerts-guard.test.js, build-gated via `npm run test:alerts-guard`).
 * analytics.js consumes these for the firing decision; all side effects (cooldowns, addAlert,
 * debounce counters) stay in the impure detector methods.
 */

/**
 * PROTECT_GAINS give-back decision (the +4->0 catch).
 * Returns the highest give-back band crossed (0 = do not fire) plus the peak/net gain.
 *
 * Bands are "% of the session's PEAK GAIN that has been given back". Fires only while the
 * session is STILL NET GREEN and only if the peak was meaningful (absolute + relative floors).
 *
 * @returns {{ band:number, peakGain:number, netGain:number, givenBackPct:number, reason:string }}
 */
export function computeGivebackBand({ start, peak, equityNow, minPeakSol, minPeakPct, bands }) {
  const peakGain = peak - start;
  const netGain = equityNow - start;
  if (peakGain < minPeakSol) return { band: 0, peakGain, netGain, givenBackPct: 0, reason: 'below-min-peak-sol' };
  if (start > 0 && (peakGain / start) * 100 < minPeakPct) return { band: 0, peakGain, netGain, givenBackPct: 0, reason: 'below-min-peak-pct' };
  if (netGain <= 0) return { band: 0, peakGain, netGain, givenBackPct: 0, reason: 'not-net-green' };
  const givenBackPct = peakGain > 0 ? ((peakGain - netGain) / peakGain) * 100 : 0;
  let band = 0;
  for (const b of bands || []) if (givenBackPct >= b) band = b;
  return { band, peakGain, netGain, givenBackPct, reason: band ? 'fire' : 'within-peak' };
}

/**
 * EUPHORIA single-trade spike gate (kills "3x of dust" via three AND'd floors).
 * @returns {{ qualifies:boolean, multiple:(number|null) }}
 */
export function euphoriaQualifies({ pnlSol, costSol, startBal, roiX, absSol, sessionPct }) {
  if (!(costSol > 0)) return { qualifies: false, multiple: null };
  const multiple = pnlSol / costSol + 1;
  const qualifies = multiple >= roiX && pnlSol >= absSol && pnlSol >= (startBal || 0) * (sessionPct / 100);
  return { qualifies, multiple };
}
