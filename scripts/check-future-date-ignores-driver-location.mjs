// Guard: a FUTURE-dated route must never be poly lined from the driver's live
// location.
// Owner rule (Dec 18 2026), re-reported Dec 28 2026: "I just moved a stop from
// today till tomorrow and it correctly created all of my default pickups for
// tomorrow and successfully moved the stop but what it forgot to do was ignore
// the driver's current location when generating the poly lines for a future
// date."
//
// A stop moved to tomorrow keeps an in-flight status, the driver is still on duty
// TODAY, and his fix sits >0.1km from the origin, so every gate except the date
// check passed and his current position was spliced into TOMORROW's chain.
// There are four places the live fix can enter a chain; all four must be dated:
//   1. the server/AI via point (serverOptimizationMode)
//   2. the client engine via point (clientRouteEngine)
//   3. the full repolyline pass (repolylineActiveRoute)
//   4. the nearest-first SEED used to order a tie group
import fs from 'fs';

let failed = 0;
const ok = (name, cond) => {
  if (cond) console.log(`  ok  ${name}`);
  else { console.log(`  FAIL ${name}`); failed++; }
};
const read = (p) => fs.readFileSync(p, 'utf8');

const server = read('src/components/utils/serverOptimizationMode.js');
const client = read('src/components/utils/clientRouteEngine.js');
const repoly = read('src/components/utils/repolylineActiveRoute.js');

// ── 1. server / AI via point ────────────────────────────────────────────────
ok('the server via point has a today gate',
  /const _viaIsToday = String\(deliveryDate \|\| ''\)\.slice\(0, 10\) === edmontonTodayStr\(\);/.test(server));
ok('the server via point cannot be set on a future date',
  /if \(_viaIsToday && _onDuty && _hasInFlight/.test(server));
ok('the via gate sits on the SAME condition that builds viaPoint',
  !/if \(_onDuty && _hasInFlight && Number\.isFinite\(_gpsLat\)/.test(server));
ok('the nearest-first seed still ignores a future date',
  /const _seedIsToday = String\(deliveryDate \|\| ''\)\.slice\(0, 10\) === edmontonTodayStr\(\);/.test(server));
ok('the seed reads live GPS only when it is today',
  /const _seedLat = _seedIsToday \? Number\(driverAppUser\?\.current_latitude\) : NaN;/.test(server));

// ── 2. client engine via point ──────────────────────────────────────────────
ok('the client via point is gated on routeIsToday',
  /const viaPointAfterOrigin = \(routeIsToday && driverOnDuty && hasInFlightStop/.test(client));

// ── 3. full repolyline pass ─────────────────────────────────────────────────
ok('the repolyline pass only folds live GPS in when the route is today',
  /if \(_routeIsToday\) \{[\s\S]{0,220}?liveVia = \{/.test(repoly));
ok('the repolyline pass says so in the log when it ignores the driver',
  /is not today, the driver's live location is ignored/.test(repoly));

// ── 4. the origin itself never comes from live GPS on the server ────────────
const originCall = server.slice(server.indexOf('const _sharedOrigin = pickPolylineOrigin('));
const originBlock = originCall.slice(0, 600);
ok('the server origin is picked from finished stops + home, never live GPS',
  !/gpsPosition/.test(originBlock));

// ── 5. a future date has NO origin leg at all ───────────────────────────────
// Owner rule (Dec 28 2026): "For future dates there is no last stop. The poly
// lines only get drawn from the first stop through to the last stop." Home is
// not where a future day starts, so no engine may fall back to it.
ok('the server engine refuses the home origin on a future date',
  /const _originIsFuture = String\(deliveryDate \|\| ''\)\.slice\(0, 10\) > edmontonTodayStr\(\);/.test(server)
  && /home: _originIsFuture \? null : home,/.test(server));
ok('the client engine refuses the home origin on a future date',
  /home: \(deliveryDate && String\(deliveryDate\)\.slice\(0, 10\) > getEdmontonTodayDateString\(\)\) \? null : resolvedHomePosition,/.test(client));
ok('the repolyline pass refuses the home origin on a future date',
  /const _originIsFuture = !!_routeDate && _routeDate > edmontonTodayKey\(\);/.test(repoly)
  && /homePosition: _originIsFuture \? null : homePosition,/.test(repoly));
ok('a future date clears the stale inbound leg on the first stop',
  /if \(_originIsFuture && firstStop\?\.delivery\?\.id && firstStop\.delivery\.encoded_polyline\)/.test(repoly)
  && /encoded_polyline: null,\s*polyline_from_order: null,\s*estimated_distance_km: null,/.test(repoly));
ok('the client engine still DRAWS the chain when the origin is null',
  /const _futureNoOrigin = !polylineOrigin && !!deliveryDate/.test(client)
  && /\(\(polylineOrigin \|\| _futureNoOrigin\) && !_cyclingRoutePresent\)/.test(client));
ok('the generator treats a null origin as "first stop is the origin"',
  /const stopsToPolyline = hasOrigin \? eligibleStops : eligibleStops\.slice\(1\);/.test(read('src/components/utils/routePolylineGenerator.js')));
ok('a future date still chains stop 1 onward (rest of the chain is drawn)',
  /await _drawRest\(chain\.slice\(1\), \{ lat: firstStop\.lat, lon: firstStop\.lng \}\);/.test(repoly));

console.log(`\ncheck:future-date-ignores-driver-location — ${failed === 0 ? 'all passed' : `${failed} failed`}`);
process.exit(failed === 0 ? 0 : 1);
