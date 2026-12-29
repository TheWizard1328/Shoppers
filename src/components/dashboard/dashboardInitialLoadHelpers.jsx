import { TEMP_MONITORING_DISABLED } from '@/components/utils/tempFeatureFlag';
import { offlineDB } from '@/components/utils/offlineDatabase';
import { ensureCompanyStoreScope, getEffectiveCompanyIds, filterDeliveriesByCompanyScope } from '@/components/utils/companyScope';

export async function loadDashboardOfflineDateData({
  selectedDateStr,
  deliveries,
  appUsers,
  updateDeliveriesLocally,
  currentUser,
  drivers,
  stores,
  selectedDate,
  driverLocationPoller,
  showAllDriverMarkers,
}) {
  const rawMountDeliveries = await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, selectedDateStr);
  // OWNER REPORT (Dec 17 2026): "we need to fix what the app is loading and
  // displaying on refresh/load ... the app loads and displays All Companies even
  // though say RGistics is selected." This instant paint read the WHOLE date slice
  // out of IndexedDB, so the first thing on screen was every company's work until a
  // later sync narrowed it. The read is scoped here at the source, with the same
  // rule the sync and the render gate use (company_id first, store second), so the
  // very first frame already holds only the picked company.
  let mountDeliveries = rawMountDeliveries;
  try {
    const companyIds = getEffectiveCompanyIds();
    if (companyIds && companyIds.size > 0) {
      const storeIds = await ensureCompanyStoreScope().catch(() => null);
      mountDeliveries = filterDeliveriesByCompanyScope(rawMountDeliveries || [], storeIds, companyIds);
    }
  } catch (_) { /* never break the instant paint over the filter */ }
  const mountAppUsers = ((await offlineDB.getAll(offlineDB.STORES.APP_USERS)) || []).filter((u) => u?.user_id && u.user_id !== 'undefined');

  // OWNER REQUEST (Dec 9 2026): "I need a list of all the stops for Robert for Dec 9
  // from the server and the IDB ... I am suspecting that since the app loads from the
  // IDB first then syncs from the server that it is the IDB that is missing data or
  // has corrupt data." Warn level on purpose: production strips console.log, so this
  // is the only way the raw local slice reaches RemoteLogEntry. One summary line plus
  // one line per row that cannot be rendered from the cache.
  try {
    const _rows = Array.isArray(mountDeliveries) ? mountDeliveries.filter(Boolean) : [];
    console.warn(`[IDB-DUMP] ${selectedDateStr} IDB rows=${_rows.length} ids=${_rows.map((d) => d.id).join(',')}`);
    const _bad = _rows.filter((d) => d.__decryptFailed === true || !d.delivery_date || d.delivery_date !== selectedDateStr || (!d.stop_id && !d.patient_id && !d.is_cycling_marker));
    if (_bad.length > 0) {
      console.warn(`[IDB-DUMP] ${selectedDateStr} suspicious=${_bad.length} ${_bad.map((d) => `${d.id}:${d.__decryptFailed === true ? 'decrypt-failed' : (!d.delivery_date ? 'no-date' : (d.delivery_date !== selectedDateStr ? 'date=' + d.delivery_date : 'no-stopid-no-patient'))}`).join(' ')}`);
    }
  } catch (_) { /* diagnostics must never break the load */ }

  if (updateDeliveriesLocally) {
    // OWNER DIRECTIVE (Oct 22 2026): switching dates REPLACES the in-memory
    // set with just the selected date's slice — the previous date's data is
    // cleared, never carried (the old carry-over accumulated every visited
    // date in React memory). Unsynced local records are still preserved by
    // updateDeliveriesLocally's full-replacement guard.
    //
    // OWNER REPORT (Dec 9 2026): this same replacement is how a partial or
    // stalled IndexedDB read wiped a loaded route down to a handful of stops.
    // Same rule as mergeDeliveriesForDate: a smaller read merges, it never
    // shrinks what is already in memory for that date.
    updateDeliveriesLocally(
      mergeDeliveriesForDate({ deliveries, selectedDateStr, freshDeliveries: mountDeliveries }),
      true
    );
  }

  const appUsersToProcess = mountAppUsers.length > 0 ? mountAppUsers : appUsers;
  if (appUsersToProcess && appUsersToProcess.length > 0) {
    driverLocationPoller.processLocationData(currentUser, mountDeliveries || [], drivers, stores, appUsersToProcess, selectedDate, true, 'Dashboard', showAllDriverMarkers);
    window.dispatchEvent(new CustomEvent('driverLocationsUpdated', { detail: { appUsers: appUsersToProcess, forceAll: true } }));
  }

  return { mountDeliveries, mountAppUsers };
}

