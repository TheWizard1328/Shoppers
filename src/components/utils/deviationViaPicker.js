// ── Deviation via picker ─────────────────────────────────────────────────────
// OWNER REPORT (Dec 15 2026): "we need to ensure that the repolyline function
// strategically chooses the best deviation points. If there are multiple points
// within a certain range of each other then choose 1 good one. IE: Points for
// Stop #15. There are 4 that are very close together. only one of these should
// be used."
//
// The deviation monitor records a GPS fix every time it notices the driver is
// off the planned leg, so a single detour that lasts a few minutes lands as
// several points 150-250m apart on the same stretch of road (stop #15 on
// Robert's 2026-12-15 route: 4 points, 175-241m apart). Handing all of them to
// the router as separate vias buys nothing — the line already bends through
// that detour — and every extra via is another routing point that can be
// dropped or mis-indexed by the provider.
//
// The rule: cluster consecutive points that are within DEVIATION_CLUSTER_STEP_KM
// of each other (chained, so a run of 200m hops collapses into ONE cluster) and
// keep exactly one point per cluster. The cluster never grows past
// DEVIATION_CLUSTER_SPAN_KM of real ground, so a genuine kilometre-long detour
// still gets more than one via and keeps its shape.
//
// Which point survives: the apex, i.e. the one furthest from the straight chord
// between the previous kept point and the point after the cluster. That is the
// deepest part of the detour, so the rebuilt leg still follows the road the
// driver actually took instead of cutting the corner.
//
// Pure functions, no imports, so every caller (repolyline FAB, polyline
// generator, current-leg regen, map dots) can share one rule.

/** Consecutive recorded fixes this close together describe the same detour. */
export const DEVIATION_CLUSTER_STEP_KM = 0.25;
/** A cluster never collapses more than this much real ground into one via. */
export const DEVIATION_CLUSTER_SPAN_KM = 0.75;

export const deviationKmBetween = (a, b) => {
  const lat1 = Number(a?.lat);
  const lon1 = Number(a?.lon ?? a?.lng);
  const lat2 = Number(b?.lat);
  const lon2 = Number(b?.lon ?? b?.lng);
  if (!Number.isFinite(lat1) || !Number.isFinite(lon1) || !Number.isFinite(lat2) || !Number.isFinite(lon2)) return Infinity;
  const kmPerLat = 111.32;
  const kmPerLng = 111.32 * Math.max(Math.cos(((lat1 + lat2) / 2) * Math.PI / 180), 0.01);
  return Math.hypot((lat2 - lat1) * kmPerLat, (lon2 - lon1) * kmPerLng);
};

/** Perpendicular distance (km) from a point to the segment a→b. */
const deviationPointToSegmentKm = (p, a, b) => {
  const lat = Number(p.lat);
  const lon = Number(p.lon ?? p.lng);
  const kmPerLat = 111.32;
  const kmPerLng = 111.32 * Math.max(Math.cos((lat * Math.PI) / 180), 0.01);
  const ax = (Number(a.lon ?? a.lng) - lon) * kmPerLng;
  const ay = (Number(a.lat) - lat) * kmPerLat;
  const bx = (Number(b.lon ?? b.lng) - lon) * kmPerLng;
  const by = (Number(b.lat) - lat) * kmPerLat;
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (!len2) return Math.hypot(ax, ay);
  let t = -(ax * dx + ay * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(ax + t * dx, ay + t * dy);
};

/**
 * Collapse near-duplicate deviation points to one representative each.
 * @param {Array<{lat:number, lon?:number, lng?:number}>} points ordered by time
 * @returns {Array} the surviving points, in their original order and shape
 */
export function pickDeviationVias(points) {
  const list = (Array.isArray(points) ? points : []).filter(p =>
    p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lon ?? p.lng)));
  if (list.length < 2) return list;

  // 1. Chain-cluster: extend while the next fix is close to the previous one AND
  //    the cluster has not swallowed more than its span.
  const clusters = [];
  let current = [list[0]];
  for (let i = 1; i < list.length; i += 1) {
    const prev = current[current.length - 1];
    const anchor = current[0];
    const nearPrev = deviationKmBetween(prev, list[i]) <= DEVIATION_CLUSTER_STEP_KM;
    const withinSpan = deviationKmBetween(anchor, list[i]) <= DEVIATION_CLUSTER_SPAN_KM;
    if (nearPrev && withinSpan) current.push(list[i]);
    else { clusters.push(current); current = [list[i]]; }
  }
  clusters.push(current);

  // 2. One representative per cluster: the apex of the detour.
  const out = [];
  clusters.forEach((cluster, idx) => {
    if (cluster.length === 1) { out.push(cluster[0]); return; }
    const prevKept = out[out.length - 1] || cluster[0];
    const nextCluster = clusters[idx + 1];
    const next = nextCluster ? nextCluster[0] : cluster[cluster.length - 1];
    let best = cluster[0];
    let bestKm = -1;
    for (const p of cluster) {
      const km = deviationPointToSegmentKm(p, prevKept, next);
      if (km > bestKm) { bestKm = km; best = p; }
    }
    out.push(best);
  });
  return out;
}

export default pickDeviationVias;
