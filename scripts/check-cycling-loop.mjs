#!/usr/bin/env node
/**
 * check:cycling-loop — the bike loop stays whole, and pending stops sit on the
 * right side of it.
 *
 * OWNER REPORT (Dec 24 2026): "why is the route optimizer optimizing a
 * non-cycling stop inside the cycling loop. Also when I do a manual rope
 * optimization and the optimizing panel with the before and after pops up I am
 * seeing the pending stops as well showing up inside the cycling route they're
 * supposed to be optimized inside the loop only if those pending stops are hard
 * with cycling and the rest are supposed to optimized outside of the week.
 * Supposed to be using an in-memory delivery start time for the pending stops
 * that are cycling to use the start time within the loop and the non-cycling
 * markers for the pending stop that's supposed to have recycling end marker plus
 * 5 minutes."
 *
 * Runs the REAL shared pipeline on Robert's real Dec 24 stop shape and proves:
 *   • nothing that is not part of the loop ends up between the two markers,
 *     whichever passes ran before it;
 *   • a pending cycling stop sequences INSIDE the loop window;
 *   • every other pending stop sequences at/after the end marker + 5;
 *   • the loop-window rule leaves a route with no loop alone.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const rules = await import(pathToFileURL(path.join(root, 'base44/functions/rxServerRouteOptimizer/routeRules.js')).href);
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const engineSrc = read('src/components/utils/clientRouteEngine.js');
const entrySrc = read('base44/functions/rxServerRouteOptimizer/entry.ts');

let pass = 0;
const failures = [];
const ok = (name, cond, extra) => { if (cond) { pass += 1; return; } failures.push(name + (extra ? ` (${extra})` : '')); };

// ── Robert's real Dec 24 route (29 stops), server stop shape ────────────────
// 12 = Cycling Route Start (completed), 14 = cycling InterStore drop-off
// (in_transit), 15 = Cycling Route End (en_route), the rest driving. Pending
// stops carried a synthetic 09:09 start from their own pickup, which is what
// dragged them up beside the loop.
const S = (id, mode, status, notes, extra = {}) => ({
  id, transportMode: mode, status, deliveryNotes: notes,
  isCyclingMarker: /cycling route (start|end)/i.test(notes || ''),
  patientId: extra.patientId ?? (extra.pickup ? null : `p-${id}`),
  isPickup: extra.pickup === true, puid: extra.puid ?? 'PK1', stopId: extra.puid ?? 'PK1',
  windowStart: extra.start ?? null, windowEnd: null, isNextDelivery: extra.next === true,
  lat: extra.lat ?? 53.55, lng: extra.lng ?? -113.5, deliveryId: extra.deliveryId ?? `D-${id}`,
});

const route = () => ([
  // the START marker is COMPLETED on Robert's route: the loop is being ridden,
  // and the sequencing pool carries only unfinished stops (the engine does the
  // same), so the block here is [cycling stops] -> [end marker].
  S('a04', 'driving', 'completed', 'Cycling Route Start', { start: '12:10', pickup: true }),
  S('a05', 'driving', 'en_route', '', { start: '12:00', pickup: true }),
  S('a06', 'cycling', 'in_transit', 'InterStore Drop-off', { start: '10:46', deliveryId: 'ISD-1' }),
  S('a07', 'cycling', 'en_route', 'Cycling Route End', { start: '13:30', pickup: true }),
  S('a08', 'driving', 'in_transit', '', { start: '12:20', pickup: true }),
  S('a09', 'driving', 'in_transit', '', { start: '13:00' }),
  S('a10', 'driving', 'in_transit', '', { start: '10:41' }),
  // pending: one cycling, three driving, all carrying the stale 09:09 synthetic start
  S('a11', 'cycling', 'pending', '', { start: '09:09' }),
  S('a12', 'driving', 'pending', '', { start: '09:09' }),
  S('a13', 'driving', 'pending', '', { start: '09:09' }),
  S('a14', 'driving', 'pending', '', { start: '09:09' }),
]);

const isMarker = (s) => s.isCyclingMarker === true;
const isCyclingStop = (s) => !isMarker(s) && String(s.transportMode || '').toLowerCase() === 'cycling';
const inLoop = (list) => {
  const e = list.findIndex((x) => isMarker(x) && /end/i.test(x.deliveryNotes));
  if (e < 0) return [];
  // span from the first loop member (a live start marker, else the first cycling
  // stop) to the end marker; a COMPLETED start marker sits in the finished block
  // and is not part of the live span.
  const liveStart = list.findIndex((x) => isMarker(x) && /start/i.test(x.deliveryNotes) && x.status !== 'completed');
  const firstCyc = list.findIndex((x) => isCyclingStop(x));
  const s = liveStart >= 0 ? liveStart : firstCyc;
  if (s < 0 || s > e) return [];
  return list.slice(s + 1, e).filter((x) => !isCyclingStop(x) && !isMarker(x));
};

// ── 1. the pipeline never leaves a non-loop stop between the markers ────────
const ordered = rules.runSharedOrderingPasses(route(), {
  nowMinutes: 12 * 60 + 14, routeIsToday: true, pinnedId: null, band2opt: true,
});
ok('the loop block survives the whole pipeline', inLoop(ordered).length === 0,
  inLoop(ordered).map((s) => s.id).join(','));
const orderIds = ordered.map((s) => s.id);
const eIdx = orderIds.indexOf('a07');
const sIdx = orderIds.indexOf('a06'); // first stop of the loop in the pool
ok('the loop still ends at its end marker', eIdx >= 0 && sIdx >= 0 && eIdx > sIdx);
ok('the cycling drop-off rides inside the loop', orderIds.indexOf('a06') >= 0 && orderIds.indexOf('a06') < eIdx);
ok('the pending cycling stop rides inside the loop',
  orderIds.indexOf('a11') > sIdx && orderIds.indexOf('a11') < eIdx, orderIds.join(' '));
ok('every pending driving stop rides outside the loop',
  ['a12', 'a13', 'a14'].every((id) => orderIds.indexOf(id) > eIdx), orderIds.join(' '));

// ── 2. a pass that drops a driving stop inside is undone by the re-assert ───
const tampered = route();
const moved = tampered.splice(tampered.findIndex((s) => s.id === 'a12'), 1)[0];
tampered.splice(tampered.findIndex((s) => s.id === 'a06') + 1, 0, moved); // driving stop inside the loop
ok('the tampered input really has a driving stop inside the loop', inLoop(tampered).some((s) => s.id === 'a12'));
const repaired = rules.enforceCyclingBlock(tampered, {
  idOf: (s) => s.id, notesOf: (s) => s.deliveryNotes, isMarkerOf: isMarker,
  transportModeOf: (s) => s.transportMode, statusOf: (s) => s.status,
});
ok('enforceCyclingBlock evicts it', inLoop(repaired).length === 0, inLoop(repaired).map((s) => s.id).join(','));
ok('the pipeline re-asserts the block after the tail passes',
  /cycling-block-reassert/.test(read('base44/functions/rxServerRouteOptimizer/routeRules.js')));
const rr = read('base44/functions/rxServerRouteOptimizer/routeRules.js');
ok('the re-assert is the LAST pass',
  rr.lastIndexOf("step('cycling-block-reassert'") > rr.lastIndexOf("step('pickup-defer'")
  && rr.lastIndexOf("step('cycling-block-reassert'") > rr.lastIndexOf("step('band-2opt'"));

// ── 3. pending start times: inside the loop, or after it ───────────────────
const bounds = rules.cyclingLoopBounds(route(), {
  notesOf: (s) => s.deliveryNotes, isMarkerOf: isMarker,
  statusOf: (s) => s.status, startOf: (s) => s.windowStart,
});
ok('the loop clock comes from the markers', bounds?.startMinutes === 12 * 60 + 10 && bounds?.endMinutes === 13 * 60 + 30,
  JSON.stringify(bounds));
const cyc = rules.resolvePendingLoopStart({
  isCyclingStop: true, stopStartMinutes: 9 * 60 + 9,
  loopStartMinutes: bounds.startMinutes, loopEndMinutes: bounds.endMinutes,
});
ok('a pending cycling stop is pulled INTO the loop', cyc === 12 * 60 + 10, String(cyc));
const drive = rules.resolvePendingLoopStart({
  isCyclingStop: false, stopStartMinutes: 9 * 60 + 9,
  loopStartMinutes: bounds.startMinutes, loopEndMinutes: bounds.endMinutes,
});
ok('a pending driving stop is floored at the end marker + 5', drive === 13 * 60 + 35, String(drive));
const later = rules.resolvePendingLoopStart({
  isCyclingStop: false, stopStartMinutes: 17 * 60,
  loopStartMinutes: bounds.startMinutes, loopEndMinutes: bounds.endMinutes,
});
ok('a later real window is never pulled earlier', later === 17 * 60, String(later));
const noLoop = rules.resolvePendingLoopStart({ isCyclingStop: false, stopStartMinutes: 9 * 60 + 9 });
ok('a route with no loop is untouched', noLoop === null);
const noLoopBounds = rules.cyclingLoopBounds(route().filter((s) => !isMarker(s)), { isMarkerOf: isMarker, startOf: (s) => s.windowStart });
ok('no end marker means no loop bounds', noLoopBounds === null);

// ── 4. both engines use the rule ───────────────────────────────────────────
ok('the client applies the loop rule to pending stops',
  /resolvePendingLoopStart/.test(engineSrc) && /cyclingLoopBounds/.test(engineSrc));
ok('the server applies the loop rule to pending stops',
  /resolvePendingLoopStart/.test(entrySrc) && /cyclingLoopBounds/.test(entrySrc));

console.log(`\ncheck:cycling-loop — ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  failures.forEach((f) => console.log(`  FAIL ${f}`));
  process.exit(1);
}
console.log('  the loop stays whole and pending stops sit on the right side of it');
