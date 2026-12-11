/**
 * deviationTransferOnDelete — deleting the NEXT stop CARRIES its deviation
 * points onto the stop that becomes next (owner report Dec 9 2026).
 *
 * "When a stop is deleted and it happens to be the current isNextDelivery flag
 * stop we need to make sure that all the deviation points from that stop get
 * saved to the next isNextDelivery stop once the route is re-optimized."
 *
 * Why this cannot be left to the optimizer: clientRouteEngine's transfer only
 * moves points it can still SEE. A deleted stop is gone from the deliveries
 * list before the engine runs, so its points vanish with the record — the
 * re-optimized current leg then snaps back to the theoretical line even though
 * the driver really drove those detours. The callers therefore capture the
 * record BEFORE deleting it and hand it here after the re-optimization, once
 * the engine has elected the new next stop.
 *
 * Same bookkeeping rules as the Start transfer (deviationTransferOnStart):
 * chronological, deduped, capped at the 3 most recent points (the cap the
 * polyline generator and the engine both use), written through the single
 * write gateway so IDB + server + UI agree. Unlike the Start transfer there is
 * no behind-the-driver geometric filter: the destination the points were
 * recorded toward no longer exists, so "closer to the origin than to the new
 * stop" says nothing about whether the driver actually drove them (the same
 * reasoning that made the cycling start-marker transfer use timestamps).
 */

import { updateDelivery } from './entityMutations';

const TERMINAL_STATUSES = ['completed', 'failed', 'cancelled'];

const isTerminal = (status) => TERMINAL_STATUSES.includes(String(status || ''));

const isValidPoint = (p) => p
  && Number.isFinite(Number(p.lat))
  && Number.isFinite(Number(p.lng));

const tsOf = (p) => String(p?.timestamp || '');

const sortChrono = (list) => [...list].sort((a, b) => tsOf(a).localeCompare(tsOf(b)));

const pointKey = (p) => `${Number(p.lat).toFixed(5)}|${Number(p.lng).toFixed(5)}`;

/**
 * Merge a deleted stop's deviation points into the new next stop's list.
 * Pure — exported so the merge can be reasoned about (and tested) on its own.
 *
 * @param {Array} existing  the new next stop's own deviation_waypoints
 * @param {Array} carried   the deleted stop's deviation_waypoints
 * @param {number} cap      most recent points kept (default 3, system-wide)
 * @returns {Array} merged points, chronological, deduped, capped
 */
export function mergeCarriedDeviationPoints(existing, carried) {
  const own = (Array.isArray(existing) ? existing : []).filter(isValidPoint);
  const moved = (Array.isArray(carried) ? carried : []).filter(isValidPoint);
  const seen = new Set();
  const merged = [];
  for (const pt of sortChrono([...own, ...moved])) {
    const key = pointKey(pt);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(pt);
  }
  // No cap (owner rule Dec 11 2026): every carried point is kept.
  return merged;
}

/**
 * Hand the PREVIOUS next stop's deviation points to whichever stop the
 * re-optimization now flags as next, then redraw that leg through them.
 *
 * OWNER RULE (Dec 11 2026): "the stop that was next should have its deviation
 * points if any transferred to whichever stop becomes next after the route
 * optimization is done when a return, retry or restart is created." The points
 * describe a detour the driver really drove on the way to the stop that used to
 * own the flag; when a return / retry / restart moves the flag to another stop,
 * those points belong to the CURRENT leg, so they move with the flag instead of
 * dying with the stop that lost it.
 *
 * `clearSource` moves them (the old stop stays on the route but no longer owns
 * the leg); the delete path passes false because the record is already gone.
 * Non-blocking by contract: every failure is logged and swallowed.
 */
