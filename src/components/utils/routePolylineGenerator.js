/**
 * routePolylineGenerator.js
 *
 * Shared polyline-generation primitives + the single generateRoutePolylines
 * helper used by BOTH the current-route (main) path and the future-route
 * (_handleFutureRoute) path in clientRouteEngine.js.
 *
 * Polyline generation is identical for current and future routes — only the
 * ordering algorithm and the leg origin differ between the two paths. Keeping
 * the HERE Router v8 call, the crow-flies fallback, the mode-grouping, and the
 * section→delivery-id mapping in ONE place means a future route renders planned
 * legs exactly like a current route, and regressions can no longer diverge
 * between the two paths.
 */

import { base44 } from '@/api/base44Client';
import { guardLegGeometry } from './polylineOriginRules';
import { isPolylineEligibleStop as sharedIsPolylineEligible, hasPendingCyclingLoop as sharedHasPendingCyclingLoop, legContributesVias as sharedLegContributesVias, isCoLocatedStop, coLocatedStopIds, splitDegenerateLegs, expandDegenerateSections } from '../../../base44/functions/rxServerRouteOptimizer/routeRules.js';
import { haversineKm } from './geoUtils';
import { getMultiStopRouteGoogle } from '@/components/utils/clientRouteGoogle';
import { pickDeviationVias } from '@/components/utils/deviationViaPicker';
import { getPolylineRoutePrefs } from '@/components/utils/polylineRoutePrefs';
import { bumpApiCall } from '@/components/utils/apiCallBudget';
import { winterAdjustedTravelMode } from '@/components/utils/winterModeSettings';
import { getCyclingMarkerDisplayInfo } from '@/components/utils/deliveryTypeUtils';

/**
 * OWNER RULE (Oct 13 2026): a stored leg is only reusable when it was
 * generated under the stop_order the record CURRENTLY carries. Legs are
 * stamped with polyline_from_order at generation time (written atomically
 * with encoded_polyline). A manual reorder through the adjust panel changes
 * stop_order WITHOUT regenerating legs — that mismatch (or a missing stamp
 * on a legacy record) means the stored geometry is not trustworthy, and the
 * ENTIRE remaining route must be regenerated, not just the moved stops.
 */
export const isLegOrderStampStale = (delivery) => {
  if (!delivery || typeof delivery.encoded_polyline !== 'string' || delivery.encoded_polyline.length <= 10) return true;
  const stamp = Number(delivery.polyline_from_order);
  const currentOrder = Number(delivery.stop_order);
  if (!Number.isFinite(stamp) || !Number.isFinite(currentOrder)) return true; // legacy/unstamped → conservative
  return stamp !== currentOrder;
};


// ─── HERE API Usage Logger ───────────────────────────────────────────────────
// Best-effort: logs each HERE API hit to GoogleAPILog so the admin badge stays accurate.
// Never throws — logging failure must never block routing.

export async function logHereApiCall({ apiType, purpose, source, driverId, userName, callCount = 1 }) {
  try {
    await base44.entities.GoogleAPILog.create({
      timestamp: new Date().toISOString(),
      api_type: apiType,
      purpose: purpose || apiType,
      function_name: source || 'clientRouteEngine',
      user_id: driverId || null,
      user_name: userName || null,
      metadata: {
        provider: 'HERE',
        source: source || 'client',
        call_count: callCount,
      },
    });
  } catch { /* best-effort */ }
}

// ─── HERE Flexible Polyline decode ───────────────────────────────────────────

const HERE_POLYLINE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const HERE_POLYLINE_DECODER = HERE_POLYLINE_ALPHABET.split('').reduce((acc, char, index) => {
  acc[char] = index;
  return acc;
}, {});

function decodeHereFlexiblePolyline(encoded) {
  if (!encoded || typeof encoded !== 'string') return [];
  const values = [];
  let current = 0;
  let shift = 0;
  for (const char of encoded) {
    const value = HERE_POLYLINE_DECODER[char];
    if (value == null) return [];
    current |= (value & 0x1f) << shift;
    if (value & 0x20) { shift += 5; continue; }
    values.push(current);
    current = 0;
    shift = 0;
  }
  if (shift > 0 || values.length < 2) return [];
  if (values[0] !== 1) return [];
  const header = values[1];
  const precision = header & 15;
  const thirdDimension = (header >> 4) & 7;
  const factor = 10 ** precision;
  const dimension = thirdDimension ? 3 : 2;
  const toSigned = (value) => ((value & 1) ? ~(value >> 1) : (value >> 1));
  let latitude = 0, longitude = 0, third = 0;
  const coordinates = [];
  for (let i = 2; i < values.length; i += dimension) {
    latitude += toSigned(values[i]);
    longitude += toSigned(values[i + 1]);
    if (thirdDimension) third += toSigned(values[i + 2]);
    coordinates.push([latitude / factor, longitude / factor]);
  }
  return coordinates;
}

// ─── Google Polyline encode/decode ───────────────────────────────────────────

function encodeSigned(value) {
  let signed = value << 1;
  if (value < 0) signed = ~signed;
  let encoded = '';
  while (signed >= 0x20) {
    encoded += String.fromCharCode((0x20 | (signed & 0x1f)) + 63);
    signed >>= 5;
  }
  encoded += String.fromCharCode(signed + 63);
  return encoded;
}

/**
 * OWNER REPORT (Nov 27 2026): "a bunch of stops with the wrong origin points,
 * all regenerating from the most recent stop I finished instead of from the
 * stop numerically before it." When the provider returns a SUPERSET section
 * (one section spanning several legs, e.g. origin -> stop5 delivered as the
 * geometry for stop2), the slice is perfectly usable geometry so every repair
 * path accepts it, and the leg is drawn from the wrong place. Geometry is
 * therefore trimmed by POSITION: start it at the point nearest this leg's own
 * anchor and end it at the point nearest this stop.
 */
function trimLegToAnchor(encoded, anchorLat, anchorLon, stopLat, stopLon) {
  if (typeof encoded !== 'string' || encoded.length <= 10) return encoded;
  let pts = null;
  try { pts = decodeGooglePolyline(encoded); } catch (_) { return encoded; }
  if (!Array.isArray(pts) || pts.length < 2) return encoded;
  const near = (la1, lo1, la2, lo2) => haversineKm(Number(la1), Number(lo1), Number(la2), Number(lo2));
  let start = 0;
  if (Number.isFinite(Number(anchorLat)) && Number.isFinite(Number(anchorLon))
    && near(anchorLat, anchorLon, pts[0][0], pts[0][1]) > 0.04) {
    let bestIdx = -1; let bestKm = Infinity;
    for (let i = 0; i < pts.length - 1; i += 1) {
      const km = near(anchorLat, anchorLon, pts[i][0], pts[i][1]);
      if (km < bestKm) { bestKm = km; bestIdx = i; }
    }
    if (bestIdx > 0 && bestKm <= 0.06) start = bestIdx;
  }
  let end = pts.length - 1;
  if (Number.isFinite(Number(stopLat)) && Number.isFinite(Number(stopLon))
    && near(stopLat, stopLon, pts[end][0], pts[end][1]) > 0.04) {
    let bestIdx = -1; let bestKm = Infinity;
    for (let i = start + 1; i < pts.length; i += 1) {
      const km = near(stopLat, stopLon, pts[i][0], pts[i][1]);
      if (km < bestKm) { bestKm = km; bestIdx = i; }
    }
    if (bestIdx > start && bestKm <= 0.06) end = bestIdx;
  }
  if (start === 0 && end === pts.length - 1) return encoded;
  const trimmed = pts.slice(start, end + 1);
  if (trimmed.length < 2) return encoded;
  return encodeGooglePolyline(trimmed);
}

/**
 * OWNER REPORT (Dec 2 2026): "if the route gets re-optimized and the driver is part
 * way between the last stop and the current stop it's only drawing a polyline up to
 * the driver's current location and then it lags a bit before it draws the polyline
 * from the driver's current location to their next stop. Sometimes it doesn't even
 * draw the remaining current leg."
 *
 * With the live-GPS via the current leg is ONE chain: origin -> GPS -> stop. When the
 * provider answers the origin -> GPS section but drops, collapses or truncates the
 * GPS -> stop section, the merged geometry ENDS AT THE DRIVER. Nothing checked that a
 * leg reaches its own stop, so it was accepted as usable, `_chainedOk` called it
 * healthy and the dedicated repair never fired - the rest only appeared later, when
 * the deviation monitor happened to redraw. A leg is only complete if it ends at its
 * stop; this is that test (same 0.06 km tolerance trimLegToAnchor already uses).
 */
export const LEG_END_TOLERANCE_KM = 0.06;
export function legEndsAtStop(encoded, stopLat, stopLng, toleranceKm = LEG_END_TOLERANCE_KM) {
  if (typeof encoded !== 'string' || encoded.length <= 10) return false;
  let pts = null;
  try { pts = decodeGooglePolyline(encoded); } catch (_) { return false; }
  if (!Array.isArray(pts) || pts.length < 2) return false;
  const end = pts[pts.length - 1];
  const km = haversineKm(Number(end[0]), Number(end[1]), Number(stopLat), Number(stopLng));
  return Number.isFinite(km) && km <= toleranceKm;
}

export function encodeGooglePolyline(points) {
  let lastLat = 0, lastLng = 0, encoded = '';
  for (const [lat, lng] of points) {
    const latE5 = Math.round(lat * 1e5);
    const lngE5 = Math.round(lng * 1e5);
    encoded += encodeSigned(latE5 - lastLat);
    encoded += encodeSigned(lngE5 - lastLng);
    lastLat = latE5;
    lastLng = lngE5;
  }
  return encoded;
}

