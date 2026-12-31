// ── Chain-validated leg distance ────────────────────────────────────────────
// ONE source of truth for "how far did the driver actually drive", shared by the
// stats card (useLocalPerformanceStats) and the End of Day panel
// (EndOfDayStatsDialog) so the two can never disagree again.
//
// OWNER REPORT (Dec 28 2026): after the stats card was corrected to 93.22 km
// against a 90.4 km odometer, the End of Day panel still read ~25 km high for
// the same shift, because it summed travel_dist across every stop. travel_dist
// is stamped from the same leg polyline, and a stop that was re-planned keeps a
// polyline drawn from the ROUTE ORIGIN (store -> stop) instead of from where the
// driver actually was. Counting that leg adds ground he never covered: stop 23
// carried 28.52 km on a 3.9 km hop.
//
// RULE: walk the finished stops in the order they were actually completed and
// only accept a leg polyline whose FIRST point chains from the previous leg's
// last point. A broken chain is replaced by the straight line between the real
// endpoints — a small undercount instead of tens of phantom kilometres.
import { decodeGooglePolyline } from './routePolylineGenerator';
import { haversineKm } from './geoUtils';
import { resolveLegKm, isGeometryIssue, SAME_LOCATION_KM } from './legKmResolution';

// A position is only usable as a chain anchor when it is a real place. A decoded
// stub can hand back (0,0) or an out-of-range pair, and anchoring the next leg
// on one of those would mark a good polyline as broken.
const _sanePos = (p) => (Array.isArray(p)
  && Number.isFinite(p[0]) && Number.isFinite(p[1])
  && Math.abs(p[0]) <= 90 && Math.abs(p[1]) <= 180
  && !(p[0] === 0 && p[1] === 0)) ? p : null;

export const LEG_CHAIN_TOLERANCE_KM = 0.5;

// Polyline-derived leg km cache — keyed id:polylineSignature so a re-render (or
// a value the server healed) never re-decodes the same leg twice.
const _polylineKmCache = new Map();

// A stop counts as driven once it has an actual delivery time. Kept here so both
// panels filter finished stops the same way.
export const isFinishedForDistance = (delivery) => !!delivery?.actual_delivery_time;

// WHICH STOPS COUNT TOWARD DRIVEN KM — one predicate for the stats card, the End
// of Day panel and the Route Viewer header (owner decision Dec 30 2026: "all 3
// one rule"). A visited stop carries an actual_delivery_time and is in a terminal
// status; a cancelled stop the driver had already reached still counts the ground
// he covered getting there, while a pending/in-transit/en-route row does not.
const DRIVEN_KM_STATUSES = ['completed', 'failed', 'cancelled'];
export const countsForDrivenKm = (delivery) => {
  if (!delivery?.actual_delivery_time) return false;
  return DRIVEN_KM_STATUSES.includes(String(delivery.status || '').toLowerCase());
};

// Road length of a stored leg polyline, plus its first and last point — the
// endpoints are what prove the leg chains from where the previous stop ended.
export const polylineLegGeometry = (delivery) => {
  const poly = delivery?.encoded_polyline;
  if (typeof poly !== 'string' || poly.length <= 10) return { km: 0, first: null, last: null };
  const sig = `${delivery.id}:${poly.length}:${delivery.stop_order || 0}`;
  if (_polylineKmCache.has(sig)) return _polylineKmCache.get(sig);
  let km = 0;
  let first = null;
  let last = null;
  try {
    const pts = decodeGooglePolyline(poly);
    if (Array.isArray(pts) && pts.length > 1) {
      first = [pts[0][0], pts[0][1]];
      last = [pts[pts.length - 1][0], pts[pts.length - 1][1]];
    }
    for (let i = 1; i < pts.length; i++) {
      km += haversineKm(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]);
    }
  } catch (_) { km = 0; first = null; last = null; }
  const out = { km: Number(km.toFixed(3)), first, last };
  if (_polylineKmCache.size > 500) _polylineKmCache.clear();
  _polylineKmCache.set(sig, out);
  return out;
};

export const polylineLegKm = (delivery) => polylineLegGeometry(delivery).km;

// Completion order: actual_delivery_time first (the order the ground was
// covered), stop_order only as a tie-break.
const _completionOrder = (a, b) => {
  const ta = new Date(a?.actual_delivery_time || 0).getTime();
  const tb = new Date(b?.actual_delivery_time || 0).getTime();
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
  return Number(a?.stop_order || 0) - Number(b?.stop_order || 0);
};

