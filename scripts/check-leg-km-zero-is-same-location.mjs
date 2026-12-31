#!/usr/bin/env node
// OWNER RULE (Dec 30 2026): "the 0 km dist needs to make sure that the 0 dist is
// because the stop before it was at the same location and not an error in the
// polyline data." Plus: "yes all 3 one rule".
//
// The decision table lives in utils/legKmResolution.js with no imports, so this
// guard tests the REAL function in plain Node instead of matching its text.
import fs from 'node:fs';
import { resolveLegKm, isGeometryIssue, SAME_LOCATION_KM } from '../src/components/utils/legKmResolution.js';

let pass = 0; const fails = [];
const ok = (n, c) => { c ? pass++ : fails.push(n); };
const near = (a, b) => Math.abs(a - b) < 1e-9;
const read = (p) => fs.readFileSync(p, 'utf8');

// ── the real stop 45 case: a zero-length stub 30 m from the stop before it ──
{
  const r = resolveLegKm({ polylineKm: 0, travelDist: 0, estKm: 0, gapFromPrevKm: 0.03 });
  ok('a leg 30 m from the previous stop reads 0', near(r.km, 0));
  ok('...and says it is a co-located pair, not missing data', r.reason === 'same_location');
  ok('...and is NOT reported as a geometry problem', !isGeometryIssue(r.reason));
}
// ── the same missing geometry, but the stops are 13 km apart: DATA ERROR ────
{
  const r = resolveLegKm({ polylineKm: 0, travelDist: 0, estKm: 0, gapFromPrevKm: 13.07 });
  ok('a leg with no polyline 13 km from the previous stop is NOT 0', near(r.km, 13.07));
  ok('...it is measured straight and flagged as missing geometry',
    r.reason === 'missing_geometry' && isGeometryIssue(r.reason));
}
// ── nothing to measure at all is an unknown, never a co-located 0 ───────────
{
  const r = resolveLegKm({ polylineKm: 0 });
  ok('a leg with no polyline and no known positions reads 0', near(r.km, 0));
  ok('...but is flagged no_data so it is never trusted as a same-location 0',
    r.reason === 'no_data' && isGeometryIssue(r.reason));
}
// ── the rest of the table ──────────────────────────────────────────────────
{
  const good = resolveLegKm({ polylineKm: 4.2, gapFromPrevKm: 0.02 });
  ok('a usable polyline counts its road km even when the ends are close', near(good.km, 4.2) && good.reason === 'polyline');
  const broken = resolveLegKm({ polylineKm: 28.52, chainBroken: true, straightKm: 3.73 });
  ok('a chain-broken polyline is replaced by the straight line', near(broken.km, 3.73) && broken.reason === 'chain_broken_straight');
  const brokenHere = resolveLegKm({ polylineKm: 0.4, chainBroken: true, straightKm: 0.03 });
  ok('a chain-broken polyline between two co-located stops reads 0', near(brokenHere.km, 0) && brokenHere.reason === 'same_location');
  const stamped = resolveLegKm({ polylineKm: 0, travelDist: 6.1, gapFromPrevKm: 4 });
  ok('a stamped leg km beats a straight-line guess', near(stamped.km, 6.1) && stamped.reason === 'travel_dist');
  const est = resolveLegKm({ polylineKm: 0, estKm: 5.5, gapFromPrevKm: 4 });
  ok('the planned estimate is the next fallback', near(est.km, 5.5) && est.reason === 'estimate');
  ok('the same-location tolerance is a door, not a neighbourhood', SAME_LOCATION_KM === 0.1);
  ok('an exactly-tolerance gap still counts as the same location',
    near(resolveLegKm({ polylineKm: 0, gapFromPrevKm: SAME_LOCATION_KM }).km, 0));
  ok('just past the tolerance it becomes measured distance',
    near(resolveLegKm({ polylineKm: 0, gapFromPrevKm: 0.101 }).km, 0.101));
}

// ── ALL THREE SURFACES, ONE RULE ───────────────────────────────────────────
const chain = read('src/components/utils/legDistanceChain.js');
const stats = read('src/components/dashboard/useLocalPerformanceStats.jsx');
const eod = read('src/components/dashboard/EndOfDayStatsDialog.jsx');
const viewer = read('src/components/admin/PolylineViewer.jsx');

ok('the chain module uses the shared decision table',
  /import \{ resolveLegKm, isGeometryIssue, SAME_LOCATION_KM \} from '\.\/legKmResolution';/.test(chain)
  && /const \{ km: distToUse, reason \} = resolveLegKm\(\{/.test(chain));
ok('no caller may inject a last-resort estimate any more',
  !/fallbackKmFor\s*:/.test(chain) && !/fallbackKmFor\s*:/.test(stats) && !/fallbackKmFor\s*:/.test(eod) && !/fallbackKmFor\s*:/.test(viewer));
ok('the stats card calls it with no options', /computeTrustedLegKm\(finishedDeliveries\);/.test(stats));
ok('the End of Day panel calls it with no options', /computeTrustedLegKm\(_finishedForKm\);/.test(eod));
ok('the Route Viewer header calls it with no options', /computeTrustedLegKm\(rows\);/.test(viewer));
ok('all three use the ONE driven-km stop predicate',
  /filter\(countsForDrivenKm\)/.test(stats) && /filter\(countsForDrivenKm\)/.test(eod) && /filter\(countsForDrivenKm\)/.test(viewer));
ok('that predicate needs a delivery time and a terminal status',
  /const DRIVEN_KM_STATUSES = \['completed', 'failed', 'cancelled'\];/.test(chain)
  && /if \(!delivery\?\.actual_delivery_time\) return false;/.test(chain));
ok('a broken leg is listed, not silently zeroed',
  /geometryIssues\.push\(\{/.test(chain) && /if \(isGeometryIssue\(reason\)\) \{/.test(chain));
ok('the End of Day panel shows the measured-straight legs',
  /geometryIssueCount: \(_trustedKm\.geometryIssues \|\| \[\]\)\.length/.test(eod)
  && /leg\{stats\.geometryIssueCount === 1 \? '' : 's'\} measured straight/.test(eod));
ok('every per-stop row carries its reason',
  /perStop\.set\(delivery\.id, \{[\s\S]{0,220}?reason,/.test(chain));

console.log(`${pass}/${pass + fails.length} assertions pass`);
if (fails.length) { console.log('FAILED:'); fails.forEach((f) => console.log(' -', f)); }
process.exit(fails.length ? 1 : 0);
