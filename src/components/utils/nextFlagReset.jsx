/**
 * NEXT-FLAG RESET (owner rule, Dec 10 2026)
 * ─────────────────────────────────────────────────────────────────────────
 * "When adding a new patient stop as In Transit and bypassing Staged and
 * Pending, or if a failed stop is retried or returned or a pickup is added
 * after a started route:
 *   1) All IsNextDelivery flags for the driver are cleared if they are true.
 *   2) Route is optimized from the driver's current location.
 *   3) First incomplete stop is marked as Next Stop = true."
 *
 * WHY THIS IS ITS OWN MODULE: the three steps only work together. Clearing the
 * flags hands the election back to the engine (it otherwise PINS whichever stop
 * already carries the flag at position 1, so an injected stop could never take
 * the slot even when it is the closest one), and the election afterwards stops
 * a run that returned nothing from leaving the route with no next stop at all.
 * The return path (handleCreateReturn) and the in-transit add
 * (entityMutations bulk create) already did this inline; retry and the pickup
 * "Done" step did not, which is how a retried stop and a late pickup kept
 * landing at the tail behind a stale flag holder. This module is the single
 * implementation so the three cases cannot drift apart again.
 */
import { performRouteOptimization } from './routeOptimizationCoordinator';
import { offlineDB } from './offlineDatabase';

const TERMINAL = ['completed', 'failed', 'cancelled'];
const isTerminal = (d) => TERMINAL.includes(String(d?.status || '').toLowerCase());
const dayOf = (v) => String(v || '').slice(0, 10);
const orderOf = (d) => {
  const n = Number(d?.stop_order);
  return Number.isFinite(n) && n > 0 ? n : 99999;
};

/** Route rows for a driver + date, straight from IDB (the newest local truth). */
export async function readDriverRoute(driverId, deliveryDate) {
  try {
    const rows = await offlineDB.getByCompoundIndex('deliveries', 'date_driver', [dayOf(deliveryDate), driverId]);
    if (Array.isArray(rows) && rows.length) {
      return rows.filter((d) => d && String(d.driver_id || '') === String(driverId));
    }
  } catch (_) { /* fall through to the whole-store scan */ }
  try {
    const all = await offlineDB.getAll(offlineDB.STORES.DELIVERIES);
    return (all || []).filter((d) => d
      && String(d.driver_id || '') === String(driverId)
      && dayOf(d.delivery_date) === dayOf(deliveryDate));
  } catch (_) { return []; }
}

/** The driver's live position, for step 2. Null when it is not known. */
export async function readDriverLocation(driverId) {
  try {
    const rows = await offlineDB.getAll(offlineDB.STORES.APP_USERS);
    const rec = (rows || []).find((au) => au
      && (String(au.user_id || '') === String(driverId) || String(au.id || '') === String(driverId)));
    const lat = Number(rec?.current_latitude);
    const lon = Number(rec?.current_longitude);
    if (Number.isFinite(lat) && Number.isFinite(lon) && lat !== 0 && lon !== 0) return { lat, lon };
  } catch (_) { /* no fix */ }
  return null;
}

/**
 * STEP 1 — clear every truthy isNextDelivery for this driver on this date.
 * Returns the swept rows so a caller can restore them if nothing can be elected.
 */
export async function sweepDriverNextFlags({ driverId, deliveryDate, rows = null }) {
  const route = rows || await readDriverRoute(driverId, deliveryDate);
  const flagged = (route || []).filter((d) => d && d.id && d.isNextDelivery === true);
  if (!flagged.length) return { swept: [], rows: route };
  const patch = (d) => ({ ...d, isNextDelivery: false, next_flag_owner: null });
  try {
    await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, flagged.map(patch));
  } catch (_) { /* local write is best-effort, the commit below carries it */ }
  try {
    const { commitDeliveryUpdatesSilently } = await import('./routeCommitMarker');
    await commitDeliveryUpdatesSilently(flagged.map((d) => ({ id: d.id, data: { isNextDelivery: false, next_flag_owner: null } })));
  } catch (_) { /* background sync retries */ }
  console.log(`[NextFlagReset] cleared the next flag off ${flagged.length} stop(s) for ${driverId} on ${dayOf(deliveryDate)}`);
  return { swept: flagged, rows: (route || []).map((d) => (flagged.some((f) => f.id === d.id) ? patch(d) : d)) };
}