export function mergeDeliveriesForDate({ deliveries, selectedDateStr, freshDeliveries }) {
  // OWNER DIRECTIVE (Oct 22 2026): date-scoped memory — only the selected
  // date's slice is kept; other dates are dropped, not carried.
  //
  // OWNER REPORT (Dec 9 2026): "my route keeps clearing data after it loads ...
  // 11 items stay loaded but the rest keep clearing just after page load ...
  // when I do a manual refresh spinner click they all come back." This used to
  // return the IDB read verbatim, so a PARTIAL date read (an IndexedDB read
  // blocked by a stalled write, a half-written store, a read that landed while
  // a big bulkSave was still in flight) replaced a complete in-memory route with
  // whatever handful of rows IDB happened to answer, and only a server refresh
  // could put the rest back. A read that is at least as big as what we already
  // hold for that date is still authoritative (so deletes on another device
  // propagate); a SMALLER read is now merged into the in-memory slice instead of
  // replacing it, so the route can never shrink from a bad local read.
  const fresh = (freshDeliveries || []).filter(Boolean);
  const memSlice = (deliveries || []).filter(
    (d) => d && d.id && (!selectedDateStr || d.delivery_date === selectedDateStr)
  );
  // OWNER REPORT (Dec 29 2026): "I switched the dates for Robert from Monday then
  // to Tuesday then to Wednesday as soon as it hit Wednesday all the stops appeared
  // then disappeared." A read that answers NOTHING is not evidence the date is
  // empty: on a first visit to a future date the local store has not been written
  // yet, so an empty answer sailed through the size test (0 >= 0) and the caller
  // applied it as a full replacement, wiping the route that had just painted.
  // Keep the in-memory slice; a real empty day has no memory slice either.
  if (fresh.length === 0) return memSlice;
  if (fresh.length >= memSlice.length) return fresh;
  const byId = new Map();
  for (const d of memSlice) byId.set(String(d.id), d);
  for (const d of fresh) {
    if (!d?.id) continue;
    if (selectedDateStr && d.delivery_date && d.delivery_date !== selectedDateStr) continue;
    byId.set(String(d.id), { ...(byId.get(String(d.id)) || {}), ...d });
  }
  const merged = Array.from(byId.values());
  if (typeof window !== 'undefined') {
    // warn (not log) so it reaches RemoteLogEntry in production builds.
    console.warn(
      `[Dashboard] partial date read kept the route whole — IDB ${fresh.length} vs memory ${memSlice.length} for ${selectedDateStr} (${merged.length} kept)`
    );
  }
  return merged;
}

export function hasDeliveryDataForSelection({ deliveries, selectedDateStr, selectedDriverId }) {
  return (deliveries || []).some((d) => d && d.delivery_date === selectedDateStr);
}

/**
 * After dashboard loads, check if RxTempLogs exist in the offline DB for the
 * selected date. If not, fetch them from the server and persist to IDB so the
 * LiveTempBadge and sidebar dispatcher badges have data to display.
 */
// Dates the server CONFIRMED have zero RxTempLogs this session. Without this,
// "no logs in IDB" is indistinguishable from "never fetched", so the dashboard
// re-fired this server fetch on every effect run — for every quiet date, all
// day long (429 storm amplifier, Sep 10 2026). New logs for a verified-empty
// date still arrive via WebSocket → IDB → rxTempLogsUpdated; a reload re-verifies
// each date once. Failed fetches are NOT marked (retry next run).
const _tempLogDatesVerifiedEmpty = new Set();

export async function ensureTempLogsForDate({ selectedDateStr, currentUser }) {
  if (TEMP_MONITORING_DISABLED) return; // Oct 19 2026 kill switch — no temp log reads at boot
  if (!selectedDateStr || !currentUser?.id) return;
  try {
    const all = await offlineDB.getAll(offlineDB.STORES.RX_TEMP_LOGS);
    const existing = (all || []).filter((l) => l?.delivery_date === selectedDateStr);
    if (existing.length > 0) {
      _tempLogDatesVerifiedEmpty.delete(selectedDateStr); // logs exist again
      return; // already have data — nothing to do
    }
    if (_tempLogDatesVerifiedEmpty.has(selectedDateStr)) return; // server already confirmed empty

    // No data in IDB for this date — pull from server via shared cache
    const { getRxTempLogsForDate } = await import('@/components/utils/rxTempLogsCache');
    const logs = await getRxTempLogsForDate(selectedDateStr);
    if (logs && logs.length > 0) {
      await offlineDB.bulkSave(offlineDB.STORES.RX_TEMP_LOGS, logs);
      // Notify LiveTempBadge and sidebar badges to re-read
      window.dispatchEvent(new CustomEvent('rxTempLogsUpdated', { detail: { delivery_date: selectedDateStr } }));
    } else {
      // Server confirms zero logs for this date — stop refetching until reload
      _tempLogDatesVerifiedEmpty.add(selectedDateStr);
    }
  } catch (_) { /* non-critical — not marked verified, retries next run */ }
}