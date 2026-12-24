#!/usr/bin/env node
// DRIVER VISIBILITY (owner report Dec 23 2026): "still missing drivers on the
// Driver Overview page and stats for the some of the visible drivers and when I
// view the Route Management page some drivers are still not showing data and some
// drivers are missing from the Drivers filter."
// Cause: the card list was built from the stops the DEVICE holds (selected month +
// a rolling ~90-day window) while the year selector said 2026, so Kyle J, Shawn,
// Lisa, Sandy and Jas had zero local rows and no card; the Drivers filter dropped
// every inactive account; and picking a retired driver loaded nothing.
import fs from 'node:fs';
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const fail = []; const ok = [];
const check = (n, c, w) => (c ? ok.push(n) : fail.push(`${n} — ${w}`));
const page = read('src/pages/Deliveries.jsx');
const helper = read('src/components/deliveries/routeToolbarFilters.jsx');
const loader = read('src/components/deliveries/deliveriesDataLoader.jsx');
const fn = read('base44/functions/getDriverOverviewStats/entry.ts');

check('a scoped driver pool exists without a status gate',
  /const scopedDriverPool = useMemo\(\(\) => \{[\s\S]{0,700}?filterRowsByCompany\(pool, getEffectiveCompanyIds\(\)\)/.test(page),
  'retired accounts must reach the filter');
check('effectiveDrivers (assignment pickers) reuses the pool, still active-only',
  /const effectiveDrivers = useMemo\(\(\) => \{[\s\S]{0,300}?const driversOnly = scopedDriverPool;/.test(page)
  && /u\.status === 'active' \|\| u\.id === driverFilter/.test(page),
  'a retired driver must never be assignable');
check('the Routes filter pool is admin/dispatcher only',
  /const canBrowseAllDrivers = userHasRole\(currentUser, 'admin'\) \|\| userHasRole\(currentUser, 'dispatcher'\)/.test(page)
  && /includeInactive: canBrowseAllDrivers/.test(helper) === false && /includeInactive: canBrowseAllDrivers/.test(page),
  'a driver must still see only themselves');
check('the filter helper can include inactive accounts',
  /if \(includeInactive\) return true;/.test(helper), 'retired drivers stay unreachable');
check('cards also come from the backend year list',
  /backendDriverIds\.has\(String\(u\.id\)\)/.test(page), 'cards would still follow the device window');
check('a stale duplicate id named after a real account gets no card',
  /if \(nm && knownNames\.has\(nm\.toLowerCase\(\)\)\) return;/.test(page), 'junk Former driver card');
check('backend-only drivers are named from their stops',
  /driverName: delivery\.driver_name \|\| null/.test(fn), 'stand-in cards would have no name');
check('picking a driver backfills their year',
  /fetchDeliveriesInRange\(`\$\{year\}-01-01`, `\$\{year\}-12-31`, \{ driver_id: driverFilter \}\)/.test(page),
  'a retired driver would still show no data');
check('the loader accepts a driver filter',
  /export async function fetchDeliveriesInRange\(startDateStr, endDateStr, extraFilter = \{\}\)/.test(loader),
  'backfill would fetch the whole year for every driver');
console.log(`\ncheck:driver-visibility — ${ok.length} passed, ${fail.length} failed`);
if (fail.length) { fail.forEach((f) => console.error('  FAIL ' + f)); process.exit(1); }
