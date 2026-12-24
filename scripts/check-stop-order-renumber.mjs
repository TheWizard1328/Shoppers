#!/usr/bin/env node
/**
 * check:stop-order-renumber — after Accept All, the whole route is renumbered
 * contiguously BEFORE the polylines are drawn, with pending stops last.
 *
 * OWNER REPORT (Dec 24 2026, Hamptons 12-delivery accept): "my stop order numbers
 * went from one skipped two then three four and onward. Then it skips 12, and 13.
 * Then jumped from 14 to 20." then "It's supposed to renumber all the stops as
 * soon as the optimization is completed and before the polylines are generated so
 * that everything is in their order with the right stop order numbers."
 *
 * Live proof of the cause: the accepted Hamptons stops held 1, 3-11, 14, 21, 23
 * while the PENDING Vsa and 3Nk stops held 2, 12, 13, 15-19 and 22. The
 * optimizer's anchor stamped the engine's window-driven order over the route,
 * putting stops he had not collected inside his live block.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let pass = 0;
const failures = [];
const ok = (name, cond, extra) => { if (cond) { pass += 1; return; } failures.push(name + (extra ? ` (${extra})` : '')); };

const coord = read('src/components/utils/routeOptimizationCoordinator.jsx');
const planner = await import(pathToFileURL(path.join(root, 'src/components/utils/contiguousStopOrder.js')).href);

// ── the planner itself ──────────────────────────────────────────────────────
// The real Dec 24 route: 15 active stops (2 pickups + 12 accepted deliveries + the
// Hamptons pickup) and 8 pending stops at Vsa and 3Nk.
const active = ['2hu-pickup', 'd03', 'd04', 'd05', 'd06', 'd07', 'd08', 'd09', 'd10', 'd11', 'd14', 'Vsa-pickup', 'd21', '3Nk-pickup', 'd23'];
const pending = ['p02', 'p12', 'p13', 'p15', 'p16', 'p17', 'p18', 'p19'];
const plan = planner.planContiguousStopOrder({ lastFinished: 0, orderedIds: [...active, ...pending] });
const byId = new Map(plan.map((r) => [r.id, r.target]));
ok('every stop gets a number', plan.length === 23);
ok('active stops are 1..15 with no holes', active.every((id, i) => byId.get(id) === i + 1), JSON.stringify(active.map((id) => byId.get(id))));
ok('pending stops take the tail 16..23', pending.every((id, i) => byId.get(id) === 16 + i), JSON.stringify(pending.map((id) => byId.get(id))));
ok('the whole route is contiguous', planner.isContiguousStopOrder(plan.map((r) => r.target)));
ok('finished stops are never renumbered below their block',
  planner.planContiguousStopOrder({ lastFinished: 6, orderedIds: ['a', 'b'] }).every((r) => r.target >= 7));
ok('a duplicate id is numbered once',
  planner.planContiguousStopOrder({ lastFinished: 0, orderedIds: ['a', 'b', 'a'] }).length === 2);
ok('an empty route plans nothing', planner.planContiguousStopOrder({ lastFinished: 3, orderedIds: [] }).length === 0);

// ── the coordinator wiring ──────────────────────────────────────────────────
ok('the coordinator imports the planner', /import \{ planContiguousStopOrder \} from '@\/components\/utils\/contiguousStopOrder';/.test(coord));
ok('it plans head actives, then sequenced actives, then pending',
  /orderedIds: \[\s*\.\.\._offBatchHead\.map\(\(d\) => d\.id\),\s*\.\.\._sequencedActive\.map\(\(w\) => w\.id\),\s*\.\.\._pendingTail\.map/.test(coord));
ok('pending stops are split out of the batch and off-batch lists',
  /const _offBatchHead = _offBatchActive\.filter\(\(d\) => !_isPendingRecord\(d\)\);/.test(coord) &&
  /const _offBatchPending = _offBatchActive\.filter\(_isPendingRecord\);/.test(coord));
ok('a sequenced pending stop is recognised from the RECORD, not the patch',
  /_recordStatusById/.test(coord) && /const _statusOfBatch = \(w\) => _recordStatusById\.get\(String\(w\.id\)\) \|\| _batchStatusById\.get\(String\(w\.id\)\) \|\| '';/.test(coord));
ok('the pending tail keeps its own order',
  /const _pendingTail = \[\.\.\._sequencedPending, \.\.\._offBatchPending\]\.sort\(/.test(coord));
ok('the renumber runs before the polyline pass',
  coord.indexOf('planContiguousStopOrder({') < coord.indexOf('FULL ACTIVE-SET REPOLYLINE'));
ok('it logs the whole-route renumber for the digest',
  /renumbered the whole route \$\{Math\.floor\(_lastFinished\) \+ 1\}\.\.\$\{_next - 1\} before the polylines/.test(coord));
ok('the head-slot reservation for off-batch actives survives (Dec 15 fix)',
  /reserved \$\{_offBatchHead\.length\} head slot\(s\) for active stop\(s\) outside the batch/.test(coord));

console.log(`\ncheck:stop-order-renumber — ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  failures.forEach((f) => console.log(`  FAIL ${f}`));
  process.exit(1);
}
console.log('  Accept All: contiguous 1..N, pending last, before the polylines');
