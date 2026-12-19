import { format, subDays, addDays } from 'date-fns';
import { offlineDB } from './offlineDatabase';
import { invalidate as invalidateEntityCache } from './dataManager';
import { entities } from './dataManagerEntities';
import { getSyncPaused } from './offlineSyncState';
import { notifySyncStatus } from './offlineSyncStatus';
import { userActivityMonitor } from './userActivityMonitor';
import { offlineSyncConfig } from '@/components/services/offlineSyncConfig';

// Historical sync only runs once per session cycle (triggered by shouldRunMobileHistoricalSync gate)
export const HISTORICAL_SYNC_INTERVAL_MS = 4 * 60 * 60 * 1000; // 4 hours between full cycles

/**
 * Returns true if the current local device time is within the off-peak window:
 * after 8 PM (20:00) OR before 9 AM (09:00).
 * Historical syncs are restricted to off-peak hours to avoid 429 rate limits.
 */
export const isOffPeakHours = () => {
  const h = new Date().getHours();
  return h >= 19 || h < 10;
};

/**
 * Get the earliest historical date to sync back to.
 * Mobile/Tablet: 90 days ago. Desktop: Jan 1 of current year.
 */
const getHistoricalStartDate = () => {
  if (offlineSyncConfig.IS_MOBILE_OR_TABLET()) {
    return subDays(new Date(), 90);
  }
  const now = new Date();
  return new Date(now.getFullYear(), 0, 1); // Jan 1 of current year for desktops
};

