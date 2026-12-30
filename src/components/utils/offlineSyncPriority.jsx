import { TEMP_MONITORING_DISABLED } from '@/components/utils/tempFeatureFlag';
import { toValidRecordIds } from './recordIdUtils';
import { offlineDB } from './offlineDatabase';
import { queueEntityRequest } from './requestQueue';
import { createOfflineSyncPreRenderHelpers } from './offlineSyncPreRender';
import { getSyncPaused } from './offlineSyncState';
import { applyRealtimeMergeWithLockout } from './completionLockout';
import { connectionMonitor } from './connectionMonitor';

export const createOfflineSyncPriorityHelpers = ({
  AppUser,
  City,
  Store,
  Company,
  Delivery,
  Patient,
  RxTempLogs,
  format,
  BATCH_COOLDOWN,
  syncEntityWithTimestampCheck,
  restartDeliveryPatientSync,
  invalidateEntityCache,
  fetchAppUsersDedup,
  fetchDeliveriesDedup,
  fetchPatientsDedup,
  fetchCitiesDedup,
  notifySyncStatus
}) => {
  const { preRenderFreshSync } = createOfflineSyncPreRenderHelpers({
    fetchCitiesDedup,
    invalidateEntityCache
  });

  // Lockout-aware server merge: when a Delivery pull races an in-flight local action
  // (Start/Complete/Accept), the server snapshot can be PRE-COMMIT — bulkSaving it raw
  // reverts optimistic stop_order/isNextDelivery/status in IDB and the UI bounces back
  // (the Start-button bouncing bug). applyRealtimeMergeWithLockout only intervenes for
  // deliveries with an ACTIVE field lock (60s TTL set by the acting device) — unlocked
  // records pass through untouched, so normal syncing is unchanged.
  const lockoutGuardDeliveries = (serverDeliveries, existingIdbRecords) => {
    try {
      const idbMap = new Map((existingIdbRecords || []).filter(d => d?.id).map(d => [d.id, d]));
      return (serverDeliveries || []).map(d => {
        if (!d?.id) return d;
        const local = idbMap.get(d.id);
        if (!local) return d;
        return applyRealtimeMergeWithLockout(d.id, d, local);
      });
    } catch (_) {
      return serverDeliveries; // lockout import/merge failure must never block syncing
    }
  };

  const performPrioritySyncBeforeRefresh = async (selectedDateStr, cityId = null, smartRefreshMgr = null, fetchAllDriversDeliveries = false) => {
    try {
      const allStores = await offlineDB.getAll(offlineDB.STORES.STORES);
      const cityStoreIds = cityId ? (allStores || []).filter((store) => store?.city_id === cityId).map((store) => store.id) : [];

      notifySyncStatus({ status: 'priority_sync', phase: 'appusers' });
      if (smartRefreshMgr) await smartRefreshMgr.waitForRateLimit();

      const timeSinceLastAppUserSync = Date.now() - (smartRefreshMgr?._lastAppUserSyncTime || 0);
      const shouldSkipAppUserSync = timeSinceLastAppUserSync < 10000;
      let allAppUsers = [];

      if (shouldSkipAppUserSync) {
        console.log('⏭️ [PrioritySyncBeforeRefresh] STEP 1: Skipping AppUser sync (synced recently)');
        allAppUsers = await offlineDB.getAll(offlineDB.STORES.APP_USERS);
      } else {
        console.log('👤 [PrioritySyncBeforeRefresh] STEP 1: Fetching ALL AppUsers (deduplicated)...');
        allAppUsers = await fetchAppUsersDedup();
        console.log(`👤 [PrioritySyncBeforeRefresh] Fetched ${allAppUsers?.length || 0} AppUsers (Mode: ${fetchAllDriversDeliveries ? 'ALL DRIVERS' : 'Individual'})`);

        if (allAppUsers && allAppUsers.length > 0) {
          const appUsersByUserId = new Map();
          allAppUsers.forEach((au) => {
            if (!au || !au.user_id) return;
            const existing = appUsersByUserId.get(au.user_id);
            if (!existing) {
              appUsersByUserId.set(au.user_id, au);
            } else {
              const newLocationTime = au.location_updated_at ? new Date(au.location_updated_at).getTime() : 0;
              const existingLocationTime = existing.location_updated_at ? new Date(existing.location_updated_at).getTime() : 0;
              const newUpdatedTime = au.updated_date ? new Date(au.updated_date).getTime() : 0;
              const existingUpdatedTime = existing.updated_date ? new Date(existing.updated_date).getTime() : 0;

              if (newLocationTime > existingLocationTime || (newLocationTime === existingLocationTime && newUpdatedTime > existingUpdatedTime)) {
                appUsersByUserId.set(au.user_id, au);
              }
            }
          });

          const deduplicatedAppUsers = Array.from(appUsersByUserId.values());
          await offlineDB.replaceAllRecords(offlineDB.STORES.APP_USERS, deduplicatedAppUsers);
          invalidateEntityCache('AppUser');
          await offlineDB.updateSyncMetadata('AppUser', new Date().toISOString(), new Date().toISOString());
          if (smartRefreshMgr) {
            smartRefreshMgr.recordSuccess();
            smartRefreshMgr._lastAppUserSyncTime = Date.now();
          }
          allAppUsers = deduplicatedAppUsers;
        }
      }

      await new Promise((r) => setTimeout(r, 2500));
      notifySyncStatus({ status: 'priority_sync', phase: 'deliveries' });
      if (smartRefreshMgr) await smartRefreshMgr.waitForRateLimit();

      const deliveryFilter = cityStoreIds.length > 0 ? { store_id: { $in: cityStoreIds } } : {};
      let deliveries = await fetchDeliveriesDedup(selectedDateStr, deliveryFilter);
      // Markers are positively confirmed absent ONLY when a fetch that covers them succeeds.
      // The unscoped date fetch includes them; the city-scoped fetch does NOT (markers have
      // no store_id), so a separate marker fetch must succeed to confirm their state.
      // Also use a DIRECT Delivery.filter here, NOT fetchDeliveriesDedup — the dedup cache
      // holds results for 10 minutes, and a stale/empty cached marker result would make
      // the prune below delete LIVE markers from IDB (the disappearing-cycling-marker bug).
      let _markersConfirmed = cityStoreIds.length === 0;
      if (cityStoreIds.length > 0) {
        const cyclingMarkers = await Delivery.filter({ delivery_date: selectedDateStr, is_cycling_marker: true }).catch(() => null);
        if (Array.isArray(cyclingMarkers)) {
          _markersConfirmed = true;
          if (cyclingMarkers.length > 0) {
            const merged = new Map((deliveries || []).filter(d => d?.id).map(d => [d.id, d]));
            cyclingMarkers.forEach(d => { if (d?.id) merged.set(d.id, d); });
            deliveries = Array.from(merged.values());
          }
        } else {
          console.warn('⚠️ [PrioritySyncBeforeRefresh] cycling marker fetch failed — prune will NOT touch cycling markers');
        }
      }

      // NOTE: Future-date delivery sync (+1..+7 days) has been moved to the
      // backgroundSyncManager (syncFutureDeliveries task). It runs on the same
      // idle/duty-gated 3-minute cycle as the historical backfill, starting at
      // +7 days and working backwards toward +1. Previously this loop fired
      // up to 14 Delivery.filter calls here on every Dashboard smart-refresh
      // pass (~10s after load), which was the primary cause of the 429 storm.
      // Cycling markers are never present on future dates, so those fetches
      // were always empty and are not performed by the background task.

      // Always upsert + prune (even if server returns 0 — that means all were deleted)
      {
        const incomingIds = new Set((deliveries || []).filter(d => d?.delivery_date === selectedDateStr).map(d => d?.id).filter(Boolean));
        const existingForDate = await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, selectedDateStr);
        const toDelete = existingForDate.filter(d => d?.id && !d.id.startsWith('temp_') && !incomingIds.has(d.id)
          // Cycling markers are only safe to prune when a fetch that covers them positively
          // confirmed they're gone. A failed marker fetch must NOT purge live markers.
          && !(!_markersConfirmed && d.is_cycling_marker));
        const selectedDateDeliveries = deliveries.filter(d => d?.delivery_date === selectedDateStr);
        if (getSyncPaused()) {
          console.log('⏸️ [PrioritySyncBeforeRefresh] Skipping selected-date bulkSave — paused during action');
          return { skipped: true, reason: 'paused_during_action' };
        }
        if (selectedDateDeliveries.length > 0) {
          await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, lockoutGuardDeliveries(selectedDateDeliveries, existingForDate));
        }
        if (toDelete.length > 0) {
          await Promise.all(toDelete.map(d => offlineDB.deleteRecord(offlineDB.STORES.DELIVERIES, d.id).catch(() => {})));
        }
        invalidateEntityCache('Delivery');
        await offlineDB.updateSyncMetadata('Delivery', new Date().toISOString(), new Date().toISOString());
        if (smartRefreshMgr) smartRefreshMgr.recordSuccess();
      }

      await new Promise((r) => setTimeout(r, 3000));
      notifySyncStatus({ status: 'priority_sync', phase: 'patients' });

      const patientIds = new Set((deliveries || []).filter((d) => d && d.patient_id).map((d) => d.patient_id));
      let patients = [];
      if (patientIds.size > 0) {
        const patientIdList = Array.from(patientIds);
        const patientBatchSize = 50;

        for (let i = 0; i < patientIdList.length; i += patientBatchSize) {
          if (smartRefreshMgr) await smartRefreshMgr.waitForRateLimit();
          const batchIds = patientIdList.slice(i, i + patientBatchSize);
          const batchPatients = await fetchPatientsDedup({ id: { $in: batchIds } });
          if (batchPatients && batchPatients.length > 0) {
            await offlineDB.bulkSave(offlineDB.STORES.PATIENTS, batchPatients);
            invalidateEntityCache('Patient');
            patients = [...patients, ...batchPatients];
            if (smartRefreshMgr) smartRefreshMgr.recordSuccess();
          }
          await new Promise((r) => setTimeout(r, 200));
        }
      }

      patients = patients.filter((p) => p && p.id && !p.id.startsWith('temp_'));
      await offlineDB.updateSyncMetadata('Patient', new Date().toISOString(), new Date().toISOString());

      // RECENTLY UPDATED PATIENTS (owner report Dec 30 2026): "I created a patient
      // for Callingwood at home on my PC as well as added a note to another
      // patient's Patient note but then when I open the app here on my phone which
      // was not running at all when the changes were made those changes never
      // synced until I actually opened the patient database page for the full sync
      // of all the patients. Even after three or four different reloads of the app
      // the patient notes and new patient still never came down to my phone."
      // The pass above only pulls the patients TODAY'S DELIVERIES reference, so a
      // patient with no delivery today (a brand new one) and any note edited on a
      // patient who is not on today's route were invisible to a device that was
      // closed when the edit happened — realtime only covers a device that is
      // already running. One cheap list by updated_date closes that hole on every
      // boot. It is an upsert only: no pruning here, because deletions belong to
      // the delivery pass and the Patient Database page's full sync.
      try {
        if (smartRefreshMgr) await smartRefreshMgr.waitForRateLimit();
        const _recentPatients = await Patient.list('-updated_date', 200).catch(() => null);
        if (Array.isArray(_recentPatients)) {
          const _cleanRecent = _recentPatients.filter((p) => p && p.id && !String(p.id).startsWith('temp_'));
          if (_cleanRecent.length > 0) {
            await offlineDB.bulkSave(offlineDB.STORES.PATIENTS, _cleanRecent);
            invalidateEntityCache('Patient');
            if (smartRefreshMgr) smartRefreshMgr.recordSuccess();
            console.log(`[PrioritySync] recently updated patients merged: ${_cleanRecent.length}`);
          }
        }
      } catch (e) {
        console.warn('[PrioritySync] recent patient read failed:', e?.message || e);
      }

      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('offlineSyncProgress', {
          detail: { entity: 'Patient', count: patients.length }
        }));
      }

      // Sync RxTempLogs for all drivers — prune records deleted server-side
      // TEMP MONITORING KILL SWITCH (Oct 19 2026): skip all temp log reads/writes.
      if (!TEMP_MONITORING_DISABLED) try {
        if (RxTempLogs) {
          const serverTempLogs = await queueEntityRequest(() => RxTempLogs.filter({ delivery_date: selectedDateStr }), 'RxTempLogs.filter:byDate');
          const serverIds = new Set((serverTempLogs || []).map(l => l?.id).filter(Boolean));
          const localTempLogs = (await offlineDB.getAll(offlineDB.STORES.RX_TEMP_LOGS))
            .filter(l => l?.delivery_date === selectedDateStr);
          // Prune offline records that no longer exist on the server
          const toDeleteTemp = localTempLogs.filter(l => l?.id && !serverIds.has(l.id));
          if (toDeleteTemp.length > 0) {
            await Promise.all(toDeleteTemp.map(l =>
              offlineDB.deleteRecord(offlineDB.STORES.RX_TEMP_LOGS, l.id).catch(() => {})));
            console.log(`🧹 [TempLogSync] Pruned ${toDeleteTemp.length} stale offline temp log(s) for ${selectedDateStr}`);
          }
          // Upsert whatever the server returned (even empty means all deleted)
          if (serverTempLogs && serverTempLogs.length > 0) {
            await offlineDB.bulkSave(offlineDB.STORES.RX_TEMP_LOGS, serverTempLogs);
          }
        }
      } catch (_) {}

      notifySyncStatus({ status: 'priority_sync_complete', appUsers: allAppUsers?.length || 0, deliveries: deliveries?.length || 0, patients: patients.length });
      return { success: true, appUsers: allAppUsers?.length || 0, deliveries: deliveries?.length || 0, patients: patients.length };
    } catch (error) {
      if (smartRefreshMgr) smartRefreshMgr.recordError();
      notifySyncStatus({ status: 'priority_sync_error', error: error.message });
      return { error: error.message };
    }
  };

  // OWNER REPORT (Dec 28 2026): "when device is offline or weak signal it seems to
  // still be trying to sync from online when it should be syncing from the IDB, or
  // if the signal is so weak it is taking too long to get from online." Every WRITE
  // path already consults connectionMonitor.canAttemptNetwork(); this boot READ path
  // never did, so on a dead or degraded link each entity sync waited out its own
  // timeout before the dashboard finally fell back to IndexedDB. Serve the cached
  // copy at once when the link is known bad, and never let the first online step
  // hold the boot for longer than IDB_FIRST_DEADLINE_MS.
  const IDB_FIRST_DEADLINE_MS = 5000;

  const readIdbSnapshot = async (selectedDateStr) => {
    const [cities, stores, companies, appUsers, patients, deliveries] = await Promise.all([
      offlineDB.getAll(offlineDB.STORES.CITIES).catch(() => []),
      offlineDB.getAll(offlineDB.STORES.STORES).catch(() => []),
      offlineDB.getAll(offlineDB.STORES.COMPANIES).catch(() => []),
      offlineDB.getAll(offlineDB.STORES.APP_USERS).catch(() => []),
      offlineDB.getAll(offlineDB.STORES.PATIENTS).catch(() => []),
      offlineDB.getByDate(offlineDB.STORES.DELIVERIES, selectedDateStr).catch(() => []),
    ]);
    return {
      cities: cities || [],
      stores: stores || [],
      companies: companies || [],
      appUsers: appUsers || [],
      patients: (patients || []).filter((x) => x && x.id && !String(x.id).startsWith('temp_')),
      deliveries: (deliveries || []).filter((d) => d && (!d.delivery_date || d.delivery_date === selectedDateStr)),
    };
  };

  const loadPriorityData = async (selectedDateStr, filters = {}, syncState) => {
    if (syncState.getSyncInProgress()) return { skipped: true, reason: 'sync_in_progress' };

    syncState.setSyncInProgress(true);
    notifySyncStatus({ status: 'loading_priority', date: selectedDateStr });

    try {
      const _linkUsable = () => {
        try { return connectionMonitor.canAttemptNetwork(); } catch (_) { return true; }
      };

      // Known-bad link (offline, or already degraded by a recent failure): do not
      // spend a single timeout. The cached copy is authoritative until the link
      // recovers, and the background sync catches up on its own.
      if (!_linkUsable()) {
        const snap = await readIdbSnapshot(selectedDateStr);
        notifySyncStatus({ status: 'offline_idb', date: selectedDateStr });
        return { ...snap, fromOffline: true };
      }

      // OWNER REPORT (Dec 22 2026): the tablet's APK and PWA crash all day, the
      // WebView renderer killed 58 times. This boot probe read EVERY delivery and
      // every patient out of IndexedDB (decrypted, months of rows) only to print the
      // counts and ask whether the DB is underpopulated — two full copies of the
      // largest tables, on every boot, on both shells at once. Counts come from the
      // store index now, so the same decision is made without materialising the rows.
      const [userCount, patientCount, deliveryCount, cityCount] = await Promise.all([
        offlineDB.countStore(offlineDB.STORES.APP_USERS).catch(() => 0),
        offlineDB.countStore(offlineDB.STORES.PATIENTS).catch(() => 0),
        offlineDB.countStore(offlineDB.STORES.DELIVERIES).catch(() => 0),
        offlineDB.countStore(offlineDB.STORES.CITIES).catch(() => 0),
      ]);

      const isUnderPopulated = !userCount || !cityCount;
      console.log(`📊 [LoadPriorityData] DB Status: Users=${userCount || 0}, Cities=${cityCount || 0}, Patients=${patientCount || 0}, Deliveries=${deliveryCount || 0}, ForceSync=${isUnderPopulated}`);

      if (isUnderPopulated) {
        console.warn('⚠️ [LoadPriorityData] Offline DB underpopulated, initiating comprehensive restore...');
        const restoreResult = await restartDeliveryPatientSync();
        if (!restoreResult.error) return restoreResult;
      }

      const _firstOnlineStep = (async () => {
        await syncEntityWithTimestampCheck('AppUser', AppUser, {}, {});
        invalidateEntityCache('AppUser');
      })().then(() => 'done').catch(() => 'done');
      const _firstDeadline = new Promise((resolve) => setTimeout(() => resolve('deadline'), IDB_FIRST_DEADLINE_MS));
      const _firstOutcome = await Promise.race([_firstOnlineStep, _firstDeadline]);
      if (_firstOutcome === 'deadline') {
        // Weak/hanging link. Stop waiting and paint from IndexedDB now; the request
        // that is still in flight is left to finish on its own and will land in the
        // background sync.
        console.warn(`⚠️ [LoadPriorityData] first online step exceeded ${IDB_FIRST_DEADLINE_MS}ms — serving IndexedDB and leaving the sync to run in the background`);
        try { connectionMonitor.recordError('timeout'); } catch (_) {}
        const snap = await readIdbSnapshot(selectedDateStr);
        notifySyncStatus({ status: 'offline_idb', date: selectedDateStr });
        return { ...snap, fromOffline: true, slowLink: true };
      }
      const appUsers = await offlineDB.getAll(offlineDB.STORES.APP_USERS);

      await new Promise((r) => setTimeout(r, BATCH_COOLDOWN));

      if (_linkUsable()) {
        await syncEntityWithTimestampCheck('City', City, {}, {});
        invalidateEntityCache('City');
      }
      const cities = await offlineDB.getAll(offlineDB.STORES.CITIES);

      if (!cities || cities.length === 0) {
        const citiesFromAPI = await City.list();
        if (citiesFromAPI?.length) {
          await offlineDB.replaceAllRecords(offlineDB.STORES.CITIES, citiesFromAPI);
          invalidateEntityCache('City');
        }
      }

      await new Promise((r) => setTimeout(r, BATCH_COOLDOWN));

      if (_linkUsable()) {
        await syncEntityWithTimestampCheck('Store', Store, {}, {});
        invalidateEntityCache('Store');
      }
      let stores = await offlineDB.getAll(offlineDB.STORES.STORES);
      if (!stores || stores.length === 0) {
        const storesFromAPI = _linkUsable() ? await Store.list().catch(() => null) : null;
        if (storesFromAPI?.length) {
          await offlineDB.replaceAllRecords(offlineDB.STORES.STORES, storesFromAPI);
          invalidateEntityCache('Store');
          stores = storesFromAPI;
        }
      }

      await new Promise((r) => setTimeout(r, BATCH_COOLDOWN));

      if (_linkUsable()) {
        await syncEntityWithTimestampCheck('Company', Company, {}, {});
        invalidateEntityCache('Company');
      }
      let companies = await offlineDB.getAll(offlineDB.STORES.COMPANIES);
      if (!companies || companies.length === 0) {
        const companiesFromAPI = await Company.list();
        if (companiesFromAPI?.length) {
          await offlineDB.replaceAllRecords(offlineDB.STORES.COMPANIES, companiesFromAPI);
          invalidateEntityCache('Company');
          companies = companiesFromAPI;
        }
      }

      await new Promise((r) => setTimeout(r, 3000));

      let patients = [];
      const cityStoreIds = filters?.city_id ? (stores || []).filter((store) => store?.city_id === filters.city_id).map((store) => store.id) : [];
      const deliveryFilter = {
        delivery_date: selectedDateStr,
        ...(cityStoreIds.length > 0 ? { store_id: { $in: cityStoreIds } } : {}),
        ...Object.fromEntries(Object.entries(filters || {}).filter(([key]) => key !== 'city_id'))
      };

      let deliveries = _linkUsable()
        ? await Delivery.filter(deliveryFilter).catch(() => null)
        : null;
      if (!Array.isArray(deliveries)) {
        // No usable link (or the read failed): the cached rows ARE the truth here.
        // The prune below stays safe because incomingIds2 is then the IDB set itself.
        deliveries = await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, selectedDateStr).catch(() => []);
      }
      // Markers are only pruned when a fetch covering them positively confirms absence
      // (failed marker fetch → keep existing markers — see toDelete2 guard below).
      let _markersConfirmed2 = cityStoreIds.length === 0;
      if (cityStoreIds.length > 0) {
        const cyclingMarkers = await Delivery.filter({ delivery_date: selectedDateStr, is_cycling_marker: true }).catch(() => null);
        if (Array.isArray(cyclingMarkers)) {
          _markersConfirmed2 = true;
          if (cyclingMarkers.length > 0) {
            const merged = new Map((deliveries || []).filter(d => d?.id).map(d => [d.id, d]));
            cyclingMarkers.forEach(d => { if (d?.id) merged.set(d.id, d); });
            deliveries = Array.from(merged.values());
          }
        } else {
          console.warn('⚠️ [LoadPriorityData] cycling marker fetch failed — prune will NOT touch cycling markers');
        }
      }
      // Upsert + prune deleted — never wipe the date's data before writing
      {
        const incomingIds2 = new Set((deliveries || []).map(d => d?.id).filter(Boolean));
        const existingForDate2 = await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, selectedDateStr);
        const toDelete2 = existingForDate2.filter(d => d?.id && !d.id.startsWith('temp_') && !incomingIds2.has(d.id)
          && !(!_markersConfirmed2 && d.is_cycling_marker));
        if (getSyncPaused()) {
          console.log('⏸️ [LoadPriorityData] Skipping deliveries bulkSave — paused during action');
          return { skipped: true, reason: 'paused_during_action' };
        }
        if (deliveries && deliveries.length > 0) {
          await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, lockoutGuardDeliveries(deliveries, existingForDate2));
        }
        if (toDelete2.length > 0) {
          await Promise.all(toDelete2.map(d => offlineDB.deleteRecord(offlineDB.STORES.DELIVERIES, d.id).catch(() => {})));
        }
      }
      invalidateEntityCache('Delivery');
      if (deliveries && deliveries.length > 0) {
        const patientIds = new Set(toValidRecordIds(deliveries.filter((d) => d && d.patient_id).map((d) => d.patient_id)));
        if (patientIds.size > 0) {
          const patientIdList = Array.from(patientIds);
          const batchSize = 50;
          for (let i = 0; i < patientIdList.length; i += batchSize) {
            const batchIds = patientIdList.slice(i, i + batchSize);
            const batchPatients = await Patient.filter({ id: { $in: batchIds } });
            if (batchPatients?.length) {
              await offlineDB.bulkSave(offlineDB.STORES.PATIENTS, batchPatients);
              invalidateEntityCache('Patient');
              patients = [...patients, ...batchPatients];
            }
            await new Promise((r) => setTimeout(r, 200));
          }
        }

        if (cityStoreIds.length > 0) {
          const cityPatients = await Patient.filter({ store_id: { $in: cityStoreIds } }, '-updated_date', 5000);
          if (cityPatients?.length) {
            await offlineDB.bulkSave(offlineDB.STORES.PATIENTS, cityPatients);
            invalidateEntityCache('Patient');
            const patientMap = new Map([...patients, ...cityPatients].filter(Boolean).map((patient) => [patient.id, patient]));
            patients = Array.from(patientMap.values());
          }
        }

        // PURGE STALE temp_ GHOST ROWS (owner report Dec 30 2026: two Cycling Route
        // Start markers). A stop created optimistically as `temp_delivery_*` is
        // replaced by its real record within a second; if that create failed, the
        // temp stayed forever as a real-looking stop that rendered a duplicate
        // marker and 404'd on every write. Anything still carrying a temp id a few
        // minutes after it was made is a ghost, never a live record, so it is
        // dropped here on boot. Recent temps (a create in flight right now) are
        // left alone.
        try {
          const _dayRows = await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, selectedDateStr).catch(() => []);
          const _cutoff = Date.now() - 3 * 60 * 1000;
          const _ghosts = (_dayRows || []).filter((d) => {
            if (!d || !String(d.id || '').startsWith('temp_')) return false;
            const t = Date.parse(d.created_date || d.updated_date || 0) || 0;
            return t > 0 && t < _cutoff;
          });
          if (_ghosts.length > 0) {
            for (const g of _ghosts) await offlineDB.deleteRecord(offlineDB.STORES.DELIVERIES, g.id).catch(() => {});
            console.warn(`[PrioritySync] purged ${_ghosts.length} stale temp_ delivery ghost(s)`);
          }
        } catch { /* a purge must never block the boot */ }

        // RECENTLY UPDATED PATIENTS, EVERY BOOT (owner report Dec 30 2026): "I
        // created a patient for Callingwood at home on my PC as well as added a
        // note to another patient's Patient note but then when I open the app here
        // on my phone which was not running at all when the changes were made those
        // changes never synced until I actually opened the patient database page
        // for the full sync of all the patients. Even after three or four different
        // reloads of the app the patient notes and new patient still never came down
        // to my phone."
        // THE HOLE: this boot pass only ever pulled (a) the patients TODAY'S
        // DELIVERIES reference and (b) the city's patients — and (b) only ran when
        // filters.city_id was supplied, which a normal boot does not do. A brand new
        // patient with no delivery today, and a note edited on a patient who is not
        // on today's route, therefore never reached a device that was closed when
        // the edit happened. Realtime only covers a device that is already running,
        // so the Patient Database page's full sync was the only way in. One list by
        // updated_date closes it on every boot for every role.
        try {
          const _recentPatients = await Patient.list('-updated_date', 200).catch(() => null);
          if (Array.isArray(_recentPatients)) {
            const _cleanRecent = _recentPatients.filter((p) => p && p.id && !String(p.id).startsWith('temp_'));
            if (_cleanRecent.length > 0) {
              await offlineDB.bulkSave(offlineDB.STORES.PATIENTS, _cleanRecent);
              invalidateEntityCache('Patient');
              const _map = new Map([...patients, ..._cleanRecent].filter(Boolean).map((patient) => [patient.id, patient]));
              patients = Array.from(_map.values());
              console.log(`[PrioritySync] recently updated patients merged on boot: ${_cleanRecent.length}`);
            }
          }
        } catch (e) {
          console.warn('[PrioritySync] recent patient read failed:', e?.message || e);
        }

        await offlineDB.updateSyncStatus('Patient', { recordCount: patients.length, status: 'synced', lastSync: new Date().toISOString() });
      }

      const [finalAppUsers, finalCities, finalStores, finalCompanies, finalPatients, finalDeliveries] = await Promise.all([
        offlineDB.getAll(offlineDB.STORES.APP_USERS),
        offlineDB.getAll(offlineDB.STORES.CITIES),
        offlineDB.getAll(offlineDB.STORES.STORES),
        offlineDB.getAll(offlineDB.STORES.COMPANIES),
        offlineDB.getAll(offlineDB.STORES.PATIENTS),
        offlineDB.getAll(offlineDB.STORES.DELIVERIES)
      ]);

      await Promise.all([
        offlineDB.updateSyncStatus('City', { recordCount: finalCities?.length || 0, status: 'synced', lastSync: new Date().toISOString(), lastFullSync: new Date().toISOString() }),
        offlineDB.updateSyncStatus('Store', { recordCount: finalStores?.length || 0, status: 'synced', lastSync: new Date().toISOString(), lastFullSync: new Date().toISOString() }),
        offlineDB.updateSyncStatus('Company', { recordCount: finalCompanies?.length || 0, status: 'synced', lastSync: new Date().toISOString(), lastFullSync: new Date().toISOString() }),
        offlineDB.updateSyncStatus('AppUser', { recordCount: finalAppUsers?.length || 0, status: 'synced', lastSync: new Date().toISOString(), lastFullSync: new Date().toISOString() }),
        offlineDB.updateSyncStatus('Delivery', { recordCount: finalDeliveries?.length || 0, status: 'synced', lastSync: new Date().toISOString(), lastFullSync: new Date().toISOString() }),
        offlineDB.updateSyncStatus('Patient', { recordCount: finalPatients?.length || 0, status: 'synced', lastSync: new Date().toISOString(), lastFullSync: new Date().toISOString() })
      ]);

      notifySyncStatus({ status: 'priority_loaded', cities: finalCities?.length, stores: finalStores?.length, companies: finalCompanies?.length, appUsers: finalAppUsers?.length, deliveries: finalDeliveries?.length, patients: finalPatients?.length });

      return {
        cities: finalCities || cities,
        stores: finalStores || stores,
        companies: finalCompanies || companies || [],
        appUsers: finalAppUsers || appUsers,
        deliveries: finalDeliveries || deliveries,
        patients: finalPatients?.filter((p) => p && p.id && !p.id.startsWith('temp_')) || patients
      };
    } catch (error) {
      notifySyncStatus({ status: 'error', error: error.message });
      return { error: error.message };
    } finally {
      syncState.setSyncInProgress(false);
    }
  };

  return {
    preRenderFreshSync,
    performPrioritySyncBeforeRefresh,
    loadPriorityData
  };
};