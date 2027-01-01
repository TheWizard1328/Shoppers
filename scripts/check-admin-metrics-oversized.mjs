// Admin Metrics: the OVER SIZED metric (owner request Jan 1 2027).
// "add a new metric with the Deliveries, Extra KM & App Fees for Over Sized items.
//  Place the new button between Extra Km and App Fees."
// Owner correction the same day: "no the Oversized view is only supposed to show the
// total count of over sized deliveries only. No Extra Km or App Fees."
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
ok(/title="Count of over sized deliveries"/.test(grid), 'the tooltip says it is a count');

// ── one number per store and month: the count, nothing else ─────────────────
ok(/const oversizedCountFor = \(storeData\) => storeData\?\.oversizedDeliveries \|\| 0;/.test(grid), 'the cell reads the oversized count');
ok(/metricsViewMode === 'oversized'\) \{\s*\n\s*value = oversizedCountFor\(storeData\);/.test(grid), 'per-cell value is the count');
ok(/metricsViewMode === 'oversized'\) \{\s*\n\s*value = oversizedCountFor\(store\);/.test(grid), 'the month total is the count');
ok(/metricsViewMode === 'oversized'\) \{\s*\n\s*value = oversizedCountFor\(storeData\);[\s\S]{0,400}?totals\[storeData\.abbreviation\] \+= value;/.test(grid), 'the yearly total sums the count');
ok(!/oversized_extra_km|oversized_fees/.test(grid), 'no extra KM or app fees anywhere in the grid');
ok(!/formatOversizedCell|EMPTY_OVERSIZED|tripleOf/.test(grid), 'the three-number renderer is gone');
ok(!/isOversizedMode && !isDimmed/.test(grid), 'the count view keeps the normal highlights');
ok(!/\{!isOversizedMode && <tr/.test(grid), 'the AVG row is back for the count view');
ok(/isOversizedMode && hasOversizedForStoreMonth\(store\.abbreviation, month\)/.test(grid), 'a store month with oversized stops reads bold');

// ── the backend counts them ────────────────────────────────────────────────
ok(/const isOversizedDelivery = \(d\) => d\?\.oversized === true;/.test(back), 'oversized is the delivery flag');
ok(/const isOversizedCountable = \(d\) => isOversizedDelivery\(d\) && \(isCountableCompletedDelivery\(d\) \|\| isCountableFailedDelivery\(d\)\);/.test(back), 'same finished-delivery gate as the extra KM maths');
ok(/monthlyStoreEntry\.oversizedDeliveries = \(monthlyStoreEntry\.oversizedDeliveries \|\| 0\) \+ 1;/.test(back), 'monthly store count');
ok(/dailyStoreEntry\.oversizedDeliveries = \(dailyStoreEntry\.oversizedDeliveries \|\| 0\) \+ 1;/.test(back), 'daily store count');
ok(/annualStoreEntry\.oversizedDeliveries = \(annualStoreEntry\.oversizedDeliveries \|\| 0\) \+ 1;/.test(back), 'annual store count');
ok(!/oversized_extra_km|oversized_fees/.test(back), 'the backend writes no extra KM or fee counters');
ok(/'oversizedDeliveries'\]\.forEach\(\(field\) =>/.test(back), 'the chunk merge sums the count, or stored months would drop it');

// ── stored months must rebuild, or the counter never arrives ────────────────
ok(/const SUMMARY_VERSION = '10';/.test(back), 'the engine version gate is bumped so stored chunks rebuild');
ok(/const CACHE_VERSION = '11';/.test(back), 'and the cache version with it');

console.log(`\ncheck:admin-metrics-oversized — ${fail ? `${fail} failed` : 'all passed'}`);
process.exit(fail ? 1 : 0);
