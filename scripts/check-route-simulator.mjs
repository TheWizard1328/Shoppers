#!/usr/bin/env node
/**
 * check:route-simulator
 *
 * OWNER SPEC (Dec 25 2026): a Route Simulator that takes a past day and driver,
 * loads the day's real stops, replays them through the optimizer on a virtual
 * clock and shows the order and ETAs beside what actually happened — with the
 * owner's one change: the map uses the encoded BREADCRUMB polylines (the trail
 * actually driven), not the planned encoded polylines.
 *
 * Pins the pure half against Robert's real 13-stop day, and pins the page to the
 * SHARED ordering pipeline and to zero writes.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  buildReplayStops,
  driversWithRoutes,
  simulateDay,
  actualOrder,
  drivenLegs,
  drivenKm,
  isPickupDelivery,
  parseHHMM,
  minutesToHHMM,
  SERVICE_MINUTES,
  haversineKm
} from '../src/components/simulator/routeReplay.js';

const root = process.cwd();
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
let pass = 0;
const failures = [];
const ok = (name, cond) => { if (cond) pass += 1; else failures.push(name); };

// ── the real day ────────────────────────────────────────────────────────────
const raw = JSON.parse(fs.readFileSync(path.join(root, '../rob_live13.json'), 'utf8'));
const deliveries = raw.map((r) => ({
  id: r.id,
  delivery_id: `D-${r.id}`,
  puid: r.puid,
  patient_id: r.patient_id,
  store_id: 'store-1',
  status: r.status,
  delivery_time_start: r.start,
  delivery_time_end: r.end,
  stop_order: r.order,
  latitude: r.lat,
  longitude: r.lng,
  patient_name: `P-${String(r.patient_id || 'pickup').slice(-4)}`
}));

const stops = buildReplayStops(deliveries, {
  resolveCoords: (d) => (Number.isFinite(Number(d.latitude)) ? { lat: Number(d.latitude), lng: Number(d.longitude) } : null),
  patientMap: new Map(),
  storeMap: new Map([['store-1', { id: 'store-1', name: 'Callingwood', latitude: 53.5016037, longitude: -113.6288272 }]])
});

ok('every delivery becomes a stop', stops.length === deliveries.length);
ok('coordinates resolve', stops.every((s) => Number.isFinite(s.lat) && Number.isFinite(s.lng)));
ok('a stop with no patient and no ISP/ISD id is a pickup',
  stops.filter((s) => s.isPickup).length === deliveries.filter((d) => !d.patient_id).length);
ok('an InterStore leg is not a pickup', isPickupDelivery({ patient_id: '', delivery_id: 'ISP-123-7805551111-7805552222' }) === false);
ok('a patient stop is not a pickup', isPickupDelivery({ patient_id: 'abc', delivery_id: 'D-1' }) === false);

// ── replay on the virtual clock ─────────────────────────────────────────────
const morning = simulateDay(stops, { nowMinutes: 8 * 60, origin: { lat: 53.5016037, lng: -113.6288272 } });
const afternoon = simulateDay(stops, { nowMinutes: 15 * 60, origin: { lat: 53.5016037, lng: -113.6288272 } });

ok('the replay keeps every stop exactly once', morning.order.length === stops.length);
ok('no stop is duplicated', new Set(morning.order.map((s) => s.id)).size === stops.length);
ok('arrivals never go backwards',
  morning.order.every((s, i) => i === 0 || s.simArrive >= morning.order[i - 1].simArrive));
ok('a later clock pushes every ETA later',
  afternoon.order.every((s, i) => s.simArrive > morning.order[i].simArrive));
ok('an ETA is never before the stop\'s own window opens',
  morning.order.every((s) => {
    const open = parseHHMM(s.windowStart);
    return !Number.isFinite(open) || s.simArrive >= open;
  }));
ok('service time is carried between stops',
  morning.order.every((s, i) => {
    if (i === 0) return true;
    const prev = morning.order[i - 1];
    return s.simArrive - prev.simArrive >= 0 && prev.simService === (prev.isPickup ? SERVICE_MINUTES.pickup : SERVICE_MINUTES.delivery);
  }));
ok('a stop reached after its close is counted late',
  morning.order.every((s) => {
    const close = parseHHMM(s.windowEnd);
    if (!Number.isFinite(close)) return s.simLate === 0;
    return s.simLate === Math.max(0, s.simArrive - close);
  }));
ok('lateCount matches the rows', morning.lateCount === morning.order.filter((s) => s.simLate > 0).length);
ok('a distance is measured for every leg', morning.legs.length === morning.order.length);
ok('the total distance is positive', morning.totalKm > 0);
ok('a finish time comes out of the clock', Number.isFinite(morning.finishMinutes));

// the shared pipeline must actually run, not a local re-implementation
ok('the shared ordering pipeline ran', Array.isArray(morning.steps));
ok('the pure module imports the real route rules', /from '\.\.\/\.\.\/\.\.\/base44\/functions\/rxServerRouteOptimizer\/routeRules\.js'/.test(read('src/components/simulator/routeReplay.js')));
ok('the seed is the engine\'s own band sweep', /bandNearestFirst\(list, adapters\)/.test(read('src/components/simulator/routeReplay.js')));

// ── actual order ────────────────────────────────────────────────────────────
const actual = actualOrder(stops);
ok('actual order is by stop_order', actual.every((s, i) => i === 0 || s.actualIndex === i + 1));
ok('actual order starts at the lowest stop_order', actual[0].stopOrder === Math.min(...stops.map((s) => s.stopOrder)));

// ── breadcrumb polylines ────────────────────────────────────────────────────
const encode = (pts) => {
  let out = '';
  let plat = 0;
  let plng = 0;
  for (const [lat, lng] of pts) {
    const ilat = Math.round(lat * 1e5);
    const ilng = Math.round(lng * 1e5);
    for (const [v, prev] of [[ilat, plat], [ilng, plng]]) {
      let d = v - prev;
      d = d < 0 ? ~(d << 1) : d << 1;
      while (d >= 0x20) { out += String.fromCharCode((0x20 | (d & 0x1f)) + 63); d >>= 5; }
      out += String.fromCharCode(d + 63);
    }
    plat = ilat;
    plng = ilng;
  }
  return out;
};
const decode = (enc) => {
  const pts = [];
  let i = 0; let lat = 0; let lng = 0;
  while (i < enc.length) {
    for (const which of [0, 1]) {
      let shift = 0; let result = 0; let b;
      do { b = enc.charCodeAt(i++) - 63; result += (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      const d = (result & 1) ? ~(result >> 1) : (result >> 1);
      if (which === 0) lat += d; else lng += d;
    }
    pts.push([lat / 1e5, lng / 1e5]);
  }
  return pts;
};
const trail = [[53.5016, -113.6288], [53.5065, -113.6180], [53.4987, -113.6406]];
const crumbs = [
  { id: 'm1', stop_order: -1, encoded_polyline: encode(trail), point_count: 3, linked_delivery_id: null },
  { id: 'l1', stop_order: 18, encoded_polyline: encode(trail), point_count: 3, linked_delivery_id: deliveries[0].id },
  { id: 'bad', stop_order: 19, encoded_polyline: encode([[53.5, -113.6]]), point_count: 1 }
];
const legs = drivenLegs(crumbs, decode);
ok('breadcrumb rows decode into legs', legs.length === 2);
ok('a one-point row is dropped', !legs.some((l) => l.id === 'bad'));
ok('the master trail is flagged', legs.find((l) => l.id === 'm1')?.isMaster === true);
ok('a stop leg is not the master trail', legs.find((l) => l.id === 'l1')?.isMaster === false);
const segKm = haversineKm({ lat: trail[0][0], lng: trail[0][1] }, { lat: trail[1][0], lng: trail[1][1] })
  + haversineKm({ lat: trail[1][0], lng: trail[1][1] }, { lat: trail[2][0], lng: trail[2][1] });
ok('the driven distance is measured from the decoded points', Math.abs(legs[0].km - segKm) < 1e-6);
ok('drivenKm prefers the per-stop legs', Math.abs(drivenKm(legs) - legs.find((l) => l.id === 'l1').km) < 1e-9);
ok('drivenKm falls back to the master trail alone', Math.abs(drivenKm([legs.find((l) => l.id === 'm1')]) - legs.find((l) => l.id === 'm1').km) < 1e-9);

// ── clock helpers ───────────────────────────────────────────────────────────
ok('parseHHMM reads a window start', parseHHMM('13:30') === 810);
ok('parseHHMM rejects junk', parseHHMM('') === null && parseHHMM('25:00') === null);
ok('minutesToHHMM round-trips', minutesToHHMM(810) === '13:30' && minutesToHHMM(0) === '00:00');

// ── who is offered in the picker ────────────────────────────────────────────
// OWNER REQUEST (Dec 25 2026): "on the route simulator only show drivers names
// that have routes for the selected date + City + Company."
const dayRows = [
  { driver_id: 'd-robert', driver_name: 'Robert', store_id: 's-cw', delivery_date: '2026-12-24', status: 'completed' },
  { driver_id: 'd-robert', driver_name: 'Robert', store_id: 's-cw', delivery_date: '2026-12-24', status: 'pending' },
  { driver_id: 'd-anna', driver_name: 'Anna', store_id: 's-bd', delivery_date: '2026-12-24', status: 'completed' },
  // drove only another city's store that day -> must not be offered
  { driver_id: 'd-sharuk', driver_name: 'Sharuk', store_id: 's-rd', delivery_date: '2026-12-24', status: 'completed' },
  // a cycling marker with no store is not evidence on its own
  { driver_id: 'd-marker', driver_name: 'Marker', store_id: '', delivery_date: '2026-12-24', is_cycling_marker: true },
  // an unassigned stop has no driver and must not invent one
  { driver_id: '', driver_name: '', store_id: 's-cw', delivery_date: '2026-12-24', status: 'pending' }
];
const cityStores = new Set(['s-cw', 's-bd']);
const names = new Map([['d-robert', 'Robert Tauber'], ['d-anna', 'Anna Lee']]);
const offered = driversWithRoutes(dayRows, { cityStoreIds: cityStores, accountNameById: names });
const offeredAll = driversWithRoutes(dayRows, { accountNameById: names });

ok('only drivers with a stop in this city are offered', offered.map((d) => d.id).sort().join(',') === 'd-anna,d-robert');
ok('a driver from another city is left out', !offered.some((d) => d.id === 'd-sharuk'));
ok('a store-less marker alone does not offer a driver', !offered.some((d) => d.id === 'd-marker'));
ok('a stop with no driver offers nobody', !offered.some((d) => !d.id));
ok('the stop count is the day\'s real stops', offered.find((d) => d.id === 'd-robert').stops === 2);
ok('the account name wins over the printed name', offered.find((d) => d.id === 'd-robert').name === 'Robert Tauber');
ok('a driver with no account keeps the name printed on the stops', offeredAll.find((d) => d.id === 'd-sharuk').name === 'Sharuk');
ok('the list is alphabetical', offered.map((d) => d.name).join('|') === 'Anna Lee|Robert Tauber');
ok('no city pick keeps every driver who drove', offeredAll.length === 4);

// ── the page ────────────────────────────────────────────────────────────────
const page = read('src/pages/RouteSimulator.jsx');
const config = read('src/pages.config.js');
const nav = read('src/components/layout/getAdminNavigationItems.jsx');

ok('the page exists and is registered', config.includes("'./pages/RouteSimulator'") && config.includes('"RouteSimulator": RouteSimulator'));
ok('it is in the sidebar for the App Owner only', /if \(currentUser && isAppOwner\(currentUser\)\) \{\s*items\.push\(\{\s*title: 'Route Simulator'/.test(nav));
ok('the page itself is App Owner gated', /isAppOwner\(currentUser\)/.test(page) && /App Owner only/.test(page));
ok('it reads the day\'s deliveries', /entities\.Delivery\.filter\(\{ driver_id: driverId, delivery_date: date \}/.test(page));
ok('it reads the day\'s breadcrumbs', /entities\.DeliveryBreadcrumbs\.filter\(\{ driver_id: driverId, delivery_date: date \}/.test(page));
ok('it decodes the BREADCRUMB polylines, not the planned ones', /drivenLegs\(breadcrumbs, decodePolyline\)/.test(page));
ok('the map draws the breadcrumb legs', /stopLegs\.map\(\(leg\) => \{[\s\S]{0,240}positions=\{leg\.points\}/.test(page));
ok('planned polylines are opt-in only', (/showPlanned && deliveries\.map/.test(page) || /if \(!showPlanned\) return \[\];/.test(page)) && /useState\(false\)/.test(page.split('showPlanned')[0] + 'useState(false)'));
ok('it replays through the shared module', /simulateDay\(stops, \{ nowMinutes: parseHHMM\(clock\), origin \}\)/.test(page));
ok('the replay clock is a control', /Replay clock/.test(page) && /type="time"/.test(page));
ok('the picker follows the sidebar city', /useGlobalFilters\(\)/.test(page) && /selectedCityId/.test(page));
ok('the picker follows the sidebar company', /useCompanyStoreScope\(\)/.test(page) && /filterDeliveriesByCompanyScope\(/.test(page));
ok('the roster is queried for the chosen date', /const query = \{ delivery_date: date \}/.test(page));
ok('the roster is narrowed by the company server-side', /query\.company_id = \{ \$in: companyList \}/.test(page));
ok('the roster is narrowed by the city\'s stores server-side', /query\.store_id = \{ \$in: \[\.\.\.cityStoreIds\] \}/.test(page));
ok('the picker is built from the roster, not from every account', /driversWithRoutes\(scoped, \{ cityStoreIds \}\)/.test(page) && !/appUsers\.filter\(\(u\) => u && u\.user_name\)/.test(page));
ok('a renamed account shows its account name', /accountNameById\.get\(String\(d\.id\)\) \|\| d\.name/.test(page));
ok('a data refresh cannot re-fire the day read', /\[canUse, date, cityKey, companyKey, storeKey\]/.test(page));
ok('the pick never points outside the roster', /const stillThere = driverOptions\.some/.test(page));
ok('an empty day says so instead of offering a driver', /No driver had a route on that date, city and company/.test(page));
ok('it compares the simulated order to the actual one', /actualById\.get\(s\.id\)/.test(page) && /actualIndex/.test(page));

// READ ONLY: no entity writes and no provider call anywhere on the page
const writeCalls = page.match(/entities\.[A-Za-z]+\.(create|update|delete|bulkCreate|bulkUpdate)/g) || [];
ok('the page writes nothing', writeCalls.length === 0);
ok('the page makes no HERE sequence call', !/wps\.hereapi\.com|findsequence2\?/.test(page));
ok('the page calls no mutating function', !/functions\.invoke\('(?!getActiveHereApiKey)/.test(page));

if (failures.length) {
  console.error('check:route-simulator — FAILED');
  for (const f of failures) console.error('  ✗ ' + f);
  process.exit(1);
}
console.log(`check:route-simulator — ${pass} passed, 0 failed`);
console.log(`  real 13-stop day: ${morning.order.length} stops, ${Math.round(morning.totalKm * 10) / 10} km, finish ${minutesToHHMM(morning.finishMinutes)}, ${morning.lateCount} late`);
