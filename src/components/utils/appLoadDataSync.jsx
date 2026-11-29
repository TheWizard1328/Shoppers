/**
 * App Load Data Sync Helper
 * Orchestrates: 1) Offline DB load → 2) Priority online sync (date+city) → 3) UI update
 */

import { format } from 'date-fns';
import { offlineDB } from './offlineDatabase';
import { loadPriorityData } from './offlineSync';
// Pre-warm the InterStoreLocation in-memory cache before cards render
import { getAllLocations as prewarmInterStoreCache } from './interStoreDisplayName';
// NOTE: prewarmInterStoreCache reads InterStoreLocation from offline DB and populates
// the module-level locationCache/phoneCache so all StopCard hooks resolve synchronously.

/**
 * Execute app load data sync flow
 * STEP 1: Load offline DB → STEP 2: Priority online sync → STEP 3: Dispatch UI update
 */
export const executeAppLoadDataSync = async (selectedDateStr, selectedCityId) => {
  try {
    // STEP 1: Load offline DB snapshot
    console.log('📸 [AppLoadSync] Step 1: Loading offline DB...');
    // OWNER DIRECTION (Nov 29 2026): the dashboard no longer reads the WHOLE
    // deliveries store on boot. IDB keeps a full year of rows, and decrypting all
    // of them blew the 6s window on slower tablets (Kingsway: "IDB deliveries read
    // timed out after 6s"), which came back as an empty snapshot. Boot now reads a
    // bounded window — 30 days back, 7 days forward — which covers the dashboard,
    // recent history and every scheduled route (owner trim Nov 29 2026: 90 days
    // forward was far more than any route needs and never yields rows anyway).
    // Anything older is served by the background stats backfill and on-demand
    // admin reads.
    const BOOT_PAST_DAYS = 30;
    const BOOT_FUTURE_DAYS = 7;
    const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const bootWindowStart = (() => { const d = new Date(); d.setDate(d.getDate() - BOOT_PAST_DAYS); return dayKey(d); })();
    const bootWindowEnd = (() => { const d = new Date(); d.setDate(d.getDate() + BOOT_FUTURE_DAYS); return dayKey(d); })();

    const [offlineDels, offlinePats, offlineAppUsers, offlineStores, offlineCities] = await Promise.all([
      offlineDB.getDeliveriesInRange(bootWindowStart, bootWindowEnd).catch(() => []),
      offlineDB.getAll(offlineDB.STORES.PATIENTS).catch(() => []),
      offlineDB.getAll(offlineDB.STORES.APP_USERS).catch(() => []),
      offlineDB.getAll(offlineDB.STORES.STORES).catch(() => []),
      offlineDB.getAll(offlineDB.STORES.CITIES).catch(() => [])
    ]);

    const snapshotData = {
      deliveries: offlineDels || [],
      patients: offlinePats || [],
      appUsers: offlineAppUsers || [],
      stores: (offlineStores || []).sort((a, b) => (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity)),
      cities: (offlineCities || []).sort((a, b) => (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity))
    };
    
    // Pre-warm inter-store location cache BEFORE snapshot dispatch so
    // useInterStoreLocation/useInterStoreDisplayName resolve synchronously on first render.
    try { await prewarmInterStoreCache(); } catch (_) {}

    // Immediately dispatch snapshot to UI
    window.dispatchEvent(new CustomEvent('appLoadSnapshotReady', { detail: snapshotData }));
    console.log(`✅ [AppLoadSync] Offline snapshot ready: ${snapshotData.deliveries.length} deliveries (${bootWindowStart}..${bootWindowEnd}), ${snapshotData.patients.length} patients`);

    // Slowly warm the year's stats snapshot in the background — never on the
    // boot path, never blocking a render.
    try {
      import('./deliveryStatsBackfill')
        .then((m) => m.startDeliveryStatsBackfill?.())
        .catch(() => {});
    } catch (_) { /* ignore */ }
    
    // STEP 2: Priority online sync for selected date + city (all drivers)
    console.log(`🔄 [AppLoadSync] Step 2: Priority sync for ${selectedDateStr} in city ${selectedCityId}...`);
    const syncResult = await loadPriorityData(selectedDateStr, selectedCityId);
    
    if (syncResult.error) {
      console.warn('⚠️ [AppLoadSync] Priority sync failed:', syncResult.error);
      return { success: false, snapshot: snapshotData, error: syncResult.error };
    }
    
    // STEP 3: Dispatch fresh synced data to UI.
    // Oct 13 2026 (incremental boot sync): when priority sync ran in delta mode
    // its arrays contain only CHANGED rows — merge them by id into the offline
    // snapshot so replace-semantics consumers (AppLoadDataManager) still get a
    // complete set. Full pulls keep the original replace behavior.
    const mergeById = (base, rows) => {
      const m = new Map((base || []).map(r => [r?.id, r]));
      (rows || []).forEach(r => { if (r?.id) m.set(r.id, r); });
      return Array.from(m.values());
    };
    const partial = syncResult.partial || {};
    const freshData = {
      deliveries: partial.deliveries
        ? mergeById(snapshotData.deliveries, syncResult.deliveries)
        : (syncResult.deliveries || snapshotData.deliveries),
      patients: syncResult.patients || snapshotData.patients,
      appUsers: partial.appUsers
        ? mergeById(snapshotData.appUsers, syncResult.appUsers)
        : (syncResult.appUsers || snapshotData.appUsers),
      stores: syncResult.stores || snapshotData.stores,
      cities: syncResult.cities || snapshotData.cities
    };
    
    window.dispatchEvent(new CustomEvent('appLoadFreshDataReady', { detail: freshData }));
    console.log(`✅ [AppLoadSync] Fresh data synced: ${freshData.deliveries.length} deliveries, ${freshData.patients.length} patients`);
    
    return { success: true, snapshot: snapshotData, fresh: freshData };
  } catch (error) {
    console.error('❌ [AppLoadSync] Error:', error.message);
    return { success: false, error: error.message };
  }
};