// Google 1e5 polyline decode — arithmetic (no bitwise), matching the standard
// decoder in breadcrumbsManager.jsx. Used to merge consecutive legs when a live-GPS
// via point splits the current leg into origin→GPS + GPS→firstStop sections.
// EXPORTED Sep 14 2026 for the route deviation detector (routeDeviationDetector.js).
// ── Cross-precision polyline rescue (owner decision Nov 16 2026) ────────────
// A stored polyline may be 1e5 (HERE/legacy route) or 1e7 (breadcrumb grade,
// which saved-to-route delivery polylines now use). Decoding 1e7 data with a
// 1e5 divisor yields latitudes in the millions, so rescale by 100 instead of
// drawing the route in the wrong place. Harmless for genuine 1e5 data.
const rescuePolylinePrecision = (pts) => {
  if (!Array.isArray(pts) || pts.length === 0) return pts;
  const first = pts[0];
  const lat = Array.isArray(first) ? first[0] : first?.lat;
  if (!Number.isFinite(lat) || Math.abs(lat) <= 90) return pts;
  return pts.map((p) => (Array.isArray(p)
    ? [p[0] / 100, p[1] / 100]
    : { ...p, lat: p.lat / 100, lng: p.lng / 100 }));
};
export function decodeGooglePolyline(encoded) {
  if (!encoded || typeof encoded !== 'string') return [];
  let index = 0, lat = 0, lng = 0;
  const coordinates = [];
  while (index < encoded.length) {
    let result = 0, multiplier = 1, byte;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result += (byte % 32) * multiplier;
      multiplier *= 32;
    } while (byte >= 0x20);
    lat += (result % 2 !== 0) ? -((result + 1) / 2) : (result / 2);
    result = 0; multiplier = 1;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result += (byte % 32) * multiplier;
      multiplier *= 32;
    } while (byte >= 0x20);
    lng += (result % 2 !== 0) ? -((result + 1) / 2) : (result / 2);
    coordinates.push([lat / 1e5, lng / 1e5]);
  }
  return rescuePolylinePrecision(coordinates);
}

// Merge two CONSECUTIVE legs' polylines into one continuous polyline
// (drops the duplicated junction coordinate). Returns null if both inputs are null.
// Exported so repolylineActiveRoute can merge a via chain's sections the same way
// (owner report Dec 4 2026: the current leg drew only as far as its first
// deviation point because the caller kept sections[0] alone).
export function mergeGooglePolylines(first, second) {
  if (!first) return second || null;
  if (!second) return first || null;
  const a = decodeGooglePolyline(first);
  const b = decodeGooglePolyline(second);
  if (a.length === 0) return second;
  if (b.length === 0) return first;
  return encodeGooglePolyline([...a, ...b.slice(1)]);
}

// ─── HERE API: multi-stop route ──────────────────────────────────────────────

/**
 * ONE POLYLINE PROVIDER DISPATCHER (owner rule, Dec 1 2026)
 *
 * "Every which way the app works, any sequencing and polyline generation always
 * uses the Admin Utilities settings for the API keys."
 *
 * Admin Utilities has TWO independent slots — one for ROUTE SEQUENCING (HERE
 * findsequence2) and one for POLYLINE GENERATION (HERE or Google). The polyline
 * slot is currently Google. Several call sites still called HERE directly, so a
 * Google-configured app was quietly spending HERE quota and mixing providers.
 * Every polyline request must come through here and pass the resolved config.
 *
 * provider 'google' + a key -> Google Directions. Anything else -> HERE Router v8
 * with the resolved HERE routing key (the caller passes it, the key store owns it).
 */
export async function getMultiStopRouteByProvider(points, transportMode, {
  provider = 'here',
  polylineApiKey = null,
  hereApiKey = null,
  driverId = null,
  userName = null,
  logPurpose = null,
} = {}) {
  const _useGoogle = provider === 'google' && !!polylineApiKey;
  try { bumpApiCall(_useGoogle ? 'google' : 'here'); } catch (_) {}
  if (_useGoogle) {
    return getMultiStopRouteGoogle(points, transportMode, polylineApiKey, {
      driverId,
      userName,
      purpose: logPurpose,
      ...getPolylineRoutePrefs(),
    });
  }
  return getMultiStopRouteHere(points, transportMode, hereApiKey, { driverId, userName, logPurpose });
}

export async function getMultiStopRouteHere(points, transportMode, hereApiKey, { driverId = null, userName = null, logPurpose = null } = {}) {
  const validPoints = (points || []).filter((p) => Number.isFinite(p?.lat) && Number.isFinite(p?.lon));
  if (validPoints.length < 2) return { sections: [], usedFallbackPolyline: false };

  // OWNER REPORT (Nov 20 2026): an interstore drop-off followed by a store pickup
  // at the SAME location made HERE collapse the zero-length leg, so every later
  // section was read one index off and one leg came back as a crow-flies straight
  // line. Duplicate waypoints are never sent now, and the response is expanded
  // back to one section per original leg (shared routeRules rule, same as the
  // server engine).
  const { requestPoints: _reqPoints, degenerate: _degenerateLegs } = splitDegenerateLegs(validPoints);
  if (_reqPoints.length < 2) {
    return {
      sections: expandDegenerateSections({ points: validPoints, degenerate: _degenerateLegs, sections: [], transportMode: transportMode || 'driving' }),
      usedFallbackPolyline: false,
    };
  }
  const _routePoints = _reqPoints;

  const hereTransportMode = transportMode === 'cycling' ? 'bicycle' : transportMode === 'pedestrian' ? 'pedestrian' : 'car';

  const prefs = getPolylineRoutePrefs();
  const params = new URLSearchParams();
  params.set('apiKey', hereApiKey);
  params.set('transportMode', hereTransportMode);
  // OWNER REQUEST (Oct 29 2026): honour the route-preference + traffic toggles.
  // HERE only has two modes: fast (quickest) and short (fewest km) — 'best' maps
  // to fast, which is HERE's own recommendation. departureTime=any is what makes
  // HERE actually use traffic; without it the Router ignores traffic entirely.
  if (hereTransportMode === 'car') {
    params.set('routingMode', prefs.routePreference === 'shortest' ? 'short' : 'fast');
    if (prefs.trafficAware) params.set('departureTime', 'any');
  }
  params.set('origin', `${_routePoints[0].lat},${_routePoints[0].lon}`);
  params.set('destination', `${_routePoints[_routePoints.length - 1].lat},${_routePoints[_routePoints.length - 1].lon}`);
  params.set('return', 'polyline,summary');

  const viaPoints = _routePoints.slice(1, -1);
  viaPoints.forEach((p) => params.append('via', `${p.lat},${p.lon}`));

  const routeResp = await fetch(`https://router.hereapi.com/v8/routes?${params.toString()}`, {
    signal: AbortSignal.timeout(20000), headers: { accept: 'application/json' }
  });
  logHereApiCall({ apiType: 'Routes (HERE)', purpose: logPurpose || `Polyline generation — ${validPoints.length - 1} leg(s), mode=${hereTransportMode}`, source: 'getMultiStopRouteHere', driverId, userName }).catch(() => {});
  const routeData = await routeResp.json().catch(() => null);
  const routeSections = Array.isArray(routeData?.routes?.[0]?.sections) ? routeData.routes[0].sections : [];

  if (!routeResp.ok || routeSections.length === 0) {
    console.warn('[routePolylineGenerator] HERE Router returned no sections', {
      httpStatus: routeResp.status, sectionsCount: routeSections.length,
      notice: routeData?.notices ?? routeData?.title ?? null
    });
  }

  let anySegmentFellBack = false;
  const builtSections = _routePoints.slice(0, -1).map((fromPoint, index) => {
    const section = routeSections[index] || {};
    let polyline = null;
    if (typeof section?.polyline === 'string' && section.polyline) {
      const coords = decodeHereFlexiblePolyline(section.polyline);
      if (coords.length > 1) polyline = encodeGooglePolyline(coords);
    }
    if (!polyline && typeof section?.encoded_polyline === 'string' && section.encoded_polyline) {
      polyline = section.encoded_polyline;
    }
    if (!polyline) {
      const toPoint = _routePoints[index + 1];
      polyline = encodeGooglePolyline([[fromPoint.lat, fromPoint.lon], [toPoint.lat, toPoint.lon]]);
      anySegmentFellBack = true;
    }
    const summary = section?.summary || {};
    return {
      encoded_polyline: polyline,
      estimated_distance_km: summary.length ? Number((Number(summary.length) / 1000).toFixed(3)) : null,
      estimated_duration_minutes: summary.duration ? Math.ceil(Number(summary.duration) / 60) : null,
      transport_mode: transportMode || 'driving'
    };
  });

  return {
    sections: expandDegenerateSections({
      points: validPoints,
      degenerate: _degenerateLegs,
      sections: builtSections,
      transportMode: transportMode || 'driving',
    }),
    usedFallbackPolyline: anySegmentFellBack,
  };
}

// Crow-flies straight-line sections — used when the HERE Router v8 fetch THROWS
// (AbortSignal timeout, network/DNS error). getMultiStopRouteHere already builds
// these for the "responded but empty sections" case; this mirrors that behavior
// for the throw case so a degraded/unreachable HERE endpoint degrades to straight
// lines instead of producing NO polylines.
// Returns one section per leg (points.length - 1), matching the HERE shape.
/**
 * OWNER FIX (Oct 15 2026): a stop whose inbound anchor sits at (nearly) the
 * same coordinates (duplicate address — e.g. two deliveries to 223 Heagle Cres)
 * must never RETAIN its previous route's polyline. HERE v8 omits or zero-fills
 * the section between identical points, leaving chainSections empty/zero —
 * and the writeBatch then keeps the stale leg (owner report: a 31km line
 * stamped at an old stop_order survived every re-optimization). Synthesize a
 * clean degenerate leg instead: 2-point polyline, 2-minute travel, ~0 km.
 */
