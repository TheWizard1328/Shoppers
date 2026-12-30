#!/usr/bin/env node
// OWNER REPORT (Dec 30 2026 17:32): "I am seeing a new order being generated on
// the before and after panel but the dashboard is not updating to that order nor
// are the polylines being updated ... Velma Geddes keeps showing #43 but the
// before & after panel places it at #42. Nothing changes after every attempt."
// Two faults, one mechanism each:
//   1. routeRules floor-chronology lifted Jean Bugnet (an 18:00 start with NO
//      end) from #48 to #42, the only change the run made, because a start-only
//      time is a "do not arrive before" hint, never an appointment.
//   2. The before/after panel printed a POSITION in an ETA-sorted list instead of
//      the stop_order that was written, so it promised #48 for him while the
//      dashboard correctly kept #42, and it showed Velma at #42 forever.
import fs from 'node:fs';
import { enforceFloorChronology, enforceDrivingTailLadder, runSharedOrderingPasses }
  from '../base44/functions/rxServerRouteOptimizer/routeRules.js';

let pass = 0; const fails = [];
const ok = (n, c) => { c ? pass++ : fails.push(n); };
const S = (id, start, end) => ({ id, start, end });
const startOf = (s) => s?.start ?? null;
const endOf = (s) => s?.end ?? null;

// ── 1. a start-only pair is never reordered ─────────────────────────────────
{
  const list = [S('a', '19:00', null), S('b', '19:00', null), S('c', '18:00', null)];
  const out = enforceFloorChronology(list, { nowMinutes: 1051, routeIsToday: true, startOf, endOf });
  ok('floor-chronology leaves a start-only stop where the engine put it',
    out.map((s) => s.id).join(',') === 'a,b,c');
  const old = enforceFloorChronology(list, {
    nowMinutes: 1051, routeIsToday: true, startOf, endOf: () => '23:59',
  });
  ok('the old bare-floor behaviour is what moved it (regression witness)',
    old.map((s) => s.id).join(',') === 'a,c,b');
}
// ── 2. a real window (start AND end) still reorders ─────────────────────────
{
  const list = [S('a', '19:00', '19:30'), S('b', '19:10', '19:40'), S('c', '18:00', '18:30')];
  const out = enforceFloorChronology(list, { nowMinutes: 1051, routeIsToday: true, startOf, endOf });
  ok('a real appointment still cannot sit behind a later one', out.map((s) => s.id).join(',') === 'a,c,b');
}
// ── 3. the driving-tail ladder follows the same rule ────────────────────────
{
  const list = [S('a', '19:00', null), S('b', '19:00', null), S('c', '18:00', null), S('d', '19:00', null)];
  const out = enforceDrivingTailLadder(list, { nowMinutes: 1051, routeIsToday: true, startOf, endOf });
  ok('driving-tail ladder leaves start-only stops alone', out.map((s) => s.id).join(',') === 'a,b,c,d');
  const real = [S('a', '19:00', '19:30'), S('b', '19:10', '19:40'), S('c', '18:00', '18:30'), S('d', '19:20', '19:50')];
  const out2 = enforceDrivingTailLadder(real, { nowMinutes: 1051, routeIsToday: true, startOf, endOf });
  ok('driving-tail ladder still lifts a real earlier appointment', out2.map((s) => s.id).join(',') === 'a,c,b,d');
}
// ── 4. both passes receive the endOf adapter from the shared runner ─────────
const rules = fs.readFileSync('base44/functions/rxServerRouteOptimizer/routeRules.js', 'utf8');
ok('floor-chronology is handed endOf', /enforceFloorChronology\(list, \{ nowMinutes, routeIsToday, startOf, endOf \}\)/.test(rules));
ok('driving-tail-ladder is handed endOf', /nowMinutes, routeIsToday, pinnedId, startOf, endOf, isMarkerOf, notesOf/.test(rules));
ok('both floors require a finite end', (rules.match(/const e = parseTimeToMinutes\(endOf\(st\) \|\| ''\);\n\s*if \(!Number\.isFinite\(e\) \|\| e <= 0\) return null;/g) || []).length === 2);

// ── 5. ROBERT'S REAL ROUTE (Dec 30 2026, the run he reported) ───────────────
// 17 stops exactly as the engine sequenced them; Jean Bugnet (bcK) is the 18:00
// start with no end that used to jump to #42.
const route = [
  ['mFQ', '16:00', '18:00'], ['ZVQ', '18:00', null], ['Xa3', '18:00', null], ['Ec0', '18:00', null],
  ['r8e', '18:00', null], ['nLb', '18:00', null], ['Em2', '18:00', null], ['MBO', '18:00', null],
  ['cn3', '19:00', null], ['bPR', '19:00', null], ['9IJ', '19:00', null], ['B2n', '19:00', null],
  ['BWt', '19:00', null], ['tgo', '19:00', null], ['bcK', '18:00', null], ['I1O', '20:00', null],
  ['hcW', '20:00', null],
].map(([id, s, e]) => S(id, s, e));
const kept = enforceFloorChronology(route, { nowMinutes: 1051, routeIsToday: true, startOf, endOf });
ok('the real route keeps Velma (cn3) at #42 and Jean (bcK) at #48',
  kept.map((s) => s.id).join(',') === route.map((s) => s.id).join(','));
ok('Velma is 8th and Jean is 15th in the applied order',
  kept.findIndex((s) => s.id === 'cn3') === 8 && kept.findIndex((s) => s.id === 'bcK') === 14);

// ── 6. the panel prints the written number, and reads in the applied order ──
const dlg = fs.readFileSync('src/components/dashboard/RouteOptimizationCompareDialog.jsx', 'utf8');
ok('the "#" column prints the written stop_order', /: \(row\.newStopOrder \?\? \(_baseOrder \+ idx\)\)\}/.test(dlg));
ok('the moved highlight compares against the written number', /const simulatedOrder = isLoading \? null : \(row\.newStopOrder \?\? \(_baseOrder \+ idx\)\);/.test(dlg));
ok('the finished panel sorts by the applied order first', /const oa = _orderKey\(a\);\s*const ob = _orderKey\(b\);\s*if \(oa !== ob\) return oa - ob;\s*const ka = _timeKey\(a\);/.test(dlg));

console.log(`${pass}/${pass + fails.length} assertions pass`);
if (fails.length) { console.log('FAILED:'); fails.forEach((f) => console.log(' -', f)); }
process.exit(fails.length ? 1 : 0);
