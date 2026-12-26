/**
 * routeReplay — the pure half of the Route Simulator page.
 *
 * OWNER SPEC (Dec 25 2026): "pick a past day and driver, load that day's real
 * stops, replay them through the optimizer on a virtual clock, and show the
 * order and ETAs it produces beside what actually happened" — confirmed with one
 * change: "instead of using the encoded polylines we will try to use the encoded
 * breadcrumb polylines", so the map draws the trail the driver actually drove
 * (DeliveryBreadcrumbs.encoded_polyline) rather than the planned route line.
 *
 * Everything here is pure: no reads, no writes, no provider calls. The page
 * feeds it records and draws the answer. The ordering itself is the REAL shared
 * pipeline (routeRules.bandNearestFirst seed then runSharedOrderingPasses), so a
 * replay answers "what would today's rules have produced from these stops",
 * never a second implementation that could drift from the engine.
 */
import {
  runSharedOrderingPasses,
  bandNearestFirst
} from '../../../base44/functions/rxServerRouteOptimizer/routeRules.js';

export const SERVICE_MINUTES = { delivery: 5, pickup: 15 };
// Crow-flies to road distance, and a city average. Deliberately conservative:
// the simulator is for comparing orders, not for promising a drive time.
export const DETOUR_FACTOR = 1.35;
export const CITY_SPEED_KMH = 40;
export const LATE_GRACE_MINUTES = 0;

const RAD = Math.PI / 180;

export const haversineKm = (a, b) => {
  if (!a || !b) return 0;
  const dLat = (Number(b.lat) - Number(a.lat)) * RAD;
  const dLng = (Number(b.lng) - Number(a.lng)) * RAD;
  const la1 = Number(a.lat) * RAD;
  const la2 = Number(b.lat) * RAD;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
};

/** 'HH:MM' (24h) to minutes past midnight. Blank / invalid gives null. */
export const parseHHMM = (value) => {
  const m = String(value || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(min) || h > 23 || min > 59) return null;
  return h * 60 + min;
};