/**
 * STEP 3 — the FIRST INCOMPLETE stop in the finished order owns the flag.
 * Incomplete means anything not completed/failed/cancelled (a pending stop is
 * incomplete: it is still on the route waiting to be done).
 */
export async function electFirstIncompleteNext({ driverId, deliveryDate, rows = null }) {
  const route = rows || await readDriverRoute(driverId, deliveryDate);
  const incomplete = (route || [])
    .filter((d) => d && d.id && !isTerminal(d))
    .sort((a, b) => orderOf(a) - orderOf(b));
  const first = incomplete[0] || null;
  if (!first) {
    console.warn(`[NextFlagReset] no incomplete stop to elect for ${driverId} on ${dayOf(deliveryDate)}`);
    return { nextStopId: null, rows: route };
  }
  const losers = (route || []).filter((d) => d && d.isNextDelivery === true && d.id !== first.id);
  try {
    await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, [
      { ...first, isNextDelivery: true },
      ...losers.map((d) => ({ ...d, isNextDelivery: false, next_flag_owner: null })),
    ]);
  } catch (_) { /* best-effort */ }
  try {
    const { commitDeliveryUpdatesSilently } = await import('./routeCommitMarker');
    await commitDeliveryUpdatesSilently([
      { id: first.id, data: { isNextDelivery: true } },
      ...losers.map((d) => ({ id: d.id, data: { isNextDelivery: false, next_flag_owner: null } })),
    ]);
  } catch (_) { /* background sync retries */ }
  console.log(`[NextFlagReset] next stop elected: ${first.stop_id || first.id} (order ${first.stop_order ?? '?'}) for ${driverId}`);
  return { nextStopId: first.id, rows };
}

/**
 * The whole rule, in order: clear → optimize from the driver's current
 * location → elect the first incomplete stop. For callers that do not already
 * run an optimizer of their own.
 */
export async function resetNextFlagAndReoptimize({
  driverId,
  deliveryDate,
  source = 'next_flag_reset',
  deliveries = null,
  patients = null,
  stores = null,
  appUsers = null,
  includePendingPolylines = false,
} = {}) {
  if (!driverId || !deliveryDate) return { nextStopId: null, freshDeliveries: [] };

  const { swept, rows } = await sweepDriverNextFlags({ driverId, deliveryDate, rows: deliveries });
  const currentLocation = await readDriverLocation(driverId);

  let freshDeliveries = [];
  try {
    const result = await performRouteOptimization({
      driverId,
      deliveryDate,
      ...(Array.isArray(rows) && rows.length ? { deliveries: rows } : {}),
      patients: patients || null,
      stores: stores || null,
      appUsers: appUsers || null,
      currentLocation,
      source,
      bypassDriverStatus: true,
      clearNextDeliveryLock: true,
      includePendingPolylines: !!includePendingPolylines,
    });
    freshDeliveries = Array.isArray(result?.freshDeliveries) && result.freshDeliveries.length
      ? result.freshDeliveries
      : [];
  } catch (err) {
    console.warn(`[NextFlagReset] optimization failed for ${source}:`, err?.message || err);
  }

  const electRows = freshDeliveries.length ? freshDeliveries : await readDriverRoute(driverId, deliveryDate);
  const { nextStopId } = await electFirstIncompleteNext({ driverId, deliveryDate, rows: electRows });

  if (!nextStopId && swept.length) {
    // Never leave a running route with no next stop: put the swept flag back.
    try {
      await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, swept.map((d) => ({ ...d, isNextDelivery: true })));
    } catch (_) { /* best-effort */ }
    console.warn('[NextFlagReset] nothing elected — restored the swept next flag');
  }

  return { nextStopId, freshDeliveries, currentLocation };
}
