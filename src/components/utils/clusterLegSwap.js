/**
 * CLUSTERED-STOP LEG SWAP (owner request Dec 17 2026)
 *
 * "Let's make a change for clustered stops. If the driver completes a stop on
 * the cluster that is not marked as next delivery then we need to swap the
 * encoded polyline and deviation points data."
 *
 * Why: a stop's leg lives ON the stop it leads to. On a co-located cluster the
 * chain gives the lower-ordered stop the real driven leg and the flagged NEXT
 * stop the short hop between the two (both sit within 25 m, so that hop is a
 * stub). When the driver arrives at the cluster and completes the stop that is
 * NOT flagged as next, the leg he actually drove was recorded against the stop
 * he did not complete, and the still-open next stop keeps a stub. The map then
 * has no real current leg and the finished stop shows a leg it never drove.
 *
 * The fix is the literal one the owner asked for: exchange the leg geometry
 * (encoded_polyline + its estimated distance/duration) and the deviation points
 * between the completed stop and the co-located next stop, so the driven leg
 * follows the work still to do and the finished stop keeps the short hop. Each
 * receiving stop is re-stamped with its OWN stop_order, which keeps the w285
 * invariant (a stored leg is valid only when polyline_from_order === stop_order)
 * and stops the next audit from flagging both rows as orphans.
 *
 * Cluster test is the same 25 m radius the stop cards use for the multi-arrival
 * dialog (GPS_THRESH 0.025 km), so "clustered" means exactly what the driver saw.
 */

import { getDeliveryCoords } from './clientRouteEngine';

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);
export const CLUSTER_RADIUS_KM = 0.025;

/** Fields that describe a leg's geometry + its recorded detours. */
const LEG_FIELDS = ['encoded_polyline', 'polyline_from_order', 'estimated_distance_km', 'estimated_duration_minutes', 'deviation_waypoints'];

const kmBetween = (a, b) => {
  if (!a || !b) return Infinity;
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};

const hasPolyline = (d) =>
  !!d && typeof d.encoded_polyline === 'string' && d.encoded_polyline.trim().length > 0;

/**
 * The co-located stop that currently holds the next-delivery flag, if any.
 * Never the completed stop itself, never a terminal row, same driver + date.
 */
export function findClusterNextStop({ completedDelivery, allDeliveries = [], patients = [], stores = [], nextDeliveryId = null }) {
  if (!completedDelivery?.id) return null;
  const patientMap = new Map((patients || []).filter((p) => p?.id).map((p) => [p.id, p]));
  const storeMap = new Map((stores || []).filter((s) => s?.id).map((s) => [s.id, s]));

  const origin = (() => {
    try { return getDeliveryCoords(completedDelivery, patientMap, storeMap) || null; } catch (_) { return null; }
  })();
  if (!origin) return null;

  let best = null;
  for (const d of allDeliveries || []) {
    if (!d || !d.id || d.id === completedDelivery.id) continue;
    // A caller that already knows the elected next stop (the multi-arrival
    // dialog re-elects it inline) can name it, so a stale flag in the array it
    // holds can never move the swap onto the wrong stop.
    if (nextDeliveryId) {
      if (String(d.id) !== String(nextDeliveryId)) continue;
    } else if (d.isNextDelivery !== true) continue;
    if (TERMINAL_STATUSES.has(String(d.status || '').toLowerCase())) continue;
    if (String(d.driver_id || '') !== String(completedDelivery.driver_id || '')) continue;
    if (String(d.delivery_date || '') !== String(completedDelivery.delivery_date || '')) continue;
    const coords = (() => {
      try { return getDeliveryCoords(d, patientMap, storeMap) || null; } catch (_) { return null; }
    })();
    if (!coords) continue;
    const km = kmBetween(origin, coords);
    if (km > CLUSTER_RADIUS_KM) continue;
    if (!best || km < best.km) best = { delivery: d, km };
  }
  return best?.delivery || null;
}

/**
 * Pure planning step (no writes): the two patches to exchange.
 * Returns null when the situation does not apply.
 */
export function buildClusterLegSwap({ completedDelivery, allDeliveries = [], patients = [], stores = [], nextDeliveryId = null }) {
  if (!completedDelivery?.id) return null;
  // Only a stop the driver did NOT act on as the flagged next stop is a swap case.
  if (completedDelivery.isNextDelivery === true) return null;
  const nextStop = findClusterNextStop({ completedDelivery, allDeliveries, patients, stores, nextDeliveryId });
  if (!nextStop) return null;
  // BOTH stops must actually hold a leg, or there is nothing to exchange and a
  // one-sided "swap" would blank the current leg. The common case where the
  // completed stop is still PENDING (a pending stop never carries a leg) leaves
  // the next stop's real leg exactly where it belongs, so nothing happens.
  if (!hasPolyline(completedDelivery) || !hasPolyline(nextStop)) return null;

  const completedPatch = {};
  const nextPatch = {};
  for (const field of LEG_FIELDS) {
    if (field === 'polyline_from_order') continue;
    const fromCompleted = completedDelivery[field] ?? null;
    const fromNext = nextStop[field] ?? null;
    completedPatch[field] = fromNext;
    nextPatch[field] = fromCompleted;
  }
  // Re-stamp to each stop's own position so the leg/order invariant holds.
  completedPatch.polyline_from_order = Number(completedDelivery.stop_order) || null;
  nextPatch.polyline_from_order = Number(nextStop.stop_order) || null;

  return { nextStop, completedPatch, nextPatch };
}

/**
 * Apply the swap: writes both records locally + to the server queue and tells
 * every view to repaint. Safe to call on any completion — it no-ops unless the
 * completed stop was a non-next stop sitting on a cluster with the flagged next
 * stop. Never throws into the caller's completion path.
 */
export async function swapClusterLegData({ completedDelivery, allDeliveries = null, patients = [], stores = [], nextDeliveryId = null }) {
  try {
    // No list handed in: read the driver's route straight out of IndexedDB so the
    // next-delivery flag used for the swap is the one just written, never a stale
    // in-memory copy from before the completion.
    let route = allDeliveries;
    if (!Array.isArray(route) && completedDelivery?.driver_id && completedDelivery?.delivery_date) {
      const { offlineDB } = await import('./offlineDatabase');
      route = await offlineDB
        .getByIndex(offlineDB.STORES.DELIVERIES, 'date_driver', [String(completedDelivery.delivery_date), String(completedDelivery.driver_id)])
        .catch(() => []);
    }
    const plan = buildClusterLegSwap({ completedDelivery, allDeliveries: route || [], patients, stores, nextDeliveryId });
    if (!plan) return null;
    const { updateDeliveryLocal } = await import('./offlineMutations');
    const { nextStop, completedPatch, nextPatch } = plan;
    await Promise.all([
      updateDeliveryLocal(completedDelivery.id, completedPatch, { skipSmartRefresh: true }),
      updateDeliveryLocal(nextStop.id, nextPatch, { skipSmartRefresh: true }),
    ]);
    console.log(
      `[ClusterLegSwap] swapped leg + deviation data between completed stop ${completedDelivery.stop_order ?? completedDelivery.id} and co-located next stop ${nextStop.stop_order ?? nextStop.id}`
    );
    try {
      window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
        detail: {
          triggeredBy: 'clusterLegSwap',
          driverId: completedDelivery.driver_id,
          deliveryDate: completedDelivery.delivery_date,
        },
      }));
    } catch (_) { /* non-browser */ }
    return plan;
  } catch (err) {
    console.warn('[ClusterLegSwap] swap failed (completion unaffected):', err?.message || err);
    return null;
  }
}
