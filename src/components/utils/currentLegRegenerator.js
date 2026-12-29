/**
 * currentLegRegenerator — scoped deviation recovery for the CURRENT leg only.
 *
 * Built Sep 17 2026 at the owner's request: when route deviation is detected,
 * regenerate ONLY the current leg (origin → live GPS → next stop) instead of
 * re-running the full coordinator (which re-cut every remaining leg's polyline
 * with a multi-stop Directions call). One two-to-three point Directions call,
 * one single-delivery write — much quicker than the full-route re-render.
 *
 * What it mirrors from clientRouteEngine (single source of truth for both):
 *   - Polyline origin: most recent finished stop (time-based sort:
 *     actual_delivery_time || updated_date || created_date), else driver home.
 *     NEVER the live GPS as origin.
 *   - Live-GPS via-point: injected right after the origin when the driver is
 *     off the anchor (> 100m from origin) — the leg bends through the driver's
 *     actual position; the next stop's ETA/distance use the GPS→stop portion
 *     only (generateRoutePolylines handles the via split + stitch).
 *   - Winter-mode duration padding + provider resolution: both live inside
 *     generateRoutePolylines / the key stores — no duplication here.
 *
 * SPLICE MODE (owner directive Dec 11 2026) — the default whenever the exit
 * breadcrumb is available: the leg already stored for the stop is kept verbatim
 * up to the vertex where the driver left it, one fresh two-point segment is
 * pulled from that vertex to the stop, and the two are joined with
 * mergeGooglePolylines into a single encoded polyline. The driven geometry is
 * never re-routed (no U-turns, no there-and-back spurs through vias), the join
 * sits on an exact vertex instead of a raw GPS fix, and the forward request has
 * no waypoints so Google returns alternatives and the saved 'shortest'
 * preference applies. The via-chain path below still runs when no exit
 * breadcrumb is available (trail unavailable, driver long off-route).
 *
 * What it deliberately does NOT touch: stop_order, status, isNextDelivery, and
 * every OTHER stop's polyline/ETA. Those remain as the last full optimization
 * left them (still valid — the route sequence didn't change, the driver just
 * took a detour). The next full regen (completion, FAB, route finish) refreshes
 * everything as usual.
 *
 * Maps API usage log: passes logPurpose so the call shows up as
 * 'Route Deviation (Google Directions) — Current Route Leg' instead of the
 * generic 'Polyline generation' label.
 */
import { edmontonNowMinutes } from './albertaTime';
import { base44 } from '@/api/base44Client';
import { resolvePolylineOrigin } from './polylineOriginRules';
import { haversineKm } from './geoUtils';
import { generateRoutePolylines, decodeGooglePolyline, encodeGooglePolyline, mergeGooglePolylines } from './routePolylineGenerator';
import { getDeliveryCoords, getLatestFinishedDelivery } from './clientRouteEngine';
import { polylineEndPoint } from '../../../base44/functions/rxServerRouteOptimizer/routeRules.js';
import { getOrFetchRoutingKey } from './routingKeyStore';
import { getOrFetchHereApiKey } from './hereApiKeyStore';
import { getOrFetchPolylineConfig } from './polylineKeyStore';
import { updateDelivery } from './entityMutations';
import { findDeviationExitPoint } from './routeDeviationDetector';
import { getRecentTrailPoints } from './locationBreadcrumbService';

export const DEVIATION_REGEN_LOG_PURPOSE = 'Route Deviation (Google Directions) — Current Route Leg';

