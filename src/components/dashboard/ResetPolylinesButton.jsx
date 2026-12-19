import React, { useCallback, useEffect, useMemo, useState } from "react";
import { toValidRecordIds } from '@/components/utils/recordIdUtils';
import { base44 } from "@/api/base44Client";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/use-toast";
import { offlineDB } from "@/components/utils/offlineDatabase";
import { smartRefreshManager } from "@/components/utils/smartRefreshManager";
import { loadBreadcrumbsForDriver } from "@/components/utils/breadcrumbsManager";
import { getOrFetchHereApiKey } from "@/components/utils/hereApiKeyStore";
import { getOrFetchPolylineConfig } from "@/components/utils/polylineKeyStore";
import { pickDeviationVias } from "@/components/utils/deviationViaPicker";
import { getMultiStopRouteByProvider } from "@/components/utils/routePolylineGenerator";
// ── Driven-slice sanity (Dec 19 2026) ───────────────────────────────────────
// A breadcrumb slice only stands in for a leg when it is a REAL driven path.
// Mathew's Dec 18 route had slices of 1, 2 and 5 points (gappy GPS), and the
// repolyline FAB accepted them as "the path the driver actually drove",
// overwriting real routed legs with 2-point straight stubs. The owner saw
// dashed straight lines across the whole route: "It is clearing all the current
// polylines or overwriting them with faulty data."
const RECORDED_LEG_MAX_KM = 200;            // a corrupt-precision slice is thousands of km
const RECORDED_LEG_END_TOLERANCE_KM = 2;    // the trail has to end at its own stop
const RECORDED_LEG_MIN_POINTS = 3;          // 2 points is a straight line, never a drive
const RECORDED_LEG_START_TOLERANCE_KM = 2;  // the trail has to start at its predecessor
const RECORDED_LEG_MIN_RATIO = 0.95;        // a driven path is never shorter than the straight line
// OWNER QUESTION (Dec 19 2026): "It is still failing. The question is why???"
// Answer, measured on his own route: the checks above counted POINTS and
// compared ENDS, so a slice with 4 GPS crumbs spread over 22 km passed every one
// of them — it has enough points, it starts at the predecessor, it is longer
// than the straight line — and was kept as "the driven path". It is a GPS GAP,
// not a path, and it draws a dead straight line across the map. Mathew's route
// had exactly that: stop 8 four crumbs over 22.7 km, stop 14 3.4 km, stop 16
// 4.2 km, stop 21 7.5 km between two crumbs. A real trail is a crumb every 20-30
// metres, so the longest allowed jump between two consecutive crumbs is 1 km;
// anything wider is rejected and that leg is drawn by the route's single chain
// call, which costs nothing extra.
const RECORDED_LEG_MAX_GAP_KM = 1;          // a jump wider than this is missing GPS, not road

import { getInterStoreLocationSync, isInterStoreDelivery } from "@/components/utils/interStoreDisplayName";
import { Loader2, RotateCcw } from "lucide-react";
import { useOptimizationEngineMode } from '@/components/utils/serverOptimizationMode';

// ─── HERE Flexible Polyline decode ──────────────────────────────────────────
const HERE_ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const HERE_DECODER = HERE_ALPHA.split('').reduce((acc, c, i) => { acc[c] = i; return acc; }, {});

function decodeHereFlexiblePolyline(encoded) {
  if (!encoded || typeof encoded !== 'string') return [];
  const values = [];
  let current = 0, shift = 0;
  for (const char of encoded) {
    const value = HERE_DECODER[char];
    if (value == null) return [];
    current |= (value & 0x1f) << shift;
    if (value & 0x20) { shift += 5; continue; }
    values.push(current); current = 0; shift = 0;
  }
  if (shift > 0 || values.length < 2 || values[0] !== 1) return [];
  const header = values[1];
  const precision = header & 15;
  const thirdDimension = (header >> 4) & 7;
  const factor = 10 ** precision;
  const dimension = thirdDimension ? 3 : 2;
  const toSigned = (v) => ((v & 1) ? ~(v >> 1) : (v >> 1));
  let lat = 0, lon = 0;
  const coords = [];
  for (let i = 2; i < values.length; i += dimension) {
    lat += toSigned(values[i]); lon += toSigned(values[i + 1]);
    coords.push([lat / factor, lon / factor]);
  }
  return coords;
}

function encodeGooglePolyline(points) {
  const encodeSigned = (v) => {
    let s = v << 1; if (v < 0) s = ~s;
    let out = '';
    while (s >= 0x20) { out += String.fromCharCode((0x20 | (s & 0x1f)) + 63); s >>= 5; }
    return out + String.fromCharCode(s + 63);
  };
  let lastLat = 0, lastLng = 0, encoded = '';
  for (const [lat, lng] of points) {
    const latE5 = Math.round(lat * 1e5), lngE5 = Math.round(lng * 1e5);
    encoded += encodeSigned(latE5 - lastLat) + encodeSigned(lngE5 - lastLng);
    lastLat = latE5; lastLng = lngE5;
  }
  return encoded;
}