export const SAME_ANCHOR_TRAVEL_MINUTES = 2;
// OWNER RULE (Nov 27 2026): only IDENTICAL coordinates are one location. 6442
// and 6428 184 St NW are 40 m apart and each keeps its own legs; the old 50 m
// radius returned null geometry here and silently killed the second leg.
export const SAME_ANCHOR_KM = 0.00015; // ~0.15 m
export const sameAnchorLeg = (anchorPoint, stopPoint) => {
  const a = { lat: Number(anchorPoint?.lat), lon: Number(anchorPoint?.lon) };
  const b = { lat: Number(stopPoint?.lat), lon: Number(stopPoint?.lon) };
  if (![a.lat, a.lon, b.lat, b.lon].every(Number.isFinite)) return null;
  const km = haversineKm(a.lat, a.lon, b.lat, b.lon);
  if (!(km < SAME_ANCHOR_KM)) return null;
  // OWNER RULE (Nov 20 2026): the FIRST stop at a clustered location owns the
  // arriving polyline; every other stop at that location draws NOTHING. A
  // co-located inbound leg therefore resolves to no geometry (null) instead of
  // the old 2-point stub, and callers skip their straight-line recovery.
  return {
    encoded: null,
    durationMinutes: 0,
    distanceKm: Number(km.toFixed(3)),
  };
};

export function crowFliesSections(points, transportMode) {
  const validPoints = (points || []).filter((p) => Number.isFinite(p?.lat) && Number.isFinite(p?.lon));
  if (validPoints.length < 2) return [];
  const mode = transportMode || 'driving';
  return validPoints.slice(0, -1).map((from, i) => {
    const to = validPoints[i + 1];
    const km = haversineKm(from.lat, from.lon, to.lat, to.lon);
    return {
      encoded_polyline: encodeGooglePolyline([[from.lat, from.lon], [to.lat, to.lon]]),
      estimated_distance_km: Number(km.toFixed(3)),
      estimated_duration_minutes: Math.ceil((km / 40) * 60),
      transport_mode: mode,
    };
  });
}

// ─── Shared polyline-generation helper ───────────────────────────────────────
//
// Called by BOTH the main route path and _handleFutureRoute so current/future
// polyline generation is identical. Differences between the paths:
//   • ORDERING — computed by the caller before this helper (HERE sequencing for
//     current routes; puid-chain sort for future routes).
//   • ORIGIN — passed in as `originPoint` by the caller (last finished stop /
//     GPS for current routes; driver home for future routes). When null, the
//     first eligible stop becomes the origin (no inbound leg into it).
//
// Eligible stops = en_route + in_transit (+ cycling markers + cycling-segment
// cycling stops). Pending stops receive NO polylines on either path — a pending
// stop hasn't been picked up yet, so there's no driving path to render.
//
// @returns Map<deliveryId, { encodedPolyline, estimatedDistanceKm, estimatedDurationMinutes, transportMode }>

