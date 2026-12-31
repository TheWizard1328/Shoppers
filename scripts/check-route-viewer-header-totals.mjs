#!/usr/bin/env node
// OWNER REQUEST (Dec 30 2026): "at the top of the Route viewer, on the header lets
// also show the total Driving and Cycling stops instead of just total stops, along
// with a total KM for each and an overall total for the entire route."
//
// Same shape as check-leg-km-chain.mjs: the repo's distance guards read the
// sources, because legDistanceChain pulls in the polyline generator and the whole
// location stack, which plain Node cannot resolve.
import fs from 'fs';

const read = (p) => fs.readFileSync(p, 'utf8');
const viewer = read('src/components/admin/PolylineViewer.jsx');
const chain = read('src/components/utils/legDistanceChain.js');
const at = (needle, span = 1200) => {
  const i = viewer.indexOf(needle);
  return i < 0 ? '' : viewer.slice(i, i + span);
};
const totals = at('const routeTotals');

let pass = 0; const fails = [];
const ok = (n, c) => { c ? pass++ : fails.push(n); };

// ── the km comes from the ONE chain-validated calculation ───────────────────
ok('the header imports the shared distance calculation and the shared stop set',
  /import \{ computeTrustedLegKm, countsForDrivenKm \} from '@\/components\/utils\/legDistanceChain';/.test(viewer));
ok('the header counts the same stops as the stats card and the End of Day panel',
  /const driven = viewDeliveries\.filter\(countsForDrivenKm\);/.test(viewer)
  && /groups\.forEach\(\(rows\) => \{/.test(viewer)
  && /driven\.forEach\(\(d\) => \{/.test(viewer));
ok('the header passes the calculation no options, like the other two',
  /const km = computeTrustedLegKm\(rows\);/.test(viewer));
ok('the totals are computed by computeTrustedLegKm, not summed by hand',
  /const km = computeTrustedLegKm\(rows\)/.test(totals));
ok('that function still splits driving from cycling by transport_mode',
  /_modeOf\(delivery\) === 'cycling'\) cyclingKm \+= distToUse/.test(chain)
  && /else drivingKm \+= distToUse/.test(chain));
ok('it still returns the overall total', /totalKm \+= distToUse/.test(chain));
// The word "breadcrumb" appears in the comment above the next block, so look for
// an actual READ of breadcrumb data inside the totals instead.
ok('km never comes from breadcrumb rows',
  !/filteredBreadcrumbs|breadcrumbs\b/.test(at('const routeTotals', 700)));
ok('km is never a raw travel_dist sum', !/reduce\([^)]*travel_dist/.test(totals));
ok('the view is read per driver-day, so one driver\'s leg is never chained onto another\'s',
  /const key = `\$\{d\.driver_id \|\| 'x'\}\|\$\{String\(d\.delivery_date \|\| ''\)\.slice\(0, 10\)\}`/.test(totals));

// ── the counts ──────────────────────────────────────────────────────────────
ok('the cycling start/end markers are left out of the stop counts',
  /if \(d\.is_cycling_marker === true\) return;/.test(totals));
ok('driving and cycling stops are counted separately',
  /cyclingStops \+= 1;[\s\S]{0,90}drivingStops \+= 1;/.test(totals));
ok('a stop with no transport_mode counts as driving',
  /String\(d\.transport_mode \|\| 'driving'\)\.toLowerCase\(\) === 'cycling'/.test(totals));
ok('the view follows the driver filter',
  /driverFilter === 'all' \|\| d\.driver_id === driverFilter/.test(at('const viewDeliveries', 500)));
ok('the view follows the date range',
  /matchesDateRange\(d\.delivery_date\)/.test(at('const viewDeliveries', 500)));

// ── what the owner sees in the header ───────────────────────────────────────
ok('a driving chip shows its stop count and km',
  /\{routeTotals\.drivingStops\} driving · \{routeTotals\.drivingKm\.toFixed\(\d\)\} km/.test(viewer));
ok('a cycling chip shows its stop count and km',
  /\{routeTotals\.cyclingStops\} cycling · \{routeTotals\.cyclingKm\.toFixed\(\d\)\} km/.test(viewer));
// The owner set the chips to TWO decimals himself (Manual code change, Dec 30
// 2026 21:35), so the guard accepts either precision but still demands the total.
ok('the overall route total is shown',
  /Total \{routeTotals\.totalKm\.toFixed\(\d\)\} km/.test(viewer));
ok('the chips carry the mode icons',
  /<Car className="w-3\.5 h-3\.5/.test(viewer) && /<Bike className="w-3\.5 h-3\.5/.test(viewer));
ok('the existing stop-count badge is kept beside them',
  /\{viewMode === 'combined' \? `\$\{combinedStopGroups\.length\} stops`/.test(viewer));
ok('nothing renders when the view holds no stops',
  /routeTotals\.drivingStops \+ routeTotals\.cyclingStops > 0/.test(viewer));
ok('the chips wrap instead of overflowing the header on a phone',
  /flex items-center gap-1\.5 flex-wrap text-\[11px\]/.test(viewer));

console.log(`${pass}/${pass + fails.length} assertions pass`);
if (fails.length) { console.log('FAILED:'); fails.forEach((f) => console.log(' -', f)); }
process.exit(fails.length ? 1 : 0);