export async function transferDeviationsToNext({
  fromStop,
  driverId,
  deliveryDate,
  freshDeliveries = null,
  deliveries = null,
  currentLocation = null,
  patients = null,
  stores = null,
  appUsers = null,
  source = 'transfer',
  clearSource = false,
} = {}) {
  const done = (reason, extra = {}) => ({ transferred: 0, targetId: null, regenerated: false, reason, ...extra });

  const carried = (Array.isArray(fromStop?.deviation_waypoints) ? fromStop.deviation_waypoints : [])
    .filter(isValidPoint);
  if (carried.length === 0) return done('no_deviation_points');

  const route = (Array.isArray(freshDeliveries) && freshDeliveries.length > 0)
    ? freshDeliveries
    : (Array.isArray(deliveries) ? deliveries : []);
  if (route.length === 0) return done('no_route');

  // Only the stop the optimizer actually flagged as next receives them — never
  // a guess. If the run left no flag (driver on break / off duty, or nothing
  // active left) the points have nowhere legitimate to live.
  const target = route.find((d) => d
    && String(d.id) !== String(fromStop?.id)
    && d.isNextDelivery === true
    && !isTerminal(d.status)) || null;
  if (!target) return done('no_next_stop_elected');

  const merged = mergeCarriedDeviationPoints(target.deviation_waypoints, carried);
  const before = sortChrono((Array.isArray(target.deviation_waypoints) ? target.deviation_waypoints : []).filter(isValidPoint));
  if (merged.length === 0) return done('nothing_to_merge', { targetId: target.id });
  const changed = JSON.stringify(merged) !== JSON.stringify(before);

  if (changed) {
    try {
      await updateDelivery(target.id, { deviation_waypoints: merged }, { skipSmartRefresh: true });
      console.log(`[DeviationTransfer] ${source} — ${carried.length} point(s) from previous next stop ${fromStop?.id} -> ${target.id} (${merged.length} total, ${before.length} already there)`);
    } catch (err) {
      console.warn('[DeviationTransfer] transfer write failed (non-blocking):', err?.message || err);
      return done('write_failed', { targetId: target.id });
    }
  }

  // The old stop no longer owns the current leg, so it must not keep claiming
  // the drive: clear its list only AFTER the target write succeeded, or a failed
  // write would drop the points entirely.
  if (clearSource && fromStop?.id && changed) {
    try {
      await updateDelivery(fromStop.id, { deviation_waypoints: [] }, { skipSmartRefresh: true });
    } catch (err) {
      console.warn('[DeviationTransfer] clearing the old stop failed (non-blocking):', err?.message || err);
    }
  }

  // Redraw the current leg so it bends through the carried points right away
  // instead of waiting for the next deviation regen. Needs the driver's live
  // position; without it the points are saved and the next regen uses them.
  const lat = Number(currentLocation?.lat);
  const lng = Number(currentLocation?.lon ?? currentLocation?.lng);
  let regenerated = false;
  if (Number.isFinite(lat) && Number.isFinite(lng)) {
    try {
      const [patientRows, storeRows, userRows] = await Promise.all([
        patients ? Promise.resolve(patients) : import('./offlineDatabase').then(({ offlineDB }) => offlineDB.getAll(offlineDB.STORES.PATIENTS)).catch(() => []),
        stores ? Promise.resolve(stores) : import('./offlineDatabase').then(({ offlineDB }) => offlineDB.getAll(offlineDB.STORES.STORES)).catch(() => []),
        appUsers ? Promise.resolve(appUsers) : import('./offlineDatabase').then(({ offlineDB }) => offlineDB.getAll(offlineDB.STORES.APP_USERS)).catch(() => []),
      ]);
      const { regenerateCurrentLegPolyline } = await import('./currentLegRegenerator');
      const regen = await regenerateCurrentLegPolyline({
        nextStop: { ...target, deviation_waypoints: merged },
        gps: { latitude: lat, longitude: lng },
        deliveries: route,
        patients: patientRows || [],
        stores: storeRows || [],
        appUsers: userRows || [],
        driverId,
      });
      regenerated = !!regen?.success;
      if (!regenerated) {
        console.warn(`[DeviationTransfer] ${source} — leg redraw skipped (${regen?.reason || 'unknown'}); the saved points apply on the next regen`);
      }
    } catch (regenErr) {
      console.warn('[DeviationTransfer] leg redraw failed (non-blocking):', regenErr?.message || regenErr);
    }
  } else {
    console.log(`[DeviationTransfer] ${source} — points saved to ${target.id}; no live GPS to redraw the leg with, the next regen will use them`);
  }

  return { transferred: carried.length, targetId: target.id, regenerated };
}

/**
 * Hand the deleted stop's deviation points to the stop the re-optimized route
 * now flags as next, then redraw that leg through them.
 *
 * Non-blocking by contract: every failure is logged and swallowed, because a
 * delete must never fail on deviation bookkeeping.
 *
 * @param {object}   args
 * @param {object}   args.deletedStop       the record being deleted (captured BEFORE the delete)
 * @param {string}   args.driverId
 * @param {string}   args.deliveryDate
 * @param {Array=}   args.freshDeliveries   the re-optimized route returned by the coordinator
 * @param {Array=}   args.deliveries        fallback route source when freshDeliveries is empty
 * @param {object=}  args.currentLocation   { lat, lon } driver GPS, when the caller knows it
 * @param {Array=}   args.patients
 * @param {Array=}   args.stores
 * @param {Array=}   args.appUsers
 * @param {string=}  args.source            log label ('dashboard_delete', 'delete_delivery', ...)
 * @returns {Promise<{transferred:number, targetId:string|null, regenerated:boolean, reason?:string}>}
 */
export async function transferDeviationsAfterDelete({
  deletedStop,
  driverId,
  deliveryDate,
  freshDeliveries = null,
  deliveries = null,
  currentLocation = null,
  patients = null,
  stores = null,
  appUsers = null,
  source = 'delete',
} = {}) {
  const done = (reason) => ({ transferred: 0, targetId: null, regenerated: false, reason });

  if (deletedStop?.isNextDelivery !== true) return done('deleted_stop_was_not_next');
  if (isTerminal(deletedStop?.status)) return done('deleted_stop_terminal');

  // The record is already gone, so nothing to clear — clearSource stays false.
  return transferDeviationsToNext({
    fromStop: deletedStop,
    driverId,
    deliveryDate,
    freshDeliveries,
    deliveries,
    currentLocation,
    patients,
    stores,
    appUsers,
    source: `delete:${source}`,
    clearSource: false,
  });
}

export default transferDeviationsAfterDelete;