// ── Deviation waypoint persistence (Sep 17 2026) ────────────────────────────
// Each successful current-leg deviation regen records the driver's position at
// the deviation onto the stop's `deviation_waypoints`. Later polyline regenerations
// (manual re-optimization mid-route, admin regenerate on completed routes) insert
// these as via waypoints via generateRoutePolylines so the leg stays snapped to
// the path actually driven instead of reverting to the theoretical route.
// OWNER RULE (Dec 11 2026): no cap. Every deviation point recorded on this
// leg is kept, so a leg with seven deviations still draws all seven stretches
// the driver actually drove instead of the provider's shortcut between the
// survivors. Dedupe stays: a point within 100 m of one already recorded adds
// nothing to the geometry.
const DEVIATION_DEDUPE_KM = 0.1;       // skip points within 100m of an existing one
// A recorded deviation point must be genuinely OFF the leg. Anything this close to
// the leg's own origin is where the driver is standing before he pulls away, not a
// deviation (see buildUpdatedDeviationWaypoints).
const DEVIATION_ORIGIN_MIN_KM = 0.15;

const gpsPointLat = (gps) => Number(gps.latitude);
const gpsPointLon = (gps) => Number(gps.longitude);

// Index of the decoded vertex closest to a coordinate. Used by the splice to
// land the join on an EXACT point of the stored leg instead of on a raw GPS fix
// that can sit a lane over. Returns -1 when nothing is finite.
const nearestVertexIndex = (pts, lat, lng) => {
  if (!Array.isArray(pts) || !pts.length) return -1;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return -1;
  let bestIdx = -1;
  let bestKm = Infinity;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (!p || !Number.isFinite(Number(p[0])) || !Number.isFinite(Number(p[1]))) continue;
    const d = haversineKm(lat, lng, Number(p[0]), Number(p[1]));
    if (d < bestKm) { bestKm = d; bestIdx = i; }
  }
  return bestIdx;
};

function buildUpdatedDeviationWaypoints(existingWaypoints, gps, exitPoint = null, anchors = null) {
  const existing = (Array.isArray(existingWaypoints) ? existingWaypoints : [])
    .filter((p) => p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng)));
  // DEVIATION EXIT ANCHOR (owner Oct 22 2026): the regen fires once the driver
  // is already threshold (200m) + check-interval past the actual turn-off, so
  // anchoring on the live GPS alone left the redrawn leg leaving the old route
  // 'two blocks' late. When the breadcrumb trail gives us the true exit (last
  // point still on the old polyline), record BOTH — exit first (chronological),
  // then the live position. The generator chains them: origin → exit → GPS →
  // stop, so the new leg leaves the old route exactly where the driver did.
  const additions = [];
  if (exitPoint && Number.isFinite(Number(exitPoint.lat)) && Number.isFinite(Number(exitPoint.lng))) {
    additions.push({ lat: Number(exitPoint.lat), lng: Number(exitPoint.lng), timestamp: exitPoint.timestamp || new Date().toISOString() });
  }
  additions.push({ lat: gpsPointLat(gps), lng: gpsPointLon(gps), timestamp: new Date().toISOString() });
  const next = [...existing];
  for (const add of additions) {
    // OWNER REPORT (Dec 29 2026): "when I created the cycling markers there seems
    // to have been a deviation point created at the cycling route start marker
    // before or after it was completed or created... And I see this also happening
    // with the start button as well." A point at (or beside) the leg's OWN ORIGIN
    // is not a deviation: the driver has not left yet, and the generator chains
    // origin -> via -> GPS -> stop, so a via sitting on the origin bends the drawn
    // leg back through it (Robert's 11:00 stop carried a via 3 m from its own leg
    // start, 4 m from the cycling start marker, stamped 12 min before he completed
    // that marker). The live-GPS via already had a >100 m gate at the call site;
    // this builder was bypassing it. Same for the destination: a point on the stop
    // adds no geometry.
    if (anchors) {
      const o = anchors.origin || null;
      const d = anchors.stop || null;
      if (o && Number.isFinite(Number(o.lat)) && Number.isFinite(Number(o.lon ?? o.lng))
        && haversineKm(Number(add.lat), Number(add.lng), Number(o.lat), Number(o.lon ?? o.lng)) <= DEVIATION_ORIGIN_MIN_KM) continue;
      if (d && Number.isFinite(Number(d.lat)) && Number.isFinite(Number(d.lng))
        && haversineKm(Number(add.lat), Number(add.lng), Number(d.lat), Number(d.lng)) <= DEVIATION_DEDUPE_KM) continue;
    }
    const near = next.some((p) => haversineKm(Number(p.lat), Number(p.lng), Number(add.lat), Number(add.lng)) <= DEVIATION_DEDUPE_KM);
    if (!near) next.push(add);
  }
  return next;
}

