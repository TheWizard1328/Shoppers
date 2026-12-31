// Guard: every surface that reports "how far did the driver actually drive" must
// use ONE chain-validated calculation.
// Owner report Dec 28 2026: the stats card read 118.02 km against a 90.4 km
// odometer that already included the drive from home. The real breadcrumb trail
// for the day measured 92.69 km. The whole gap was stop_order 23, whose stored
// leg polyline was a re-planned route drawn from the store (28.52 km) instead of
// from where the driver actually was (3.73 km), a 15.60 km break in the chain.
// Second owner report the same evening: the End of Day panel was still off by the
// same ~25 km, because it summed travel_dist (stamped from the same untrusted
// polyline). Both now share utils/legDistanceChain.js.
import fs from 'fs';

const read = (p) => fs.readFileSync(p, 'utf8');
const shared = read('src/components/utils/legDistanceChain.js');
const stats = read('src/components/dashboard/useLocalPerformanceStats.jsx');
const eod = read('src/components/dashboard/EndOfDayStatsDialog.jsx');

let failed = 0;
const ok = (name, cond) => {
  if (cond) console.log(`  ok  ${name}`);
  else { console.log(`  FAIL ${name}`); failed++; }
};

// ── the shared calculation ──────────────────────────────────────────────────
ok('the shared reader returns the leg geometry, not just a number',
  /export const polylineLegGeometry = \(delivery\) => \{[\s\S]{0,900}?const out = \{ km: Number\(km\.toFixed\(3\)\), first, last \};/.test(shared));
ok('the shared reader exposes first and last points',
  /first = \[pts\[0\]\[0\], pts\[0\]\[1\]\];/.test(shared));
ok('finished stops are counted in the order they were completed',
  /const order = \[\.\.\.\(finishedDeliveries \|\| \[\]\)\]\.filter\(Boolean\)\.sort\(_completionOrder\)/.test(shared));
ok('a leg polyline must chain from the previous leg end',
  /if \(plKm > 0 && prevLegEnd && geom\.first\)/.test(shared));
ok('a broken chain falls back to the straight line between real endpoints',
  /straightKm = geom\.last[\s\S]{0,120}?haversineKm\(prevLegEnd\[0\], prevLegEnd\[1\], geom\.last\[0\], geom\.last\[1\]\)/.test(shared)
  && /const \{ km: distToUse, reason \} = resolveLegKm\(\{/.test(shared)
  && /straightKm,/.test(shared));
ok('the previous leg end advances with the trusted geometry, or with the stop\'s own position when the leg has none',
  /const stopPos = _sanePos\(geom\.last\) \|\| _sanePos\(geom\.first\);/.test(shared)
  && /if \(stopPos\) prevLegEnd = stopPos;/.test(shared));
ok('the chain tolerance is a small absolute distance',
  /LEG_CHAIN_TOLERANCE_KM = 0\.5;/.test(shared));
ok('the shared reader splits driving from cycling',
  /if \(_modeOf\(delivery\) === 'cycling'\) cyclingKm \+= distToUse;/.test(shared));

// ── both panels use it, neither sums raw travel_dist ────────────────────────
ok('the stats card uses the shared calculation with NO injected fallback',
  /import \{ computeTrustedLegKm, countsForDrivenKm \} from '@\/components\/utils\/legDistanceChain';/.test(stats)
  && /const _trusted = computeTrustedLegKm\(finishedDeliveries\);/.test(stats)
  // the word may appear in the explanation of why it is gone; a CALL may not
  && !/fallbackKmFor\s*:/.test(stats) && !/fallbackKmFor\s*:/.test(shared));
ok('the stats card no longer keeps its own copy of the chain walk',
  !/_LEG_CHAIN_TOLERANCE_KM/.test(stats) && !/const _polylineLegGeometry =/.test(stats));
ok('travel_dist is never healed from an untrusted polyline',
  /if \(!_row \|\| _row\.chainBroken \|\| !\(_row\.plKm > 0\)\) return;/.test(stats));

ok('the End of Day panel uses the same shared calculation',
  /import \{ computeTrustedLegKm, isFinishedForDistance, countsForDrivenKm \} from '@\/components\/utils\/legDistanceChain';/.test(eod)
  && /const _trustedKm = computeTrustedLegKm\(_finishedForKm\);/.test(eod));
ok('the End of Day panel counts the same stops as the stats card',
  /const _finishedForKm = allStops\.filter\(countsForDrivenKm\);/.test(eod)
  && /const finishedDeliveries = driverDeliveries\.filter\(countsForDrivenKm\);/.test(stats));
ok('the End of Day panel no longer sums travel_dist',
  !/reduce\(\(sum, d\) => sum \+ \(d\.travel_dist \|\| 0\), 0\)/.test(eod));
ok('the End of Day total still equals its breakdown',
  /const totalKm = drivingKm \+ cyclingKm;/.test(eod));

console.log(`\ncheck:leg-km-chain — ${failed === 0 ? 'all passed' : `${failed} failed`}`);
process.exit(failed === 0 ? 0 : 1);