/** Decode a standard 1e5 Google-encoded polyline to [lat, lng] pairs. */
function decodeGooglePolyline(encoded) {
  if (!encoded || typeof encoded !== 'string') return [];
  let index = 0, lat = 0, lng = 0;
  const coords = [];
  while (index < encoded.length) {
    let shift = 0, result = 0, b;
    do { b = encoded.charCodeAt(index++) - 63; result += (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
    lat += result & 1 ? ~(result >> 1) : result >> 1;
    shift = 0; result = 0;
    do { b = encoded.charCodeAt(index++) - 63; result += (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
    lng += result & 1 ? ~(result >> 1) : result >> 1;
    coords.push([lat / 1e5, lng / 1e5]);
  }
  return coords;
}

/** Decode a breadcrumb segment polyline. Breadcrumb trails are encoded at
 *  1e7 precision (client encoder in locationBreadcrumbService.jsx; the slicer
 *  backend also encodes at 1e7), while Delivery route polylines are 1e5
 *  (HERE/Google standard). A DIRECT copy of the breadcrumb string into
 *  Delivery.encoded_polyline therefore renders as garbage — it must be
 *  decoded at 1e7 and re-encoded at 1e5 (exactly what the
 *  saveCrumbPolylineToDelivery backend does on manual seal).
 *  Pure-arithmetic zigzag — NO bitwise ops: 1e7 integer values for Edmonton
 *  longitude exceed the 32-bit bitwise-safe range (commit 2959509ef).
 *  Auto-detects legacy 1e5 trails so old records still convert correctly. */
function decodeBreadcrumbPolyline(encoded) {
  if (!encoded || typeof encoded !== 'string') return [];
  let index = 0, lat = 0, lng = 0;
  const rawLats = [], rawLngs = [];
  while (index < encoded.length) {
    let result = 0, multiplier = 1, b;
    do { b = encoded.charCodeAt(index++) - 63; result += (b % 32) * multiplier; multiplier *= 32; } while (b >= 0x20);
    lat += (result % 2 !== 0) ? -((result + 1) / 2) : (result / 2);
    result = 0; multiplier = 1;
    do { b = encoded.charCodeAt(index++) - 63; result += (b % 32) * multiplier; multiplier *= 32; } while (b >= 0x20);
    lng += (result % 2 !== 0) ? -((result + 1) / 2) : (result / 2);
    rawLats.push(lat); rawLngs.push(lng);
  }
  // Robust precision auto-detect (mirrors the slicer backend): skip (0,0)
  // null-island leading points so one bad fix can't flip 1e7 → 1e5 decoding.
  let firstLat = 0;
  for (let i = 0; i < rawLats.length; i++) {
    if (Math.abs(rawLats[i]) > 0 || Math.abs(rawLngs[i]) > 0) { firstLat = rawLats[i]; break; }
  }
  const divisor = Math.abs(firstLat) > 9000000 ? 1e7 : 1e5;
  return rawLats.map((rl, i) => [rl / divisor, rawLngs[i] / divisor]);
}

/** Convert a breadcrumb polyline (1e7) to a Delivery route polyline (1e5).
 *  Drops corrupted points (null-island, out-of-range) so one bad GPS fix can't
 *  poison the saved route. Returns null when nothing usable remains. */
function breadcrumbToDeliveryPolyline(encoded) {
  const pts = decodeBreadcrumbPolyline(encoded);
  if (!pts.length) return null;
  const clean = pts.filter(([lat, lng]) =>
    !(Math.abs(lat) < 0.01 && Math.abs(lng) < 0.01) &&
    Math.abs(lat) <= 85 && Math.abs(lng) <= 180);
  if (!clean.length) return null;
  return encodeGooglePolyline(clean);
}

/** Concatenate two encoded polylines into one (dropping the shared joint point). */
function mergeEncodedPolylines(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  const ca = decodeGooglePolyline(a);
  const cb = decodeGooglePolyline(b);
  if (!ca.length) return cb.length ? b : null;
  if (!cb.length) return a;
  const last = ca[ca.length - 1];
  const rest = (Math.abs(cb[0][0] - last[0]) < 1e-7 && Math.abs(cb[0][1] - last[1]) < 1e-7) ? cb.slice(1) : cb;
  return encodeGooglePolyline(ca.concat(rest));
}

// ── Deviation waypoints (parity with routePolylineGenerator) ────────────────
// Stops may carry `deviation_waypoints` — GPS points recorded by the
// current-leg deviation regen when the driver strayed off the planned leg.
// They are inserted as via waypoints on that stop's inbound leg so the
// Regenerate Polylines button keeps legs snapped to the path actually
// driven. No cap (owner rule Dec 11 2026).
function getDeviationWaypoints(delivery) {
  const raw = Array.isArray(delivery?.deviation_waypoints) ? delivery.deviation_waypoints : [];
  const valid = raw.filter(p => p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng)));
  // TIMESTAMP IS OPTIONAL (owner question Nov 5 2026): "if a route deviation
  // point is missing a time stamp will it be ignored... because if the time
  // stamps are in order then a time stamp should not be necessary." It is
  // never a reason to drop a point — items are stored chronologically, so the
  // stored order is the routes order. Timestamps ONLY re-order the list, and
  // only when EVERY point has a usable one; a missing timestamp in the middle
  // must not jump that point to the front of the chain (which would route the
  // leg backward).
  const allStamped = valid.every(p => {
    const t = p?.timestamp ? new Date(p.timestamp).getTime() : NaN;
    return Number.isFinite(t);
  });
  const ordered = allStamped
    ? [...valid].sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime())
    : valid;
  // OWNER REPORT (Dec 15 2026): "If there are multiple points within a certain
  // range of each other then choose 1 good one. IE: Points for Stop #15. There
  // are 4 that are very close together. only one of these should be used."
  // A single detour recorded as 4 fixes 175-241m apart becomes ONE via, so the
  // chain carries the detour without paying for four near-identical routing
  // points (see deviationViaPicker for the rule).
  return pickDeviationVias(ordered.map(p => ({ lat: Number(p.lat), lon: Number(p.lng), timestamp: p.timestamp || null })));
}

/** Perpendicular distance (km) from a point to a line SEGMENT. */
function pointToSegmentKm(lat, lng, a, b) {
  const toRad = Math.PI / 180;
  const kmPerLat = 111.32;
  const kmPerLng = 111.32 * Math.max(Math.cos(lat * toRad), 0.01);
  const ax = (a[1] - lng) * kmPerLng, ay = (a[0] - lat) * kmPerLat;
  const bx = (b[1] - lng) * kmPerLng, by = (b[0] - lat) * kmPerLat;
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (!len2) return Math.hypot(ax, ay);
  let t = -(ax * dx + ay * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(ax + t * dx, ay + t * dy);
}

/** Nearest distance (km) from a via point to a decoded polyline. */
function pointToPolylineKm(lat, lng, pts) {
  if (!Array.isArray(pts) || pts.length === 0) return Infinity;
  if (pts.length === 1) return pointToSegmentKm(lat, lng, pts[0], pts[0]);
  let best = Infinity;
  for (let i = 0; i < pts.length - 1; i++) {
    const d = pointToSegmentKm(lat, lng, pts[i], pts[i + 1]);
    if (d < best) best = d;
  }
  return best;
}

// OWNER REPORT Nov 5 2026: "when I click the regenerate polylines FAB it is
// supposed to be also inserting the route deviation points as waypoints when
// regenerating the entire routes polyline legs." The vias ARE sent on the ONE
// multi-stop chain call, but a single call carrying every stop of a long route
// can come back with a leg that does not actually honour its `via` (HERE may
// absorb or drop a waypoint, and any leg whose section index shifts after a
// dropped via silently gets the wrong geometry). So the result is VERIFIED:
// each stop with deviation points is measured against its own drawn leg, and a
// leg that misses a via by more than this budget is rebuilt on its own with a
// dedicated origin -> vias -> stop call.
const DEVIATION_VERIFY_KM = 0.15;

/** Build a routing point list with per-stop deviation via chains. */
function buildPointChain(fromPoint, stops, viaFilter = null) {
  const points = [{ lat: fromPoint.lat, lon: fromPoint.lon }];
  const stopIdxs = [];
  const viaCounts = [];
  const deliveryIds = [];
  stops.forEach(sp => {
    // A leg that keeps its recorded trail does not need its deviation vias in
    // the chain — dropping them is what keeps a whole-route call inside the
    // provider's 25-point cap (owner budget: ONE call for a full repolyline).
    const vias = (typeof viaFilter === 'function' && !viaFilter(sp)) ? [] : getDeviationWaypoints(sp.delivery);
    vias.forEach(v => points.push(v));
    viaCounts.push(vias.length);
    stopIdxs.push(points.length);
    deliveryIds.push(sp.deliveryId);
    points.push({ lat: sp.lat, lon: sp.lon });
  });
  return { points, info: { stopIdxs, viaCounts, deliveryIds } };
}

/**
 * Single multi-waypoint HERE Router v8 call.
 * Returns an array of { encoded_polyline, estimated_distance_km, estimated_duration_minutes }
 * — one entry per leg (N points → N-1 legs).
 */
async function callHereMultiStop(points, transportMode, hereApiKey, logCtx = {}, chainInfo = null, polylineProvider = 'here', polylineApiKey = null) {
  const { driverId = null, userName = null } = logCtx || {};
  const valid = (points || []).filter(p => Number.isFinite(p?.lat) && Number.isFinite(p?.lon));
  if (valid.length < 2) return [];

  // Provider comes from Admin Utilities (see the resolve block above); the shared
  // dispatcher handles HERE vs Google, the logging row and the degenerate-leg
  // expansion, so this button can never bypass the configured provider.
  const res = await getMultiStopRouteByProvider(valid, transportMode, {
    provider: polylineProvider,
    polylineApiKey,
    hereApiKey,
    driverId,
    userName,
    logPurpose: `ResetPolylines — ${valid.length - 1} leg(s), mode=${transportMode}`,
  });
  const sections = Array.isArray(res?.sections) ? res.sections : [];

  // Per-leg results: one entry per consecutive point pair, with fallbacks.
  const perLeg = valid.slice(0, -1).map((fromPt, i) => {
    const sec = sections[i] || {};
    let polyline = sec.encoded_polyline || null;
    if (!polyline) {
      const toPt = valid[i + 1];
      polyline = encodeGooglePolyline([[fromPt.lat, fromPt.lon], [toPt.lat, toPt.lon]]);
    }
    return {
      encoded_polyline: polyline,
      estimated_distance_km: sec.estimated_distance_km ?? null,
      estimated_duration_minutes: sec.estimated_duration_minutes ?? null,
    };
  });

  // Legacy mapping (no chain info): caller consumes per-leg entries directly.
  if (!chainInfo) return perLeg;

  // Chain mode: merge each stop's inbound via-chain (deviation waypoints) into
  // a single polyline with summed metrics, so regenerated legs on completed
  // routes respect the path actually driven.
  const { stopIdxs = [], viaCounts = [], deliveryIds = [] } = chainInfo;
  return stopIdxs.map((stopIdx, j) => {
    const viaCount = Number(viaCounts[j]) || 0;
    const chain = perLeg.slice(Math.max(0, stopIdx - 1 - viaCount), stopIdx).filter(Boolean);
    if (!chain.length) {
      return { deliveryId: deliveryIds[j], encoded_polyline: null, estimated_distance_km: null, estimated_duration_minutes: null };
    }
    const encoded = chain.length === 1
      ? (chain[0].encoded_polyline || null)
      : chain.reduce((acc, sec) => mergeEncodedPolylines(acc, sec?.encoded_polyline || null), null);
    const dist = chain.reduce((sum, sec) => sum + (Number(sec?.estimated_distance_km) || 0), 0);
    const dur = chain.reduce((sum, sec) => sum + (Number(sec?.estimated_duration_minutes) || 0), 0);
    return {
      deliveryId: deliveryIds[j],
      encoded_polyline: encoded,
      estimated_distance_km: chain.some(sec => sec?.estimated_distance_km != null) ? Number(dist.toFixed(3)) : null,
      estimated_duration_minutes: chain.some(sec => sec?.estimated_duration_minutes != null) ? Math.ceil(dur) : null,
    };
  });
}

// Pure geometry helpers, exported for verification tests.
export const __polylineTestKit = { pointToSegmentKm, pointToPolylineKm, buildPointChain, getDeviationWaypoints };

// ─── helpers ──────────────────────────────────────────────────────────────────

/** Resolve the destination coords for a delivery record. */
async function resolveStopCoords(delivery, patientMap, storeMap) {
  if (!delivery) return null;

  // Cycling markers carry their own GPS fields
  if (delivery.is_cycling_marker) {
    const lat = Number(delivery.cycling_latitude);
    const lng = Number(delivery.cycling_longitude);
    if (Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0)
      return { latitude: lat, longitude: lng };
    return null;
  }

  // InterStore stops (ISP/ISD) — resolve coords directly from the delivery_id.
  // The delivery_id encodes the phone number identifying the InterStoreLocation.
  // getInterStoreLocationSync handles ISP vs ISD prefix automatically.
  if (!delivery.patient_id && isInterStoreDelivery(delivery.delivery_id)) {
    const loc = getInterStoreLocationSync(delivery.delivery_id);
    if (loc) {
      const lat = Number(loc.store_latitude);
      const lng = Number(loc.store_longitude);
      if (Number.isFinite(lat) && Number.isFinite(lng) && !(lat === 0 && lng === 0))
        return { latitude: lat, longitude: lng };
    }
  }

  // Patient stop
  if (delivery.patient_id) {
    const patient = patientMap.get(delivery.patient_id);
    if (patient?.latitude != null && patient?.longitude != null)
      return { latitude: Number(patient.latitude), longitude: Number(patient.longitude) };
    return null;
  }

  // Pickup / store stop
  const store = storeMap.get(delivery.store_id);
  if (store?.latitude != null && store?.longitude != null)
    return { latitude: Number(store.latitude), longitude: Number(store.longitude) };

  return null;
}

/** Small delay so the browser can paint between API calls. */
const tick = (ms = 250) => new Promise(r => setTimeout(r, ms));

// ─── component ────────────────────────────────────────────────────────────────

export default function ResetPolylinesButton({
  selectedDriverIds = [],
  selectedDate,
  selectedPolylineOption = 'polylines',
  mode = "inline",
  disabled = false,
  className = "",
  appUsers = [],
  onBreadcrumbsReloaded,
}) {
  const [isResetting, setIsResetting] = useState(false);

  // Engine badge (owner directive Oct 16 2026): the regen button follows the
  // same client/server switch as the optimize FAB — blue + 'S' corner badge in
  // server mode, green + 'C' in client mode. Resolves the auth user itself
  // when currentUser isn't passed in.
  const optimizationEngineMode = useOptimizationEngineMode(null);

  const driverIds = useMemo(() => {
    return Array.from(new Set((selectedDriverIds || []).filter(Boolean).filter(id => id !== "all")));
  }, [selectedDriverIds]);

  // ── Breadcrumb coverage badge (sealed/total stops) ─────────────────────────
  // Shows "16/20" under the button — how many of the route's stops already have
  // a sealed breadcrumb path (saved_to_route = true) vs. the total stop count.
  // Full coverage means a regenerate run applies only breadcrumb paths.
  const [coverage, setCoverage] = useState(null); // { sealed, total }
  const driverIdsKey = driverIds.join(',');

  const loadCoverage = useCallback(async () => {
    if (selectedPolylineOption !== 'polylines' || !selectedDate || !driverIdsKey) {
      setCoverage(null);
      return;
    }
    let sealed = 0;
    let total = 0;
    for (const driverId of driverIdsKey.split(',').filter(Boolean)) {
      try {
        const [rawDeliveries, segments] = await Promise.all([
          base44.entities.Delivery.filter(
            { driver_id: driverId, delivery_date: selectedDate },
            'stop_order',
            5000
          ).catch(() => []),
          (async () => {
            // Offline DB first for speed, API fallback
            try {
              const offlineSegs = await offlineDB.getByCompoundIndex(
                offlineDB.STORES.DELIVERY_BREADCRUMBS,
                'date_driver',
                [selectedDate, driverId]
              );
              if (offlineSegs && offlineSegs.length) return offlineSegs;
            } catch (_) {}
            return await base44.entities.DeliveryBreadcrumbs.filter({
              driver_id: driverId,
              delivery_date: selectedDate,
            }).catch(() => []);
          })(),
        ]);
        const stops = (rawDeliveries || []).filter(d => d && d.status !== 'cancelled');
        total += stops.length;
        // Match by linked_delivery_id first (stable across stop_order renumbers,
        // Oct 2 2026 fix); legacy segments with no linked id fall back to stop_order.
        const sealedSegs = (segments || []).filter(seg => seg && seg.encoded_polyline && seg.stop_order !== -1 && seg.saved_to_route === true);
        const sealedDeliveryIds = new Set(sealedSegs.filter(seg => seg.linked_delivery_id).map(seg => seg.linked_delivery_id));
        const sealedOrders = new Set(sealedSegs.filter(seg => !seg.linked_delivery_id).map(seg => Number(seg.stop_order)));
        sealed += stops.filter(d => sealedDeliveryIds.has(d.id) || sealedOrders.has(Number(d.stop_order))).length;
      } catch (_) {}
    }
    setCoverage({ sealed, total });
  }, [selectedPolylineOption, selectedDate, driverIdsKey]);

  useEffect(() => { loadCoverage(); }, [loadCoverage]);

  // Live-refresh the coverage badge when a breadcrumb gets sealed to a stop
  // (PolylineViewer's "auto-save" / manual save actions) — only when the
  // saved crumb's driver + date match what this button is currently showing,
  // so an admin sealing a crumb on the Admin Utilities page immediately
  // bumps the dashboard's sealed/total count without a manual refresh.
  useEffect(() => {
    const handler = (e) => {
      const detail = e?.detail || {};
      if (!detail.driverId || !detail.deliveryDate) return;
      const driverMatch = driverIdsKey.split(',').filter(Boolean).includes(detail.driverId);
      const dateMatch = detail.deliveryDate === selectedDate;
      if (driverMatch && dateMatch) loadCoverage();
    };
    window.addEventListener('breadcrumbSavedToDelivery', handler);
    return () => window.removeEventListener('breadcrumbSavedToDelivery', handler);
  }, [driverIdsKey, selectedDate, loadCoverage]);

  // ── WebSocket-driven refresh (OTHER devices) ─────────────────────────────
  // realtimeSync subscribes to DeliveryBreadcrumbs and re-dispatches each WS
  // event as 'realtimeUpdate_DeliveryBreadcrumbs'. When a breadcrumb seal
  // (saved_to_route) lands from ANOTHER device, refresh the coverage badge
  // here too — debounced so a bulk seal pass (one event per stop) coalesces
  // into a single coverage reload.
  useEffect(() => {
    let timer = null;
    const schedule = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { timer = null; loadCoverage(); }, 750);
    };
    const handler = (e) => {
      const d = e?.detail?.data || {};
      const drivers = driverIdsKey.split(',').filter(Boolean);
      const driverMatch = d.driver_id && drivers.includes(d.driver_id);
      const dateMatch = d.delivery_date === selectedDate;
      if (driverMatch && dateMatch) schedule();
    };
    window.addEventListener('realtimeUpdate_DeliveryBreadcrumbs', handler);
    return () => {
      window.removeEventListener('realtimeUpdate_DeliveryBreadcrumbs', handler);
      if (timer) clearTimeout(timer);
    };
  }, [driverIdsKey, selectedDate, loadCoverage]);

  // ── MODE B: Breadcrumb slicing ────────────────────────────────────────────
  const runBreadcrumbMode = async (driverId) => {
    // 1. Pull fresh records so consolidateBreadcrumbs sees the latest master timeline
    const onlineBreadcrumbs = await base44.entities.DeliveryBreadcrumbs.filter({
      driver_id: driverId,
      delivery_date: selectedDate,
    });
    if (Array.isArray(onlineBreadcrumbs) && onlineBreadcrumbs.length > 0) {
      await offlineDB.bulkSave(offlineDB.STORES.DELIVERY_BREADCRUMBS, onlineBreadcrumbs);
    }

    // 2. Re-slice all stops from the master trail (does NOT touch delivery polylines)
    const response = await base44.functions.invoke('consolidateBreadcrumbs', {
      driver_id: driverId,
      delivery_date: selectedDate,
    });
    const result = response?.data || response || {};
    if (!result.success && !result.skipped) {
      throw new Error(result.error || 'Breadcrumb resegmentation failed');
    }

    // 3. Sync fresh slices back to offline DB
    const freshSegments = await base44.entities.DeliveryBreadcrumbs.filter({
      driver_id: driverId,
      delivery_date: selectedDate,
    });
    if (Array.isArray(freshSegments) && freshSegments.length > 0) {
      await offlineDB.bulkSave(offlineDB.STORES.DELIVERY_BREADCRUMBS, freshSegments);
    }

    // 4. Reload breadcrumbs into map state (UI-only, no DB write)
    try {
      const reloaded = await loadBreadcrumbsForDriver(driverId, selectedDate, appUsers);
      onBreadcrumbsReloaded?.(driverId, reloaded);
    } catch (_) {}

    return result;
  };

  // ── MODE A: Pure polyline regeneration (three passes) ────────────────────
  const runPolylineMode = async (driverId) => {
    // ── Fetch all data needed for coordinate resolution ──────────────────────
    const [rawDeliveries, driverAppUsers] = await Promise.all([
      base44.entities.Delivery.filter(
        { driver_id: driverId, delivery_date: selectedDate },
        'stop_order',
        5000
      ),
      base44.entities.AppUser.filter({ user_id: driverId }, '-updated_date', 1),
    ]);

    let deliveries = (rawDeliveries || []).filter(Boolean);
    if (deliveries.length === 0) {
      throw new Error('No route stops found for this driver and date');
    }

    // Sort deliveries by committed stop_order. `Number(a.stop_order) || 0` used
    // to send a stop with NO order (a freshly created cycling marker) to the
    // FRONT of the chain, which drew every leg from the wrong neighbour. A stop
    // without a usable order now trails in creation order instead, and Step 0's
    // repair pass gives it a real position before anything is drawn.
    const orderKey = (d) => {
      const n = Number(d?.stop_order);
      return Number.isFinite(n) && n > 0 ? n : Number.MAX_SAFE_INTEGER;
    };
    const sortByRoute = (list) => [...list].sort((a, b) => {
      const oa = orderKey(a);
      const ob = orderKey(b);
      if (oa !== ob) return oa - ob;
      return String(a?.created_date || '').localeCompare(String(b?.created_date || ''));
    });
    let sorted = sortByRoute(deliveries);

    // ── Breadcrumb coverage check ──────────────────────────────────────────
    // Fetch breadcrumb segments FIRST. If EVERY stop on this driver's route
    // already has a sealed breadcrumb segment (saved_to_route = true with a
    // polyline), the actual driven path IS the route — apply only the
    // breadcrumb polylines and skip HERE polyline regeneration entirely.
    // OWNER BUG (Oct 2 2026): this fetch accepted an EMPTY IDB result as a
    // valid answer and never fell back to the API — unlike the coverage-badge
    // fetch above (loadCoverage), which explicitly checks `.length` first.
    // Breadcrumbs sync onto the DRIVER's device, not every admin/dispatcher
    // browser clicking Reset — so on an admin machine the local IDB for this
    // driver's breadcrumbs is routinely empty/stale, silently leaving
    // breadcrumbSegments=[] with no error. Pass 3 then has nothing to apply,
    // so the full HERE regen (Pass 1) is all that's left — exactly the
    // "clears the already-saved paths" symptom, even though the 22/32
    // coverage badge (safe fetch) showed the real sealed count correctly.
    let breadcrumbSegments = [];
    try {
      const offlineSegs = await offlineDB.getByCompoundIndex(
        offlineDB.STORES.DELIVERY_BREADCRUMBS,
        'date_driver',
        [selectedDate, driverId]
      );
      if (offlineSegs && offlineSegs.length) breadcrumbSegments = offlineSegs;
    } catch (_) { /* fall through to API below */ }
    if (!breadcrumbSegments.length) {
      try {
        breadcrumbSegments = await base44.entities.DeliveryBreadcrumbs.filter({
          driver_id: driverId,
          delivery_date: selectedDate,
        });
      } catch (_2) {}
    }

    // Sealed = non-master-timeline segments confirmed as the authoritative
    // driven path for a stop (they override any regenerated polyline).
    const masterStopOrder = -1;
    const sealedBreadcrumbs = (breadcrumbSegments || []).filter(seg =>
      seg &&
      seg.encoded_polyline &&
      seg.stop_order !== masterStopOrder &&
      seg.saved_to_route === true
    );
    // OWNER BUG (Oct 2 2026): matching sealed breadcrumbs to deliveries by
    // stop_order alone breaks the moment stop_order gets renumbered after the
    // segment was sealed (repairStopOrders runs after ANY stop edit/delete/
    // create/optimization) — the saved path then either attaches to the WRONG
    // delivery now sitting at that number, or finds no match at all and the
    // full HERE regeneration below silently overwrote/cleared it. Match by
    // the stable linked_delivery_id first; only legacy pre-migration segments
    // (no linked_delivery_id) fall back to stop_order.
    const sealedByDeliveryId = new Map(sealedBreadcrumbs.filter(seg => seg.linked_delivery_id).map(seg => [seg.linked_delivery_id, seg]));
    const sealedByStopOrder = new Map(sealedBreadcrumbs.filter(seg => !seg.linked_delivery_id).map(seg => [Number(seg.stop_order), seg]));

    // Capture seal→delivery matches BEFORE the stop_order repair below. Legacy
    // sealed segments carry PRE-repair stop_orders — they can ONLY be matched
    // against the pre-repair numbering. Matching after the repair would attach
    // a legacy seal to whatever delivery now sits at its old number.
    const sealedMatchByDeliveryId = new Map();
    for (const d of sorted) {
      const seg = sealedByDeliveryId.get(d.id) || sealedByStopOrder.get(Number(d.stop_order));
      if (seg) sealedMatchByDeliveryId.set(d.id, seg);
    }

    // True orphans: legacy (un-linked) sealed records whose stop_order matches
    // NO delivery in the PRE-repair numbering — the delivery they belonged to
    // is gone (deleted). Delete them now (slicer orphan-cleanup parity) so the
    // delivery that inherits that number after the repair can never be
    // mis-attached to a dead leg.
    const matchedSegIds = new Set([...sealedMatchByDeliveryId.values()].map(seg => seg.id));
    for (const seg of sealedByStopOrder.values()) {
      if (matchedSegIds.has(seg.id)) continue;
      console.warn(`[ResetPolylinesButton] deleting orphaned sealed segment stop_order=${seg.stop_order} (no matching delivery)`);
      base44.entities.DeliveryBreadcrumbs.delete(seg.id).catch(() => {});
    }

    // ── STEP 0: repair the stop_order sequence (owner directive, Oct 2 2026)
    // Close gaps (e.g. 1-22, 24-33 → clean 1-32) so the regenerated legs chain
    // correctly. repairStopOrders sorts finished stops by actual_delivery_time
    // 1..K, cycling markers included, and only writes changed stop_orders.
    try {
      const repair = await base44.functions.invoke('repairStopOrders', {
        driverId,
        deliveryDate: selectedDate,
      });
      if (repair?.success && repair.repairs > 0 && Array.isArray(repair.repairedDeliveries) && repair.repairedDeliveries.length) {
        console.log(`[ResetPolylinesButton] Step 0 — repaired ${repair.repairs} stop_order(s)`);
        const repaired = repair.repairedDeliveries.filter(Boolean);
        if (repaired.length) {
          deliveries = repaired;
          sorted = sortByRoute(repaired);
        } else {
          // Repair wrote new orders but returned no list — re-read so the chain
          // is built on the committed order, not the pre-repair one. This is
          // why a second run used to "somehow" draw the legs correctly.
          const fresh = await base44.entities.Delivery.filter(
            { driver_id: driverId, delivery_date: selectedDate }, 'stop_order', 5000
          ).catch(() => null);
          if (fresh && fresh.length) {
            deliveries = fresh.filter(Boolean);
            sorted = sortByRoute(deliveries);
          }
        }
        console.log(`[ResetPolylinesButton] Step 0 — order now ${sorted.map(d => orderKey(d) === Number.MAX_SAFE_INTEGER ? '?' : orderKey(d)).join(',')}`);
      }
    } catch (err) {
      console.warn('[ResetPolylinesButton] Step 0 stop_order repair failed:', err?.message || err);
    }

    // ── Legacy migration: re-anchor matched sealed records to the (possibly
    // new) stop_order and stamp linked_delivery_id, so every future match is
    // renumber-proof and the breadcrumb DB stays consistent with the route.
    const deliveryById = new Map(sorted.map(d => [d.id, d]));
    const migratedSegs = [];
    for (const [deliveryId, seg] of sealedMatchByDeliveryId) {
      const d = deliveryById.get(deliveryId);
      if (!d) continue;
      const newOrder = Number(d.stop_order);
      if (Number(seg.stop_order) !== newOrder || !seg.linked_delivery_id) {
        migratedSegs.push({ ...seg, stop_order: newOrder, linked_delivery_id: deliveryId });
        base44.entities.DeliveryBreadcrumbs.update(seg.id, {
          stop_order: newOrder,
          linked_delivery_id: deliveryId,
        }).catch(() => {});
      }
    }
    if (migratedSegs.length) {
      offlineDB.bulkSave(offlineDB.STORES.DELIVERY_BREADCRUMBS, migratedSegs).catch(() => {});
    }

    // Id-keyed lookup — immune to the renumber that just happened above.
    const findSealedFor = (delivery) => sealedMatchByDeliveryId.get(delivery.id) || sealedByDeliveryId.get(delivery.id) || null;
    // Route stops needing a polyline: every non-cancelled stop on the route.
    const routeStops = sorted.filter(d => d.status !== 'cancelled');
    const allStopsSealed = routeStops.length > 0 && routeStops.every(d => !!findSealedFor(d));
    if (allStopsSealed) {
      console.log(`[ResetPolylinesButton] all ${routeStops.length} route stops have sealed breadcrumb segments — breadcrumb-only mode`);
    } else {
      const sealedCount = routeStops.filter(d => !!findSealedFor(d)).length;
      console.log(`[ResetPolylinesButton] breadcrumb coverage ${sealedCount}/${routeStops.length} stops — full polyline regeneration`);
    }

    // Gather all patient_ids and store_ids we need
    const patientIds = [...new Set(deliveries.map(d => d.patient_id).filter(Boolean))];
    const storeIds = [...new Set(deliveries.map(d => d.store_id).filter(Boolean))];

    const [patients, stores] = await Promise.all([
      patientIds.length > 0
        ? base44.entities.Patient.filter({ id: { $in: toValidRecordIds(patientIds) } }, undefined, 5000).catch(() => [])
        : Promise.resolve([]),
      storeIds.length > 0
        ? base44.entities.Store.filter({ id: { $in: storeIds } }, undefined, 500).catch(() => [])
        : Promise.resolve([]),
    ]);

    const patientMap = new Map((patients || []).filter(Boolean).map(p => [p.id, p]));
    const storeMap = new Map((stores || []).filter(Boolean).map(s => [s.id, s]));
    const driverAppUser = driverAppUsers?.[0] || null;
    const driverUserName = driverAppUser?.user_name || null;
    const polylineLogCtx = { driverId, userName: driverUserName };

    // Home position as route origin for pass 1
    const homePosition = (() => {
      const lat = Number(driverAppUser?.home_latitude);
      const lon = Number(driverAppUser?.home_longitude);
      if (Number.isFinite(lat) && Number.isFinite(lon) && lat !== 0 && lon !== 0)
        return { latitude: lat, longitude: lon };
      return null;
    })();

    // Get HERE API key (skipped in breadcrumb-only mode)
    let hereApiKey = null;
    if (!allStopsSealed) {
      try { hereApiKey = await getOrFetchHereApiKey(); } catch (_) {}
    }

    // ── POLYLINE PROVIDER FROM ADMIN UTILITIES (owner rule, Dec 1 2026) ──────
    // "Any sequencing and polyline generation always uses the Admin Utilities
    // settings for the API keys." This button used to call HERE Router directly,
    // so with the polylines slot set to Google it still spent HERE quota and drew
    // with the wrong provider. The provider now comes from the settings, and a
    // Google slot runs with no HERE key at all.
    let polylineProvider = 'here';
    let polylineApiKey = null;
    if (!allStopsSealed) {
      try {
        const _cfg = await getOrFetchPolylineConfig();
        polylineProvider = _cfg?.provider || 'here';
        polylineApiKey = _cfg?.apiKey || null;
      } catch (_cfgErr) {
        console.warn('[ResetPolylines] polyline config resolve failed, using HERE:', _cfgErr?.message || _cfgErr);
      }
    }
    const _polyAvailable = (polylineProvider === 'google' && !!polylineApiKey) || !!hereApiKey;
    console.log(`[ResetPolylines] polyline provider=${polylineProvider}, ready=${_polyAvailable}`);

    // Collect updates — we'll batch-write at the end of each pass
    const pendingUpdates = new Map(); // deliveryId → partial update object

    const mergeUpdate = (id, fields) => {
      pendingUpdates.set(id, { ...(pendingUpdates.get(id) || {}), ...fields });
    };
    // EVERY leg this button writes is stamped with the stop_order it was drawn
    // FOR (the w285 invariant: a stored leg is valid only when
    // polyline_from_order === stop_order). The button used to write geometry and
    // leave the old stamp in place, so a renumbered route kept stamps like
    // from_order 6 on stop 1 (Mathew's Dec 18 route, Dec 19 2026 report) and every
    // downstream audit read the fresh legs as orphans and redrew them again.
    const mergeLeg = (id, stopOrder, fields) => {
      const ord = Number(stopOrder);
      mergeUpdate(id, { ...fields, polyline_from_order: Number.isFinite(ord) && ord > 0 ? ord : null });
    };

    // Full breadcrumb coverage — apply ONLY the sealed driven paths.
    if (allStopsSealed) {
      for (const d of routeStops) {
        const seg = findSealedFor(d);
        if (!seg) continue;
        // Breadcrumb (1e7) must be converted to Delivery precision (1e5) —
        // a direct copy renders as garbage (owner-confirmed corruption).
        const deliveryPoly = breadcrumbToDeliveryPolyline(seg.encoded_polyline);
        if (!deliveryPoly) continue;
        // A sliver is not a driven path — leave the leg alone rather than blanking it.
        if (decodeGooglePolyline(deliveryPoly).length < RECORDED_LEG_MIN_POINTS) {
          console.warn(`[ResetPolylinesButton] sealed slice for stop ${d.stop_order} has too few points — kept the existing leg`);
          continue;
        }
        mergeLeg(d.id, d.stop_order, {
          encoded_polyline: deliveryPoly,
          ...(seg.transport_mode ? { transport_mode: seg.transport_mode } : {}),
        });
      }
    }

    // ── PASS 1: Driving baseline — SINGLE multi-waypoint HERE call ──────────
    // Build ordered point list: home (if set) + all stops in stop_order.
    // One API call covers every leg. Cycling legs will be overwritten in Pass 2.
    // SKIPPED in breadcrumb-only mode (all stops already sealed).
    if (allStopsSealed) {
      console.log(`[ResetPolylinesButton] skipping PASS 1 — all stops sealed with breadcrumbs`);
    } else {
      console.log(`[ResetPolylinesButton] PASS 1 — driving baseline, ${sorted.length} stops (1 API call)`);
    }

    // ── ONE DRIVING CALL FOR THE WHOLE ROUTE (owner directive Dec 14 2026):
    // "The repolyline FAB should be calling the entire route via Driving mode,
    // then call each cycling loop. So for Robert with 2 cycling loops it should
    // have just been 3 calls not 5."
    //
    // This button REPOLYLINES, it does not optimize. It used to hand the active
    // route to rxServerRouteOptimizer first and then patch the completed legs
    // client-side, which spent the server engine's own Google calls (one per
    // mode group: driving plus each cycling loop) ON TOP of this button's own
    // calls, so a two-loop route cost 5 instead of 3. The server call is gone:
    // Pass 1 draws every stop in committed order with ONE driving call and
    // Pass 2 overwrites each cycling loop with ONE cycling call, which is the
    // whole API budget for a completed route. Nothing here sequences, renumbers
    // or rewrites stop_order, eta or isNextDelivery.
    const deviationMisses = [];  // legs the router drew without their deviation (report only)
    const originMisses = [];      // legs whose first point is not their predecessor (report only)
    let deviationViasTotal = 0;   // deviation via points handed to the router

    // ── RECORDED-FIRST LEGS + ROUTED RUNS (owner report Dec 15 2026) ────────
    // "the repolyline FAB is still doing 5 hits to the API for the repolylining
    // on Roberts route... It should do it this way: 1) Polyline the entire route
    // - Driving 2) Polyline Cycling Loop 1 3) Polyline Cycling Loop 2. This will
    // significantly reduce the API calls."
    //
    // The pass SHAPE was already one drive plus one per loop (w161). The five
    // hits were arithmetic, not shape: this route carries 32 stops and 33
    // recorded deviation points, so the single drive chain was 66 routing
    // points, and Google Directions caps ONE request at 25 points — the backend
    // split it into 3 requests and the two loops added 2 more. No pass shape can
    // fit 66 points into one Google request.
    //
    // What does fit: a FINISHED stop already carries the path the driver
    // actually drove as its own breadcrumb slice, and that slice contains its
    // deviation points by definition. So a finished stop whose trail is sane
    // takes its leg from the trail (ZERO API calls) and only legs that were
    // never driven — or whose trail is unusable — are routed. On Robert's route
    // that is 30 of 32 legs free, the two unusable ones cost one call each, and
    // the loops cost nothing because their legs are recorded too.
    const _ptKm = (a, b) => {
      const dLat = (Number(b[0]) - Number(a[0])) * 111.32;
      const dLon = (Number(b[1]) - Number(a[1])) * 111.32 * Math.max(Math.cos(((Number(a[0]) + Number(b[0])) / 2) * Math.PI / 180), 0.01);
      return Math.hypot(dLat, dLon);
    };

    // Every recorded slice for this route, keyed both ways: the slicer links by
    // delivery id, a legacy slice only carries stop_order. The master timeline
    // (stop_order -1) is never a leg.
    const _rawByDeliveryId = new Map();
    const _rawByStopOrder = new Map();
    (breadcrumbSegments || []).forEach(seg => {
      if (!seg?.encoded_polyline) return;
      const ord = Number(seg.stop_order);
      if (ord === -1) return;
      if (seg.linked_delivery_id) _rawByDeliveryId.set(String(seg.linked_delivery_id), seg);
      if (Number.isFinite(ord) && ord > 0) _rawByStopOrder.set(ord, seg);
    });
    const _findRawSeg = (d) => _rawByDeliveryId.get(String(d.id)) || _rawByStopOrder.get(Number(d.stop_order)) || null;

    // Stop coordinates, resolved once. Local lookup only — no API call.
    const _coordsById = new Map();
    await Promise.all(sorted.filter(d => d.status !== 'cancelled').map(async d => {
      try {
        const c = await resolveStopCoords(d, patientMap, storeMap);
        if (c) _coordsById.set(d.id, c);
      } catch (_) { /* leave unresolved — that leg gets routed */ }
    }));

    // Where each stop's leg must START: its predecessor in committed order, or
    // the home/store origin for the first leg. Used to prove a recorded slice is
    // really this stop's driven path and not a sliver from somewhere else.
    const _orderedForTrail = sorted.filter(d => d.status !== 'cancelled');
    const _prevPointById = new Map();
    _orderedForTrail.forEach((d, i) => {
      const prev = i > 0 ? _orderedForTrail[i - 1] : null;
      const pc = prev ? _coordsById.get(prev.id) : null;
      const pt = pc
        ? [Number(pc.latitude), Number(pc.longitude)]
        : (homePosition ? [Number(homePosition.latitude), Number(homePosition.longitude)] : null);
      _prevPointById.set(d.id, pt && Number.isFinite(pt[0]) && Number.isFinite(pt[1]) ? pt : null);
    });

    // Recorded legs: only a stop that was actually driven has a driven path.
    const _recordedLegs = new Map(); // deliveryId → { polyline, transportMode, lengthKm }
    const _recordedRejects = [];
    for (const d of sorted) {
      if (d.status === 'cancelled') continue;
      const status = String(d.status || '').toLowerCase();
      if (status !== 'completed' && status !== 'failed') continue;
      const seg = _findRawSeg(d);
      if (!seg) continue;
      const polyline = breadcrumbToDeliveryPolyline(seg.encoded_polyline); // 1e7 → 1e5, junk dropped
      if (!polyline) { _recordedRejects.push({ order: Number(d.stop_order) || null, why: 'undecodable slice' }); continue; }
      const pts = decodeGooglePolyline(polyline);
      if (pts.length < RECORDED_LEG_MIN_POINTS) { _recordedRejects.push({ order: Number(d.stop_order) || null, why: `slice has only ${pts.length} point(s) — a sliver, not a driven path` }); continue; }
      let lenKm = 0;
      let maxGapKm = 0;
      for (let i = 1; i < pts.length; i += 1) {
        const gapKm = _ptKm(pts[i - 1], pts[i]);
        lenKm += gapKm;
        if (gapKm > maxGapKm) maxGapKm = gapKm;
      }
      if (lenKm > RECORDED_LEG_MAX_KM) { _recordedRejects.push({ order: Number(d.stop_order) || null, why: `slice is ${lenKm.toFixed(0)}km long` }); continue; }
      if (maxGapKm > RECORDED_LEG_MAX_GAP_KM) { _recordedRejects.push({ order: Number(d.stop_order) || null, why: `slice jumps ${maxGapKm.toFixed(2)}km between crumbs — GPS gap, not a driven path` }); continue; }
      const c = _coordsById.get(d.id);
      if (c && Number.isFinite(Number(c.latitude))) {
        const endKm = _ptKm(pts[pts.length - 1], [Number(c.latitude), Number(c.longitude)]);
        if (endKm > RECORDED_LEG_END_TOLERANCE_KM) { _recordedRejects.push({ order: Number(d.stop_order) || null, why: `slice ends ${endKm.toFixed(1)}km from the stop` }); continue; }
        // START + LENGTH proof (Dec 19 2026): the slice must begin where the leg
        // begins and cover at least the straight-line distance to its stop.
        const prevPt = _prevPointById.get(d.id);
        if (prevPt) {
          const startKm = _ptKm(pts[0], prevPt);
          if (startKm > RECORDED_LEG_START_TOLERANCE_KM) { _recordedRejects.push({ order: Number(d.stop_order) || null, why: `slice starts ${startKm.toFixed(1)}km from its predecessor` }); continue; }
          const straightKm = _ptKm(prevPt, [Number(c.latitude), Number(c.longitude)]);
          if (lenKm < straightKm * RECORDED_LEG_MIN_RATIO) { _recordedRejects.push({ order: Number(d.stop_order) || null, why: `slice is ${lenKm.toFixed(2)}km but the leg is ${straightKm.toFixed(2)}km — shorter than the straight line` }); continue; }
        }
      }
      _recordedLegs.set(d.id, {
        polyline,
        transportMode: seg.transport_mode || d.transport_mode || 'driving',
        lengthKm: lenKm,
        stopOrder: Number(d.stop_order) || null,
      });
    }
    for (const [id, leg] of _recordedLegs) {
      mergeLeg(id, leg.stopOrder, {
        encoded_polyline: leg.polyline,
        ...(leg.transportMode ? { transport_mode: leg.transportMode } : {}),
      });
    }
    if (_recordedLegs.size) {
      console.log(`[ResetPolylinesButton] recorded-first — ${_recordedLegs.size}/${sorted.length} leg(s) taken from the driven trail (0 API calls)`);
    }
    if (_recordedRejects.length) {
      console.warn(`[ResetPolylinesButton] ${_recordedRejects.length} recorded slice(s) unusable, those legs get routed:`, _recordedRejects.slice(0, 6));
    }

    // Stops inside a cycling loop span are drawn by PASS 2 with cycling geometry,
    // so the drive pass must not pay for them as well.
    const _cyclingMarkersOrdered = sorted.filter(d => d.is_cycling_marker);
    const _loopInteriorIds = new Set();
    _cyclingMarkersOrdered.forEach(m => {
      if (!(m.delivery_notes || '').toLowerCase().includes('start')) return;
      const end = _cyclingMarkersOrdered.find(e =>
        (e.delivery_notes || '').toLowerCase().includes('end') && Number(e.stop_order) > Number(m.stop_order));
      if (!end) return;
      sorted.forEach(d => {
        const ord = Number(d.stop_order);
        if (ord > Number(m.stop_order) && ord <= Number(end.stop_order)) _loopInteriorIds.add(d.id);
      });
    });

    const _orderedRouteStops = sorted.filter(d => d.status !== 'cancelled');
    // Contiguous runs of legs that still need routing, in committed order.
    const _routedRuns = [];
    let _runAcc = [];
    _orderedRouteStops.forEach(d => {
      const covered = _recordedLegs.has(d.id) || _loopInteriorIds.has(d.id);
      if (covered) { if (_runAcc.length) { _routedRuns.push(_runAcc); _runAcc = []; } }
      else _runAcc.push(d);
    });
    if (_runAcc.length) _routedRuns.push(_runAcc);
    const _routedLegCount = _routedRuns.reduce((n, r) => n + r.length, 0);

    let _providerRequests = 0;
    let _apiCalls = 0;
    // Google Directions takes 25 points per request (origin + 23 waypoints +
    // destination), so the backend splits a longer chain and every split is a
    // billed call. Counted here so the toast reports the real budget.
    const _googleChunks = (nPoints) => Math.max(1, Math.ceil((Math.max(nPoints, 2) - 1) / 24));

    // One provider request for one contiguous run of legs.
    const _routeRun = async (run, originPoint, tag, mode = 'driving', opts = {}) => {
      // OWNER BUDGET (Dec 19 2026): "On Mathews route it should have only hit
      // the API 1 time for a full route repolyline." The run was split into one
      // provider request per contiguous gap of trail-less legs, so a gappy GPS
      // trail (8 gaps after w373 stopped accepting slivers) cost 6 calls. The
      // whole route now rides ONE chain and keepTrail leaves every leg that
      // already holds a valid driven slice exactly as it is, so the single call
      // only supplies the gaps.
      const keepTrail = opts.keepTrail === true;
      const trailCovered = (id) => keepTrail && _recordedLegs.has(String(id));
      const stopPoints = run.map(d => {
        const c = _coordsById.get(d.id);
        return c ? { lat: Number(c.latitude), lon: Number(c.longitude), deliveryId: d.id, delivery: d } : null;
      }).filter(Boolean);
      if (stopPoints.length === 0) return;
      if (!originPoint && stopPoints.length < 2) return;
      const _viaFilter = keepTrail ? (sp => !trailCovered(sp.deliveryId)) : null;
      let chain = originPoint
        ? buildPointChain(originPoint, stopPoints, _viaFilter)
        : buildPointChain(stopPoints[0], stopPoints.slice(1), _viaFilter);
      // ONE CALL IS THE BUDGET, so when the deviation vias of the gap legs would
      // push the chain past the provider's 25-point cap (a 23-stop route with 4
      // vias is 28 points = 2 billed calls), the vias give way: a leg that was
      // never driven is better served by one call than by two.
      if (keepTrail && polylineProvider === 'google' && _googleChunks(chain.points.length) > 1) {
        const _noVias = () => false;
        const _slim = originPoint
          ? buildPointChain(originPoint, stopPoints, _noVias)
          : buildPointChain(stopPoints[0], stopPoints.slice(1), _noVias);
        if (_googleChunks(_slim.points.length) < _googleChunks(chain.points.length)) {
          console.log(`[ResetPolylinesButton] chain ${chain.points.length} pts would need ${_googleChunks(chain.points.length)} calls — dropping gap-leg deviation vias to stay at ${_googleChunks(_slim.points.length)}`);
          chain = _slim;
        }
      }
      const deviaTotal = chain.info.viaCounts.reduce((sum, n) => sum + n, 0);
      deviationViasTotal += deviaTotal;
      const _chunks = polylineProvider === 'google' ? _googleChunks(chain.points.length) : 1;
      _providerRequests += 1;
      _apiCalls += _chunks;
      console.log(`[ResetPolylinesButton] ${tag} — ${stopPoints.length} leg(s), ${chain.points.length} routing points (${deviaTotal} deviation via(s)) → 1 provider request, ${_chunks} ${polylineProvider} call(s)`);
      try {
        const results = await callHereMultiStop(chain.points, mode, hereApiKey, polylineLogCtx, chain.info, polylineProvider, polylineApiKey);
        const drawnByStop = [];
        results.forEach((r, j) => {
          if (!r?.deliveryId || !r?.encoded_polyline) return;
          // A driven slice that passed the w373 sanity checks is the real path —
          // the chain's geometry must never replace it.
          if (trailCovered(r.deliveryId)) return;
          drawnByStop[j] = { deliveryId: r.deliveryId, polyline: r.encoded_polyline, dist: r.estimated_distance_km, dur: r.estimated_duration_minutes };
          mergeLeg(r.deliveryId, stopPoints[j]?.delivery?.stop_order, {
            encoded_polyline: r.encoded_polyline,
            transport_mode: mode,
            ...(r.estimated_distance_km != null ? { estimated_distance_km: r.estimated_distance_km } : {}),
            ...(r.estimated_duration_minutes != null ? { estimated_duration_minutes: r.estimated_duration_minutes } : {}),
          });
        });

        // ── LEG ORIGIN VERIFICATION (no extra API calls) ──────────────────
        // Owner report Dec 14 2026: after a repolyline, stop #16 originated
        // from #14 instead of #15 and #15 from #17 instead of #14, and a
        // SECOND run drew them correctly. That is a chain-order defect, so
        // every drawn leg is now measured against the point it should start
        // from (its predecessor in the chain, or home for the first leg).
        // Measurement only — nothing is re-requested, the button stays at one
        // driving call plus one per cycling loop.
        const originMismatches = [];
        stopPoints.forEach((sp, j) => {
          const drawn = drawnByStop[j];
          if (!drawn?.polyline) return;
          const pts = decodeGooglePolyline(drawn.polyline);
          if (pts.length < 2) return;
          const prev = j === 0 ? originPoint : stopPoints[j - 1];
          if (!prev || !Number.isFinite(Number(prev.lat)) || !Number.isFinite(Number(prev.lon))) return;
          const km = Math.hypot(Number(pts[0][0]) - Number(prev.lat), Number(pts[0][1]) - Number(prev.lon)) * 111;
          if (km > 0.3) {
            originMismatches.push({
              stopOrder: Number(sp.delivery?.stop_order) || null,
              prevOrder: j === 0 ? 'home' : (Number(stopPoints[j - 1]?.delivery?.stop_order) || null),
              km: Number(km.toFixed(2)),
            });
          }
        });
        if (originMismatches.length) {
          console.warn(`[ResetPolylinesButton] ${originMismatches.length} leg(s) drawn from the wrong origin:`, originMismatches);
          originMisses.push(...originMismatches);
        }

        // ── DEVIATION VIA VERIFICATION (no extra API calls) ───────────────
        // The vias ride the SAME single chain call that draws the route. This
        // pass only MEASURES the result: every stop with recorded deviation
        // points is compared against its own drawn leg, and a leg that misses
        // a point by more than DEVIATION_VERIFY_KM is reported. Nothing here
        // re-requests a leg, so the button stays at ONE driving call (+ ONE
        // cycling call when the route has a loop), which is the owner's API
        // budget for a completed route.
        const offenders = [];
        // Indexed by stopPoints (the array the chain was actually built from) —
        // a run can be shorter than the route when a stop's coords could not be
        // resolved, so pairing them by position would verify the wrong leg.
        stopPoints.forEach((sp, j) => {
          const d = sp.delivery;
          const vias = getDeviationWaypoints(d);
          if (!vias.length) return;
          const drawn = drawnByStop[j];
          if (!drawn?.polyline) return;
          const pts = decodeGooglePolyline(drawn.polyline);
          if (pts.length < 2) return;
          const worst = vias.reduce((max, v) => Math.max(max, pointToPolylineKm(v.lat, v.lon, pts)), 0);
          if (worst > DEVIATION_VERIFY_KM) offenders.push({ deliveryId: d.id, vias, worst, idx: j });
        });
        // OWNER DIRECTIVE Nov 5 2026: "Roberts route today should only hit the
        // API 2x, once for the entire route (Driving) then a second time just
        // for the cycling route." So the verification never spends an extra
        // HERE call — a leg that misses its via is REPORTED (console + toast),
        // not re-requested. The vias were handed to the router in the SAME
        // single call that drew the route: zero additional API hits.
        if (offenders.length) {
          offenders.sort((a, b) => b.worst - a.worst);
          deviationMisses.push(...offenders.map(o => ({ deliveryId: o.deliveryId, worstKm: Number(o.worst.toFixed(2)) })));
          console.warn(`[ResetPolylinesButton] ${offenders.length} leg(s) drawn without their deviation point (worst ${offenders[0].worst.toFixed(2)}km) — reported only, no extra API call`);
        }
      } catch (err) {
        console.warn(`[ResetPolylinesButton] Pass 1 multi-stop HERE call failed:`, err?.message || err);
      }
    };

    // ── PASS 1: the drive over every leg that still needs routing ────────────
    // ONE chain for the WHOLE drive (loop interiors excluded, they are PASS 2),
    // never one request per gap. Owner budget: a full route repolyline is ONE
    // provider call; the recorded trail still wins wherever it is valid.
    if (!allStopsSealed && _polyAvailable) {
      if (_routedLegCount === 0) {
        console.log('[ResetPolylinesButton] Pass 1 — every leg came from the driven trail, no routing call needed');
      } else {
        const _driveStops = _orderedRouteStops.filter(d => !_loopInteriorIds.has(d.id));
        const _firstDriveIdx = _driveStops.length ? _orderedRouteStops.findIndex(d => d.id === _driveStops[0].id) : -1;
        const _pred = _firstDriveIdx > 0 ? _orderedRouteStops[_firstDriveIdx - 1] : null;
        const _pc = _pred ? _coordsById.get(_pred.id) : null;
        const originPoint = _pc
          ? { lat: Number(_pc.latitude), lon: Number(_pc.longitude) }
          : (homePosition ? { lat: homePosition.latitude, lon: homePosition.longitude } : null);
        console.log(`[ResetPolylinesButton] Pass 1 — whole-route chain, ${_routedLegCount} of ${_orderedRouteStops.length} leg(s) need routing`);
        await _routeRun(_driveStops, originPoint, 'Pass 1 (driving, whole route)', 'driving', { keepTrail: true });
      }
    }

    // ── PASS 2: Cycling loop patching — ONE call per loop that still needs it ─
    // Find Start/End marker pairs and re-polyline each loop in a single call
    // (bicycle mode). A loop whose legs all came from the driven trail costs
    // nothing; only its unrouted legs are requested.
    const cyclingMarkers = sorted.filter(d => d.is_cycling_marker);

    if (!allStopsSealed && cyclingMarkers.length >= 2 && _polyAvailable) {
      const startMarkers = cyclingMarkers.filter(m =>
        (m.delivery_notes || '').toLowerCase().includes('start')
      );
      const endMarkers = cyclingMarkers.filter(m =>
        (m.delivery_notes || '').toLowerCase().includes('end')
      );

      console.log(`[ResetPolylinesButton] PASS 2 — ${startMarkers.length} cycling loop(s)`);

      for (const startMarker of startMarkers) {
        const matchingEnd = endMarkers.find(e =>
          Number(e.stop_order) > Number(startMarker.stop_order)
        );
        if (!matchingEnd) continue;

        const loopStops = sorted.filter(d =>
          Number(d.stop_order) >= Number(startMarker.stop_order) &&
          Number(d.stop_order) <= Number(matchingEnd.stop_order) &&
          d.status !== 'cancelled'
        );
        if (loopStops.length < 2) continue;

        const needsRouting = loopStops.filter(d => !_recordedLegs.has(d.id));
        if (needsRouting.length === 0) {
          console.log(`[ResetPolylinesButton] Pass 2 — loop ${startMarker.stop_order}→${matchingEnd.stop_order}: all ${loopStops.length} leg(s) recorded, no call`);
          continue;
        }

        // Contiguous runs of the loop's unrouted legs, each chained from the
        // stop before it inside the loop (the loop entry is the start marker).
        const runs = [];
        let acc = [];
        loopStops.forEach(d => {
          if (_recordedLegs.has(d.id)) { if (acc.length) { runs.push(acc); acc = []; } }
          else acc.push(d);
        });
        if (acc.length) runs.push(acc);

        for (const run of runs) {
          const idx = loopStops.findIndex(d => d.id === run[0].id);
          const pred = idx > 0 ? loopStops[idx - 1] : null;
          const pc = pred ? _coordsById.get(pred.id) : null;
          const originPoint = pc ? { lat: Number(pc.latitude), lon: Number(pc.longitude) } : null;
          await _routeRun(run, originPoint, `Pass 2 (cycling loop ${startMarker.stop_order}→${matchingEnd.stop_order})`, 'cycling');
        }
      }
    } else {
      console.log(`[ResetPolylinesButton] PASS 2 — no cycling markers found, skipping`);
    }

    // ── PASS 3: Breadcrumb override ─────────────────────────────────────────
    // For any DeliveryBreadcrumbs record where saved_to_route is falsy,
    // overwrite the delivery's encoded_polyline with the actual breadcrumb path
    // and mark saved_to_route = true on the breadcrumb record.
    console.log(`[ResetPolylinesButton] PASS 3 — breadcrumb override`);

    // Breadcrumb segments were fetched up front for the coverage check — reuse.
    // pendingBreadcrumbs = sealed, non-master-timeline segments with a polyline.
    // These are breadcrumbs already confirmed as the authoritative path for a
    // stop — they override the driving baseline polyline written in Pass 1.
    const pendingBreadcrumbs = sealedBreadcrumbs;

    console.log(`[ResetPolylinesButton] Pass 3 — ${pendingBreadcrumbs.length} unsaved breadcrumb segments to apply`);

    const breadcrumbsToSeal = [];

    for (const d of sorted) {
      if (d.status === 'cancelled') continue;
      // Id-keyed match (pre-repair capture) — stable across stop_order renumbers.
      const seg = findSealedFor(d);
      if (!seg) continue;

      // Breadcrumb (1e7) must be converted to Delivery precision (1e5) —
      // a direct copy renders as garbage (owner-confirmed corruption).
      const deliveryPoly = breadcrumbToDeliveryPolyline(seg.encoded_polyline);
      if (!deliveryPoly) continue;
      // Same sliver rule: a 1-2 point sealed slice must not overwrite a real leg.
      if (decodeGooglePolyline(deliveryPoly).length < RECORDED_LEG_MIN_POINTS) {
        console.warn(`[ResetPolylinesButton] Pass 3 — sealed slice for stop ${d.stop_order} is a sliver, keeping the routed leg`);
        continue;
      }

      mergeLeg(d.id, d.stop_order, {
        encoded_polyline: deliveryPoly,
        ...(seg.transport_mode ? { transport_mode: seg.transport_mode } : {}),
      });

      breadcrumbsToSeal.push(seg);
    }

    // ── PASS 4: COVERAGE AUDIT — no stop may be left without a leg ───────────
    // OWNER RULES (Dec 16 2026): "The only two rules for polyline generation
    // should be if a route has been reoptimized then it should get all the active
    // stops repolyline. If the route is complete and the repolyline button is
    // clicked then all stops should either be read polyline according to the
    // current rules and then updated from the saved breadcrumb encoded polylines
    // unless all the stops in that driver's route have saved breadcrumbs then we
    // just update from the breadcrumbs only. There shouldn't be any kind of rules
    // that says skip this stop during polyline generation."
    // Every earlier pass can leave a gap: a loop interior waits for PASS 2 and
    // gets nothing when its end marker is missing, a stop whose coordinates do
    // not resolve is dropped from its chain, a provider run can fail, and with no
    // provider key PASS 1 never runs at all. This audit closes every one of those:
    // anything still uncovered is routed in its own contiguous run from its real
    // predecessor, and if that is impossible it is drawn straight from that
    // predecessor so the map never shows a hole. Zero extra cost when the earlier
    // passes already covered the route (the normal case).
    const _coveredIds = new Set(pendingUpdates.keys());
    const _missingStops = _orderedRouteStops.filter(d => !_coveredIds.has(d.id));
    if (_missingStops.length) {
      const _orderIndex = new Map(_orderedRouteStops.map((d, i) => [d.id, i]));
      const _runs = [];
      let _acc = [];
      _missingStops
        .slice()
        .sort((a, b) => (_orderIndex.get(a.id) ?? 0) - (_orderIndex.get(b.id) ?? 0))
        .forEach((d) => {
          const idx = _orderIndex.get(d.id) ?? 0;
          const prevIdx = _acc.length ? (_orderIndex.get(_acc[_acc.length - 1].id) ?? -2) : -2;
          if (_acc.length && idx !== prevIdx + 1) { _runs.push(_acc); _acc = []; }
          _acc.push(d);
        });
      if (_acc.length) _runs.push(_acc);

      if (!allStopsSealed && _polyAvailable) {
        for (const run of _runs) {
          const firstIdx = _orderIndex.get(run[0].id) ?? 0;
          const predecessor = firstIdx > 0 ? _orderedRouteStops[firstIdx - 1] : null;
          const pc = predecessor ? _coordsById.get(predecessor.id) : null;
          const originPoint = pc
            ? { lat: Number(pc.latitude), lon: Number(pc.longitude) }
            : (homePosition ? { lat: homePosition.latitude, lon: homePosition.longitude } : null);
          const mode = run.some(d => String(d.transport_mode || '').toLowerCase() === 'cycling') ? 'cycling' : 'driving';
          await _routeRun(run, originPoint, 'Pass 4 (coverage)', mode);
        }
      }

      // Anything the router could not draw (no key, provider failure, no
      // coordinates) is closed with a straight line from its predecessor. A
      // straight leg is honest geometry; a missing one is the hole he reported.
      const _straightDrawn = [];
      const _stillMissing = [];
      const _keptExisting = [];
      for (const d of _missingStops) {
        if (pendingUpdates.has(d.id)) continue;
        // A stop that already holds geometry has no hole: never overwrite a real
        // leg with a straight line just because this run could not route it.
        if (d.encoded_polyline) { _keptExisting.push(Number(d.stop_order) || null); continue; }
        const idx = _orderIndex.get(d.id) ?? 0;
        const predecessor = idx > 0 ? _orderedRouteStops[idx - 1] : null;
        const pc = predecessor ? _coordsById.get(predecessor.id) : null;
        const c = _coordsById.get(d.id);
        if (!c || !Number.isFinite(Number(c.latitude))) { _stillMissing.push(Number(d.stop_order) || null); continue; }
        const from = pc
          ? [Number(pc.latitude), Number(pc.longitude)]
          : (homePosition ? [Number(homePosition.latitude), Number(homePosition.longitude)] : null);
        if (!from) { _stillMissing.push(Number(d.stop_order) || null); continue; }
        const straight = encodeGooglePolyline([from, [Number(c.latitude), Number(c.longitude)]]);
        mergeLeg(d.id, d.stop_order, {
          encoded_polyline: straight,
          transport_mode: String(d.transport_mode || 'driving').toLowerCase() === 'cycling' ? 'cycling' : 'driving',
        });
        _straightDrawn.push(Number(d.stop_order) || null);
      }
      if (_straightDrawn.length) {
        console.warn(`[ResetPolylinesButton] coverage — ${_straightDrawn.length} stop(s) drawn straight from their predecessor (no routing available): ${_straightDrawn.join(', ')}`);
      }
      if (_keptExisting.length) {
        console.log(`[ResetPolylinesButton] coverage — ${_keptExisting.length} stop(s) kept their existing leg (this run could not route them): ${_keptExisting.join(', ')}`);
      }
      if (_stillMissing.length) {
        console.warn(`[ResetPolylinesButton] coverage — ${_stillMissing.length} stop(s) have no resolvable coordinates, so no leg can be drawn: ${_stillMissing.join(', ')}`);
      }
      const _finalCovered = _orderedRouteStops.filter(d => pendingUpdates.has(d.id)).length;
      console.log(`[ResetPolylinesButton] coverage — ${_finalCovered}/${_orderedRouteStops.length} stop(s) now carry a leg (${_missingStops.length} were missing after the passes)`);
    } else {
      console.log(`[ResetPolylinesButton] coverage — all ${_orderedRouteStops.length} stop(s) carry a leg`);
    }

    // One line the owner can read in the console: where the legs came from and
    // exactly what the run cost in provider calls.
    console.log(`[ResetPolylinesButton] summary — ${_recordedLegs.size} leg(s) from the driven trail, ${_routedLegCount} leg(s) routed, ${_recordedRejects.length} unusable trail(s), ${_providerRequests} provider request(s) = ${_apiCalls} API call(s)`);

    // ── WRITE BATCH: push all delivery updates ────────────────────────────
    const updateEntries = Array.from(pendingUpdates.entries());
    console.log(`[ResetPolylinesButton] Writing ${updateEntries.length} delivery updates`);

    if (updateEntries.length > 0) {
      // OWNER DIRECTIVE (Oct 16 2026): commit ALL regeneration updates in ONE
      // silent bulk (single-broadcast pattern) + ONE route_commit marker.
      // Previously chunks of 10 user-scoped Delivery.update calls broadcast a
      // WS event PER STOP — every device (including this one) re-rendered the
      // route after each chunk as the legs landed, which the owner saw as the
      // polylines "reverting 3-4 times and recovering" and the UI updating
      // after nearly every polyline was saved. Now: zero WS events from the
      // commit, one marker broadcast, and the single UI update below is the
      // ONLY thing the user sees.
      const { commitDeliveryUpdatesSilently, fireRouteCommitMarker } = await import('@/components/utils/routeCommitMarker');
      const committed = await commitDeliveryUpdatesSilently(
        updateEntries.map(([id, data]) => ({ id, data }))
      );
      console.log(`[ResetPolylinesButton] silent bulk committed ${committed}/${updateEntries.length} updates (single broadcast via marker)`);
      if (committed > 0) {
        const _markerId = updateEntries[0][0];
        await fireRouteCommitMarker(_markerId, committed).catch(() => {});
      }
    }

    // No sealing needed — Pass 3 only reads already-sealed (saved_to_route=true) records.

    // ── Sync fresh deliveries to offline DB and dispatch UI update ────────
    const freshDeliveries = await base44.entities.Delivery.filter(
      { driver_id: driverId, delivery_date: selectedDate },
      'stop_order',
      5000
    ).catch(() => []);

    if ((freshDeliveries || []).length > 0) {
      await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, freshDeliveries);
    }

    window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
      detail: {
        driverId,
        deliveryDate: selectedDate,
        triggeredBy: 'resetPolylines_complete',
        freshDeliveries: freshDeliveries || undefined,
        deliveries: freshDeliveries || undefined,
        fullReplacement: false,
        immediate: true,
        preserveLocalState: false,
      }
    }));

    return {
      deliveriesUpdated: updateEntries.length,
      breadcrumbsSealed: breadcrumbsToSeal.length,
      deviationVias: deviationViasTotal,
      deviationMisses: deviationMisses.length,
      originMisses: originMisses.length,
      originMissDetail: originMisses.slice(0, 5),
      // API accounting for the owner: a leg taken from the driven trail costs
      // nothing, and each provider request can still split into several Google
      // calls when its chain is longer than Google's 25-point cap.
      recordedLegs: _recordedLegs.size,
      routedLegs: _routedLegCount,
      recordedRejects: _recordedRejects.length,
      providerRequests: _providerRequests,
      apiCalls: _apiCalls,
    };
  };

  // ── Main handler ──────────────────────────────────────────────────────────
  const handleReset = async () => {
    if (isResetting || disabled || driverIds.length === 0 || !selectedDate) return;

    setIsResetting(true);
    smartRefreshManager.pause();
    window.dispatchEvent(new CustomEvent('polylineGenerationStarted', { detail: { isRegenerate: true } }));

    const isBreadcrumbMode = selectedPolylineOption === 'breadcrumbs';
    const breadcrumbResults = [];
    const polylineResults = [];

    try {
      for (const driverId of driverIds) {
        try {
          if (isBreadcrumbMode) {
            // ── Mode B: Breadcrumb slicing only ─────────────────────────
            const result = await runBreadcrumbMode(driverId);
            breadcrumbResults.push({
              driverId,
              stopsSliced: Number(result?.stops_sliced || 0),
              stopsSkipped: Number(result?.stops_skipped || 0),
              skipped: !!result?.skipped,
              skipReason: result?.reason || null,
            });
          } else {
            // ── Mode A: Three-pass polyline regeneration ─────────────────
            const result = await runPolylineMode(driverId);
            polylineResults.push(result || {});
            console.log(`[ResetPolylinesButton] Mode A complete for ${driverId}:`, result);
          }
        } catch (err) {
          console.warn(`[ResetPolylinesButton] Failed for driver ${driverId}:`, err?.message || err);
          toast({
            title: 'Polyline regeneration failed',
            description: err?.message || 'An error occurred.',
            variant: 'destructive',
          });
        }

        // Brief pause between drivers
        if (driverIds.length > 1) await tick(500);
      }

      if (isBreadcrumbMode) {
        const totalSliced = breadcrumbResults.reduce((s, r) => s + r.stopsSliced, 0);
        const totalSkipped = breadcrumbResults.reduce((s, r) => s + r.stopsSkipped, 0);
        const allSkipped = breadcrumbResults.every(r => r.skipped);
        toast({
          title: allSkipped ? 'No master timeline found' : 'Breadcrumb resegmentation complete',
          description: allSkipped
            ? 'No master GPS timeline record exists for this driver/date.'
            : `${totalSliced} stop${totalSliced === 1 ? '' : 's'} resegmented • ${totalSkipped} skipped`,
        });
      } else {
        // OWNER REPORT Nov 5 2026: the FAB is expected to route the recorded
        // deviation points, so it now REPORTS what it did with them instead of
        // silently swallowing the count.
        const viasUsed = polylineResults.reduce((sum, r) => sum + (Number(r?.deviationVias) || 0), 0);
        const missed = polylineResults.reduce((sum, r) => sum + (Number(r?.deviationMisses) || 0), 0);
        const badOrigin = polylineResults.reduce((sum, r) => sum + (Number(r?.originMisses) || 0), 0);
        const legs = polylineResults.reduce((sum, r) => sum + (Number(r?.deliveriesUpdated) || 0), 0);
        const fromTrail = polylineResults.reduce((sum, r) => sum + (Number(r?.recordedLegs) || 0), 0);
        const routed = polylineResults.reduce((sum, r) => sum + (Number(r?.routedLegs) || 0), 0);
        const apiCalls = polylineResults.reduce((sum, r) => sum + (Number(r?.apiCalls) || 0), 0);
        toast({
          title: 'Polylines regenerated',
          description: `${legs} leg${legs === 1 ? '' : 's'} updated`
            + ` • ${fromTrail} from the driven trail, ${routed} routed`
            + ` • ${apiCalls} API call${apiCalls === 1 ? '' : 's'}`
            + (viasUsed ? ` • ${viasUsed} deviation waypoint${viasUsed === 1 ? '' : 's'} routed` : ' • no deviation points recorded')
            + (missed ? ` • ${missed} leg${missed === 1 ? '' : 's'} did not follow its deviation` : '')
            + (badOrigin ? ` • ${badOrigin} leg${badOrigin === 1 ? '' : 's'} started from the wrong stop (run it again to confirm)` : ''),
        });
      }
    } finally {
      smartRefreshManager.restart();
      setIsResetting(false);
      window.dispatchEvent(new CustomEvent('routeOptimizationComplete', { detail: { source: 'reset_polylines' } }));
      loadCoverage(); // refresh the sealed/total badge
    }
  };

  if (mode === "fab") {
    return (
      <Button
        onClick={handleReset}
        disabled={disabled || isResetting || driverIds.length === 0}
        title="Reset and update all polylines"
        aria-label="Reset and update all polylines"
        data-immersive-keep="true"
        className={`relative inline-flex items-center justify-center h-10 w-10 rounded-lg shadow-2xl p-0 transition-all duration-200 ${
          optimizationEngineMode === 'server'
            ? 'bg-blue-600 hover:bg-blue-700'
            : 'bg-emerald-600 hover:bg-emerald-700'
        } ${className}`}
        style={{ pointerEvents: "auto", touchAction: "manipulation" }}
      >
        {isResetting
          ? <Loader2 className="w-5 h-5 text-white animate-spin" />
          : <RotateCcw className="w-5 h-5 text-white" />}
        {!isResetting && (
          <span className={`absolute top-0.5 left-0.5 font-bold text-[10px] pointer-events-none ${
            optimizationEngineMode === 'server' ? 'text-blue-100' : 'text-emerald-100'
          }`}>
            {optimizationEngineMode === 'server' ? 'S' : 'C'}
          </span>
        )}
      </Button>
    );
  }

  const showCoverage = selectedPolylineOption === 'polylines' && coverage && coverage.total > 0;
  const coverageComplete = coverage && coverage.sealed === coverage.total;

  return (
    <div className="flex flex-col items-center select-none">
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={handleReset}
        disabled={disabled || isResetting || driverIds.length === 0}
        className={`relative h-8 gap-2 ${className} ${
          optimizationEngineMode === 'server' ? 'text-blue-600' : 'text-emerald-600'
        } bg-surface`} style={{ borderColor: optimizationEngineMode === 'server' ? 'var(--border-blue-400, #60a5fa)' : 'var(--border-emerald-400, #34d399)' }}
        title={showCoverage
          ? `Refresh polylines — ${coverage.sealed}/${coverage.total} stops saved from breadcrumbs (${optimizationEngineMode === 'server' ? 'server' : 'client'} engine)`
          : `Refresh polylines (${optimizationEngineMode === 'server' ? 'server' : 'client'} engine)`}
      >
        {isResetting
          ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
          : <RotateCcw className="w-3.5 h-3.5" />}
        {!isResetting && (
          <span className={`absolute top-0.5 left-1 font-bold text-[9px] pointer-events-none ${
            optimizationEngineMode === 'server' ? 'text-blue-500' : 'text-emerald-500'
          }`}>
            {optimizationEngineMode === 'server' ? 'S' : 'C'}
          </span>
        )}
      </Button>
      {showCoverage && (
        <span
          className={`text-[9px] leading-none font-medium mt-0.5 whitespace-nowrap ${coverageComplete ? 'text-emerald-600' : 'text-slate-400'}`}
          title={`${coverage.sealed} of ${coverage.total} route stops saved from breadcrumbs`}
        >
          {coverage.sealed}/{coverage.total}
        </span>
      )}
    </div>
  );
}