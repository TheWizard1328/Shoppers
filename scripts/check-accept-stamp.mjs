#!/usr/bin/env node
/**
 * check:accept-stamp — the accept stamp is distance-aware and still safe.
 *
 * OWNER DIRECTIVE (Dec 24 2026): "that delivery start time for the deliveries
 * when they're being accepted should get stamped with these times that I'm
 * suggesting ... not an in-memory time stamp but an actual delivery time stamp.
 * This is why the accept all path would first sort all the accepted stops based
 * on their distance from store then stamp them with these new time stamps for the
 * delivery start times then sort them based on those times so that this way all
 * of these stops get sorted not only into the time windows but within those
 * windows are sorted based on the distance from the store in order to give the
 * optimizer fairly decent starting order to begin its optimization."
 *
 * Proves: the ramp (5 inside 3 km, 2.5 per km beyond, capped at 60), monotone in
 * distance so "sort by distance then stamp" and "stamp then sort" agree; a real
 * patient window is never re-stamped; the cycling loop still owns its stops; a
 * missing clock or missing distance never stamps midnight; and both writers use
 * the one shared rule.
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

const off = rules.acceptStampOffsetMinutes;

// ── 1. the ramp ────────────────────────────────────────────────────────────
ok('inside the 3 km circle the stamp is the accept clock + 5', off(0) === 5 && off(1.4) === 5 && off(3) === 5);
ok('5 km is 10 minutes', off(5) === 10, String(off(5)));
ok('10 km is 23 minutes', off(10) === 23, String(off(10)));
ok('20 km is 48 minutes', off(20) === 48, String(off(20)));
ok('the offset is capped at 60', off(25) === 60 && off(40) === 60 && off(500) === 60);
ok('an unknown distance falls back to the base 5', off(null) === 5 && off(undefined) === 5 && off(NaN) === 5);
ok('the ramp is monotone (never earlier further away)', (() => {
  let prev = -1;
  for (let km = 0; km <= 40; km += 0.5) { const v = off(km); if (v < prev) return false; prev = v; }
  return true;
})());
ok('there is no cliff at the radius', Math.abs(off(3.1) - off(2.9)) <= 2, `${off(2.9)} vs ${off(3.1)}`);

// ── 2. the stamp itself ────────────────────────────────────────────────────
const ACCEPT = 12 * 60 + 14; // 12:14, Robert's Dec 24 accept clock
const stamp = (km, extra = {}) => rules.distanceAcceptStamp({ acceptMinutes: ACCEPT, distanceKm: km, ...extra });
ok('a near stop starts at the accept clock + 5', stamp(1) === ACCEPT + 5, String(stamp(1)));
ok('a far stop starts later', stamp(20) === ACCEPT + 48, String(stamp(20)));
ok('no clock means no stamp at all (never midnight)', rules.distanceAcceptStamp({ distanceKm: 8 }) === null
  && rules.distanceAcceptStamp({ acceptMinutes: '', distanceKm: 8 }) === null);
ok('no distance still stamps the accept clock + 5', stamp(null) === ACCEPT + 5, String(stamp(null)));

// "sort by distance, then stamp" === "stamp, then sort by stamp"
const batch = [{ km: 14.2 }, { km: 1.1 }, { km: 6.8 }, { km: 22.5 }, { km: 2.9 }];
const byDistance = [...batch].sort((a, b) => a.km - b.km).map((s) => ({ ...s, t: stamp(s.km) }));
const byStamp = [...batch].map((s) => ({ ...s, t: stamp(s.km) })).sort((a, b) => a.t - b.t || a.km - b.km);
ok('sorting by distance and sorting by the stamp give the same order',
  byDistance.map((s) => s.km).join() === byStamp.map((s) => s.km).join(),
  `${byDistance.map((s) => s.km)} vs ${byStamp.map((s) => s.km)}`);
// inside the 3 km circle stops legitimately share the base stamp; beyond it each
// one is distinct and later than every nearer stop.
ok('stamps never go backwards across the batch',
  byDistance.every((s, i) => i === 0 || s.t >= byDistance[i - 1].t), byDistance.map((s) => s.t).join());
ok('every stop beyond the circle gets its own later stamp',
  new Set(byDistance.filter((s) => s.km > 3).map((s) => s.t)).size === 3, byDistance.map((s) => s.t).join());
ok('a stop inside the circle shares the base stamp', byDistance[0].t === ACCEPT + 5, String(byDistance[0].t));

// ── 3. the cycling loop still owns its stops (w688) ────────────────────────
const LOOP = { loopStartMinutes: 12 * 60 + 10, loopEndMinutes: 13 * 60 + 30 };
ok('a driving stop accepted during a live loop is floored at loop end + 5',
  stamp(1, LOOP) === 13 * 60 + 35, String(stamp(1, LOOP)));
ok('a driving stop accepted after the loop keeps the later accept clock',
  rules.distanceAcceptStamp({ acceptMinutes: 15 * 60, distanceKm: 1, ...LOOP }) === 15 * 60 + 5);
ok('a cycling stop accepted during a live loop lands inside the loop',
  (() => { const t = stamp(1, { ...LOOP, isCyclingStop: true }); return t > 12 * 60 + 10 && t < 13 * 60 + 30; })(),
  String(stamp(1, { ...LOOP, isCyclingStop: true })));
ok('no loop leaves the plain distance stamp alone', stamp(12) === ACCEPT + rules.acceptStampOffsetMinutes(12));

// ── 4. both writers use the one rule ──────────────────────────────────────
const save = read('src/components/dashboard/handleSaveDelivery.jsx');
const helpers = read('src/components/dashboard/DashboardHelpers.jsx');
ok('the accept save path uses the shared distance stamp', /sharedDistanceAcceptStamp\(/.test(save));
ok('the accept save path gives the batch ONE clock', /_acceptBaseMin = sharedParseTimeToMinutes/.test(save));
ok('the accept save path respects the live cycling loop', /_acceptLoopBounds = sharedCyclingLoopBounds/.test(save));
ok('the accept save path marks the start as inferred', /stop\.time_window_inferred = true/.test(save));
ok('the other stamp writer uses the same rule', /sharedDistanceAcceptStamp\(/.test(helpers));
ok('a patient window is never re-stamped', (() => {
  // both writers bail out before stamping when the stop already carries a start
  return /if \(!delivery\.patient_id \|\| delivery\.delivery_time_start\) return;/.test(helpers)
    && /else if \(!stop\.delivery_time_start\) \{/.test(save);
})());
ok('the rule lives in the one shared rules file', /export function distanceAcceptStamp/.test(
  read('base44/functions/rxServerRouteOptimizer/routeRules.js')));

console.log(`\ncheck:accept-stamp — ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  failures.forEach((f) => console.log(`  FAIL ${f}`));
  process.exit(1);
}
console.log('  nearest-first inside the window, no cliff, and the loop still owns its stops');
