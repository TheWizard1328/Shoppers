// Guard: the stats card's Total Distance must count only legs the driver
// actually drove.
// Owner report Dec 28 2026: card read 118.02 km against a 90.4 km odometer that
// already included the drive from home. The real breadcrumb trail for the day
// measured 92.69 km. The whole gap was stop_order 23, whose stored leg polyline
// was a re-planned route drawn from the store (28.52 km) instead of from where
// the driver actually was (3.73 km), a 15.60 km break in the chain.
import fs from 'fs';

const stats = fs.readFileSync('src/components/dashboard/useLocalPerformanceStats.jsx', 'utf8');

let failed = 0;
const ok = (name, cond) => {
  if (cond) console.log(`  ok  ${name}`);
  else { console.log(`  FAIL ${name}`); failed++; }
};

ok('the leg reader returns the leg geometry, not just a number',
  /const _polylineLegGeometry = \(delivery\) => \{[\s\S]{0,900}?const out = \{ km: Number\(km\.toFixed\(3\)\), first, last \};/.test(stats));
ok('the leg reader exposes first and last points', /first = \[pts\[0\]\[0\], pts\[0\]\[1\]\];/.test(stats));
ok('finished stops are counted in the order they were completed',
  /const _legOrder = \[\.\.\.finishedDeliveries\]\.sort\(/.test(stats));
ok('a leg polyline must chain from the previous leg end',
  /if \(_plKm > 0 && _prevLegEnd && _plGeom\.first\)/.test(stats));
ok('a broken chain falls back to the straight line between real endpoints',
  /_chainBroken = true;[\s\S]{0,300}?_plKm = Number\.isFinite\(_straightKm\) && _straightKm > 0/.test(stats));
ok('the previous leg end advances with the trusted geometry',
  /if \(_plGeom\.last\) _prevLegEnd = _plGeom\.last;/.test(stats));
ok('travel_dist is never healed from an untrusted polyline',
  /if \(!_chainBroken && _plKm > 0 && Math\.abs/.test(stats));
ok('the chain tolerance is a small absolute distance', /_LEG_CHAIN_TOLERANCE_KM = 0\.5;/.test(stats));

console.log(`\ncheck:leg-km-chain — ${failed === 0 ? 'all passed' : `${failed} failed`}`);
process.exit(failed === 0 ? 0 : 1);
