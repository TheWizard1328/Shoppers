#!/usr/bin/env node
/**
 * check:pickup-defer — a pickup may not jump the deliveries it can follow.
 *
 * OWNER REPORT (Dec 24 2026, Sharuk's route): "all of his deliveries get done
 * before he goes out to Sherwood Park ... it keeps wanting to put Sherwood Park
 * stores for the am delivery pickups before all of his deliveries even though
 * there's plenty of time to get the deliveries done and then get up to
 * [Sherwood] Park to the a.m. pickups" — then "the client side did the same
 * thing but the server side works fine and the AI version is really messed up".
 *
 * The real route proved it: the client answered Lf6 pBh ZYf 3zk nzm (Sherwood
 * Park deliveries and collections first, Bonnie Doon deliveries last) while the
 * server answered Si5 bNW vDU fTy pBh Lf6 nzm ZYf 3zk (every delivery, then the
 * collections in ascending order). Every pickup pass only ever pulled a pickup
 * FORWARD, so nothing could undo the client's answer.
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
const ai = read('base44/functions/rxServerRouteOptimizer/aiSequencer.js');

// ── the real Dec 24 stops (coords resolved the way the app resolves them) ────
const SHERWOOD = { lat: 53.532611, lng: -113.2939723 };
const LAKELAND = { lat: 53.54222981434743, lng: -113.2674922173122 };
const BONNIE_DOON = { lat: 53.52043640138162, lng: -113.45788878828782 };
const stop = (id, pickup, status, start, end, puid, at) => ({
  id, patient_id: pickup ? null : 'p', puid, status, windowStart: start, windowEnd: end, lat: at.lat, lng: at.lng,
});
const STOPS = {
  Si5: stop('Si5', false, 'in_transit', '10:39', '', 'pZZ', BONNIE_DOON),
  bNW: stop('bNW', false, 'in_transit', '10:39', '', 'pZZ', BONNIE_DOON),
  vDU: stop('vDU', false, 'in_transit', '10:39', '', 'pZZ', BONNIE_DOON),
  fTy: stop('fTy', false, 'in_transit', '10:39', '', 'pZZ', BONNIE_DOON),
  pBh: stop('pBh', false, 'en_route', '14:00', '15:00', 'pBh', LAKELAND),
  Lf6: stop('Lf6', false, 'en_route', '14:00', '15:00', 'Lf6', SHERWOOD),
  nzm: stop('nzm', true, 'en_route', '16:30', '17:30', 'nzm', BONNIE_DOON),
  ZYf: stop('ZYf', true, 'en_route', '17:00', '17:30', 'ZYf', LAKELAND),
  '3zk': stop('3zk', true, 'en_route', '17:30', '18:00', '3zk', SHERWOOD),
};
const A = {
  nowMinutes: 646,
  idOf: (s) => s.id,
  isPickupOf: (s) => s.patient_id === null || s.patient_id === undefined,
  puidOf: (s) => s.puid,
  statusOf: (s) => s.status,
  startOf: (s) => s.windowStart,
  endOf: (s) => s.windowEnd,
  coordsOf: (s) => (Number.isFinite(s.lat) ? { lat: s.lat, lng: s.lng } : null),
  dwellOf: (s) => (s.patient_id === null ? 15 : 5),
};
// The real chain: the pickup window order pass runs first (it guarantees the
// ascending start order), then the defer pushes collections behind deliveries.
const pickupOrder = (list) => rules.enforcePickupWindowOrder(list, {
  isPickupOf: (s) => s.patient_id === null || s.patient_id === undefined,
  statusOf: (s) => s.status,
  startOf: (s) => s.windowStart,
});
const run = (ids) => rules.deferEarlyPickups(pickupOrder(ids.map((id) => STOPS[id])), A).map((s) => s.id);
const deferOnly = (ids) => rules.deferEarlyPickups(ids.map((id) => STOPS[id]), A).map((s) => s.id);
const isDelivery = (id) => STOPS[id].patient_id !== null;

// ── the owner's case ────────────────────────────────────────────────────────
const clientWrong = ['Lf6', 'pBh', 'ZYf', '3zk', 'nzm', 'bNW', 'vDU', 'fTy', 'Si5'];
const fixed = run(clientWrong);
const firstPickup = fixed.findIndex((id) => !isDelivery(id));
ok('every delivery comes before the first collection',
  fixed.slice(0, firstPickup).every(isDelivery) && firstPickup === 6, fixed.join(' '));
ok('the three collections keep their ascending start order',
  fixed.slice(6).join(' ') === 'nzm ZYf 3zk', fixed.slice(6).join(' '));
ok('deliveries are never reordered among themselves',
  fixed.filter(isDelivery).join(' ') === 'Lf6 pBh bNW vDU fTy Si5', fixed.filter(isDelivery).join(' '));
ok('the pinned first stop never moves', fixed[0] === 'Lf6');

// already-correct order is left alone (the server answer must not be disturbed)
const serverRight = ['Si5', 'bNW', 'vDU', 'fTy', 'pBh', 'Lf6', 'nzm', 'ZYf', '3zk'];
ok('an order that already fits is untouched', run(serverRight).join(' ') === serverRight.join(' '));
ok('the pickup window pass alone keeps ascending order',
  pickupOrder(clientWrong.map((id) => STOPS[id])).map((s) => s.id).filter((id) => !isDelivery(id)).join(' ') === 'nzm ZYf 3zk');
ok('the defer alone never crosses a pickup (the window pass owns that order)',
  deferOnly(clientWrong).indexOf('nzm') === deferOnly(clientWrong).length - 1, deferOnly(clientWrong).join(' '));

// a lone pickup is never dragged back (owner rule Dec 15 2026)
const lone = run(['nzm', 'bNW', 'vDU', 'fTy', 'Si5']);
ok('a lone pickup keeps its geographic slot', lone[0] === 'nzm', lone.join(' '));

// a pickup never crosses its own PENDING deliveries (they are collected there)
const withPending = rules.deferEarlyPickups([
  STOPS.nzm,
  { ...STOPS.Si5, id: 'pend1', status: 'pending', puid: 'nzm' },
  STOPS.bNW,
  STOPS.ZYf,
], A).map((s) => s.id);
ok('a pickup never jumps its own pending delivery',
  withPending.indexOf('nzm') < withPending.indexOf('pend1'), withPending.join(' '));

// the flexed close still refuses a collection served hours late
const late = rules.deferEarlyPickups([
  STOPS.nzm, { ...STOPS.Si5, id: 'far1', windowStart: '23:00', windowEnd: '23:30' }, STOPS.ZYf,
], A).map((s) => s.id);
ok('a pickup is never deferred past its flexed close', late.indexOf('nzm') === 0, late.join(' '));

// ── wiring: same rule on all three paths ────────────────────────────────────
// ── wiring: the defer is the last REORDERING step of the one shared pipeline ──
// (the cycling-block re-assert follows it as a structural guarantee, Dec 24 2026)
const pipelineSrc = read('base44/functions/rxServerRouteOptimizer/routeRules.js');
ok('the defer is the last reordering step of the shared ordering pipeline',
  pipelineSrc.includes("step('pickup-defer'")
  && pipelineSrc.indexOf("step('pickup-defer'") > pipelineSrc.indexOf("step('band-2opt'")
  && pipelineSrc.indexOf("step('pickup-defer'") > pipelineSrc.indexOf("step('driving-tail-ladder'"));
ok('the client engine runs it through the shared pipeline',
  engine.includes('runSharedOrderingPasses as sharedRunOrderingPasses')
  && engine.includes('sharedRunOrderingPasses(activeStops'));
ok('the server runs it through the same pipeline, before the redraw',
  entry.includes('  runSharedOrderingPasses,')
  && entry.includes('runSharedOrderingPasses(orderedStops')
  && entry.indexOf('runSharedOrderingPasses(orderedStops') < entry.indexOf('4f. THE FULL REDRAW'));
ok('the AI order flows through the same chain (it is orderedStops too)',
  /orderedStops = routeStops\.slice\(\)\.sort\(/.test(entry)
  && entry.includes('runSharedOrderingPasses(orderedStops'));

console.log(`\ncheck:pickup-defer — ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  failures.forEach((f) => console.log(`  FAIL ${f}`));
  process.exit(1);
}
console.log('  deliveries first, collections behind them, on client, server and AI');
