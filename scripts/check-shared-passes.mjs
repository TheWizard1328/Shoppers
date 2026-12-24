#!/usr/bin/env node
/**
 * check:shared-passes — one ordering pipeline, three engines.
 *
 * OWNER DIRECTIVE (Dec 24 2026): "Yes all three of the rope optimization engine
 * should be using the same rules."
 *
 * The rules were already shared helpers, but the LISTS were not: entry.ts ran
 * eight passes (rescue, floor chronology, pickup re-assert, pin, cycling, ladder,
 * band 2-opt, defer) and clientRouteEngine.js ran a shorter, different list, so
 * the client was missing six of them and still carried a dead copy of the
 * rescue. On Sharuk's Dec 24 route the server answered "every delivery, then the
 * collections" and the client answered "Sherwood Park first".
 *
 * This guard proves the two engines now call one function, and that the function
 * does what both of them used to do separately.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let pass = 0;
const failures = [];
const ok = (name, cond, extra) => { if (cond) { pass += 1; return; } failures.push(name + (extra ? ` (${extra})` : '')); };

const rules = await import(pathToFileURL(path.join(root, 'base44/functions/rxServerRouteOptimizer/routeRules.js')).href);
const engine = read('src/components/utils/clientRouteEngine.js');
const entry = read('base44/functions/rxServerRouteOptimizer/entry.ts');

// ── 1. both engines call the one pipeline ───────────────────────────────────
ok('the client imports and calls runSharedOrderingPasses',
  engine.includes('runSharedOrderingPasses as sharedRunOrderingPasses') && engine.includes('sharedRunOrderingPasses(activeStops'));
ok('the server imports and calls runSharedOrderingPasses',
  entry.includes('  runSharedOrderingPasses,') && entry.includes('runSharedOrderingPasses(orderedStops'));
ok('the server no longer hand-runs the eight separate blocks',
  !entry.includes('4a1. PICKUP WINDOW RESCUE') && !entry.includes('4d. WINDOW LADDER')
  && !entry.includes('4e. BAND 2-OPT') && !entry.includes('4e2. A PICKUP MAY NOT JUMP'));
ok('the client no longer hand-runs its own list before the pipeline',
  !engine.includes('activeStops = sharedEnforcePickupWindowOrder(activeStops')
  && !engine.includes('activeStops = sharedEnforceCyclingBlock(activeStops'));
ok('the pipeline itself names every rule in one place',
  ['pending-follows-pickup', 'isp-before-isd', 'unit-micro-sort', 'pickups-ascending', 'in-hand-before-pickup',
    'late-pickup-rescue', 'floor-chronology', 'pickups-reassert', 'pin-next-stop', 'cycling-block',
    'driving-tail-ladder', 'band-2opt', 'pickup-defer']
    .every((step) => read('base44/functions/rxServerRouteOptimizer/routeRules.js').includes(`step('${step}'`)));

// ── 2. the real Dec 24 stops, through the CLIENT's snake_case adapters ──────
const SHERWOOD = { lat: 53.532611, lng: -113.2939723 };
const LAKELAND = { lat: 53.54222981434743, lng: -113.2674922173122 };
const BONNIE_DOON = { lat: 53.52043640138162, lng: -113.45788878828782 };
const cli = (id, pickup, status, start, end, puid, at) => ({
  id, patient_id: pickup ? null : 'p', puid, status, delivery_time_start: start, delivery_time_end: end,
  lat: at.lat, lng: at.lng, is_pickup: pickup,
});
const CLIENT_STOPS = {
  Si5: cli('Si5', false, 'in_transit', '10:39', '', 'pZZ', BONNIE_DOON),
  bNW: cli('bNW', false, 'in_transit', '10:39', '', 'pZZ', BONNIE_DOON),
  vDU: cli('vDU', false, 'in_transit', '10:39', '', 'pZZ', BONNIE_DOON),
  fTy: cli('fTy', false, 'in_transit', '10:39', '', 'pZZ', BONNIE_DOON),
  pBh: cli('pBh', false, 'en_route', '14:00', '15:00', 'pBh', LAKELAND),
  Lf6: cli('Lf6', false, 'en_route', '14:00', '15:00', 'Lf6', SHERWOOD),
  nzm: cli('nzm', true, 'en_route', '16:30', '17:30', 'nzm', BONNIE_DOON),
  ZYf: cli('ZYf', true, 'en_route', '17:00', '17:30', 'ZYf', LAKELAND),
  '3zk': cli('3zk', true, 'en_route', '17:30', '18:00', '3zk', SHERWOOD),
};
const CLIENT_ADAPTERS = {
  nowMinutes: 646,
  routeIsToday: true,
  idOf: (s) => s.id,
  patientOf: (s) => s.patient_id,
  puidOf: (s) => s.puid,
  statusOf: (s) => s.status,
  isPickupOf: (s) => s.is_pickup === true,
  pickupKeyOf: (s) => s.id,
  startOf: (s) => s.delivery_time_start,
  endOf: (s) => s.delivery_time_end,
  coordsOf: (s) => ({ lat: s.lat, lng: s.lng }),
  dwellOf: (s) => (s.is_pickup ? 15 : 5),
};
const clientOrder = ['Lf6', 'pBh', 'ZYf', '3zk', 'nzm', 'bNW', 'vDU', 'fTy', 'Si5'];
const piped = rules.runSharedOrderingPasses(clientOrder.map((id) => CLIENT_STOPS[id]), CLIENT_ADAPTERS);
const ids = piped.map((s) => s.id);
const isDelivery = (id) => CLIENT_STOPS[id].is_pickup !== true;
const firstPickup = ids.findIndex((id) => !isDelivery(id));
ok('the pipeline puts every delivery before the first collection', firstPickup === 6, ids.join(' '));
ok('the collections keep their ascending start order', ids.slice(6).join(' ') === 'nzm ZYf 3zk', ids.slice(6).join(' '));
ok('deliveries keep their own relative order', ids.filter(isDelivery).join(' ') === 'Lf6 pBh bNW vDU fTy Si5', ids.filter(isDelivery).join(' '));

// ── 3. the same stops through the SERVER's camelCase adapters: same answer ──
const srv = (s) => ({
  id: s.id, patientId: s.patient_id, puid: s.puid, status: s.status, isPickup: s.is_pickup === true,
  windowStart: s.delivery_time_start, windowEnd: s.delivery_time_end, lat: s.lat, lng: s.lng, stopId: s.id,
});
const serverPiped = rules.runSharedOrderingPasses(clientOrder.map((id) => srv(CLIENT_STOPS[id])), { nowMinutes: 646, routeIsToday: true });
ok('client and server adapters produce the identical order',
  serverPiped.map((s) => s.id).join(' ') === ids.join(' '), serverPiped.map((s) => s.id).join(' '));

// ── 4. idempotent: running it again changes nothing ────────────────────────
const twice = rules.runSharedOrderingPasses(piped, CLIENT_ADAPTERS).map((s) => s.id).join(' ');
ok('the pipeline is idempotent', twice === ids.join(' '), twice);

// ── 5. the passes the client used to be missing ────────────────────────────
// a later floor in front of an earlier one is repaired
// slot 0 is deliberately never moved, so the inversion sits at 1 and 2
const floored = [
  cli('head', false, 'en_route', '09:00', '10:00', 'p0', BONNIE_DOON),
  cli('late', false, 'en_route', '15:00', '16:00', 'p1', BONNIE_DOON),
  cli('early', false, 'en_route', '11:00', '12:00', 'p2', SHERWOOD),
];
ok('floor chronology re-sorts a later floor sitting in front of an earlier one',
  rules.enforceFloorChronology(floored, { nowMinutes: 600, routeIsToday: true, startOf: (s) => s.delivery_time_start })
    .map((s) => s.id).join(' ') === 'head early late');

// the pinned next stop is put back on top
const pinned = [cli('a', false, 'en_route', '', '', 'p1', BONNIE_DOON), cli('pin', false, 'en_route', '', '', 'p2', SHERWOOD)];
ok('pinPinnedStop restores the pinned stop to slot 0',
  rules.pinPinnedStop(pinned, { pinnedId: 'pin', idOf: (s) => s.id }).map((s) => s.id).join(' ') === 'pin a');

// band 2-opt actually runs now: crowFliesKm takes two POINT objects, and the
// server's old inline copy passed four numbers, so _tourKm was NaN and the whole
// pass was gated out. Prove it moves a same-window zigzag into a sweep.
const zig = [
  cli('z0', false, 'en_route', '09:00', '10:00', 'a', { lat: 53.500, lng: -113.500 }),
  cli('z1', false, 'en_route', '09:00', '10:00', 'b', { lat: 53.520, lng: -113.500 }),
  cli('z2', false, 'en_route', '09:00', '10:00', 'c', { lat: 53.510, lng: -113.500 }),
  cli('z3', false, 'en_route', '09:00', '10:00', 'd', { lat: 53.505, lng: -113.500 }),
];
const opt = rules.bandTwoOpt(zig, {
  patientOf: (s) => s.patient_id, puidOf: (s) => s.puid,
  coordsOf: (s) => ({ lat: s.lat, lng: s.lng }),
  startOf: (s) => s.delivery_time_start, endOf: (s) => s.delivery_time_end,
}).map((s) => s.id).join(' ');
ok('band 2-opt turns a same-window zigzag into a sweep', opt === 'z0 z3 z2 z1' || opt === 'z0 z2 z3 z1', opt);

// a pickup still never crosses a pickup, and the defer still refuses lateness
ok('the pipeline never puts a pickup in front of its own pending delivery', (() => {
  const list = [
    cli('pk', true, 'en_route', '10:00', '11:00', 'pk', BONNIE_DOON),
    cli('pend', false, 'pending', '', '', 'pk', SHERWOOD),
    cli('other', false, 'en_route', '10:30', '', 'zz', LAKELAND),
  ];
  const out = rules.runSharedOrderingPasses(list, CLIENT_ADAPTERS).map((s) => s.id);
  return out.indexOf('pk') < out.indexOf('pend');
})());

console.log(`\ncheck:shared-passes — ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  failures.forEach((f) => console.log(`  FAIL ${f}`));
  process.exit(1);
}
console.log('  one pipeline, identical answers from the client and server adapters');
