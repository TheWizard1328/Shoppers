/**
 * nextFlagLocal.js — local (device) next-delivery flag helpers shared by the
 * duty flows, so a flag change reaches IndexedDB, the server AND the screen in
 * the same action.
 *
 * OWNER REPORT (Dec 17 2026 12:40): "We do have the correct order of going on
 * break and clearing the next delivery flag everything was fine the only issue
 * was the UI did not update to reflect that that next delivery flag had been
 * cleared — the map marker on the map was still showing a stop as the next
 * delivery up until I clicked the refresh spinner. That's the only issue is
 * making it so the UI when it removes the current leg polyline it should also
 * clear the next delivery status in the stop marker."
 *
 * A write through updateDeliveryLocal({ skipSmartRefresh: true }) lands in
 * IndexedDB (which the polyline layer reads) but never touches React state
 * (which the stop cards and map markers paint from). That split is exactly how
 * the leg disappeared while the yellow badge stayed. Everything that clears or
 * moves the flag goes through these helpers so both layers move together.
 */

const TERMINAL = new Set(['completed', 'failed', 'cancelled']);

const isTerminal = (d) => TERMINAL.has(String(d?.status || '').toLowerCase());

/**
 * Push changed delivery rows into React state without a server round trip.
 * AppDataContext merges `pullToSyncDataReady` upserts through
 * applyDeliveryChangesLocally — the same path a pull-to-sync uses.
 */
export const pushFlagRowsToUi = (rows, driverId, deliveryDate) => {
  if (typeof window === 'undefined' || !Array.isArray(rows) || rows.length === 0) return;
  try {
    window.dispatchEvent(new CustomEvent('pullToSyncDataReady', {
      detail: {
        deliveries: rows.filter(Boolean),
        appUsers: [],
        patients: [],
        deliveryDate,
        preserveLocalState: true,
        triggeredBy: 'nextFlagLocal',
        driverId,
      },
    }));
  } catch (_) { /* repaint is best-effort; the next pull still converges */ }
};

const readRoute = async (driverId, deliveryDate) => {
  const dates = (Array.isArray(deliveryDate) ? deliveryDate : [deliveryDate]).filter(Boolean).map(String);
  try {
    const { offlineDB } = await import('./offlineDatabase');
    if (dates.length > 0) {
      const buckets = await Promise.all(dates.map((d) =>
        offlineDB.getByIndex(offlineDB.STORES.DELIVERIES, 'date_driver', [d, driverId]).catch(() => [])
      ));
      const merged = buckets.flat().filter(Boolean);
      if (merged.length > 0) return merged;
    }
    const all = await offlineDB.getRecentDeliveries();
    return (all || []).filter((d) => d && d.driver_id === driverId && (dates.length === 0 || dates.includes(String(d.delivery_date))));
  } catch (_) { return []; }
};

/**
 * Going on break clears the next-delivery flag on purpose (owner rule). This
 * clears it locally too, in one action: IDB write, one silent server commit, and
 * a UI push so the marker drops as the leg does. The stop that held the flag is
 * remembered so the resume path can prefer it when it is still sensible.
 */
export async function clearNextFlagsLocally({ driverId, deliveryDate } = {}) {
  if (!driverId) return [];
  // deliveryDate may be a single date key or a list of them (the manual toggle
  // clears the route it is actually on, which is not always the date selected in
  // the dashboard filter — the mismatch is why the marker survived a manual break).
  const route = await readRoute(driverId, deliveryDate);
  const flagged = (route || []).filter((d) => d?.id && d.isNextDelivery === true);
  if (flagged.length === 0) return [];

  try {
    localStorage.setItem('rxdeliver_next_flag_before_break', JSON.stringify({
      driverId: String(driverId),
      date: String(Array.isArray(deliveryDate) ? (deliveryDate[0] || '') : (deliveryDate || '')),
      deliveryId: String(flagged[0].id),
      at: Date.now(),
    }));
  } catch (_) { /* storage blocked — the resume optimizer re-elects anyway */ }

  const cleared = flagged.map((d) => ({ ...d, isNextDelivery: false, next_flag_owner: null }));
  try {
    const { offlineDB } = await import('./offlineDatabase');
    await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, cleared);
  } catch (_) { /* the server commit below still converges */ }

  pushFlagRowsToUi(cleared, driverId, (Array.isArray(deliveryDate) ? deliveryDate[0] : deliveryDate));

  try {
    const { commitDeliveryUpdatesSilently } = await import('./routeCommitMarker');
    await commitDeliveryUpdatesSilently(cleared.map((d) => ({ id: d.id, data: { isNextDelivery: false, next_flag_owner: null } })));
  } catch (err) {
    console.warn('[nextFlagLocal] break clear server commit failed:', err?.message || err);
  }
  return cleared.map((d) => d.id);
}

/**
 * Clear the deviation points on the route's ACTIVE stops.
 *
 * OWNER DIRECTIVE (Dec 17 2026 12:40), on coming back from a break: the route is
 * re-optimized from where the driver is standing now, so the detour points that
 * belonged to the old order no longer describe the leg he is about to drive.
 */
export async function clearActiveDeviationPoints({ driverId, deliveryDate } = {}) {
  if (!driverId) return [];
  const route = await readRoute(driverId, deliveryDate);
  const active = (route || []).filter(
    (d) => d?.id && !isTerminal(d) && String(d.status || '').toLowerCase() !== 'pending' &&
      Array.isArray(d.deviation_waypoints) && d.deviation_waypoints.length > 0
  );
  if (active.length === 0) return [];
  const rows = active.map((d) => ({ ...d, deviation_waypoints: [] }));
  try {
    const { offlineDB } = await import('./offlineDatabase');
    await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, rows);
  } catch (_) { /* non-blocking */ }
  pushFlagRowsToUi(rows, driverId, deliveryDate);
  try {
    const { commitDeliveryUpdatesSilently } = await import('./routeCommitMarker');
    await commitDeliveryUpdatesSilently(rows.map((d) => ({ id: d.id, data: { deviation_waypoints: [] } })));
  } catch (err) {
    console.warn('[nextFlagLocal] deviation clear commit failed:', err?.message || err);
  }
  return rows.map((d) => d.id);
}