export const minutesToHHMM = (minutes) => {
  if (!Number.isFinite(minutes)) return '—';
  const total = ((Math.round(minutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
};

/** A store collection stop: no patient, not an InterStore leg, not a marker. */
export const isPickupDelivery = (d) => {
  if (!d) return false;
  if (d.is_cycling_marker) return false;
  if (String(d.patient_id || '').trim()) return false;
  return !/^IS[PD]/i.test(String(d.delivery_id || ''));
};

const storeLabelOf = (d, storeMap) => {
  const store = storeMap?.get?.(d?.store_id);
  return store?.name || store?.store_name || d?.store_name || 'Store';
};

const patientLabelOf = (d, patientMap) => {
  const p = patientMap?.get?.(d?.patient_id);
  const name = [p?.first_name, p?.last_name].filter(Boolean).join(' ').trim();
  return name || d?.patient_name || 'Patient';
};

/**
 * Delivery rows to simulator stops. Coordinates come from the same resolver the
 * engine uses (getDeliveryCoords), so a patient stop without a patient record is
 * unmappable here too instead of being quietly re-addressed to its store.
 */
export const buildReplayStops = (deliveries, { resolveCoords, patientMap, storeMap } = {}) => {
  const rows = Array.isArray(deliveries) ? deliveries : [];
  return rows
    .filter((d) => d && !d.is_cycling_marker)
    .map((d) => {
      const coords = resolveCoords ? resolveCoords(d, patientMap, storeMap) : null;
      const isPickup = isPickupDelivery(d);
      return {
        id: d.id,
        delivery: d,
        deliveryId: d.delivery_id,
        puid: d.puid || null,
        patientId: d.patient_id || null,
        storeId: d.store_id || null,
        status: String(d.status || 'pending').toLowerCase(),
        windowStart: d.delivery_time_start || null,
        windowEnd: d.delivery_time_end || null,
        lat: coords?.lat ?? null,
        lng: coords?.lng ?? null,
        isPickup,
        stopOrder: Number.isFinite(Number(d.stop_order)) ? Number(d.stop_order) : null,
        actualMinutes: parseHHMM(String(d.actual_delivery_time || '').slice(11, 16) || d.actual_delivery_time || ''),
        storedKm: Number(d.estimated_distance_km) || 0,
        unitNumber: d.unit_number || null,
        address: d.address || null,
        label: isPickup ? storeLabelOf(d, storeMap) : patientLabelOf(d, patientMap),
        notes: d.delivery_notes || null,
        extraTime: Number(d.extra_time) || null,
        isNextDelivery: d.isNextDelivery === true || d.is_next_delivery === true
      };
    });
};

/** The adapters both shared passes need for this stop shape. */
const adaptersFor = (stops) => ({
  idOf: (s) => s.id,
  patientOf: (s) => s.patientId,
  puidOf: (s) => s.puid,
  statusOf: (s) => s.status,
  isPickupOf: (s) => s.isPickup === true,
  // A pickup is tied to its store, exactly like the engine's pickup key.
  pickupKeyOf: (s) => (s.isPickup ? s.storeId : s.storeId),
  deliveryIdOf: (s) => s.deliveryId,
  startOf: (s) => s.windowStart,
  endOf: (s) => s.windowEnd,
  coordsOf: (s) => (Number.isFinite(Number(s.lat)) && Number.isFinite(Number(s.lng))
    ? { lat: Number(s.lat), lng: Number(s.lng) }
    : null),
  isMarkerOf: () => false,
  notesOf: (s) => s.notes,
  transportModeOf: (s) => s.delivery?.transport_mode,
  nextOf: (s) => s.isNextDelivery,
  dwellOf: (s) => s.extraTime || (s.isPickup ? SERVICE_MINUTES.pickup : SERVICE_MINUTES.delivery),
  unitOf: (s) => s.unitNumber,
  addressOf: (s) => s.address,
  eligible: (s) => ['pending', 'en_route', 'in_transit'].includes(String(s.status || ''))
});

/** Minutes of driving for a crow-flies distance, at the simulator's road model. */
export const driveMinutes = (crowKm) => (Number(crowKm) * DETOUR_FACTOR) / CITY_SPEED_KMH * 60;
export const roadKm = (crowKm) => Number(crowKm) * DETOUR_FACTOR;

/**
 * Replay one day's stops through the shared ordering pipeline on a virtual clock
 * and walk the resulting order forward to get arrival times, waits and lateness.
 */
export const simulateDay = (stops, options = {}) => {
  const {
    nowMinutes = null,
    origin = null,
    speedKmh = CITY_SPEED_KMH,
    detour = DETOUR_FACTOR,
    lateGrace = LATE_GRACE_MINUTES
  } = options || {};

  const list = Array.isArray(stops) ? stops : [];
  if (list.length === 0) {
    return { order: [], legs: [], totalKm: 0, finishMinutes: null, lateCount: 0, steps: [] };
  }

  const adapters = adaptersFor(list);
  // Seed: the engine's own equal-start band sweep, so the replay starts from the
  // same place the real pipeline does.
  let ordered = [];
  try {
    ordered = bandNearestFirst(list, adapters) || list;
  } catch {
    ordered = list.slice();
  }
  const steps = [];
  try {
    ordered = runSharedOrderingPasses(ordered, {
      ...adapters,
      nowMinutes,
      routeIsToday: false,
      log: (name) => steps.push(name)
    }) || ordered;
  } catch {
    // A failed pass leaves the seed order in place rather than an empty route.
  }

  const driveMin = (crowKm) => (Number(crowKm) * detour) / speedKmh * 60;
  const firstCoords = origin || (ordered[0] && Number.isFinite(ordered[0].lat) ? { lat: ordered[0].lat, lng: ordered[0].lng } : null);

  let clock = Number.isFinite(nowMinutes) ? nowMinutes : (parseHHMM(ordered[0]?.windowStart) ?? 8 * 60);
  let prev = firstCoords;
  let totalKm = 0;
  let lateCount = 0;
  const legs = [];
  const timed = [];

  for (const stop of ordered) {
    const coords = Number.isFinite(stop.lat) && Number.isFinite(stop.lng) ? { lat: stop.lat, lng: stop.lng } : null;
    const crowKm = prev && coords ? haversineKm(prev, coords) : 0;
    const minutes = driveMin(crowKm);
    const arriveRaw = clock + minutes;
    const open = parseHHMM(stop.windowStart);
    const close = parseHHMM(stop.windowEnd);
    const arrive = Number.isFinite(open) && arriveRaw < open ? open : arriveRaw;
    const wait = Math.max(0, arrive - arriveRaw);
    const lateMinutes = Number.isFinite(close) ? Math.max(0, arrive - close - lateGrace) : 0;
    if (lateMinutes > 0) lateCount += 1;
    const service = stop.extraTime || (stop.isPickup ? SERVICE_MINUTES.pickup : SERVICE_MINUTES.delivery);
    totalKm += roadKm(crowKm);
    legs.push({ from: prev, to: coords, crowKm, km: roadKm(crowKm), minutes, arrive, wait, lateMinutes });
    timed.push({
      ...stop,
      simIndex: timed.length + 1,
      simArrive: arrive,
      simWait: wait,
      simLate: lateMinutes,
      simService: service,
      simKm: roadKm(crowKm)
    });
    clock = arrive + service;
    if (coords) prev = coords;
  }

  return {
    order: timed,
    legs,
    totalKm,
    finishMinutes: clock,
    lateCount,
    steps
  };
};

/** Actual order, straight from the records, with the real clock. */
export const actualOrder = (stops) => {
  const list = Array.isArray(stops) ? stops.slice() : [];
  return list
    .sort((a, b) => {
      const ao = Number.isFinite(a.stopOrder) ? a.stopOrder : Number.MAX_SAFE_INTEGER;
      const bo = Number.isFinite(b.stopOrder) ? b.stopOrder : Number.MAX_SAFE_INTEGER;
      if (ao !== bo) return ao - bo;
      const at = Number.isFinite(a.actualMinutes) ? a.actualMinutes : Number.MAX_SAFE_INTEGER;
      const bt = Number.isFinite(b.actualMinutes) ? b.actualMinutes : Number.MAX_SAFE_INTEGER;
      return at - bt;
    })
    .map((s, i) => ({ ...s, actualIndex: i + 1 }));
};

/**
 * Decoded driven trail, one entry per breadcrumb row. `stop_order === -1` is the
 * master trail for the whole day; a positive stop_order is the leg that leads to
 * that stop, which is what the map colours per stop.
 */
/**
 * One decoded point to a [lat, lng] pair. The shared decoder returns
 * { lat, lng } objects, so the trail is normalised to pairs here once: the map
 * centre, the polyline positions and the km maths then all read the same shape
 * instead of indexing an object to get undefined (the "Invalid LatLng object:
 * (undefined, undefined)" crash when the map centred on the first point).
 */
const toLatLngPair = (p) => {
  const lat = Number(Array.isArray(p) ? p[0] : p?.lat);
  const lng = Number(Array.isArray(p) ? p[1] : p?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return [lat, lng];
};

export const drivenLegs = (rows, decode) => {
  const list = Array.isArray(rows) ? rows : [];
  return list
    .map((row) => {
      const points = (typeof decode === 'function' ? (decode(row.encoded_polyline) || []) : [])
        .map(toLatLngPair)
        .filter(Boolean);
      let km = 0;
      for (let i = 1; i < points.length; i += 1) {
        km += haversineKm({ lat: points[i - 1][0], lng: points[i - 1][1] }, { lat: points[i][0], lng: points[i][1] });
      }
      return {
        id: row.id,
        stopOrder: Number(row.stop_order),
        linkedDeliveryId: row.linked_delivery_id || null,
        isMaster: Number(row.stop_order) === -1,
        pointCount: Number(row.point_count) || points.length,
        points,
        km,
        transportMode: row.transport_mode || null
      };
    })
    .filter((leg) => leg.points.length >= 2);
};

export const drivenKm = (legs) => {
  const list = Array.isArray(legs) ? legs : [];
  const perStop = list.filter((l) => !l.isMaster);
  const use = perStop.length ? perStop : list;
  return use.reduce((sum, l) => sum + (Number(l.km) || 0), 0);
};

/**
 * OWNER REQUEST (Dec 25 2026): "on the route simulator only show drivers names
 * that have routes for the selected date + City + Company."
 *
 * One entry per driver who actually has a stop that day, in the caller's scope:
 *   • the day comes from the caller's query (delivery_date), so a driver with no
 *     stop that date simply never appears;
 *   • the city keeps a stop only when its store is one of that city's stores, so
 *     a driver who only drove another city's stores is left out (a store-less
 *     row, i.e. a cycling marker, is evidence of nothing on its own and cannot
 *     keep a driver in the list by itself);
 *   • the name prefers the account's own name and falls back to the name printed
 *     on the stops, so a former driver whose account is gone is still selectable
 *     instead of their day becoming unreachable.
 */
export const driversWithRoutes = (rows, { cityStoreIds = null, accountNameById = null } = {}) => {
  const list = Array.isArray(rows) ? rows : [];
  const citySet = cityStoreIds instanceof Set
    ? cityStoreIds
    : (Array.isArray(cityStoreIds) && cityStoreIds.length ? new Set(cityStoreIds.map(String)) : null);
  const byId = new Map();
  for (const row of list) {
    if (!row) continue;
    const id = String(row.driver_id || '').trim();
    if (!id) continue;
    const storeId = String(row.store_id || '').trim();
    if (citySet) {
      // A city pick means only that city's stores count; an unstamped row tells
      // us nothing about where the driver worked.
      if (!storeId || !citySet.has(storeId)) continue;
    }
    const prev = byId.get(id) || { id, name: '', stops: 0, printedName: '' };
    prev.stops += 1;
    if (!prev.printedName && row.driver_name) prev.printedName = String(row.driver_name);
    byId.set(id, prev);
  }
  return [...byId.values()]
    .map((d) => ({
      ...d,
      name: (accountNameById?.get ? accountNameById.get(d.id) : null) || d.printedName || 'Driver'
    }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
};