export async function generateRoutePolylines({
  stops,                 // [{ delivery, lat, lng }] — ordered stops with coords already resolved
  originPoint,           // { lat, lon } or null (null → first eligible stop is origin, no inbound leg)
  cyclingSegmentOnly = false,
  hereApiKey,
  polylineProvider = 'here',
  polylineApiKey = null,
  driverId = null,
  userName = null,
  source = 'client_engine',
  addressOf = null,        // optional (delivery) => address string, so the co-located
                           // rule can tell two different addresses in one cul-de-sac apart
                           // (owner report Nov 27 2026)
  fallbackTravelMode = 'driving',
  directionsLegs = null, // optional: array to sync durations into (main path only)
  routeStops = null,     // optional: full routeStops for directionsLegs index lookup (main path only)
  viaPointAfterOrigin = null, // { lat, lon } live driver GPS — inserted as a via waypoint
                              // right after the origin (first mode group only). Current-leg
                              // polyline bends through the driver's position; the first
                              // stop's ETA/distance metrics use the GPS→stop leg only.
  originCompletedAt = null,   // OWNER BUG REPORT Oct 22 2026: the current leg's chain
                              // includes the stop's deviation_waypoints — but that list
                              // can carry points recorded on OLDER legs (transferred when
                              // a previous stop was 'next'), so the regenerated leg routed
                              // BACKWARD through the driver's earlier path (a 28km zigzag
                              // origin -> stale 14:13 via -> fresh via -> stop). A deviation
                              // via is only a valid midway point of the CURRENT leg when it
                              // was recorded AFTER the origin stop was completed — pass the
                              // origin stop's actual_delivery_time here; earlier points are
                              // dropped from the chain.
  forceStopIds = [],         // ADMIN REDRAW (owner report Nov 12 2026): the Stop
                              // Details "Redraw" button targets ONE stop, which is
                              // usually already completed — and completed/failed/
                              // pending stops are not polyline-eligible, so the
                              // generator returned an empty map and the button did
                              // nothing. Ids listed here are eligible regardless of
                              // status (explicit admin target only).
  forceRegenerate = false,   // OWNER REQUEST (Oct 15 2026): the Quick Route Adjustments
                              // Regenerate button demands ALL remaining stops get fresh
                              // polylines even when no stop changed order. When true, the
                              // order-unchanged leg-reuse block below never runs.
  orderUnchanged = false,    // OWNER REQUEST (Oct 5 2026): the optimizer produced the
                              // SAME stop order as the deliveries' existing stop_order.
                              // The legs are identical geometry, so polyline generation
                              // is skipped entirely (ETAs still update from HERE
                              // sequencing) — unless the current leg actually differs:
                              // if any eligible leg is missing, the origin anchor moved,
                              // or the live-GPS via point applies, ONLY that leg regenerates.
  destinationPoint = null,    // OWNER SPEC (Oct 30 2026): the remaining route is
                              // drawn in ONE call — origin (last finished stop or
                              // home) → deviation vias → live GPS → every active
                              // stop → the driver's HOME as the final destination.
                              // Appended to the last mode group only, so the same
                              // single request also encodes the return-home leg.
  logPurpose = null,          // Optional override for the Maps API usage-log purpose
                              // (e.g. 'Route Deviation (Google Directions) — Current Route Leg').
                              // Null → default 'Polyline generation' labels, unchanged.
}) {
  const polylineByDeliveryId = new Map();
  if (!hereApiKey) return polylineByDeliveryId;

  // WINTER MODE (owner rule Dec 1 2026): a generated leg stores its RAW
  // provider duration. The winter pad is applied once, by the shared ETA ladder,
  // to the CURRENT leg only — pre-padding every stored leg here multiplied the
  // whole route by the factor because the ladder chains from stop to stop.

  // ── CYCLING LOOP PASSES (owner spec Nov 13 2026) ──────────────────────────
  // The loop is drawn as exactly two passes, decided from the MARKERS' positions
  // in the ordered route rather than from a "is a cycling delivery pending"
  // guess:
  //   PASS 1 (driving, forced): last finished stop → deviation vias → live GPS →
  //     isNextDelivery → every stop up to and including the cycling START
  //     marker → then every stop after the END marker → home.
  //   PASS 2 (cycling, forced): start marker → loop stops → END marker.
  // The start marker is ALWAYS driving: its inbound leg is the drive to the loop.
  // The old heuristic let the start marker fall into the bicycle chain the moment
  // the loop went active, so its driving leg was never encoded — and with no
  // marker the leg itself has no target at all, the stop rendered with no line
  // (owner report: loop created, start marker blank, next pickup still drawn from
  // the previously finished stop).
  const _orderedStops = stops || [];
  const _idxById = new Map();
  _orderedStops.forEach((s, i) => {
    const id = s?.delivery?.id;
    if (id != null) _idxById.set(String(id), i);
  });
  // Marker roles come from the canonical helper (delivery_notes first, then
  // transport_mode), never from the mode alone — the dialog flips the interior
  // stops to cycling and both markers can end up carrying a cycling mode.
  const _markerFlags = _orderedStops.map((s) => {
    const isMarker = s?.delivery?.is_cycling_marker === true;
    const info = isMarker ? getCyclingMarkerDisplayInfo(s.delivery) : null;
    return {
      isMarker,
      isStart: !!info?.isCyclingStart,
      isEnd: !!info?.isCyclingEnd,
      status: String(s?.delivery?.status || '').toLowerCase(),
    };
  });
  const _TERMINAL = new Set(['completed', 'failed', 'cancelled']);
  const _startMarkerIdx = _markerFlags.findIndex((m) => m.isStart);
  // OWNER RULE (Nov 30 2026): "the cycling end marker is the destination for the
  // cycling loop and the origin for the remaining section of the route after the
  // loop, so it's the cycling loop that generates the polyline for the end
  // marker." The loop therefore stays live while an UNFINISHED end marker exists,
  // even when the start marker is already completed and no longer in the list —
  // requiring a start marker here made the end marker a driving stop, so no
  // bicycle leg was ever drawn into it.
  let _endMarkerIdx = -1;
  _markerFlags.forEach((m, i) => { if (m.isEnd && !_TERMINAL.has(m.status)) _endMarkerIdx = i; });
  const _cyclingLoopActive = _endMarkerIdx > -1
    && (_startMarkerIdx < 0 || _endMarkerIdx > _startMarkerIdx)
    && !_TERMINAL.has(_markerFlags[_endMarkerIdx].status);
  const _cyclingStartPoint = _startMarkerIdx > -1
    ? { lat: Number(_orderedStops[_startMarkerIdx].lat), lon: Number(_orderedStops[_startMarkerIdx].lng) }
    : null;

  // WINTER MODE (owner rule Dec 1 2026): cycling legs are routed and timed as
  // WALKING while winter mode is on. Applied to the mode this generator hands the
  // provider, so HERE/Google draw a pedestrian route; the stop's stored
  // transport_mode is never rewritten.
  const _winterCyclingAsWalking = (mode) => winterAdjustedTravelMode(mode);
  const _resolveModeRaw = (delivery) => {
    const idx = _idxById.has(String(delivery?.id)) ? _idxById.get(String(delivery?.id)) : -1;
    const isMarker = delivery?.is_cycling_marker === true;

    if (_cyclingLoopActive && idx > -1) {
      // Start marker always drives in; everything up to it is driving.
      if (idx === _startMarkerIdx) return 'driving';
      // OWNER RULE (Nov 18 2026): a stop rides the bicycle leg ONLY when it was
      // explicitly given cycling travel mode (or it IS the end marker). The old
      // index-range test swept EVERY stop between the markers onto the loop, which
      // dragged an active Callingwood pickup and an active Hamptons driving stop
      // into the bicycle leg and drew cycling polylines to them.
      if (idx === _endMarkerIdx) return 'cycling';
      if ((_startMarkerIdx < 0 || idx > _startMarkerIdx) && idx < _endMarkerIdx) {
        const own = String(delivery?.transport_mode || '').toLowerCase();
        if (own === 'cycling') return 'cycling';
        if (own === 'pedestrian') return 'pedestrian';
        return 'driving';
      }
    }

    const raw = String(delivery?.transport_mode || fallbackTravelMode).toLowerCase();
    if (raw === 'cycling') {
      // A cycling stop outside an active loop (loop finished or never created)
      // is driven, matching the Nov 12 directive.
      if (isMarker) return 'driving';
      return sharedHasPendingCyclingLoop(_orderedStops) ? 'cycling' : 'driving';
    }
    if (raw === 'pedestrian') return 'pedestrian';
    return 'driving';
  };
  // Every mode this generator sends to a provider passes through here, so winter
  // mode swaps a cycling leg to pedestrian in ONE place (owner rule Dec 1 2026).
  const resolveMode = (delivery) => _winterCyclingAsWalking(_resolveModeRaw(delivery));

  // Eligible stops: en_route + in_transit, plus cycling markers (even if pending),
  // plus cycling-segment cycling stops. Pending non-marker stops get NO polylines
  // (OWNER RULE Oct 25 2026 — reconfirmed: pending stops NEVER get polylines, on
  // future routes too; the legs that matter at route creation are the en_route
  // pickups and manually-set in_transit stops, both eligible here).
  const forcedIdSet = new Set((Array.isArray(forceStopIds) ? forceStopIds : []).map((id) => String(id)).filter(Boolean));
  const eligibleStops = stops.filter(s => {
    const status = String(s.delivery?.status || '');
    const isCyclingMarker = !!s.delivery?.is_cycling_marker;
    // Explicit admin target (Stop Details Redraw): status does not matter.
    if (forcedIdSet.size > 0 && forcedIdSet.has(String(s.delivery?.id || ''))) return true;
    // SHARED RULE (routeRules.js isPolylineEligibleStop): en_route/in_transit
    // + cycling markers get polylines; pending stops never do. The
    // cycling-segment-only mode keeps its local extra case (segment regens).
    const isCyclingSegmentStop = cyclingSegmentOnly && resolveMode(s.delivery) === 'cycling';
    // OWNER RULE (Nov 18 2026): a PENDING stop never gets a polyline — not even a
    // cycling marker. Only the two loop BOUNDARIES (cycling start / end marker)
    // stay eligible while pending, because they define where the bicycle leg runs.
    // A pending interior marker (e.g. a stop near the store) must be skipped so the
    // loop reads start → cycling stops → end instead of detouring to it.
    // OWNER RULE (Nov 24 2026): pending stops are NEVER polyline targets, markers
    // included. The old boundary-marker exception kept a pending cycling marker
    // eligible, so it both drew a leg and (before w336) anchored the next one.
    if (String(status).toLowerCase() === 'pending') return false;
    return sharedIsPolylineEligible({ status, isCyclingMarker, transportMode: null }) || isCyclingSegmentStop;
  });

  if (eligibleStops.length === 0) {
    console.log(`[routePolylineGenerator] ${source} — no eligible stops (en_route/in_transit) for polylines`);
    return polylineByDeliveryId;
  }

  // Effective origin. If originPoint is provided, every eligible stop gets an
  // inbound leg from it. If null, the first eligible stop IS the origin (no
  // inbound leg into it) — legacy fallback for routes with no home/anchor.
  const hasOrigin = originPoint && Number.isFinite(originPoint.lat) && Number.isFinite(originPoint.lon);
  const firstEligible = eligibleStops[0];
  let effectiveOrigin = hasOrigin
    ? { lat: originPoint.lat, lon: originPoint.lon }
    : { lat: firstEligible.lat, lon: firstEligible.lng };
  const stopsToPolyline = hasOrigin ? eligibleStops : eligibleStops.slice(1);
  const viaValid = !!(viaPointAfterOrigin && hasOrigin
    && Number.isFinite(Number(viaPointAfterOrigin.lat)) && Number.isFinite(Number(viaPointAfterOrigin.lon)));

  if (stopsToPolyline.length === 0) {
    console.log(`[routePolylineGenerator] ${source} — no coord-resolvable inbound legs, skipping polylines`);
    return polylineByDeliveryId;
  }

  // ── Order-unchanged short-circuit (owner request, Oct 5 2026) ──────────────
  // If the optimizer kept every stop in its existing order, the legs are the
  // same origin→stop geometry already stored on the deliveries. Regenerating
  // them burns a HERE/Google Router call per mode group for zero visual change.
  //   • All legs present + current leg still anchored at the origin + no
  //     live-GPS via → SKIP generation entirely; the writeBatch carries no
  //     encoded_polyline so existing polylines are preserved server-side/IDB.
  //   • Legs present and every stored leg still anchored at its current
  //     predecessor, but the driver's live GPS bends the current leg
  //     → regenerate ONLY that first leg; remaining legs keep their polylines.
  //   • Any stored leg NOT anchored at its current predecessor (Start Delivery
  //     renumber jumps a stop to the front, shifting adjacency) → FULL
  //     regeneration (owner report, Oct 7 2026).
  // ── ALWAYS REGENERATE (owner directive, Oct 29 2026) ────────────────────────
  // "Remove the rule that ignores polyline generation when no stops changed
  // their stop order — it's causing more issues than anything. Anytime polyline
  // generation is requested it should get polylines, whether that's accepting
  // stops, manual route optimization or the quick route adjustment panel. All
  // active stops should get repolylined regardless of whether they already have
  // polyline data."
  //
  // The Oct 5 / Oct 13 order-unchanged skip (and its leg-reuse / current-leg-
  // only tiers) is GONE. Every invocation generates a leg for EVERY target, so
  // a stale, mis-anchored or half-written leg can never survive a generation
  // pass. `orderUnchanged` and `forceRegenerate` stay in the signature for
  // callers but no longer change the outcome.
  const polyTargets = stopsToPolyline;
  // Route-order predecessor + co-located ids for the whole route (SHARED RULE
  // routeRules.coLocatedStopIds). Computed once so every group can use it.
  const _prevRouteStopById = new Map();
  for (let _i = 1; _i < polyTargets.length; _i += 1) {
    _prevRouteStopById.set(String(polyTargets[_i].delivery.id), polyTargets[_i - 1]);
  }
  const _addrOf = typeof addressOf === 'function'
    ? addressOf
    : (d) => d?.patient_address || d?.address || null;
  const _coLocatedRouteIds = coLocatedStopIds(polyTargets.map((t) => ({
    id: t.delivery.id,
    lat: t.lat,
    lon: t.lng,
    address: (() => { try { return _addrOf(t.delivery) || null; } catch (_) { return null; } })(),
  })));
  if (polyTargets.length > 0) {
    console.log(`[routePolylineGenerator] ${source} — ALWAYS REGENERATE (${polyTargets.length} leg(s)) — no order-unchanged skip, no leg reuse`);
  }

  // ── DEGENERATE-ORIGIN GUARD (owner directive, Oct 27 2026) ─────────────────
  // The current leg must run origin → [vias] → live GPS → first stop — NEVER
  // firstStop → GPS → firstStop. When the resolved origin sits ~AT the first
  // target (home == the store the route starts at, a completed stop sharing
  // the next stop's address, or a caller passing the first stop itself as the
  // origin), the requested leg loops back on itself. Re-anchor the current
  // leg at the live-GPS via instead (home→GPS→stop collapses to GPS→stop)
  // and suppress the duplicated via insertion.
  let _suppressLiveVia = false;
  let _suppressFirstLegVias = false;
  if (hasOrigin && polyTargets.length > 0) {
    const _haversineKm = (aLat, aLon, bLat, bLon) => {
      const _dLat = (bLat - aLat) * 111.32;
      const _dLon = (bLon - aLon) * 111.32 * Math.max(Math.cos(((aLat + bLat) / 2) * Math.PI / 180), 0.01);
      return Math.hypot(_dLat, _dLon);
    };
    const _firstT = polyTargets[0];
    const _originKm = _haversineKm(Number(effectiveOrigin.lat), Number(effectiveOrigin.lon), Number(_firstT.lat), Number(_firstT.lng));
    // OWNER RULE (Dec 2 2026): ignore the driver's live location when he is too
    // close to EITHER end of the leg. The origin case is the one that kept
    // breaking: parked on the last finished stop, the GPS via sits on the chain
    // head, the provider collapses origin -> GPS -> stop, and the current leg
    // was stored as a stub. The stop-side case is handled below as before.
    if (viaValid) {
      const _viaToOriginKm = _haversineKm(Number(viaPointAfterOrigin.lat), Number(viaPointAfterOrigin.lon), Number(effectiveOrigin.lat), Number(effectiveOrigin.lon));
      const _viaToStopKm = _haversineKm(Number(viaPointAfterOrigin.lat), Number(viaPointAfterOrigin.lon), Number(_firstT.lat), Number(_firstT.lng));
      if (_viaToOriginKm <= 0.1 || _viaToStopKm <= 0.1) {
        _suppressLiveVia = true;
        console.warn(`[routePolylineGenerator] ${source} — live-GPS via sits ${(_viaToOriginKm * 1000).toFixed(0)}m from the origin / ${(_viaToStopKm * 1000).toFixed(0)}m from stop ${_firstT.delivery?.stop_order ?? ''} — ignored so the leg draws origin → stop (owner Dec 2)`);
      }
    }
    if (_originKm < 0.15 && viaValid) {
    // OWNER REPORT (Oct 28 2026): when the origin IS the first stop's location
    // the leg can only be a round trip - deviation vias drew destination ->
    // vias -> destination (a 7.27km closed loop). Every via on that leg is
    // dropped: there is no outbound path to bend, so a via can only double back.
    if (_originKm < 0.15) {
      _suppressFirstLegVias = true;
      console.warn(`[routePolylineGenerator] ${source} - polyline origin sits AT the first stop (${_originKm.toFixed(3)}km) - dropping its ${Array.isArray(_firstT.delivery?.deviation_waypoints) ? _firstT.delivery.deviation_waypoints.length : 0} deviation via(s): they can only draw a round trip back to the same stop (owner Oct 28)`);
    }

      effectiveOrigin = { lat: Number(viaPointAfterOrigin.lat), lon: Number(viaPointAfterOrigin.lon) };
      _suppressLiveVia = true;
      console.warn(`[routePolylineGenerator] ${source} — polyline origin ≈ first stop (${_originKm.toFixed(3)}km) — re-anchored current leg at the live-GPS via to avoid a stop→GPS→stop loop (owner Oct 27)`);
    } else if (_originKm < 0.15) {
      console.warn(`[routePolylineGenerator] ${source} — polyline origin ≈ first stop (${_originKm.toFixed(3)}km) with no live-GPS via — inbound leg is degenerate (origin==destination)`);
    }
  }

  // Build transport-mode groups (consecutive runs of the same mode).
  // Each group's fromPoint = effectiveOrigin for group[0], else the last stop of
  // the previous group. HERE/Google accept one transport mode per call.
  // OWNER RULE (Nov 24 2026): a PENDING stop is never a polyline ORIGIN. It gets
  // no leg of its own, so it must not anchor the next stop's leg either — that is
  // how a line appeared to run from a pending stop into the cycling end marker and
  // into a Callingwood pickup. A pending stop is still a DESTINATION (the boundary
  // markers stay eligible while pending), it just cannot be a fromPoint.
  // OWNER REPORT (Nov 27 2026): "a bunch of stops with the wrong origin points,
  // all regenerating from the most recent stop I finished instead of from the
  // stop numerically before it." Cause: skipping pending stops as anchors meant
  // every pending stop fell back to the same last non-pending stop (or the
  // route origin), so N pending legs all fanned out of the last finished stop.
  // Each leg now chains off the stop numerically before it. A pending stop is
  // still never the ORIGIN of the whole route (effectiveOrigin keeps that job).
  const _anchorBefore = (idx) => {
    for (let j = idx - 1; j >= 0; j -= 1) {
      const t = polyTargets[j];
      if (t) return { lat: t.lat, lon: t.lng };
    }
    return effectiveOrigin;
  };
  const modeGroups = [];
  for (let i = 0; i < polyTargets.length; i++) {
    const stop = polyTargets[i];
    const mode = resolveMode(stop.delivery);
    const prev = (i === 0) ? effectiveOrigin : _anchorBefore(i);
    const last = modeGroups[modeGroups.length - 1];
    if (last && last.mode === mode) {
      last.stops.push(stop);
    } else {
      modeGroups.push({ mode, fromPoint: { lat: prev.lat, lon: prev.lon }, stops: [stop] });
    }
  }

  // OWNER SPEC (Nov 13 2026) alternate pass: when the cycling start marker is
  // already finished it is not polyline-eligible, so the bicycle group would
  // otherwise hang off whatever stop happened to precede the loop. Anchor the
  // bicycle group at the start marker itself.
  if (_cyclingLoopActive && _cyclingStartPoint
    && Number.isFinite(_cyclingStartPoint.lat) && Number.isFinite(_cyclingStartPoint.lon)) {
    const _bikeGroup = modeGroups.find((g) => g.mode === 'cycling');
    if (_bikeGroup) {
      const _dx = Math.abs(Number(_bikeGroup.fromPoint.lat) - _cyclingStartPoint.lat);
      const _dy = Math.abs(Number(_bikeGroup.fromPoint.lon) - _cyclingStartPoint.lon);
      if (_dx > 1e-6 || _dy > 1e-6) {
        _bikeGroup.fromPoint = { ..._cyclingStartPoint };
        console.log(`[routePolylineGenerator] ${source} — bicycle pass re-anchored at the cycling start marker (owner spec Nov 13)`);
      }
    }
  }

  console.log(`[routePolylineGenerator] ${source} — polyline mode groups: ${modeGroups.map(g => `${g.mode}×${g.stops.length}`).join(', ')}, origin=${hasOrigin ? 'provided' : 'first_stop'}`);

  const useGooglePoly = polylineProvider === 'google' && polylineApiKey;

  // ── Deviation waypoints (Sep 17 2026) ──────────────────────────────────────
  // Stops may carry `deviation_waypoints` — GPS points recorded by the
  // current-leg deviation regen when the driver strayed off the planned leg
  // (see currentLegRegenerator.js). They are inserted as via waypoints on that
  // stop's inbound leg so ANY polyline regeneration (manual re-optimization
  // mid-route, admin regenerate on completed routes, coordinator refreshes)
  // keeps the leg snapped to the path actually driven instead of reverting to
  // the theoretical route. No cap (owner rule Dec 11 2026): every recorded
  // point of the leg is a via, in timestamp order.
  const getDeviationWaypoints = (delivery) => {
    const raw = Array.isArray(delivery?.deviation_waypoints) ? delivery.deviation_waypoints : [];
    // OWNER REPORT (Dec 15 2026): near-duplicate fixes from one detour collapse
    // to ONE via (stop #15's 4 points 175-241m apart became 1). Same rule the
    // repolyline FAB uses, so every path that rebuilds a leg agrees.
    return pickDeviationVias(raw
      .filter((p) => p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng)))
      .sort((a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || '')))
      .map((p) => ({ lat: Number(p.lat), lon: Number(p.lng), timestamp: p.timestamp || null })));
  };
  const groupResults = await Promise.all(modeGroups.map(async (group, groupIdx) => {
    const useVia = groupIdx === 0 && viaValid;
    // Build the group's point list with per-stop deviation via chains:
    //   [fromPoint, (stop0's deviation vias, chronological), (live GPS), stop0,
    //    (stop1's deviation vias), stop1, ...]
    // Deviation points were recorded BEFORE the driver's current position, so
    // they precede the live-GPS via on the current leg — the leg then renders
    // the actual driven path (origin → detour points → GPS) followed by the
    // remaining path to the stop, with no backtracking.
    const points = [{ lat: group.fromPoint.lat, lon: group.fromPoint.lon }];
    let liveViaIdx = -1;
    const stopIdxs = [];       // index of each stop's own coordinate in `points`
    const stopViaCounts = [];  // deviation via count on each stop's inbound chain
    group.stops.forEach((stop, stopLocalIdx) => {
      // Stale-via guard applies to the CURRENT leg only (group 0, first stop) —
      // its origin is the last finished stop, whose completion time bounds the
      // valid via window. Later legs' origins are previous stops; their vias
      // were re-guarded by the engine's transfer cleanup before writeBatch.
      // OWNER RULE (Nov 16 2026): ONLY the stop the driver is heading to now may
      // contribute deviation points. Not the origin (a finished stop), not any
      // stop further down the route. The points recorded on the current stop are
      // the ones that describe the road actually driven since the origin, so they
      // go first, then the live GPS fix, then the active stops in stop order.
      // The old stale-timestamp filter and the 3x/5km detour budget are gone:
      // the owner wants the driven path drawn as recorded.
      let vias = [];
      // Shared rule (routeRules.js) - the same predicate the server engine uses.
      if (sharedLegContributesVias(groupIdx, stopLocalIdx) && !_suppressFirstLegVias) {
        vias = getDeviationWaypoints(stop.delivery);
      }
      vias.forEach((v) => points.push(v));
      stopViaCounts.push(vias.length);
      // OWNER REPORT Oct 30 2026 (cycling start marker got a blank 1-point
      // polyline): the driver was standing ON the first in-flight stop when the
      // leg was generated, so the live-GPS via sat within a few metres of the
      // destination. The Router then collapsed origin→GPS→stop into a
      // zero-length section, the leg fell through to the synthesis path below
      // and a GPS≈stop stub (12 chars, one real point) was written — the marker
      // showed no line back to the previous finished stop. A via that is already
      // at the stop carries no information: drop it and let the leg draw
      // origin → stop as a normal road leg.
      const _viaAtStopKm = (() => {
        if (!useVia || liveViaIdx !== -1 || _suppressLiveVia) return null;
        const _gLat = Number(viaPointAfterOrigin.lat);
        const _gLon = Number(viaPointAfterOrigin.lon);
        if (!Number.isFinite(_gLat) || !Number.isFinite(_gLon)) return null;
        return haversineKm(_gLat, _gLon, Number(stop.lat), Number(stop.lng));
      })();
      const _viaSuppressedAtStop = _viaAtStopKm != null && _viaAtStopKm <= 0.1;
      if (_viaSuppressedAtStop) {
        console.log(`[routePolylineGenerator] ${source} — live-GPS via is ${(_viaAtStopKm * 1000).toFixed(0)}m from the first stop (driver already there) — omitted so the inbound leg draws origin → stop`);
      }
      if (useVia && liveViaIdx === -1 && !_suppressLiveVia && !_viaSuppressedAtStop) {
        liveViaIdx = points.length;
        points.push({ lat: Number(viaPointAfterOrigin.lat), lon: Number(viaPointAfterOrigin.lon) });
      }
      stopIdxs.push(points.length);
      points.push({ lat: stop.lat, lon: stop.lng });
    });
    // OWNER SPEC (Oct 30 2026): close the pass at the driver's home so ONE
    // request covers the whole remaining route. The trailing section belongs to
    // no stop, so section→stop mapping below is unchanged.
    if (groupIdx === modeGroups.length - 1 && destinationPoint
      && Number.isFinite(Number(destinationPoint.lat)) && Number.isFinite(Number(destinationPoint.lon))) {
      const _lastPt = points[points.length - 1];
      const _homeKm = Math.hypot(
        (Number(destinationPoint.lat) - _lastPt.lat) * 111.32,
        (Number(destinationPoint.lon) - _lastPt.lon) * 111.32 * Math.max(Math.cos(((Number(destinationPoint.lat) + _lastPt.lat) / 2) * Math.PI / 180), 0.01)
      );
      if (_homeKm > 0.05) {
        points.push({ lat: Number(destinationPoint.lat), lon: Number(destinationPoint.lon) });
      }
    }
    const viaTotal = stopViaCounts.reduce((s, n) => s + n, 0) + (liveViaIdx !== -1 ? 1 : 0);
    // SHARED RULE (routeRules splitDegenerateLegs/expandDegenerateSections): a leg
    // whose two ends share coordinates is never sent as a duplicate waypoint, and
    // the provider's sections are expanded back to one per original leg so the
    // index math below stays 1:1 (owner report Nov 20 2026 — interstore drop-off
    // + store pickup at the same location drew a straight line on the next stop).
    const _legSplit = splitDegenerateLegs(points);
    const _providerPoints = _legSplit.requestPoints.length >= 2 ? _legSplit.requestPoints : points;
    const _rawResult = useGooglePoly
      ? await getMultiStopRouteGoogle(_providerPoints, group.mode, polylineApiKey, { driverId, userName, purpose: logPurpose, ...getPolylineRoutePrefs() }).catch((err) => {
          console.error(`[routePolylineGenerator] ${source} — Google Directions THREW (mode=${group.mode}), degrading to crow-flies:`, err?.message || err);
          return { sections: crowFliesSections(_providerPoints, group.mode), usedFallbackPolyline: true };
        })
      : await getMultiStopRouteHere(_providerPoints, group.mode, hereApiKey, { driverId, userName, logPurpose }).catch((err) => {
          console.error(`[routePolylineGenerator] ${source} — HERE Router v8 THREW (mode=${group.mode}), degrading to crow-flies:`, err?.message || err);
          return { sections: crowFliesSections(_providerPoints, group.mode), usedFallbackPolyline: true };
        });
    const result = _legSplit.degenerate.some(Boolean)
      ? {
          ..._rawResult,
          sections: expandDegenerateSections({
            points,
            degenerate: _legSplit.degenerate,
            sections: _rawResult.sections || [],
            transportMode: group.mode,
          }),
        }
      : _rawResult;
    console.log(`[routePolylineGenerator] ${source} — ${useGooglePoly ? 'Google' : 'HERE'} ${group.mode} returned ${result.sections.length} sections for ${points.length} points${useVia ? ' (incl. live-GPS via)' : ''}${viaTotal ? ` (incl. ${viaTotal} via point(s))` : ''}`);
    return { group, sections: result.sections || [], useVia, liveViaIdx, stopIdxs, stopViaCounts, points };
  }));

  for (const { group, sections, useVia, liveViaIdx, stopIdxs, stopViaCounts, points } of groupResults) {
    group.stops.forEach((stop, groupLocalIndex) => {
      const stopIdx = stopIdxs[groupLocalIndex];
      const viaCount = stopViaCounts[groupLocalIndex] || 0;
      // The live-GPS via sits on the current leg only (group 0, first stop).
      const liveViaOnThisLeg = useVia && liveViaIdx !== -1 && groupLocalIndex === 0;

      // Section range for this stop's inbound chain (chain of origin/vias → stop):
      //   renderStart — 0 on the live-GPS current leg (include the driven
      //     origin→GPS pre-leg, per the Sep 11 spec), else the first
      //     deviation-via section of the chain.
      //   metricsStart — when the live-GPS via is on this leg, ONLY the final
      //     GPS→stop section counts (ETA/distance = what's still ahead of the
      //     driver). Otherwise the whole inbound chain (including deviation
      //     vias) sums into the leg's travel time/distance.
      const renderStart = liveViaOnThisLeg ? 0 : Math.max(0, stopIdx - 1 - viaCount);
      const metricsStart = liveViaOnThisLeg ? Math.max(1, stopIdx - 1) : Math.max(0, stopIdx - 1 - viaCount);

      const chainSections = sections.slice(renderStart, stopIdx).filter(Boolean);
      let encoded = null;
      if (chainSections.length === 1) {
        encoded = chainSections[0].encoded_polyline || null;
      } else if (chainSections.length > 1) {
        encoded = chainSections.reduce((acc, sec) => mergeGooglePolylines(acc, sec?.encoded_polyline || null), null);
      }

      // ── GEOMETRY BY POSITION, NOT BY INDEX (owner report, Nov 12 2026: "the
      // current leg still has no polyline" while every other leg drew). The
      // slice above assumes ONE returned section per requested point. When the
      // provider drops or collapses a section (a via sitting on the origin, a
      // partial response, a zero-length pair) every later index shifts and the
      // current leg's slice comes back empty or degenerate - and the single
      // route call that produced the rest of the route is then thrown away for
      // that leg. Fall back to the section that actually ENDS at this stop:
      // geometry is matched by position, so a missing section can no longer
      // blank a leg. Same one provider call, no extra request.
      // ── CLUSTER GUARD INPUTS — MUST BE DECLARED BEFORE THE RECOVERY BLOCK ──
      // OWNER RULE (Nov 20 2026): a stop whose inbound leg is co-located with the
      // stop before it is a SECOND (or later) stop at the same location — it keeps
      // NO polyline. Only the first stop there paints the arrival, and the last
      // one there is the origin of the next leg. Every geometry-recovery path
      // below is skipped for these stops.
      // BUG (w263-w267, found Nov 20 2026): these two consts were declared ~85
      // lines BELOW the recovery block that reads _coLocatedInbound, so every
      // polyline generation threw "Cannot access '_coLocatedInbound' before
      // initialization" (temporal dead zone). Full optimizations silently fell
      // back and every route-deviation regen failed, so a deviated current leg
      // never redrew. Declared here, before their first read.
      const _sameLeg = liveViaOnThisLeg ? null : sameAnchorLeg(points[stopIdx - 1], points[stopIdx]);
      const _coLocatedInbound = !!_sameLeg || sections[stopIdx - 1]?.degenerate_leg === true;

      const _usableEncoded = (enc) => {
        if (typeof enc !== 'string' || enc.length <= 10) return false;
        try {
          const pts = decodeGooglePolyline(enc);
          if (!Array.isArray(pts) || pts.length < 2) return false;
          return new Set(pts.map((pt) => `${Number(pt?.[0]).toFixed(5)},${Number(pt?.[1]).toFixed(5)}`)).size >= 2;
        } catch (_) { return false; }
      };
      if (!_coLocatedInbound && !_usableEncoded(encoded) && sections.length > 0) {
        let _bestIdx = -1;
        let _bestKm = Infinity;
        sections.forEach((sec, i) => {
          const enc = sec?.encoded_polyline;
          if (typeof enc !== 'string' || enc.length <= 10) return;
          let pts = null;
          try { pts = decodeGooglePolyline(enc); } catch (_) { pts = null; }
          const end = Array.isArray(pts) && pts.length ? pts[pts.length - 1] : null;
          if (!end) return;
          const km = haversineKm(Number(end[0]), Number(end[1]), Number(stop.lat), Number(stop.lng));
          if (km < _bestKm) { _bestKm = km; _bestIdx = i; }
        });
        if (_bestIdx >= 0 && _bestKm <= 0.25) {
          const _start = Math.max(0, _bestIdx - viaCount);
          const _matched = sections.slice(_start, _bestIdx + 1).filter(Boolean);
          const _candidate = _matched.length === 1
            ? (_matched[0]?.encoded_polyline || null)
            : _matched.reduce((acc, sec) => mergeGooglePolylines(acc, sec?.encoded_polyline || null), null);
          if (_usableEncoded(_candidate)) {
            encoded = _candidate;
            console.warn(`[routePolylineGenerator] ${source} — stop ${stop.delivery?.stop_order ?? ''} geometry recovered by position: section ${_bestIdx} ends ${_bestKm.toFixed(3)}km from the stop (index slice had nothing usable)`);
          }
        }
      }

      const metricSections = sections.slice(metricsStart, stopIdx).filter(Boolean);
      let metricDuration = null;
      let metricDistance = null;
      if (metricSections.length === 1) {
        // No vias on the inbound chain — the single section IS the leg
        // (identical to the pre-deviation-waypoint behavior).
        metricDuration = metricSections[0].estimated_duration_minutes ?? null;
        metricDistance = metricSections[0].estimated_distance_km ?? null;
      } else if (metricSections.length > 1) {
        // Multi-section chain (deviation vias and/or pre-leg): sum the chain
        // so the leg's ETA/distance reflect the true path through the vias.
        metricDuration = metricSections.reduce((s, sec) => s + (Number(sec?.estimated_duration_minutes) || 0), 0);
        metricDistance = Number(metricSections.reduce((s, sec) => s + (Number(sec?.estimated_distance_km) || 0), 0).toFixed(3));
      }

      // Duplicate-coordinate leg (owner fix, Oct 15 2026): synthesize a clean
      // degenerate leg when this stop sits at (nearly) the same point as its
      // inbound anchor — HERE's zero/missing section would otherwise leave the
      // STALE previous-route polyline attached to this stop.
      // OWNER FIX (Oct 27 2026): NEVER on the CURRENT LEG. When the driver has
      // ARRIVED (live GPS within 50m of the stop), the inbound anchor IS the
      // GPS via — the synthesis replaced the whole home→driven-path→GPS→stop
      // chain with a 2-point GPS→stop stub, which every reoptimization then
      // "deleted" the current leg visually (owner report: reopts kept wiping
      // the home→stop#1 line). The current leg keeps its full rendered chain.
      // ── CO-LOCATED STOPS SHARE ONE LINE (owner request Nov 18 2026) ──────
      // Stops 23 and 24 sat at the same door and EACH drew a polyline into it.
      // A stop at the same coordinates as the stop before it in the route is
      // part of the same cluster: only the FIRST member of the cluster keeps a
      // line into the location, every later member is cleared (SHARED RULE:
      // routeRules.isCoLocatedStop). Emitted as coLocatedWithPrevious so the
      // writeBatch nulls the stored leg instead of keeping a stale one.
      // OWNER REPORT (Nov 24 2026): co-location is a ROUTE-ORDER fact, not a
      // group fact. Comparing only inside the transport-mode group missed a
      // cluster that straddles a group boundary (a cycling loop's first pending
      // marker beside the marker before it), so the second marker kept the leg
      // from an earlier pass. Now the previous stop in route order decides.
      const _prevGroupStop = groupLocalIndex > 0 ? group.stops[groupLocalIndex - 1] : null;
      const _prevRouteStop = _prevRouteStopById.get(stop.delivery.id) || null;
      const _coLocated = _coLocatedRouteIds.has(String(stop.delivery.id))
        || (_prevRouteStop ? isCoLocatedStop(_prevRouteStop, stop) : false)
        || (_prevGroupStop ? isCoLocatedStop(_prevGroupStop, stop) : false);
      if (_coLocated) {
        polylineByDeliveryId.set(stop.delivery.id, {
          encodedPolyline: null,
          estimatedDistanceKm: 0,
          estimatedDurationMinutes: 0,
          transportMode: group.mode,
          coLocatedWithPrevious: true,
        });
        if (directionsLegs && routeStops) {
          const _coIdx = routeStops.findIndex((rs) => rs.delivery.id === stop.delivery.id);
          if (_coIdx !== -1) directionsLegs[_coIdx] = { ...directionsLegs[_coIdx], duration: 0, distance: 0 };
        }
        return;
      }

      // OWNER REPORT (Nov 24 2026): a provider ZERO-LENGTH section (1 point) used to
      // survive until the very end, where it was nulled AFTER the straight-line
      // recovery — so the stop kept its OLD stored leg, anchored at a stop that is no
      // longer its predecessor. Null it here, before the recovery, so the leg is
      // rebuilt from the real anchor.
      if (typeof encoded === 'string' && encoded.length > 0) {
        let _prePts = null;
        try { _prePts = decodeGooglePolyline(encoded); } catch (_) { _prePts = null; }
        const _preDistinct = Array.isArray(_prePts)
          ? new Set(_prePts.map((pt) => `${Number(pt?.[0]).toFixed(5)},${Number(pt?.[1]).toFixed(5)}`)).size
          : 0;
        if (_preDistinct < 2) encoded = null;
      }

      if (_sameLeg) {
        encoded = _sameLeg.encoded;
        metricDuration = _sameLeg.durationMinutes;
        metricDistance = _sameLeg.distanceKm;
      }
      if (_coLocatedInbound) {
        encoded = null;
        metricDuration = 0;
        metricDistance = 0;
      }

      // OWNER FIX (Oct 23 2026 — Quick Route Adjustments polyline deletion):
      // a full regeneration must leave EVERY remaining stop with a painted
      // leg. When the provider's response is partial (one leg's section
      // missing/zero — rate-limit blip, route-calc failure on that pair) the
      // slice above yields encoded=null; the writeBatch then skips the field,
      // the stale leg is dropped downstream, and the stop shows NO line
      // ("deleting polylines"). Synthesize a straight-line leg from the
      // chain's inbound anchor to the stop instead — the next healthy
      // optimization replaces it with the true road shape.
      if (!_coLocatedInbound && encoded == null) {
        // OWNER FIX Oct 30 2026: on the CURRENT leg the inbound anchor is the
        // leg ORIGIN (last finished stop / home) — never the live-GPS via, which
        // sits next to the destination and produced a 12-char stub "leg".
        const _chainAnchor = points[liveViaOnThisLeg ? 0 : Math.max(0, stopIdx - 1 - viaCount)];
        const _aLat = Number(_chainAnchor?.lat), _aLon = Number(_chainAnchor?.lon);
        const _bLat = Number(stop.lat), _bLon = Number(stop.lng);
        if ([_aLat, _aLon, _bLat, _bLon].every(Number.isFinite)) {
          const _km = haversineKm(_aLat, _aLon, _bLat, _bLon);
          encoded = encodeGooglePolyline([[_aLat, _aLon], [_bLat, _bLon]]);
          if (metricDuration == null) metricDuration = Math.max(1, Math.ceil((_km / 40) * 60));
          if (metricDistance == null) metricDistance = Number(_km.toFixed(3));
          console.warn(`[routePolylineGenerator] ${source} — leg INTO stop ${stop.delivery?.tracking_number || stop.delivery?.id} had no route section (partial provider response) — synthesized straight-line leg (${_km.toFixed(2)}km) instead of deleting the polyline`);
        }
      }

      // FINAL GEOMETRY GATE (owner report Oct 28 2026): nothing leaves this
      // function as a closed loop. A leg that starts and ends in the same place
      // while its length dwarfs the anchor->stop distance is the "routes back
      // to the current stop" shape; substitute a straight anchor->stop line so
      // the loop can never be painted or persisted again.
      if (!_coLocatedInbound && encoded != null) {
        const _gateAnchor = points[liveViaOnThisLeg ? 0 : Math.max(0, stopIdx - 1 - viaCount)];
        const _gated = guardLegGeometry({
          encoded,
          decode: decodeGooglePolyline,
          encode: encodeGooglePolyline,
          anchor: _gateAnchor,
          stop: { lat: stop.lat, lng: stop.lng },
          log: (msg) => console.warn(`[routePolylineGenerator] ${source} - ${msg}`),
        });
        if (_gated.replaced) {
          encoded = _gated.encodedPolyline;
          if (metricDistance == null && Number.isFinite(Number(_gateAnchor?.lat))) {
            metricDistance = Number(haversineKm(Number(_gateAnchor.lat), Number(_gateAnchor.lon), Number(stop.lat), Number(stop.lng)).toFixed(3));
          }
        }
      }

      // OWNER REPORT Oct 30 2026 (current leg cleared on Start, never re-encoded):
      // when the next stop sits at/near the previous stop (multi-suite buildings,
      // same-address pairs) the Router returns a ZERO-LENGTH section — a 1-point
      // polyline. That stub used to be written over the good stored leg, so the
      // drawn route vanished and no later pass could restore it. A section with
      // fewer than 2 distinct points is never a leg: keep the stored geometry.
      if (typeof encoded === 'string' && encoded.length > 0) {
        let _pts = null;
        try { _pts = decodeGooglePolyline(encoded); } catch (_) { _pts = null; }
        const _distinct = Array.isArray(_pts)
          ? new Set(_pts.map((pt) => `${Number(pt?.[0]).toFixed(5)},${Number(pt?.[1]).toFixed(5)}`)).size
          : 0;
        if (_distinct < 2) {
          console.log(`[routePolylineGenerator] ${source} — stop ${stop.delivery?.stop_order} got a zero-length section (${encoded.length} chars, ${_distinct} distinct points) — keeping the stored leg instead of writing a stub`);
          encoded = null;
        }
      }

      // Trim any superset geometry back to THIS leg's own anchor (Nov 27 2026).
      if (typeof encoded === 'string' && encoded.length > 0) {
        const _trimAnchor = points[liveViaOnThisLeg ? 0 : Math.max(0, stopIdx - 1 - viaCount)];
        encoded = trimLegToAnchor(
          encoded,
          _trimAnchor?.lat, _trimAnchor?.lon,
          stop.lat, stop.lng,
        );
      }

      // OWNER REPORT (Nov 27 2026, second pass): forcing the leg ends onto the
      // marker coordinates drew a visible straight run from the road up to the
      // pin on EVERY stop ("stops short then runs straight to the GPS point").
      // The provider already ends at the road in front of the address; only
      // sub-metre rounding gaps are closed here, nothing bigger.
      if (!_coLocatedInbound && typeof encoded === 'string' && encoded.length > 0) {
        try {
          const _snapAnchor = points[liveViaOnThisLeg ? 0 : Math.max(0, stopIdx - 1 - viaCount)];
          const _saLat = Number(_snapAnchor?.lat), _saLon = Number(_snapAnchor?.lon);
          const _sbLat = Number(stop.lat), _sbLon = Number(stop.lng);
          const _snapPts = decodeGooglePolyline(encoded);
          if (Array.isArray(_snapPts) && _snapPts.length >= 2) {
            let _snapped = false;
            const _lastIdx = _snapPts.length - 1;
            if ([_saLat, _saLon].every(Number.isFinite)
              && haversineKm(_saLat, _saLon, _snapPts[0][0], _snapPts[0][1]) <= 0.005) {
              _snapPts[0] = [_saLat, _saLon];
              _snapped = true;
            }
            if ([_sbLat, _sbLon].every(Number.isFinite)
              && haversineKm(_sbLat, _sbLon, _snapPts[_lastIdx][0], _snapPts[_lastIdx][1]) <= 0.005) {
              _snapPts[_lastIdx] = [_sbLat, _sbLon];
              _snapped = true;
            }
            if (_snapped) encoded = encodeGooglePolyline(_snapPts);
          }
        } catch (_snapErr) { /* geometry left as the provider returned it */ }
      }

      const _winterDurationMinutes = metricDuration;
      polylineByDeliveryId.set(stop.delivery.id, {
        encodedPolyline: encoded,
        estimatedDistanceKm: metricDistance,
        estimatedDurationMinutes: _winterDurationMinutes,
        transportMode: group.mode,
      });
      // Sync directionsLegs (main path only) using the stop's index in routeStops.
      if (directionsLegs && routeStops && _winterDurationMinutes && Number(_winterDurationMinutes) > 0) {
        const routeStopIdx = routeStops.findIndex(s => s.delivery.id === stop.delivery.id);
        if (routeStopIdx !== -1) {
          directionsLegs[routeStopIdx] = {
            ...directionsLegs[routeStopIdx],
            duration: Number(_winterDurationMinutes) * 60,
            distance: metricDistance != null
              ? Number(metricDistance) * 1000
              : directionsLegs[routeStopIdx]?.distance,
          };
        }
      }
    });
  }

  // ── CURRENT LEG — ITS OWN DEDICATED CALL, EVERY TIME (owner directive, Nov 12
  // 2026) ────────────────────────────────────────────────────────────────────
  // "Anytime the route is optimized or the polyline generator is called from
  // anywhere we just re-optimize all active stops including the current leg."
  // The current leg used to depend on its section inside the chained multi-stop
  // request. When the provider collapses or omits that section (identical
  // consecutive points, partial response, a via sitting on the origin) the leg
  // came back empty and the stop kept stale geometry - the driver's live leg
  // was blank while the rest of the route drew fine. It is now built by ONE
  // dedicated origin -> current stop call, no chain, no indexing, vias only
  // (capped, timestamp-guarded). Nothing else can shift it.
  if (hasOrigin && polyTargets.length > 0) {
    const _curStop = polyTargets[0];
    const _curLat = Number(_curStop.lat), _curLng = Number(_curStop.lng);
    const _directKm = haversineKm(Number(effectiveOrigin.lat), Number(effectiveOrigin.lon), _curLat, _curLng);
    // ONE CALL, NOT TWO (owner objection, Nov 12 2026). The chained request is
    // still the only routine API call: this repair runs ONLY when that chain
    // returned nothing usable for the current stop, which is the case that used
    // to leave the driver's live leg blank. A healthy chain costs exactly one
    // call, as before.
    const _chainedCur = polylineByDeliveryId.get(_curStop.delivery.id);
    // A chained leg that stops short of its stop (typically at the live-GPS via
    // because the GPS -> stop section was dropped) is NOT healthy: it must fall
    // through to the dedicated call below instead of being accepted half-drawn.
    const _chainedReachesStop = !!(_chainedCur?.encodedPolyline
      && legEndsAtStop(_chainedCur.encodedPolyline, _curLat, _curLng));
    const _chainedOk = !!(_chainedCur?.encodedPolyline && String(_chainedCur.encodedPolyline).length > 10)
      && _chainedReachesStop;
    if (_chainedCur?.encodedPolyline && !_chainedReachesStop) {
      console.warn(`[routePolylineGenerator] ${source} — current leg from the chained call stops SHORT of stop ${_curStop.delivery?.stop_order ?? ''} (ends away from the stop, usually at the live-GPS via) — redrawing it with the dedicated call instead of keeping a half leg`);
    }
    if (_chainedOk) {
      console.log(`[routePolylineGenerator] ${source} — current leg came from the single chained call (no extra request)`);
    } else if (Number.isFinite(_directKm) && _directKm > 0.05) {
      // OWNER RULE (Nov 16 2026): the current stop's deviation points only, as
      // recorded — no stale-timestamp filter, no detour budget.
      let _curVias = _suppressFirstLegVias ? [] : getDeviationWaypoints(_curStop.delivery);
      // OWNER REPORT (Dec 2 2026): the repair for a short chained leg must keep the
      // live-GPS via, otherwise the redrawn leg ignores where the driver actually is
      // and the drawn path no longer passes through them. Same gates as the chain:
      // only when the via is valid, not suppressed, and not already at the stop.
      if (viaValid && !_suppressLiveVia) {
        const _gLat = Number(viaPointAfterOrigin.lat);
        const _gLon = Number(viaPointAfterOrigin.lon);
        const _gToStopKm = haversineKm(_gLat, _gLon, _curLat, _curLng);
        if (Number.isFinite(_gLat) && Number.isFinite(_gLon) && _gToStopKm > 0.1) {
          _curVias = [..._curVias, { lat: _gLat, lon: _gLon }];
        }
      }
      const _curPoints = [
        { lat: Number(effectiveOrigin.lat), lon: Number(effectiveOrigin.lon) },
        ..._curVias.map((v) => ({ lat: Number(v.lat), lon: Number(v.lon) })),
        { lat: _curLat, lon: _curLng },
      ];
      try {
        const _curRes = await getMultiStopRouteByProvider(
          _curPoints,
          resolveMode(_curStop.delivery),
          {
            provider: polylineProvider,
            polylineApiKey,
            hereApiKey,
            driverId,
            userName,
            logPurpose: `Current leg — origin → stop ${_curStop.delivery?.stop_order ?? ''}`.trim(),
          }
        );
        // The LAST section is the final hop into the stop (GPS -> stop when the live
        // via is present): it alone drives the ETA / distance, exactly like the
        // chain's metricsStart. The DRAWN leg is every section merged, so the
        // origin -> GPS part stays on the line instead of the repair keeping only
        // the final hop (Dec 2 2026).
        const _curSecs = (_curRes?.sections || []).slice(0, _curPoints.length - 1).filter(Boolean);
        const _curSection = _curSecs[_curSecs.length - 1] || null;
        let _curEncoded = _curSecs.length > 1
          ? _curSecs.reduce((acc, sec) => mergeGooglePolylines(acc, sec?.encoded_polyline || null), null)
          : (_curSection?.encoded_polyline || null);
        if (typeof _curEncoded === 'string' && _curEncoded.length > 0) {
          let _curPts = null;
          try { _curPts = decodeGooglePolyline(_curEncoded); } catch (_) { _curPts = null; }
          const _curDistinct = Array.isArray(_curPts)
            ? new Set(_curPts.map((pt) => `${Number(pt?.[0]).toFixed(5)},${Number(pt?.[1]).toFixed(5)}`)).size
            : 0;
          if (_curDistinct < 2) _curEncoded = null;
        }
        if (_curEncoded && !legEndsAtStop(_curEncoded, _curLat, _curLng)) {
          // Even the dedicated call stopped short: a straight GPS -> stop tail closes
          // the gap so the leg always reaches the stop, never a half line.
          try {
            const _hp = decodeGooglePolyline(_curEncoded);
            const _tail = _hp[_hp.length - 1];
            if (_tail) {
              _curEncoded = encodeGooglePolyline([..._hp, [_curLat, _curLng]]);
              console.warn(`[routePolylineGenerator] ${source} — dedicated current leg still ended short of stop ${_curStop.delivery?.stop_order ?? ''}; closed with a straight tail so it reaches the stop`);
            }
          } catch (_) { /* leave as returned */ }
        }
        if (_curEncoded) {
          const _prevCur = polylineByDeliveryId.get(_curStop.delivery.id) || {};
          polylineByDeliveryId.set(_curStop.delivery.id, {
            encodedPolyline: _curEncoded,
            estimatedDistanceKm: Number.isFinite(Number(_curSection?.estimated_distance_km))
              ? Number(_curSection.estimated_distance_km)
              : (Number.isFinite(Number(_prevCur.estimatedDistanceKm)) ? Number(_prevCur.estimatedDistanceKm) : Number(_directKm.toFixed(3))),
            estimatedDurationMinutes: Number.isFinite(Number(_curSection?.estimated_duration_minutes))
              ? Number(_curSection.estimated_duration_minutes)
              : _prevCur.estimatedDurationMinutes,
            transportMode: resolveMode(_curStop.delivery),
          });
          console.log(`[routePolylineGenerator] ${source} — current leg rebuilt on its own: origin → stop ${_curStop.delivery?.stop_order ?? ''} (${_directKm.toFixed(2)}km direct)`);
        } else {
          console.warn(`[routePolylineGenerator] ${source} — current leg DEDICATED call produced no usable geometry (direct ${_directKm.toFixed(2)}km, vias ${_curVias.length}, sections ${(_curRes?.sections || []).length}) — existing leg left in place; origin ${Number(effectiveOrigin.lat).toFixed(5)},${Number(effectiveOrigin.lon).toFixed(5)} → stop ${_curLat.toFixed(5)},${_curLng.toFixed(5)}`);
        }
      } catch (_curErr) {
        console.warn(`[routePolylineGenerator] ${source} — current leg dedicated call failed: ${_curErr?.message || _curErr}`);
      }
    } else {
      console.warn(`[routePolylineGenerator] ${source} — current leg skipped: origin sits on the stop (${_directKm.toFixed(3)}km) — nothing to draw`);
    }
  }

  const _polyCount = [...polylineByDeliveryId.values()].filter(s => s?.encodedPolyline != null).length;
  if (_polyCount === 0) {
    console.warn(`[routePolylineGenerator] ${source} — produced 0 polylines despite ${eligibleStops.length} eligible stop(s) and ${polyTargets.length} leg(s) — investigate origin/coords/HERE response`);
  } else {
    console.log(`[routePolylineGenerator] ${source} — polylines generated: ${_polyCount}/${polyTargets.length} legs`);
  }

  return polylineByDeliveryId;
}