export const createOfflineSyncHistoricalHelpers = ({
  HISTORICAL_PATIENT_STORE_BATCH_SIZE,
  HISTORICAL_SYNC_COOLDOWN_MS,
  DELIVERY_DATE_RANGE_DAYS,
  updateHistoricalSyncMeta,
  getHistoricalSyncMeta
}) => {
  const shouldRunMobileHistoricalSync = async (isDriverWithNoActiveStops = false) => {
    // GATE 1: 4-hour minimum interval between full historical cycles
    const metadata = await getHistoricalSyncMeta();
    const lastCompletedAt = metadata?.last_completed_at ? new Date(metadata.last_completed_at).getTime() : 0;
    if (lastCompletedAt && (Date.now() - lastCompletedAt) < HISTORICAL_SYNC_INTERVAL_MS) return false;

    // GATE 2: Role-aware idle/duty conditions
    //   • Drivers: must be off_duty or on_break (no active route in progress)
    //   • Dispatchers: no user interaction for at least 5 minutes
    //   • Admins: generally idle (2-min background-sync idle threshold)
    let roles = [];
    let userId = null;
    try {
      const cache = sessionStorage.getItem('effectiveUserCache');
      if (cache) {
        const parsed = JSON.parse(cache);
        roles = parsed?.appUser?.app_roles || parsed?.user?.app_roles || [];
        userId = parsed?.user?.id || parsed?.user?.user_id || null;
      }
    } catch (_) {}

    const isDriver = Array.isArray(roles) && roles.includes('driver');
    const isDispatcher = Array.isArray(roles) && roles.includes('dispatcher');
    const isAdmin = Array.isArray(roles) && roles.includes('admin');

    if (isAdmin) return userActivityMonitor.isBackgroundSyncIdle();
    if (isDispatcher) return userActivityMonitor.getIdleDuration() >= (5 * 60 * 1000);
    if (isDriver) {
      // driver_status lives on the AppUser record, not the auth User — resolve it
      try {
        let driverStatus = null;
        if (userId) {
          const appUsers = await offlineDB.getByIndex(offlineDB.STORES.APP_USERS, 'user_id', userId);
          driverStatus = appUsers?.[0]?.driver_status;
        }
        return driverStatus === 'off_duty' || driverStatus === 'on_break';
      } catch (_) {
        return isDriverWithNoActiveStops; // fallback to the legacy no-active-stops signal
      }
    }
    return userActivityMonitor.isBackgroundSyncIdle();
  };

  const getHistoricalDeliveryIndex = async () => {
    const metadata = await getHistoricalSyncMeta();
    return Number.isInteger(metadata?.delivery_cycle_index) ? metadata.delivery_cycle_index : 1;
  };

  const getHistoricalPatientStoreIndex = async () => {
    const metadata = await getHistoricalSyncMeta();
    return Number.isInteger(metadata?.patient_store_index) ? metadata.patient_store_index : 0;
  };

  const syncHistoricalPatientsByStore = async (storeIds = null) => {
    const allStores = await offlineDB.getAll(offlineDB.STORES.STORES);
    const targetStores = (allStores || []).filter((store) => store && (!storeIds?.length || storeIds.includes(store.id)));
    if (targetStores.length === 0) {
      return { success: true, completed: true, count: 0 };
    }

    // Resume from last store index so we continue progress across cycles
    const startStoreIndex = await getHistoricalPatientStoreIndex();
    let totalPatients = 0;
    let lastStoreSynced = null;
    let i = startStoreIndex;

    for (; i < targetStores.length; i++) {
      const targetStore = targetStores[i];
      if (!targetStore?.id) continue;

      // Pause check between stores
      if (getSyncPaused() || !userActivityMonitor.isBackgroundSyncIdle()) {
        await updateHistoricalSyncMeta({
          patient_store_index: i,
          patient_phase_complete: false,
          patient_last_store_id: targetStore.id,
          patient_last_synced_at: new Date().toISOString()
        });
        return { success: true, paused: true, count: totalPatients };
      }

      const storeOnlineIds = new Set();
      let offset = 0;
      while (true) {
        const batchPatients = await entities.Patient.filter({ store_id: targetStore.id }, '-updated_date', HISTORICAL_PATIENT_STORE_BATCH_SIZE, offset);
        if (!batchPatients || batchPatients.length === 0) break;

        await offlineDB.bulkSave(offlineDB.STORES.PATIENTS, batchPatients);
        batchPatients.forEach(p => { if (p?.id) storeOnlineIds.add(p.id); });
        invalidateEntityCache('Patient');
        totalPatients += batchPatients.length;

        notifySyncStatus({ status: 'background_syncing', phase: 'patients', storeId: targetStore.id, count: totalPatients });

        if (batchPatients.length < HISTORICAL_PATIENT_STORE_BATCH_SIZE) break;
        offset += HISTORICAL_PATIENT_STORE_BATCH_SIZE;
        await new Promise((resolve) => setTimeout(resolve, HISTORICAL_SYNC_COOLDOWN_MS));
      }

      // Prune offline patients for this store that no longer exist online
      if (storeOnlineIds.size > 0) {
        const allOfflineForStore = (await offlineDB.getAll(offlineDB.STORES.PATIENTS) || [])
          .filter(p => p?.store_id === targetStore.id && p?.id && !storeOnlineIds.has(p.id));
        if (allOfflineForStore.length > 0) {
          await Promise.all(allOfflineForStore.map(p => offlineDB.deleteRecord(offlineDB.STORES.PATIENTS, p.id).catch(() => {})));
          console.log(`🗑️ [HistoricalSync] Pruned ${allOfflineForStore.length} deleted patients for store ${targetStore.name}`);
        }
      }

      lastStoreSynced = targetStore.id;
      await new Promise((resolve) => setTimeout(resolve, HISTORICAL_SYNC_COOLDOWN_MS));
    }

    const completed = i >= targetStores.length;
    await updateHistoricalSyncMeta({
      patient_store_index: 0, // reset for next cycle
      patient_phase_complete: completed,
      patient_last_store_id: lastStoreSynced,
      patient_last_synced_at: new Date().toISOString()
    });

    return { success: true, completed, count: totalPatients };
  };

  /**
   * Get the next historical delivery date that needs syncing.
   * 
   * Strategy:
   * - Works backwards from yesterday toward Jan 1 of the current year
   * - Skips dates where offline count already matches online count (count-based validation)
   * - Once all historical dates are synced, resets cycle for next pass
   * 
   * Returns null if everything is synced (rely on WebSockets for live updates).
   */
  const getNextDeliveryDateToSync = async (storeIds = null) => {
    try {
      const today = new Date();
      const historicalStart = getHistoricalStartDate();
      const yesterday = subDays(today, 1);

      // Build sorted list: future dates first (today+1 to today+14, only if they have deliveries),
      // then historical dates from yesterday back to Jan 1
      const futureDates = [];
      for (let i = 1; i <= 14; i++) {
        const futureDate = format(addDays(today, i), 'yyyy-MM-dd');
        try {
          const onlineFilter = { delivery_date: futureDate };
          if (storeIds && storeIds.length > 0) onlineFilter.store_id = { $in: storeIds };
          const futureSample = await entities.Delivery.filter(onlineFilter, '-updated_date', 1);
          // Note: cycling markers excluded here is OK — we just need to know if ANY delivery exists
          if (futureSample && futureSample.length > 0) {
            futureDates.push(futureDate);
          }
        } catch (_) { /* skip on error */ }
      }

      const allDates = [...futureDates];
      let cursor = new Date(yesterday);
      while (cursor >= historicalStart) {
        allDates.push(format(cursor, 'yyyy-MM-dd'));
        cursor = subDays(cursor, 1);
      }

      if (allDates.length === 0) return null;

      // Get the last synced date from metadata to resume from where we left off
      const meta = await getHistoricalSyncMeta();
      const lastSyncedDate = meta?.delivery_last_synced_date || null;

      // Find the starting index: resume after last synced date
      let startIndex = 0;
      if (lastSyncedDate) {
        const idx = allDates.indexOf(lastSyncedDate);
        // If found, start from the NEXT date; if not found (finished or reset), start over
        startIndex = idx >= 0 ? idx + 1 : 0;
      }

      // If we've gone through all dates, signal completion (reset for next cycle)
      if (startIndex >= allDates.length) {
        await updateHistoricalSyncMeta({
          delivery_last_synced_date: null, // reset to restart from yesterday next cycle
          last_completed_at: new Date().toISOString()
        });
        return null;
      }

      // Scan forward from startIndex — skip dates where offline count == online count
      for (let i = startIndex; i < allDates.length; i++) {
        const dateStr = allDates[i];

        try {
          // Count offline records for this date
          const offlineRecords = await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, dateStr);
          const offlineCount = (offlineRecords || []).length;

          // Count online records for this date (lightweight: just a count via filter with limit 1 trick)
          // We use a small filter + check count to avoid pulling all data
          const onlineFilter = { delivery_date: dateStr };
          if (storeIds && storeIds.length > 0) {
            onlineFilter.store_id = { $in: storeIds };
          }
          let onlineSample = await entities.Delivery.filter(onlineFilter, '-updated_date', 5000);
          // Fetch cycling markers separately — they have no store_id and would be missed
          if (storeIds && storeIds.length > 0) {
            try {
              const cyclingMarkers = await entities.Delivery.filter({ delivery_date: dateStr, is_cycling_marker: true }, '-updated_date', 200);
              if (cyclingMarkers && cyclingMarkers.length > 0) {
                const existingIds = new Set((onlineSample || []).map(d => d?.id));
                onlineSample = [...(onlineSample || []), ...cyclingMarkers.filter(d => d?.id && !existingIds.has(d.id))];
              }
            } catch (_) {}
          }
          const onlineCount = (onlineSample || []).length;

          // ── SET COMPARISON, NOT JUST COUNTS (owner report Dec 19 2026) ──────
          // "there are missing deliveries being loaded from the IDB but then
          // eventually synced from the online entities again. The historical sync
          // is supposed to help fill these gaps of missing data, but is not doing
          // so again." The old skip compared COUNTS, so a date holding one stale
          // row plus one missing real row matched and was skipped on every pass,
          // forever. The full online set is already in hand here, so compare ids
          // and the complete/failed status the calendar dots are painted from.
          // SCOPE-MATCHED COMPARISON (owner report Dec 19 2026): onlineSample is
          // store-scoped while offlineRecords is the whole date, so the sets only
          // mean anything against the same scope. Judging them unscoped also let
          // the prune below delete ANOTHER store's rows for that date — a real
          // source of the missing deliveries he sees in the IDB.
          const _scopeIds = Array.isArray(storeIds) && storeIds.length > 0 ? new Set(storeIds.map(String)) : null;
          const _inScope = (d) => !_scopeIds || d?.is_cycling_marker || _scopeIds.has(String(d?.store_id || ''));
          const _offlineScoped = (offlineRecords || []).filter(_inScope);
          const _onlineIdSet = new Set((onlineSample || []).map(d => d?.id).filter(Boolean));
          const _offlineIdSet = new Set(_offlineScoped.map(d => d?.id).filter(Boolean));
          const _idsMatch = _onlineIdSet.size === _offlineIdSet.size
            && [..._onlineIdSet].every(id => _offlineIdSet.has(id));
          const _statusDrift = _idsMatch && (onlineSample || []).some(od => {
            const local = _offlineScoped.find(d => d?.id === od?.id);
            if (!local) return true;
            const s1 = String(od?.status || '').toLowerCase();
            const s2 = String(local?.status || '').toLowerCase();
            if (s1 === s2) return false;
            // Only the dot-relevant transitions force a re-write: a stop that is
            // completed or failed online but not locally.
            return (s1 === 'completed' || s1 === 'failed');
          });
          if (_idsMatch && !_statusDrift && offlineCount > 0) {
            // Silent skip — one line per date per walk flooded RemoteLogEntry.
            await updateHistoricalSyncMeta({ delivery_last_synced_date: dateStr });
            continue;
          }

          // Prune offline records that no longer exist online for this date
          if (offlineCount > 0 && onlineSample) {
            const onlineIds = new Set((onlineSample || []).map(d => d.id).filter(Boolean));
            // Never prune cycling markers that are outside the store scope — they are
            // already included in onlineSample via the separate fetch above, but guard here too.
            const orphans = _offlineScoped.filter(d => {
              if (!d?.id || onlineIds.has(d.id)) return false;
              if (d.is_cycling_marker) return false; // cycling markers survive regardless
              return true;
            });
            if (orphans.length > 0) {
              await Promise.all(orphans.map(d => offlineDB.deleteRecord(offlineDB.STORES.DELIVERIES, d.id).catch(() => {})));
              console.log(`🗑️ [HistoricalSync] Pruned ${orphans.length} deleted deliveries for ${dateStr}`);
            }
          }

          // This date needs syncing — return it along with the online data we already fetched
          await updateHistoricalSyncMeta({
            delivery_last_synced_date: dateStr,
            delivery_last_synced_at: new Date().toISOString()
          });

          return { dateStr, onlineDeliveries: onlineSample || [] };
        } catch (err) {
          // On error for a specific date, skip it and continue
          console.warn(`⚠️ [HistoricalSync] Error checking ${dateStr}:`, err.message);
          await updateHistoricalSyncMeta({ delivery_last_synced_date: dateStr });
          continue;
        }
      }

      // All dates scanned and synced
      await updateHistoricalSyncMeta({
        delivery_last_synced_date: null,
        last_completed_at: new Date().toISOString()
      });
      return null;
    } catch (error) {
      console.warn('⚠️ [HistoricalSync] getNextDeliveryDateToSync error:', error.message);
      return null;
    }
  };

  return {
    shouldRunMobileHistoricalSync,
    getHistoricalDeliveryIndex,
    getHistoricalPatientStoreIndex,
    syncHistoricalPatientsByStore,
    getNextDeliveryDateToSync
  };
};