/**
 * Guard: a date or driver switch must never wipe the stops that just painted.
 *
 * OWNER REPORT (Dec 29 2026): "I just switched the dates for Robert from Monday
 * then to Tuesday then to Wednesday as soon as it hit Wednesday all the stops
 * appeared then disappeared. Then I switched it back to Monday and Tuesday and
 * Wednesday and back to Tuesday and they were all fine except for one time it did
 * clear them a second time."
 *
 * The shape of the bug: the visible list is rebuilt by several FULL replacements
 * (updateDeliveriesLocally(rows, true)). Two things made those replacements lossy
 * for a date the owner had just switched TO:
 *   1. the base was the `deliveries` COPY captured when the effect was registered,
 *      so the new date's stops (which landed after that copy) were not in the base
 *      and were dropped by the rebuild;
 *   2. a local read that answered NOTHING passed the "not smaller than memory"
 *      size test (0 >= 0) and was applied as authoritative, emptying the date.
 * A later WS upsert or a manual refresh then put the stops back, which is exactly
 * what the owner described.
 */
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const checks = [];
const assert = (ok, label) => checks.push({ ok: !!ok, label });

// ── 1. mergeDeliveriesForDate: an empty read keeps the in-memory slice ───────
const merge = read('src/components/dashboard/dashboardInitialLoadHelpers.jsx');
assert(/export function mergeDeliveriesForDate/.test(merge), 'mergeDeliveriesForDate exists');
assert(
  /if \(fresh\.length === 0\) return memSlice;/.test(merge),
  'an empty local read returns the in-memory slice instead of an empty route',
);
const emptyIdx = merge.indexOf('if (fresh.length === 0) return memSlice;');
const sizeIdx = merge.indexOf('if (fresh.length >= memSlice.length) return fresh;');
assert(emptyIdx > 0 && sizeIdx > emptyIdx, 'the empty-read guard runs BEFORE the size test');
assert(
  /if \(fresh\.length >= memSlice\.length\) return fresh;/.test(merge),
  'a read at least as large as memory is still authoritative (deletes still propagate)',
);
assert(
  /for \(const d of fresh\) \{[\s\S]{0,200}byId\.set\(String\(d\.id\)/.test(merge),
  'a smaller read is still merged into memory rather than replacing it',
);

// ── 2. the pull-to-sync replacement is base-current + complete-set only ──────
const pull = read('src/components/dashboard/usePullToSyncDataReadyEffect.js');
assert(
  /window\.__appDeliveries/.test(pull),
  'the pull-to-sync replacement bases itself on the LIVE state, not the captured copy',
);
assert(
  /const _completeSet = eventFullDateSet === true;/.test(pull),
  'deleting rows of the payload date requires the complete-server-set marker',
);
assert(
  /if \(_completeSet\) \{[\s\S]{0,400}_byId\.delete\(id\)/.test(pull),
  'rows are only removed when the payload is the complete set for that date',
);
assert(
  /for \(const d of freshDeliveries\) \{[\s\S]{0,200}_byId\.set\(d\.id/.test(pull),
  'the payload is upserted into the live set',
);
assert(
  !/updateDeliveriesLocally\(\[\.\.\.deliveries\.filter/.test(pull),
  'no replacement is built from the captured deliveries copy any more',
);

// ── 3. Dashboard's date-scoped merges use the live base ─────────────────────
const dash = read('src/pages/Dashboard.jsx');
assert(/const _liveDeliveriesForMerge = \(captured\) =>/.test(dash), 'Dashboard has the live-base helper');
assert(
  /window\.__appDeliveries/.test(dash.slice(dash.indexOf('const _liveDeliveriesForMerge'), dash.indexOf('const _liveDeliveriesForMerge') + 700)),
  'the helper reads the live state',
);
const mergeCallSites = (dash.match(/mergeDeliveriesForDate\(\{ deliveries:/g) || []).length;
const liveCallSites = (dash.match(/mergeDeliveriesForDate\(\{ deliveries: _liveDeliveriesForMerge\(deliveries\)/g) || []).length;
assert(liveCallSites >= 2, `both date-scoped merges use the live base (${liveCallSites} found)`);
assert(
  (dash.match(/mergeDeliveriesForDate\(\{ deliveries, selectedDateStr/g) || []).length === 0,
  'no date-scoped merge still passes the captured copy',
);

// ── 4. the wipe symptoms stay guarded elsewhere ─────────────────────────────
assert(
  /_degraded > 0/.test(pull),
  'undecryptable wrappers still block a full replacement',
);
assert(
  /freshDeliveries\.length === 0/.test(pull),
  'an empty payload still blocks a full replacement',
);

const failed = checks.filter((c) => !c.ok);
for (const c of checks) if (!c.ok) console.log(`  \u2717 ${c.label}`);
console.log(`check:route-never-wiped — ${failed.length ? `${failed.length} FAILED` : `${checks.length} assertions passed`}`);
if (failed.length) process.exit(1);
