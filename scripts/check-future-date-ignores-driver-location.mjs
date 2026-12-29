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

// ── 5. the opening leg is GENERATED on a future date, only HIDDEN on the map ─
// Owner correction (Dec 28 2026): "I possibly made a mistake myself with the fact
// that home to the first stop should be generated just not shown until the
// driver's on duty." So the engines must keep home as the origin (the leg exists
// and is stored), and the RENDERER is the only place that hides it.
ok('the server engine keeps the home origin on a future date',
  /    home,\n    resolveMissingCoords: \(rec\) => polylineEndPoint\(rec\),/.test(server));
ok('the client engine keeps the home origin on a future date',
  /      home: resolvedHomePosition,/.test(client));
ok('the client engine still runs its polyline pass with a real origin',
  /\(polylineOrigin && !_cyclingRoutePresent\) \? await _polylinePass\(/.test(client));
ok('the repolyline pass keeps the home origin on a future date',
  /    homePosition,\n    firstTargetCoords:/.test(repoly));
ok('nothing clears the first stop\'s stored leg',
  !/_originIsFuture/.test(repoly) && !/cleared the inbound leg on the first stop/.test(repoly));

const renderer = read('src/components/dashboard/UnifiedRoutePolylines.jsx');
ok('the map hides the opening leg on a future date',
  /const _futureNoOpeningLeg = !!_routeDateKey && _routeDateKey > edmontonTodayKey\(\);/.test(renderer));
ok('hiding the opening leg starts the pending chain at stop 2',
  /: \(_hideOpeningLeg \? 1 : 0\);/.test(renderer));
ok('the route date is computed once, above the current leg, and normalizes a Date object',
  /const _routeDateKey = \(\(\) => \{[\s\S]{0,500}edmontonTodayKey\(raw\)/.test(renderer));
ok('the route date never comes from a raw String(Date) slice',
  !/String\(selectedDate \|\| orderedIncomplete\[0\]\?\.delivery_date \|\| ''\)\.slice\(0, 10\)/.test(renderer));
ok('the pending chain reuses the same future-date decision instead of recomputing it',
  /const _hideOpeningLeg = _futureNoOpeningLeg;/.test(renderer));
ok('the off-duty gate that hides the blue current leg is still in place',
  /if \(!offDutyDriverIds\.has\(driverId\)/.test(renderer));
// OWNER REPORT (Dec 29 2026): "the moment I came on duty it was showing the
// initial polyline for the first stop when it shouldn't be doing so for future
// dates." The duty gate alone is what revealed it, so the current leg must ALSO
// refuse to draw on a route dated after today when nothing is finished yet.
ok('the blue current leg is gated by BOTH duty status and a future route date',
  /if \(!offDutyDriverIds\.has\(driverId\) && !\(_futureNoOpeningLeg && !hasFinished\)\)/.test(renderer));

console.log(`\ncheck:future-date-ignores-driver-location — ${failed === 0 ? 'all passed' : `${failed} failed`}`);
process.exit(failed === 0 ? 0 : 1);
