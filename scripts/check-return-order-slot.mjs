// Guard: a return created from a PREVIOUS day's failed delivery must be numbered
// against the target date's real route, never from an empty list.
//
// OWNER REPORT (Dec 29 2026): "creating a return from a previous day's failed
// delivery ... got the number one instead of seven. Because there is a gap between
// six and eight where this delivery should have gone."
//
// Evidence on Robert 2026-12-29: return 6b33e86e landed stop_order 1,
// polyline_from_order 1, tracking_number '21' (= base 20 + position 1) while the
// route held completed 1-6 (Cycling Route Start at 6) and actives at 6,8,9,10,11,12.
// Cause: routeDateDeliveries came from the `deliveries` prop, which still held the
// FAILED day's list, so the optimizer saw the new return alone, computed
// startOrder = max completed = 0, and numbered it 1.
import { readFileSync } from 'node:fs';

let failures = 0;
const ok = (name, pass) => {
  console.log(`  ${pass ? 'ok ' : 'FAIL'}  ${name}`);
  if (!pass) failures += 1;
};
const read = (p) => readFileSync(p, 'utf8');

const hcr = read('src/components/dashboard/handleCreateReturn.jsx');

// 1) the target date is resolved from the server when the prop cannot answer it
ok('the target date is resolved from the server when the prop holds no finished stop',
  /routeDateDeliveries\.some\(\(d\) => d && \['completed', 'failed', 'cancelled'\]\.includes\(String\(d\.status \|\| ''\)\.toLowerCase\(\)\)\)/.test(hcr));
ok('the resolve reads the driver + date from the server',
  /base44\.entities\.Delivery\.filter\(\{ driver_id: driverId, delivery_date: routeDate \}/.test(hcr));
ok('the resolve is awaited (no fire-and-forget race into the optimizer)',
  /await base44\.entities\.Delivery\.filter\(\{ driver_id: driverId, delivery_date: routeDate \}/.test(hcr));
ok('resolved rows are merged by id, never replacing the prop rows',
  /const _seenRoute = new Set\(routeDateDeliveries\.map\(\(d\) => d\?\.id\)\)/.test(hcr));

// 2) the new return carries a provisional slot before the optimizer sees it
ok('a provisional slot is assigned to the new return',
  /localReturn\.stop_order = _slot;/.test(hcr));
ok('the slot starts after the last FINISHED stop, not at 1',
  /let _slot = _finishedFloor \+ 1;/.test(hcr));
ok('only completed/failed/cancelled stops set the floor',
  /\['completed', 'failed', 'cancelled'\]\.includes\(String\(d\.status \|\| ''\)\.toLowerCase\(\)\) && n > _finishedFloor/.test(hcr));
ok('the slot skips numbers already taken by the route',
  /while \(_usedOrders\.has\(_slot\) && _slot <= _maxOrder\) _slot \+= 1;/.test(hcr));
ok('the slot never runs past the end of the route',
  /if \(_slot > _maxOrder \+ 1\) _slot = _maxOrder \+ 1;/.test(hcr));
ok('the slot is set before the optimizer call',
  hcr.indexOf('localReturn.stop_order = _slot;') < hcr.indexOf('const coordResult = await performRouteOptimization('));

// 3) the engine's numbering base still comes from finished stops
const engine = read('src/components/utils/clientRouteEngine.js');
ok('the engine numbers from max completed stop_order',
  /const startOrder = startingStopOrder != null \? startingStopOrder : maxCompletedOrder;/.test(engine));
ok('a stop with no order still sorts last, never first, in the active list',
  /Number\(a\?\.stop_order\) \|\| 99999/.test(engine));

// 4) functional: Robert's real route (completed 1..6, actives 6,8..12) yields 7
const rows = [
  { stop_order: 1, status: 'completed' }, { stop_order: 2, status: 'completed' },
  { stop_order: 3, status: 'completed' }, { stop_order: 4, status: 'completed' },
  { stop_order: 5, status: 'completed' }, { stop_order: 6, status: 'completed' },
  { stop_order: 6, status: 'en_route' }, { stop_order: 8, status: 'en_route' },
  { stop_order: 9, status: 'in_transit' }, { stop_order: 10, status: 'in_transit' },
  { stop_order: 11, status: 'en_route' }, { stop_order: 12, status: 'en_route' },
];
const used = new Set();
let floor = 0, max = 0;
for (const d of rows) {
  const n = Number(d.stop_order);
  if (!Number.isFinite(n) || n <= 0) continue;
  used.add(n);
  if (n > max) max = n;
  if (['completed', 'failed', 'cancelled'].includes(d.status) && n > floor) floor = n;
}
let slot = floor + 1;
while (used.has(slot) && slot <= max) slot += 1;
if (slot > max + 1) slot = max + 1;
ok('Robert\'s gap resolves to slot 7 (not 1)', slot === 7);
ok('an empty route still starts at 1', (() => {
  const u = new Set(); let f = 0, m = 0; let s = f + 1;
  while (u.has(s) && s <= m) s += 1;
  if (s > m + 1) s = m + 1;
  return s === 1;
})());
ok('a gapless route appends after the last stop', (() => {
  const u = new Set([1, 2, 3]); let f = 1, m = 3; let s = f + 1;
  while (u.has(s) && s <= m) s += 1;
  if (s > m + 1) s = m + 1;
  return s === 4;
})());

console.log(`\ncheck:return-order-slot — ${failures === 0 ? 'all passed' : `${failures} FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