// ── Edmonton wall-clock helpers (mirror clientRouteEngine's parse/format) ──
const parseTimeToMinutes = (t) => {
  if (!t) return null;
  let s = String(t).trim();
  if (s.includes('T')) s = s.split('T')[1] || s; // ISO strings → wall-clock part
  const m = /^(\d{1,2}):(\d{2})/.exec(s);
  if (!m) return null;
  const h = Number(m[1]), min = Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(min) || h > 23 || min > 59) return null;
  return h * 60 + min;
};

const formatMinutesToTime = (mins) => {
  const m = ((Math.round(mins) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};

// SHARED Alberta rule (albertaTime): Intl America/Denver is an hour behind
// after the Nov 1 2026 fall-back Alberta did not take.
const edmontonNowMinutesLocal = () => {
  try { return edmontonNowMinutes(); } catch (_) { return 0; }
};

/**
 * Regenerate the current leg only.
 *
 * @param {Object} params
 * @param {Object} params.nextStop       The in-flight stop being headed to (en_route/in_transit)
 * @param {Object} params.gps           { latitude, longitude } — the driver's live position
 * @param {Array}  params.deliveries     Today's driver+date deliveries (for the finished-stop origin)
 * @param {Array}  [params.patients=[]]  Patient records (coord resolution)
 * @param {Array}  [params.stores=[]]    Store records (coord resolution)
 * @param {Array}  [params.appUsers=[]]  AppUser records (driver home / travel mode / name)
 * @param {string} params.driverId
 * @returns {Promise<{success:boolean, reason?:string, updatedDelivery?:Object}>}
 */
// Single-flight per stop: the deviation monitor, the mis-anchor healer and the
// route optimizer could all ask for the same leg within a second of each other,
// which produced the owner's "two Google calls, clears then redraws, then
// redraws again" flicker (Oct 30 2026). One request per leg at a time; callers
// that arrive mid-flight share the in-progress result instead of paying again.
const _inFlightLegRegens = new Map();

export async function regenerateCurrentLegPolyline(params) {
  const key = `${params?.driverId || ''}:${params?.nextStop?.id || ''}`;
  const existing = _inFlightLegRegens.get(key);
  if (existing) {
    console.log(`[currentLegRegenerator] dedup — a regen for stop ${params?.nextStop?.stop_order} is already in flight, joining it`);
    return existing;
  }
  const run = (async () => {
    try {
      return await _regenCurrentLegPolylineInner(params);
    } finally {
      _inFlightLegRegens.delete(key);
    }
  })();
  _inFlightLegRegens.set(key, run);
  return run;
}

async function _regenCurrentLegPolylineInner({
  nextStop,
  gps,
  deliveries,
  patients = [],
  stores = [],
  appUsers = [],
  driverId,
}) {
  if (!nextStop?.id || !gps || !Number.isFinite(Number(gps.latitude)) || !Number.isFinite(Number(gps.longitude))) {
    return { success: false, reason: 'missing_next_stop_or_gps' };
  }

  const patientMap = new Map((patients || []).filter(Boolean).map((p) => [p.id, p]));
  const storeMap = new Map((stores || []).filter(Boolean).map((s) => [s.id, s]));
  const driverAppUser = (appUsers || []).find((au) => au?.user_id === driverId) || null;

  // ── Resolve the next stop's coordinates ────────────────────────────────────
  const stopCoords = getDeliveryCoords(nextStop, patientMap, storeMap);
  if (!stopCoords) {
    console.warn('[currentLegRegenerator] could not resolve next stop coords — skipping');
    return { success: false, reason: 'unresolved_stop_coords' };
  }

  // ── Polyline origin: last finished stop → driver home (mirrors the engine) ──
  const latestFinished = getLatestFinishedDelivery(deliveries);
  const latestFinishedCoords = latestFinished ? getDeliveryCoords(latestFinished, patientMap, storeMap) : null;
  // Oct 22 2026 fix: leg vias are only valid midway points when recorded AFTER
  // this origin completed — older points from previous legs made the regenerated
  // leg route backward through the driver's earlier path.
  const originCompletedAt = latestFinished?.actual_delivery_time || null;
  // OWNER REPORT (Oct 28 2026): this path could pick a finished stop that sits
  // AT the next stop's own location, producing stop -> vias -> stop round
  // trips. resolvePolylineOrigin skips any finished stop at the destination.
  // OWNER REPORT (Nov 27 2026, Shirley Myers): the current leg was drawn from the
  // CYCLING START MARKER through the Collingwood pickup to her stop, although the
  // pickup was the stop he had just finished. resolvePolylineOrigin sorts finished
  // stops by TIME and takes the newest, so the pickup WAS first in line — but its
  // coordinates only resolved through `storeMap`, which does not always carry the
  // pickup's store here, so it was skipped and the next-newest finished stop (the
  // marker) became the origin. A finished stop always knows where it ended: its
  // own stored polyline end is the origin of record. Same hardening the engine got
  // on Nov 20 (pickPolylineOrigin's polylineEndPoint fallback).
  const _resolveOriginCoords = (d) => {
    const direct = getDeliveryCoords(d, patientMap, storeMap);
    if (direct) return direct;
    const fromPoly = polylineEndPoint(d);
    if (fromPoly) {
      console.debug(`[currentLegRegenerator] origin coords for ${String(d?.id || '').slice(0, 8)} came from its own polyline end (store/patient lookup missed)`);
      return { lat: Number(fromPoly.lat), lng: Number(fromPoly.lng) };
    }
    return null;
  };
  const _pick = resolvePolylineOrigin({
    finishedDeliveries: deliveries,
    resolveCoords: _resolveOriginCoords,
    homePosition: (driverAppUser?.home_latitude != null && driverAppUser?.home_longitude != null)
      ? { lat: Number(driverAppUser.home_latitude), lon: Number(driverAppUser.home_longitude) } : null,
    firstTargetCoords: { lat: Number(stopCoords.lat), lon: Number(stopCoords.lng) },
    gpsPosition: { lat: Number(gps.latitude), lon: Number(gps.longitude) },
    log: (msg) => console.debug(`[currentLegRegenerator] origin: ${msg}`),
  });
  let origin = _pick.origin;
  let originSource = _pick.source;
  if (!origin) {
    console.warn('[currentLegRegenerator] no polyline origin (no finished stop, no home) — skipping');
    return { success: false, reason: 'no_origin' };
  }

  // ── LOOP GUARD (owner report Oct 30 2026: the leg kept coming out as a loop
  // from the current stop back to itself) ────────────────────────────────────
  // A leg whose origin sits ON its destination can only be drawn as a round
  // trip. If the driver's live GPS is meaningfully away from the stop, use it
  // as the origin (the driven path so far ends there); otherwise leave the
  // existing leg untouched instead of writing a loop over it.
  {
    const _legKm = haversineKm(Number(origin.lat), Number(origin.lon), Number(stopCoords.lat), Number(stopCoords.lng));
    if (Number.isFinite(_legKm) && _legKm < 0.15) {
      const _gpsKm = haversineKm(Number(gps.latitude), Number(gps.longitude), Number(stopCoords.lat), Number(stopCoords.lng));
      // OWNER RULE (Nov 30 2026): the current leg never originates at the live
      // GPS. When the resolved origin sits on the stop, keep the stored leg
      // instead of re-anchoring at the driver's position (GPS still rides along
      // as a via point).
      console.warn(`[currentLegRegenerator] origin and stop coincide (${_legKm.toFixed(3)}km, GPS ${Number.isFinite(_gpsKm) ? _gpsKm.toFixed(2) : '?'}km away) — keeping the existing leg, no GPS re-anchor (owner rule Nov 30 2026)`);
      return { success: false, reason: 'degenerate_leg_origin_at_stop' };
    }
  }

  // ── Live-GPS via-point (same gate as the engine: >100m from the anchor) ────
  const gpsPoint = { lat: Number(gps.latitude), lon: Number(gps.longitude) };
  const via = haversineKm(origin.lat, origin.lon, gpsPoint.lat, gpsPoint.lon) > 0.1 ? gpsPoint : null;

  // ── DEVIATION EXIT-POINT (owner Oct 22 2026: 'polyline in the wrong spot,
  // two blocks off of where I actually deviated') ──────────────────────────────
  // Detection is inherently late (threshold + check cadence), so the live GPS
  // is PAST the turn-off. Walk the breadcrumb master trail back to the most
  // recent point still on the OLD polyline — the true exit — and record it as
  // the first deviation waypoint (see buildUpdatedDeviationWaypoints). Falls
  // back to live-GPS-only anchoring when the trail is unavailable this session.
  let deviationExitPoint = null;
  try {
    const trailKey = driverAppUser?.id || driverId;
    const trailDate = nextStop.delivery_date || null;
    if (trailKey && trailDate) {
      const trail = getRecentTrailPoints(trailKey, trailDate, 40);
      const afterMs = originCompletedAt ? new Date(originCompletedAt).getTime() : null;
      deviationExitPoint = findDeviationExitPoint(trail, nextStop.encoded_polyline, { afterMs });
    }
  } catch (_) { /* trail unavailable — fall back to live-GPS anchoring */ }

  // ── Resolve API keys + polyline provider (same resolution as the coordinator) ──
  let hereApiKey = null;
  try { hereApiKey = await getOrFetchRoutingKey(); } catch (_) {}
  if (!hereApiKey) {
    try { hereApiKey = await getOrFetchHereApiKey(); } catch (_) {}
  }
  if (!hereApiKey) {
    console.warn('[currentLegRegenerator] no HERE key resolved — skipping (generateRoutePolylines gate)');
    return { success: false, reason: 'no_here_key' };
  }
  let polylineProvider = 'here';
  let polylineApiKey = null;
  try {
    const polyConfig = await getOrFetchPolylineConfig();
    polylineProvider = polyConfig?.provider || 'here';
    polylineApiKey = polyConfig?.apiKey || null;
  } catch (_) {}

  // ── SPLICE MODE (owner directive Dec 11 2026) ───────────────────────────────
  // Instead of asking the provider to route a chain of vias (which forces it to
  // visit every recorded fix in order and is what produced the U-turns and the
  // there-and-back spurs), keep the leg that is ALREADY drawn from the last
  // finished stop up to the point where the driver left it, pull ONE fresh
  // segment from that point to the stop, and join the two into a single
  // polyline. Consequences, all of them the owner's intent:
  //   - the driven geometry is never re-routed, so it cannot sprout a backward
  //     hop, and the join sits on an exact vertex of the existing line instead
  //     of on a raw GPS fix that may be a lane over;
  //   - the forward request is a plain two-point leg with NO waypoints, so
  //     Google returns alternatives and the saved 'shortest' preference finally
  //     applies to the stretch that is still ahead;
  //   - one cheap provider call per regen instead of a whole chain.
  // The join point is the exit breadcrumb (findDeviationExitPoint: the last
  // point still on this leg), never the live position — the live fix is exactly
  // what carries the accuracy error that bends the line backwards. When no exit
  // breadcrumb is available this session the normal chain path runs unchanged.
  const _prevEncoded = typeof nextStop.encoded_polyline === 'string' ? nextStop.encoded_polyline : '';
  let splice = null;
  if (_prevEncoded.length > 20 && deviationExitPoint) {
    const prevPts = decodeGooglePolyline(_prevEncoded) || [];
    if (prevPts.length >= 3) {
      const idx = nearestVertexIndex(prevPts, Number(deviationExitPoint.lat), Number(deviationExitPoint.lng));
      const joinPt = idx >= 0 ? prevPts[idx] : null;
      const joinToStopKm = joinPt
        ? haversineKm(Number(joinPt[0]), Number(joinPt[1]), Number(stopCoords.lat), Number(stopCoords.lng))
        : 0;
      // Need at least one driven vertex behind the join and a meaningful stretch
      // still ahead; below 150 m the generator's own origin-at-stop guard would
      // reject the leg anyway.
      if (idx >= 1 && joinToStopKm > 0.15) {
        splice = {
          prevPts,
          idx,
          join: { lat: Number(joinPt[0]), lon: Number(joinPt[1]) },
          joinToStopKm,
        };
      }
    }
  }

  // ── Regenerate the single leg: origin (→ GPS via) → next stop ───────────────
  // In splice mode the request is only the forward stretch (join vertex → stop)
  // with the stop's vias stripped and no live-GPS via, so nothing can pull the
  // line back through a recorded point.
  const segMap = await generateRoutePolylines({
    stops: [{ delivery: splice ? { ...nextStop, deviation_waypoints: null } : nextStop, lat: stopCoords.lat, lng: stopCoords.lng }],
    originPoint: splice ? splice.join : origin,
    hereApiKey,
    polylineProvider,
    polylineApiKey,
    driverId,
    userName: driverAppUser?.user_name || null,
    source: 'route_deviation_current_leg',
    fallbackTravelMode: 'driving',
    viaPointAfterOrigin: splice ? null : via,
    originCompletedAt,
    logPurpose: DEVIATION_REGEN_LOG_PURPOSE,
  });

  const seg = segMap.get(nextStop.id);
  if (!seg?.encodedPolyline) {
    console.warn('[currentLegRegenerator] no polyline returned for the current leg — skipping write');
    return { success: false, reason: 'no_polyline_returned' };
  }

  // ── JOIN (splice mode): driven portion + fresh forward segment ─────────────
  // The join vertex is shared by both halves, so the forward half's first point
  // is dropped when it lands on top of it. Distance is measured over the joined
  // geometry, which is what the map actually draws; duration stays the
  // provider's for the forward half only, because that is the time still ahead
  // and it is what the ETA below must use.
  let finalEncoded = seg.encodedPolyline;
  let finalDistanceKm = seg.estimatedDistanceKm;
  let drivenKm = null;
  if (splice) {
    const newPts = decodeGooglePolyline(seg.encodedPolyline) || [];
    if (newPts.length >= 2) {
      // mergeGooglePolylines is the app's own junction merge (decode both,
      // concatenate, drop the duplicated junction coordinate, re-encode at
      // 1e5) — the same helper repolylineActiveRoute uses for via chains.
      const driven = splice.prevPts.slice(0, splice.idx + 1);
      let dKm = 0;
      for (let i = 1; i < driven.length; i++) {
        dKm += haversineKm(Number(driven[i - 1][0]), Number(driven[i - 1][1]), Number(driven[i][0]), Number(driven[i][1]));
      }
      const joined = mergeGooglePolylines(encodeGooglePolyline(driven), seg.encodedPolyline);
      const joinedPts = decodeGooglePolyline(joined) || [];
      let km = 0;
      for (let i = 1; i < joinedPts.length; i++) {
        km += haversineKm(Number(joinedPts[i - 1][0]), Number(joinedPts[i - 1][1]), Number(joinedPts[i][0]), Number(joinedPts[i][1]));
      }
      finalEncoded = joined;
      finalDistanceKm = Number(km.toFixed(3));
      drivenKm = Number(dKm.toFixed(3));
    } else {
      console.warn('[currentLegRegenerator] splice returned an unusable forward segment — keeping existing leg');
      return { success: false, reason: 'splice_segment_unusable' };
    }
  }

  // ── DEGENERATE-OUTPUT GUARD (owner report Oct 20 2026) ──────────────────────
  // A deviation regen fired while the driver stood INSIDE the destination
  // store (indoor GPS fix ~4.8km off). With the live-GPS via-point essentially
  // ON TOP of the destination, the route call collapsed and returned a 2-point
  // ~10m polyline AT the store — which then OVERWROTE the good leg, leaving the
  // current stop with no visible polyline. Never write a degenerate leg:
  // validate the decoded shape (starts near the origin, ends near the stop,
  // meaningful length) and keep the EXISTING polyline on any failure.
  try {
    const decoded = decodeGooglePolyline(finalEncoded) || [];
    const firstOk = decoded.length >= 2
      && haversineKm(origin.lat, origin.lon, decoded[0][0], decoded[0][1]) <= 2;
    const lastOk = decoded.length >= 2
      && haversineKm(stopCoords.lat, stopCoords.lng, decoded[decoded.length - 1][0], decoded[decoded.length - 1][1]) <= 0.5;
    const spanKm = decoded.length >= 2
      ? haversineKm(decoded[0][0], decoded[0][1], decoded[decoded.length - 1][0], decoded[decoded.length - 1][1])
      : 0;
    if (!firstOk || !lastOk || spanKm < 0.05) {
      console.warn(`[currentLegRegenerator] degenerate polyline rejected (firstNearOrigin=${firstOk} lastNearStop=${lastOk} spanKm=${spanKm.toFixed(3)}) — keeping existing leg`);
      return { success: false, reason: 'degenerate_polyline' };
    }
  } catch (e) {
    console.warn('[currentLegRegenerator] polyline validation failed:', e?.message || e, '— keeping existing leg');
    return { success: false, reason: 'polyline_validation_error' };
  }

  // ── ETA: now + the time still ahead, clamped up to the stop's window start ──
  // Mirrors the engine's stage-1 ETA (currentMinutes + travel, window floor).
  // In splice mode seg covers only the forward stretch (join vertex → stop), so
  // this is now the time actually left rather than the whole chain's duration
  // including the road already driven.
  let etaMinutes = edmontonNowMinutesLocal();
  if (Number.isFinite(seg.estimatedDurationMinutes) && seg.estimatedDurationMinutes > 0) {
    etaMinutes += Math.ceil(seg.estimatedDurationMinutes);
  }
  // OWNER RULE (Nov 26 2026): own start only — a blank start takes no floor.
  const windowStartMin = parseTimeToMinutes(nextStop.delivery_time_start || '');
  if (windowStartMin != null && etaMinutes < windowStartMin) etaMinutes = windowStartMin;
  const newEta = formatMinutesToTime(etaMinutes);

  // transport_mode: keep the stop's existing mode (never silently flip cycling stops)
  const existingMode = nextStop.transport_mode ? String(nextStop.transport_mode).toLowerCase() : null;
  const safeTransportMode = ['driving', 'cycling', 'pedestrian'].includes(existingMode) ? existingMode : 'driving';

  const updateData = {
    encoded_polyline: finalEncoded,
    // OWNER RULE (Oct 13 2026): stamp the stop_order this leg was generated
    // under (atomic with the polyline) so the generator's skip can detect
    // manual reorders that changed stop_order without regenerating legs.
    polyline_from_order: Number.isFinite(Number(nextStop.stop_order)) ? Number(nextStop.stop_order) : null,
    transport_mode: safeTransportMode,
    // Record this deviation point on the stop so later regens (manual re-opt,
    // admin regenerate) keep the leg snapped to the driven path (Sep 17 2026).
    deviation_waypoints: buildUpdatedDeviationWaypoints(nextStop.deviation_waypoints, gps, deviationExitPoint, { origin, stop: stopCoords }),
    delivery_time_eta: newEta,
    ...(Number.isFinite(finalDistanceKm) ? { estimated_distance_km: finalDistanceKm } : {}),
    ...(Number.isFinite(seg.estimatedDurationMinutes) ? { estimated_duration_minutes: seg.estimatedDurationMinutes } : {}),
    ...(Number.isFinite(finalDistanceKm) ? { travel_dist: finalDistanceKm } : {}),
  };

  // ── NO-OP GUARD (owner directive Oct 30 2026: 'it shouldn't need to redraw it
  // if it hasn't changed') ────────────────────────────────────────────────────
  // Every live-GPS marker update re-ran a regen, and each regen wrote the stop
  // even when the produced leg was byte-identical to what was already stored
  // (same Router result, same waypoints, same ETA) — a Delivery write plus a WS
  // broadcast per GPS tick for no change at all. If nothing about the leg
  // actually moved, skip the whole commit.
  const _prevPolyline = nextStop.encoded_polyline || '';
  const _prevWaypoints = JSON.stringify(nextStop.deviation_waypoints || []);
  const _nextWaypoints = JSON.stringify(updateData.deviation_waypoints || []);
  const _prevOrder = nextStop.polyline_from_order == null ? null : Number(nextStop.polyline_from_order);
  const _sameEta = String(nextStop.delivery_time_eta || '') === String(newEta || '');
  if (
    _prevPolyline &&
    _prevPolyline === updateData.encoded_polyline &&
    _prevWaypoints === _nextWaypoints &&
    _prevOrder === Number(updateData.polyline_from_order) &&
    _sameEta
  ) {
    return { success: true, unchanged: true, updatedDelivery: nextStop, updateData, originSource, usedVia: splice ? false : !!via, spliced: !!splice };
  }

  console.log(`[currentLegRegenerator] leg regenerated: ${splice
    ? `SPLICE at vertex ${splice.idx}/${splice.prevPts.length - 1} (driven ${Number(drivenKm || 0).toFixed(2)}km) → fresh ${splice.joinToStopKm.toFixed(2)}km → stop ${nextStop.stop_order}`
    : `origin=${originSource}${via ? ' →GPS' : ''} → stop ${nextStop.stop_order}`}, dist=${finalDistanceKm ?? 'n/a'}km, dur=${seg.estimatedDurationMinutes ?? 'n/a'}min, eta=${newEta}`);

  // ── Commit: entityMutations.updateDelivery = optimistic UI + IDB + user-scoped
  // server write (WS broadcast to other devices) + local-write echo suppression.
  const updated = await updateDelivery(nextStop.id, updateData);
  const updatedDelivery = updated || { ...nextStop, ...updateData };

  // ── UI REFRESH (owner request Dec 11 2026: 'once the deviation has been
  // detected and the polyline has been updated locally and on the server the UI
  // is also updated promptly') ───────────────────────────────────────────────
  // Every other path that changes a leg — accept all, accept single, start,
  // return creation, out-of-order terminal, pull-to-sync — dispatches
  // `polylineUpdated`, and that event is what UnifiedRoutePolylines invalidates
  // its decode cache and re-renders on. The deviation regen never fired it: it
  // wrote the new leg to IDB and the server and relied on the React state merge
  // alone, while the driver's own WebSocket echo is suppressed for five minutes,
  // so the map kept drawing the pre-deviation leg until some unrelated refresh
  // happened to repaint. Fire the same event here, from the one place every
  // regen path (monitor, delete transfer, start transfer) goes through, so the
  // redraw lands the moment the write does.
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent('polylineUpdated', {
        detail: {
          driverId: updatedDelivery?.driver_id || driverId || null,
          deliveryDate: updatedDelivery?.delivery_date || nextStop.delivery_date || null,
          deliveryId: updatedDelivery?.id || nextStop.id,
          source: 'route_deviation',
        },
      }));
    }
  } catch (_) { /* non-fatal: the leg is already written */ }

  return { success: true, updatedDelivery, updateData, originSource, usedVia: splice ? false : !!via, spliced: !!splice };
};