const _modeOf = (delivery) => String(delivery?.transport_mode || 'driving').toLowerCase();

/**
 * Trusted kilometres for a set of FINISHED stops.
 *
 * @param {Array} finishedDeliveries stops that were actually driven to
 * @returns {{totalKm:number, drivingKm:number, cyclingKm:number,
 *            order:Array, perStop:Map<string,{km:number, plKm:number,
 *            chainBroken:boolean, travelDist:number, estKm:number,
 *            reason:string}>, geometryIssues:Array<{id:string,
 *            stopOrder:number|null, km:number, reason:string}>}}
 *
 * NO OPTIONS. There is no last-resort estimate a caller may inject any more
 * (owner decision Dec 30 2026): the stats card used to pass
 * patient.distance_from_store, so a stop with no leg geometry counted its
 * straight-line STORE -> patient distance (13.07 km for one redelivery) while
 * the End of Day panel and the Route Viewer header counted 0, and the two
 * disagreed by exactly that leg. Every surface now calls this with no arguments
 * and gets the same answer.
 *
 * A 0 km leg always carries a reason: 'same_location' when the previous stop's
 * end and this stop's own position are within SAME_LOCATION_KM (a real zero),
 * and 'no_data' when there was nothing to measure, which is reported in
 * geometryIssues so a broken polyline is never mistaken for a co-located stop.
 */
export function computeTrustedLegKm(finishedDeliveries) {
  const order = [...(finishedDeliveries || [])].filter(Boolean).sort(_completionOrder);
  const perStop = new Map();
  const geometryIssues = [];
  let totalKm = 0;
  let drivingKm = 0;
  let cyclingKm = 0;
  let prevLegEnd = null;

  order.forEach((delivery) => {
    // travel_dist is the polyline-stamped leg km (v372 single-writer rule). A
    // 0/absent travel_dist is the old completion-zeroing stamp, so it falls
    // through to the leg estimate instead of counting the stop as 0 km.
    const estKm = typeof delivery?.estimated_distance_km === 'number' ? delivery.estimated_distance_km : 0;
    const travelDist = Number(delivery?.travel_dist) || 0;
    const geom = polylineLegGeometry(delivery);
    const plKm = geom.km;
    let chainBroken = false;
    let straightKm = null;
    if (plKm > 0 && prevLegEnd && geom.first) {
      const gapKm = haversineKm(prevLegEnd[0], prevLegEnd[1], geom.first[0], geom.first[1]);
      if (Number.isFinite(gapKm) && gapKm > LEG_CHAIN_TOLERANCE_KM) {
        chainBroken = true;
        straightKm = geom.last
          ? haversineKm(prevLegEnd[0], prevLegEnd[1], geom.last[0], geom.last[1])
          : null;
      }
    }

    // Where this stop actually was: the end of its own leg, or its first point
    // when the stored line is a zero-length stub. Used both to measure a leg
    // that has no usable polyline and to prove a 0 km leg is a co-located pair
    // rather than broken data (owner rule Dec 30 2026).
    const stopPos = _sanePos(geom.last) || _sanePos(geom.first);
    const gapFromPrevKm = (prevLegEnd && stopPos)
      ? haversineKm(prevLegEnd[0], prevLegEnd[1], stopPos[0], stopPos[1])
      : null;

    // ONE decision table, shared by every surface that reports driven km.
    const { km: distToUse, reason } = resolveLegKm({
      polylineKm: plKm,
      chainBroken,
      straightKm,
      travelDist,
      estKm,
      gapFromPrevKm,
    });

    if (stopPos) prevLegEnd = stopPos;

    totalKm += distToUse;
    if (_modeOf(delivery) === 'cycling') cyclingKm += distToUse;
    else drivingKm += distToUse;

    perStop.set(delivery.id, {
      km: distToUse,
      plKm,
      chainBroken,
      travelDist,
      estKm,
      reason,
    });
    if (isGeometryIssue(reason)) {
      geometryIssues.push({
        id: delivery.id,
        stopOrder: delivery.stop_order ?? null,
        km: distToUse,
        reason,
      });
    }
  });

  return { totalKm, drivingKm, cyclingKm, order, perStop, geometryIssues };
}
