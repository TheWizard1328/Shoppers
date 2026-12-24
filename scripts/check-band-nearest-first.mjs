#!/usr/bin/env node
/**
 * check:band-nearest-first — Robert's Collingwood/Hamptons zigzag.
 *
 * OWNER REPORT (Dec 24 2026): "It's starting from the stop 18 that I selected then
 * going to 19 which was added after the fact away from all the other stops for
 * calling wood then it's taking me back to Hamptons for that pickup then it's
 * coming back towards Collingwood for a delivery then back to Hamptons for the
 * interstore then back over to the Collingwood area for the rest of the stops and
 * then back towards Hamptons to take the hyundai all the way around to the stops
 * by Meadows. When a more logical order should have been 18 24 23 25 19 20 then
 * Hamptons pick up at 21 then the interstore drop off at 22 ... Then off to the
 * two stops by Meadows and finally The Meadows pick up" and "all eight of these
 * stops near Collingwood or near my location all have a delivery start time of
 * 1:30 so why is it zigzagging back and forth across a five kilometer swath".
 *
 * Proves: the real 13-stop route comes out in exactly that order; the pinned stop
 * keeps slot 1; a run carrying a window END is never touched; a pickup whose own
 * pending deliveries sit in the run is never jumped; the pass runs after the
 * defer; and Sharuk's route still gets every delivery in front of the collections
 * (the block move), which is what the w676 rule needs.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const rules = await import(pathToFileURL(path.join(root, 'base44/functions/rxServerRouteOptimizer/routeRules.js')).href);
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

let pass = 0;
const failures = [];
const ok = (name, cond, extra) => { if (cond) { pass += 1; return; } failures.push(name + (extra ? ` (${extra})` : '')); };

// ── Robert's real Dec 24 route (ids, statuses, starts, puids and coordinates
//    taken from the Delivery rows plus the Patient/Store coordinates) ─────────
const PICKUPS = new Set(['zAH', '3Nk']); // store collections; the InterStore drop-off is not one
const R = [
  // order, status, puid, store, start, lat, lng
  [18, 'in_transit', '2hu', 'HS', '13:30', 53.5065592911, -113.6180573702, true],
  [19, 'in_transit', 'Vsa', 'CW', '13:30', 53.4987246, -113.6406043, false],
  [20, 'in_transit', 'Vsa', 'CW', '13:30', 53.488873, -113.6533958, false],
  [21, 'en_route', 'zAH', 'HS', '13:30', 53.4954693, -113.6659074, false], // Hamptons pickup
  [22, 'in_transit', 'sBa', 'HS', '13:30', 53.4954693, -113.6659074, false], // InterStore drop-off
  [30, 'pending', '2hu', 'HS', '12:16', 53.496468483481166, -113.66713048117467, false],
  [23, 'in_transit', 'Vsa', 'CW', '13:30', 53.4983952, -113.62066, false],
  [24, 'in_transit', 'Vsa', 'CW', '13:30', 53.4989839, -113.620274, false],
  [25, 'in_transit', 'Vsa', 'CW', '13:30', 53.4963726, -113.6124646, false],
  [26, 'in_transit', '2hu', 'HS', '14:00', 53.4609826, -113.439641, false], // Meadows area
  [27, 'in_transit', '2hu', 'HS', '14:00', 53.478228545727404, -113.38472460596572, false],
  [28, 'en_route', '3Nk', 'MD', '17:00', 53.45521634765615, -113.37851941784068, false], // Meadows pickup
  [29, 'pending', '3Nk', 'MD', '', 53.4483572, -113.3915697, false],
];
const mk = (row) => {
  const [order, status, puid, store, start, lat, lng, pinned] = row;
  return {
    id: 'id-' + order, order, status, puid, stopId: puid, store,
    patientId: PICKUPS.has(puid) ? null : 'p-' + order, isPickup: PICKUPS.has(puid),
    lat, lng, deliveryTimeStart: start || null, transportMode: 'driving', deliveryNotes: null,
    deliveryId: 'DID-' + order, isCyclingMarker: false,
    extraTime: PICKUPS.has(puid) ? 15 : 5, isNextDelivery: pinned === true,
  };
};
const label = (list) => list.map((s) => s.order).join(' ');
const run = (stops, extra = {}) => rules.runSharedOrderingPasses(stops.map(mk), {
  nowMinutes: 795, routeIsToday: true, pinnedId: 'id-18', ...extra,
});

// ── 1. the owner's expected order, exactly ─────────────────────────────────
const out = run(R);
ok('the route comes out in the order the owner asked for',
  label(out) === '18 24 23 25 19 20 21 22 30 26 27 28 29', label(out));
ok('the stop he selected keeps slot 1', out[0].order === 18);
ok('no stop is lost or duplicated', new Set(out.map((s) => s.id)).size === R.length && out.length === R.length);

// ── 2. the shape that matters: near deliveries, then Hamptons, then Meadows ─
const pos = (n) => out.findIndex((s) => s.order === n);
const nearDeliveries = [23, 24, 25, 19, 20];
ok('every near delivery comes before the Hamptons pickup',
  nearDeliveries.every((n) => pos(n) < pos(21)), label(out));
ok('the Hamptons pickup comes before the InterStore drop-off at the same address',
  pos(21) < pos(22), `${pos(21)} vs ${pos(22)}`);
ok('the Hamptons pickup comes before the 12.8 km Meadows stops',
  pos(21) < pos(26) && pos(22) < pos(26), label(out));
ok('the two Meadows stops come before The Meadows pickup',
  pos(26) < pos(28) && pos(27) < pos(28), label(out));
ok('the far stops keep their band order (14:00 before the 17:00 collection)',
  pos(26) < pos(28) && pos(27) < pos(28));

// ── 2b. THE LIVE ROUTE HE WAS LOOKING AT (Dec 24 2026, 13:30 Edmonton) ─────
// Exactly the 13 rows the server returned, including the pending Hamptons
// delivery (Mary Shinkaruk) that sits INSIDE the group. That pending delivery is
// what the old guard used to veto the whole sweep with, which is why three 0.9 km
// stops stayed behind the 3.4 km pickup.
const LIVE = [
  [18, 'in_transit', '2hu', '13:30', '', 53.5065592911, -113.6180573702, 'p18'],
  [19, 'in_transit', 'Vsa', '13:30', '', 53.4987246, -113.6406043, 'p19'],
  [20, 'in_transit', 'Vsa', '13:30', '', 53.488873, -113.6533958, 'p20'],
  [21, 'en_route', 'zAH', '13:30', '', 53.4954693, -113.6659074, null],
  [22, 'in_transit', 'sBa', '13:30', '', 53.4954693, -113.6659074, 'p22'],
  [23, 'in_transit', 'Vsa', '13:30', '', 53.4983952, -113.62066, 'p23'],
  [24, 'in_transit', 'Vsa', '13:30', '', 53.4989839, -113.620274, 'p24'],
  [25, 'in_transit', 'Vsa', '13:30', '', 53.4963726, -113.6124646, 'p25'],
  [26, 'in_transit', '2hu', '14:00', '', 53.4609826, -113.439641, 'p26'],
  [27, 'in_transit', '2hu', '14:00', '', 53.478228545727404, -113.38472460596572, 'p27'],
  [28, 'en_route', '3Nk', '17:00', '18:00', 53.45521634765615, -113.37851941784068, null],
  [29, 'pending', 'zAH', '12:16', '', 53.496468483481166, -113.66713048117467, 'p29'],
  [30, 'pending', '3Nk', '', '', 53.4483572, -113.3915697, 'p30'],
];
const liveMk = (row) => {
  const [order, status, puid, start, end, lat, lng, patientId] = row;
  return { id: 'L' + order, order, status, puid, stopId: puid, patientId, isPickup: patientId === null,
    lat, lng, deliveryTimeStart: start || null, deliveryTimeEnd: end || null, deliveryId: 'LD' + order,
    isCyclingMarker: false, extraTime: patientId === null ? 15 : 5, isNextDelivery: false };
};
const liveOut = rules.runSharedOrderingPasses(LIVE.map(liveMk), { nowMinutes: 810, routeIsToday: true });
const liveLabel = label(liveOut);
ok('the live 13 stops sweep the three near stops ahead of the Hamptons pickup',
  liveLabel.startsWith('18 24 23 25 19 20 21 22'), liveLabel);
ok('the pending Hamptons delivery no longer vetoes the sweep',
  liveLabel.indexOf('29') > liveLabel.indexOf('22'), liveLabel);
ok('the live run keeps stop 18 first', liveOut[0].order === 18, liveLabel);
ok('the Meadows pair still follows the near group',
  liveLabel.indexOf('26') > liveLabel.indexOf('22') && liveLabel.indexOf('27') > liveLabel.indexOf('26'), liveLabel);

// ── 3. the guards that make the sweep safe ────────────────────────────────
// the sweep is asked DIRECTLY, so the answer is about the sweep and nothing else
const sweepInput = R.map(mk);
sweepInput.forEach((s) => { if (s.order === 24) s.deliveryTimeEnd = '14:30'; });
const sweepOut = rules.bandNearestFirst(sweepInput, {});
// the ended stop keeps its OWN slot: the stops before it may be swept, it is not.
ok('a stop carrying a window END keeps its own slot in the run',
  sweepOut.findIndex((s) => s.order === 24) === sweepInput.findIndex((s) => s.order === 24)
  && sweepOut.length === sweepInput.length, label(sweepOut));
const noEndOut = rules.bandNearestFirst(R.map(mk), {});
ok('without a window END the sweep does reorder that same run',
  label(noEndOut) !== label(R.map(mk)), label(noEndOut));

// a pickup whose own pending deliveries are inside the run must not be jumped
const ownPending = R.map(mk);
ownPending.forEach((s) => { if (s.order === 30) s.puid = 'zAH'; }); // 30 now belongs to the Hamptons pickup
const ownOut = rules.runSharedOrderingPasses(ownPending, { nowMinutes: 795, routeIsToday: true, pinnedId: 'id-18' });
ok('a pickup with its own pending deliveries in the run is not moved past them',
  ownOut.findIndex((s) => s.order === 21) < ownOut.findIndex((s) => s.order === 30), label(ownOut));

// ── 4. Sharuk's route: every delivery still in front of the collections ────
const SH = { lat: 53.532611, lng: -113.2939723 };
const LA = { lat: 53.54222981434743, lng: -113.2674922173122 };
const BD = { lat: 53.52043640138162, lng: -113.45788878828782 };
const cli = (id, pickup, status, start, end, puid, at) => ({
  id, patient_id: pickup ? null : 'p', puid, status, delivery_time_start: start,
  delivery_time_end: end, lat: at.lat, lng: at.lng, is_pickup: pickup,
});
const SHARUK = {
  Si5: cli('Si5', false, 'in_transit', '10:39', '', 'pZZ', BD),
  bNW: cli('bNW', false, 'in_transit', '10:39', '', 'pZZ', BD),
  vDU: cli('vDU', false, 'in_transit', '10:39', '', 'pZZ', BD),
  fTy: cli('fTy', false, 'in_transit', '10:39', '', 'pZZ', BD),
  pBh: cli('pBh', false, 'en_route', '14:00', '15:00', 'pBh', LA),
  Lf6: cli('Lf6', false, 'en_route', '14:00', '15:00', 'Lf6', SH),
  nzm: cli('nzm', true, 'en_route', '16:30', '17:30', 'nzm', BD),
  ZYf: cli('ZYf', true, 'en_route', '17:00', '17:30', 'ZYf', LA),
  '3zk': cli('3zk', true, 'en_route', '17:30', '18:00', '3zk', SH),
};
const SHARUK_ADAPTERS = {
  nowMinutes: 646, routeIsToday: true,
  idOf: (s) => s.id, patientOf: (s) => s.patient_id, puidOf: (s) => s.puid,
  statusOf: (s) => s.status, isPickupOf: (s) => s.is_pickup === true, pickupKeyOf: (s) => s.id,
  startOf: (s) => s.delivery_time_start, endOf: (s) => s.delivery_time_end,
  coordsOf: (s) => ({ lat: s.lat, lng: s.lng }), dwellOf: (s) => (s.is_pickup ? 15 : 5),
};
const sharukOut = rules.runSharedOrderingPasses(
  ['Lf6', 'pBh', 'ZYf', '3zk', 'nzm', 'bNW', 'vDU', 'fTy', 'Si5'].map((i) => SHARUK[i]),
  SHARUK_ADAPTERS,
).map((s) => s.id);
const firstCollection = sharukOut.findIndex((id) => SHARUK[id].is_pickup === true);
ok('Sharuk keeps every delivery in front of the first collection', firstCollection === 6, sharukOut.join(' '));
ok('Sharuk keeps the collections in ascending start order',
  sharukOut.slice(6).join(' ') === 'nzm ZYf 3zk', sharukOut.slice(6).join(' '));

// ── 5. the pass is wired into the one pipeline, after the defer ────────────
const src = read('base44/functions/rxServerRouteOptimizer/routeRules.js');
ok('the pipeline names the new step', src.includes("step('band-nearest-first'"));
ok('it runs after the pickup defer',
  src.indexOf("step('band-nearest-first'") > src.indexOf("step('pickup-defer'"));
ok('the cycling block still has the last word',
  src.indexOf("step('cycling-block-reassert'") > src.indexOf("step('band-nearest-first'"));
ok('the defer minimises the route instead of always going last',
  src.includes('trialKm <= bestKm + 1e-9') && src.includes('A WHOLE BLOCK OF COLLECTIONS MOVES TOGETHER'));

// ── 6. the preview bundle's rules win over a stale backend ────────────────
// OWNER DIRECTIVE (Dec 24 2026): "that's the whole point of the preview path ...
// so that I can test it on my phone." The server path overrides the client engine
// and trails a push by minutes, so the client re-applies the same pipeline to the
// server's answer. Without this, a test on preview measures the deployed backend,
// not the bundle under test.
const serverSrc = read('src/components/utils/serverOptimizationMode.js');
ok('the client imports the shared pipeline', /runSharedOrderingPasses as sharedRunOrderingPasses/.test(serverSrc));
ok('the client re-applies it to the server answer',
  serverSrc.includes('shared rules changed the server order')
  && serverSrc.indexOf('shared rules changed the server order') < serverSrc.indexOf('serverSide: true'));
ok('a re-sequenced answer also re-sequences the writeBatch',
  serverSrc.includes('w.data.stop_order = _base + i'));

// behavioural: the rules fix the stale order and leave a correct one alone
const payload = R.map((row) => {
  const [order, status, puid, store, start, lat, lng, patientId] = [row[0], row[1], row[2], row[3], row[4], row[5], row[6], row[7]];
  const patient = PICKUPS.has(puid) ? null : 'p' + order;
  return { id: 'S' + order, stopId: puid, puid, lat, lng, status, isPickup: patient === null,
    isInterStore: puid === 'sBa', isCyclingMarker: false, transportMode: 'driving',
    extraTime: patient === null ? 15 : 5, windowStart: start || null, windowEnd: null,
    deliveryTimeStart: start || null, patientId: patient };
});
const rulesOrder = (list) => rules.runSharedOrderingPasses(list.map((x) => ({ ...x })), { nowMinutes: 795, routeIsToday: true }).map((x) => x.id);
const stale = payload.map((x) => x.id);
const fixed = ['18', '24', '23', '25', '19', '20', '21', '22', '26', '27', '28', '29', '30'].map((n) => 'S' + n);
const staleOut = rulesOrder(payload);
const fixedOut = rulesOrder(payload.map((x) => ({ ...x })).sort((a, b) => fixed.indexOf(a.id) - fixed.indexOf(b.id)));
ok('the rules repair a stale server order', staleOut.join(',') !== stale.join(','), staleOut.length);
ok('the rules leave an already-correct order alone (idempotent)',
  fixedOut.join(',') === fixedOut.slice().sort((a, b) => fixed.indexOf(a) - fixed.indexOf(b)).join(','), fixedOut.join(','));

console.log(`\ncheck:band-nearest-first — ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  failures.forEach((f) => console.log(`  FAIL ${f}`));
  process.exit(1);
}
console.log('  near deliveries first, then Hamptons, then the Meadows run');
