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
 * STOP-ORDER COLLISION REPAIR (owner report, Dec 10 2026)
 * ─────────────────────────────────────────────────────────────────────────
 * "The Collingwood pickup is still marked as stop number 10, the return is
 * number 11, but on the screen their physical card orders are flipped."
 * Production rows for that route: the return was created at stop_order 10 and
 * the Callingwood pickup ALSO still read 10, with 11 vacant. The optimizer had
 * inserted the return into the slot the pickup held, but a pickup is not part of
 * the sequenced set, so nothing ever moved it out of the way.
 *
 * Two stops sharing a number have no defined order: every surface (cards, map
 * markers, polylines, the next-flag election) tie-breaks on array position, so
 * the cards can render in one order while their badges read another. This
 * repairs the route in the only safe direction: the row the optimizer just
 * placed KEEPS the number (it is the newest record at that number) and an older
 * row that already held it moves to the next free number above. Nothing else is
 * renumbered, so a live route never gets reshuffled by a repair.
 *
 * Pure: takes rows, returns rows + the patches that changed.
 */
export function repairStopOrderCollisions(rows = []) {
  const list = (rows || []).filter((d) => d && d.id);
  if (list.length < 2) return { rows: list, changed: [] };

  const result = [...list];
  const indexById = new Map(result.map((d, i) => [String(d.id), i]));
  // Ascending number; at the same number the NEWEST record is the one the
  // optimizer just placed, so it keeps it and the older row is the one moved.
  const ordered = [...list].sort((a, b) => {
    const ao = Number(a.stop_order) || 0;
    const bo = Number(b.stop_order) || 0;
    if (ao !== bo) return ao - bo;
    return String(b.created_date || '').localeCompare(String(a.created_date || ''));
  });

  const used = new Set();
  const changed = [];
  for (const row of ordered) {
    const n = Number(row.stop_order);
    const claimed = Number.isFinite(n) && n > 0 ? n : 1;
    if (!used.has(claimed)) { used.add(claimed); continue; }
    let candidate = claimed + 1;
    while (used.has(candidate)) candidate++;
    used.add(candidate);
    const idx = indexById.get(String(row.id));
    if (idx === undefined) continue;
    result[idx] = { ...result[idx], stop_order: candidate };
    changed.push({ id: row.id, from: row.stop_order, to: candidate });
  }
  if (changed.length) {
    console.warn(`[NextFlagReset] stop-order collision repaired on ${changed.length} row(s): ${changed.map((c) => `${c.from}->${c.to}`).join(', ')}`);
  }
  return { rows: result, changed };
}

/**
 * STEP 3 — the FIRST INCOMPLETE stop in the finished order owns the flag.
 * Incomplete means anything not completed/failed/cancelled (a pending stop is
 * incomplete: it is still on the route waiting to be done).
 */
export async function electFirstIncompleteNext({ driverId, deliveryDate, rows = null }) {
  const route = rows || await readDriverRoute(driverId, deliveryDate);
  // OWNER RULE (Dec 17 2026 12:40): "it should never mark a pending stop with the
  // next delivery flag". A pending stop has not been accepted, so it is never the
  // stop the driver is heading to; Start / Accept All flip it to in_transit first.
  const incomplete = (route || [])
    .filter((d) => d && d.id && !isTerminal(d) && String(d.status || '').toLowerCase() !== 'pending')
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

  // OWNER RULE (Dec 11 2026): "the stop that was next should have its deviation
  // points if any transferred to whichever stop becomes next after the route
  // optimization is done when a return, retry or restart is created." A retry or
  // a restart injects a stop and re-elects the flag; the detours the driver
  // actually drove on the way to the stop that used to own the leg still belong
  // to the current leg, so they move to the new owner instead of being stranded
  // on a stop that no longer owns it. Non-blocking: a flag reset must never fail
  // on deviation bookkeeping.
  const _prevNext = (Array.isArray(swept) && swept.length) ? swept[0] : null;
  if (_prevNext && nextStopId && String(nextStopId) !== String(_prevNext.id)) {
    try {
      const { transferDeviationsToNext } = await import('./deviationTransferOnDelete');
      const _xfer = await transferDeviationsToNext({
        fromStop: _prevNext,
        driverId,
        deliveryDate,
        freshDeliveries: electRows,
        deliveries: rows,
        currentLocation,
        patients,
        stores,
        appUsers,
        source,
        clearSource: true,
      });
      if (_xfer?.transferred) {
        console.log(`[NextFlagReset] ${source} — moved ${_xfer.transferred} deviation point(s) from ${_prevNext.id} to the new next stop ${_xfer.targetId}`);
      }
    } catch (_xferErr) {
      console.warn(`[NextFlagReset] ${source} — deviation transfer skipped:`, _xferErr?.message || _xferErr);
    }
  }

  if (!nextStopId && swept.length) {
    // Never leave a running route with no next stop: put the swept flag back.
    try {
      await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, swept.map((d) => ({ ...d, isNextDelivery: true })));
    } catch (_) { /* best-effort */ }
    console.warn('[NextFlagReset] nothing elected — restored the swept next flag');
  }

  return { nextStopId, freshDeliveries, currentLocation };
}
