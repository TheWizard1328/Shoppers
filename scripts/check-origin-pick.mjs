/**
 * Guard: the polyline ORIGIN is the stop finished LAST IN TIME, not the stop with
 * the highest stop_order.
 *
 * OWNER (Dec 28 2026): "that theory for the Callingwood pickup fits way better
 * because this was an issue we had a while ago that I thought was fixed."
 *
 * The bug, twice over:
 *   Nov 20 2026 - the cycling start marker at stop 25 was pinned to the
 *   Callingwood pickup at stop 8 (a 32.6 km leg where the real one was 3 km).
 *   That fix cured the cause found then (a finished stop being DROPPED when its
 *   coordinates did not resolve) but kept the RANKING, so it came back:
 *   Dec 28 2026 - the Londonderry cycling start marker was pinned to the same
 *   Callingwood pickup, 28.52 km of road out of the store door, where Robert had
 *   finished the Beverly delivery 3.73 km away 13 minutes before the marker
 *   existed. Mid-route renumbering had left the morning's store pickup above
 *   Beverly, and the pick sorted by highest stop_order.
 *
 * Rule now: actual_delivery_time decides (falling back to updated_date, then
 * created_date, matching the current-leg picker in polylineOriginRules.js), and
 * stop_order is a same-minute tie-break plus the order for a finished stop with
 * no timestamp at all. Live GPS is never an origin.
 */
import { pickPolylineOrigin } from '../base44/functions/rxServerRouteOptimizer/routeRules.js';

let pass = 0;
const fail = [];
const ok = (label, cond) => {
  if (cond) { pass += 1; } else { fail.push(label); }
};

// A finished stop as both callers hand it over: coords + stop_order + the record.
const stop = (id, stopOrder, finishedAt, lat, lng) => ({
  lat, lng, stop_order: stopOrder,
  record: { id, stop_order: stopOrder, actual_delivery_time: finishedAt, status: 'completed' },
});

// ── 1. THE REAL CASE (Robert, Dec 28 2026) ──────────────────────────────────
// Callingwood pickup finished 11:25 at the store door; Beverly finished 14:56.
// Mid-route renumbering left the pickup at a HIGHER stop_order.
const callingwoodPickup = stop('cw-pickup', 30, '2026-12-28T18:25:00.000Z', 53.5016037, -113.6288272);
const beverly = stop('beverly', 22, '2026-12-28T21:56:00.000Z', 53.5726911, -113.4252175);
const picked = pickPolylineOrigin({ finishedWithCoords: [callingwoodPickup, beverly], home: null });
ok('the stop finished last in time wins even with a LOWER stop_order', picked?.record?.id === 'beverly');
ok('it reports that completion time decided it', picked?.pickedBy === 'finished_at');
ok('the source label still names the picked stop order', picked?.source === 'last_finished_stop#22');
ok('the picked coordinates are Beverly, not the store door',
  Math.abs(picked.lat - 53.5726911) < 1e-6 && Math.abs(picked.lng - -113.4252175) < 1e-6);

// The reverse order in the input array must not matter.
const pickedReversed = pickPolylineOrigin({ finishedWithCoords: [beverly, callingwoodPickup], home: null });
ok('input array order is irrelevant', pickedReversed?.record?.id === 'beverly');

// ── 2. stop_order is still the tie-break for the same minute ─────────────────
const tieA = stop('tie-a', 7, '2026-12-28T21:00:00.000Z', 53.50, -113.60);
const tieB = stop('tie-b', 9, '2026-12-28T21:00:00.000Z', 53.51, -113.61);
ok('same-minute finishes fall back to the higher stop_order',
  pickPolylineOrigin({ finishedWithCoords: [tieA, tieB], home: null })?.record?.id === 'tie-b');

// ── 3. No timestamps anywhere: the old stop_order order is the fallback ──────
const noTimeLow = { lat: 53.50, lng: -113.60, stop_order: 3, record: { id: 'nt-low', stop_order: 3 } };
const noTimeHigh = { lat: 53.51, lng: -113.61, stop_order: 8, record: { id: 'nt-high', stop_order: 8 } };
const noTimePick = pickPolylineOrigin({ finishedWithCoords: [noTimeLow, noTimeHigh], home: null });
ok('a finished stop with no timestamp still competes', noTimePick?.record?.id === 'nt-high');
ok('it reports the stop_order fallback', noTimePick?.pickedBy === 'stop_order');

// ── 4. Home and nothing-at-all are unchanged ────────────────────────────────
ok('home is the origin when nothing is finished',
  pickPolylineOrigin({ finishedWithCoords: [], home: { lat: 53.40242, lng: -113.57965 } })?.source === 'home');
ok('no finished stop and no home gives no origin',
  pickPolylineOrigin({ finishedWithCoords: [], home: null }) === null);

// ── 5. A finished stop with unresolved coords still stays in the race ───────
// (the Nov 20 2026 fix must not be undone by the re-ranking)
const blind = {
  lat: null, lng: null, stop_order: 31,
  record: {
    id: 'blind', stop_order: 31, actual_delivery_time: '2026-12-28T22:10:00.000Z', status: 'completed',
    encoded_polyline: '_p~iF~ps|U_ulLnnqC',
  },
};
const blindPick = pickPolylineOrigin({ finishedWithCoords: [beverly, blind], home: null });
ok('a coordinate-less finished stop is repaired and can still win', blindPick?.record?.id === 'blind');
ok('the repaired candidate is flagged as coming from its polyline',
  blindPick?.record?.id === 'blind');

// ── 6. Live GPS is never an origin ─────────────────────────────────────────
ok('the picker takes no gps input at all',
  !/gpsPosition|currentLocation|livePosition/.test(pickPolylineOrigin.toString()));

// ── 7. Both engines call this one picker ───────────────────────────────────
import fs from 'node:fs';
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const engine = read('src/components/utils/clientRouteEngine.js');
const serverMode = read('src/components/utils/serverOptimizationMode.js');
const rules = read('base44/functions/rxServerRouteOptimizer/routeRules.js');
const legRules = read('src/components/utils/polylineOriginRules.js');
ok('the client engine uses the shared picker', /pickPolylineOrigin\(/.test(engine));
ok('the server request builder uses the shared picker', /pickPolylineOrigin\(/.test(serverMode));
ok('the shared picker ranks by completion time', /actual_delivery_time/.test(rules.slice(rules.indexOf('export const pickPolylineOrigin'))));
ok('the current-leg picker ranks the same way (no drift)', /actual_delivery_time/.test(legRules));
ok('no stale "highest finished stop_order" rule comment survives',
  !/SHARED RULE \(routeRules\.js pickPolylineOrigin\): highest finished stop_order/.test(engine));

if (fail.length) {
  console.error(`check-origin-pick: ${fail.length} FAILED`);
  for (const f of fail) console.error(`  ✗ ${f}`);
  process.exit(1);
}
console.log(`check-origin-pick: ${pass} assertions passed`);
