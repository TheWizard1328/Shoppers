// Admin Metrics: the OVER SIZED metric (owner request Jan 1 2027).
// "add a new metric with the Deliveries, Extra KM & App Fees for Over Sized items.
//  Place the new button between Extra Km and App Fees."
import fs from 'node:fs';

let fail = 0;
const ok = (cond, label) => { console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${label}`); if (!cond) fail++; };

const grid = fs.readFileSync('src/components/admin/MonthlyStoreMetricsGrid.jsx', 'utf8');
const back = fs.readFileSync('base44/functions/getAdminMetricsAndPayrollData/entry.ts', 'utf8');

// ── the button sits between Extra KM and App Fees ────────────────────────────
const atDeliveries = grid.indexOf("onViewModeChange?.('deliveries')");
const atExtraKm = grid.indexOf("onViewModeChange?.('extra_km')");
const atOversized = grid.indexOf("onViewModeChange?.('oversized')");
const atFees = grid.indexOf("onViewModeChange?.('fees')");
ok(atExtraKm > 0 && atOversized > atExtraKm && atFees > atOversized, 'the Oversized button sits between Extra KM and App Fees');
ok(atDeliveries < atExtraKm, 'Deliveries still leads the row');
ok(/variant=\{metricsViewMode === 'oversized' \? 'default' : 'outline'\}/.test(grid), 'it highlights when picked');
ok(/const isOversizedMode = viewMode === 'oversized';/.test(grid), 'the grid knows the mode');

// ── three numbers per store and month ───────────────────────────────────────
ok(/const tripleOf = \(storeData\) => \(\{[\s\S]{0,220}oversizedDeliveries/.test(grid), 'the triple is read from the store row');
ok(/oversized_extra_km/.test(grid) && /oversized_fees/.test(grid), 'extra KM and app fees come from the same row');
ok(/const formatOversizedCell = \(triple\) =>/.test(grid), 'one renderer prints all three');
ok(/isOversizedMode\s*\?\s*formatOversizedCell\(oversizedTriple\)/.test(grid), 'the store cell uses it');
ok(/formatOversizedCell\(getOversizedMonthTotal\(month\)\)/.test(grid), 'the month total uses it');
ok(/formatOversizedCell\(storeOversizedTotal\)/.test(grid), 'the store yearly total uses it');
ok(/formatOversizedCell\(oversizedGrandTotal\)/.test(grid), 'the grand total uses it');
ok(/\{!isOversizedMode && <tr className="bg-slate-50 dark:bg-slate-800">/.test(grid), 'the AVG row is skipped (nothing single to average)');
ok(/const isTopStoreForMonth = !isOversizedMode && /.test(grid), 'highlights opt out of the triple view');
ok(/const hasSomething = isOversizedMode \? oversizedShown : /.test(grid), 'a cell only drills in when it shows something');

// ── the backend counts them ────────────────────────────────────────────────
ok(/const isOversizedDelivery = \(d\) => d\?\.oversized === true;/.test(back), 'oversized is the delivery flag');
ok(/const isOversizedCountable = \(d\) => isOversizedDelivery\(d\) && \(isCountableCompletedDelivery\(d\) \|\| isCountableFailedDelivery\(d\)\);/.test(back), 'same gate as the extra KM maths');
ok(/monthlyStoreEntry\.oversizedDeliveries = \(monthlyStoreEntry\.oversizedDeliveries \|\| 0\) \+ 1;/.test(back), 'monthly store deliveries counted');
ok(/monthlyStoreEntry\.oversized_extra_km = \(monthlyStoreEntry\.oversized_extra_km \|\| 0\) \+ calculateExtraKm\(delivery\);/.test(back), 'monthly store extra KM summed');
ok(/monthlyStoreEntry\.oversized_fees = \(monthlyStoreEntry\.oversized_fees \|\| 0\) \+ appFeeRate;/.test(back), 'monthly store fees summed');
ok(/dailyStoreEntry\.oversizedDeliveries/.test(back) && /annualStoreEntry\.oversizedDeliveries/.test(back), 'daily and annual rows carry them too');
ok(/'oversizedDeliveries', 'oversized_extra_km', 'oversized_fees'\]\.forEach\(\(field\) =>/.test(back), 'the chunk merge sums them, or stored months would drop them');

// ── stored months must rebuild, or the new fields never arrive ──────────────
ok(/const SUMMARY_VERSION = '10';/.test(back), 'the engine version gate is bumped so stored chunks rebuild');
ok(/const CACHE_VERSION = '11';/.test(back), 'and the cache version with it');

console.log(`\ncheck:admin-metrics-oversized — ${fail ? `${fail} failed` : 'all passed'}`);
process.exit(fail ? 1 : 0);
