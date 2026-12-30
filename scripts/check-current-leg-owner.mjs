#!/usr/bin/env node
/**
 * GUARD: the deviation monitor must measure the leg of the stop that OWNS the
 * current leg, never a stop that merely sits behind it in flight order.
 *
 * Owner report (Dec 29 2026): "the Callingwood pickup marker ... seems to have 1
 * too many deviation points. Seems when the pickup was the next stop and the
 * cycling loop markers were created the system added a deviation point
 * corresponding to the pickups current previous stop and a second deviation
 * point for the new previous stop, ie the cycling start pin."
 */
import fs from 'node:fs';
import { pickCurrentLegStop } from '../src/components/utils/currentLegStop.js';

let n = 0, bad = 0;
const ok = (cond, label) => { n++; if (!cond) { bad++; console.log(`FAIL ${label}`); } };
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

// ── the real 2026-12-29 route around the loop ───────────────────────────────
const marker = { id: '6b33e17d290a5d52bede9da5', stop_order: 6, status: 'pending', is_cycling_marker: true, delivery_notes: 'Cycling Route Start', isNextDelivery: true };
const pickup = { id: '6b330264a71be751a6389155', stop_order: 7, status: 'in_transit', transport_mode: 'cycling', isNextDelivery: false };
const later  = { id: 'tr21', stop_order: 8, status: 'in_transit', transport_mode: 'cycling', isNextDelivery: false };

ok(pickCurrentLegStop([later, pickup, marker])?.id === marker.id,
  'a pending cycling start marker holding the flag owns the current leg');
ok(pickCurrentLegStop([later, pickup, marker])?.id !== pickup.id,
  'the pickup behind the new marker is NOT the monitor target any more');

// no flag anywhere: keep the old rule (lowest in-flight stop_order)
ok(pickCurrentLegStop([{ ...later, isNextDelivery: false }, { ...pickup, isNextDelivery: false }])?.id === pickup.id,
  'without a flag the lowest in-flight stop still wins');
// a finished stop can hold a stale flag; it must not win
ok(pickCurrentLegStop([{ ...marker, status: 'completed', isNextDelivery: true }, pickup])?.id === pickup.id,
  'a completed stop holding a stale flag is ignored');
// an en_route stop holding the flag beats a lower-order in_transit stop
ok(pickCurrentLegStop([{ ...pickup, stop_order: 3, isNextDelivery: false }, { ...later, stop_order: 9, status: 'en_route', isNextDelivery: true }])?.id === later.id,
  'the flagged stop wins even when another in-flight stop has a lower order');
ok(pickCurrentLegStop([]) === null && pickCurrentLegStop(null) === null, 'an empty route has no current leg');

// ── the two points that landed on the pickup today ──────────────────────────
// Both are endpoint artefacts for the leg that actually owned them: the marker's
// leg runs previous stop -> pin, so the origin (150 m) and destination (100 m)
// rules reject them.
const dist = (a, b, c, d) => {
  const R = 6371000, p1 = a * Math.PI / 180, p2 = c * Math.PI / 180;
  const dp = p2 - p1, dl = (d - b) * Math.PI / 180;
  const x = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
};
const stop5 = [53.5182813, -113.6778178];   // TR#04 Jenifer Ast, the previous stop
const pin = [53.5058511, -113.6277473];     // the cycling start marker
const via1 = [53.5182813, -113.6778178];
const via2 = [53.50581539, -113.62775964];
ok(dist(...via1, ...stop5) < 150, 'today via 1 sits on the previous stop, i.e. the marker leg origin');
ok(dist(...via2, ...pin) < 100, 'today via 2 sits on the pin, i.e. the marker leg destination');

// ── wiring ──────────────────────────────────────────────────────────────────
const mon = read('src/components/dashboard/useRouteDeviationMonitor.jsx');
ok(/import \{ pickCurrentLegStop \} from '@\/components\/utils\/currentLegStop'/.test(mon), 'the monitor imports the shared picker');
ok(!/IN_FLIGHT_STATUSES\.includes\(String\(d\.status/.test(mon), 'no picker left behind in the monitor');
ok((mon.match(/pickCurrentLegStop\(todayDeliveries\)/g) || []).length === 2, 'both deviation paths use it');
ok(/if \(nextStop\.is_cycling_marker && !_markerNotes\.includes\('start'\)\)/.test(mon), 'a non-start cycling marker is still skipped');
ok(/if \(nextStop\.arrival_time\) \{ _diag\('gate:at_stop_arrived'\)/.test(mon), 'the at-location gate still guards the target');

// ── the handoff must reach the backend, not just IndexedDB ──────────────────
const dlg = read('src/components/dashboard/useModeRouteDialog.jsx');
ok(/deviation_waypoints: _handoffWaypoints/.test(dlg), 'the start marker receives the previous next stop points');
ok(/otherNextStops\.map\(\(d\) => \(\{ id: d\.id, deviation_waypoints: \[\] \}\)\)/.test(dlg), 'the previous next stop is emptied');
ok(/base44\.entities\.Delivery\.update\(w\.id, \{ deviation_waypoints: w\.deviation_waypoints \}\)/.test(dlg), 'both sides of the swap are written to the backend');
ok(/deviation handoff write failed/.test(dlg), 'a failed handoff write is reported, not swallowed');
ok(!/deviation_waypoints/.test(read('src/components/utils/routeOptimizationCoordinator.jsx')), 'the coordinator still never writes vias (so the dialog must)');

console.log(`${n - bad}/${n} assertions pass`);
process.exit(bad ? 1 : 0);
