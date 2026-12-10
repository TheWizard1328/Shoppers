import { TEMP_MONITORING_DISABLED } from '@/components/utils/tempFeatureFlag';
import { filterDeleted } from './deletedDeliveryRegistry';

/**
 * BOOT GRACE CLOCK (owner report Dec 1 2026, w32).
 * A cached-session boot replays the entire boot request queue in its first
 * seconds, and the heaviest item - the 5000-row priority Delivery.filter - used
 * to fire straight away. On the Meadows device at 2:52 PM the app had just lost
 * the platform (app state check + socket connect_error) and that filter then hit
 * the queue's 15s budget while the device was still decrypting IDB. For the first
 * minute after boot we serve the selected date from IDB and leave the server
 * delta to the next pass (no stamp is written, so nothing is skipped).
 */
const BOOT_AT = Date.now();
const BOOT_GRACE_MS = 60 * 1000;
/**
 * Offline Sync Manager v3 - Timestamp-Based Sync with Date-Range Delivery Syncing
 * 
 * STRATEGY:
 * 1. Timestamp-based: Only fetch entities if updated_date > last_synced_timestamp
 * 2. Cities/Stores sync only when server has changes (saves rate limits)
 * 3. Deliveries: Check one date at a time over past 90 days for changes before syncing
 * 4. NEVER clear the entire DB - only merge/update records
 */

import { format, subDays, addDays } from 'date-fns';
import { offlineSyncDeps } from '@/components/services/offlineSyncDeps';
import { offlineSyncConfig } from '@/components/services/offlineSyncConfig';
import { createOfflineSyncEntityService } from '@/components/services/offlineSyncEntityService';
import { createOfflineSyncPatientService } from '@/components/services/offlineSyncPatientService';
import { createOfflineSyncBackgroundService } from '@/components/services/offlineSyncBackgroundService';
import { createOfflineSyncReconcileService } from '@/components/services/offlineSyncReconcileService';
import { getOfflineStoreName } from './offlineEntityRegistry';
import { getLocalDateString } from './localTimeHelper';
import {
  getSyncInProgress,
  setSyncInProgress,
  getSyncPaused,
  getLastBackgroundSyncAt,
  setLastBackgroundSyncAt
} from './offlineSyncState';
import {
  pauseOfflineSync,
  resumeOfflineSync,
  isOfflineSyncPaused,
  subscribeSyncStatus,
  notifySyncStatus
} from './offlineSyncStatus';
import { processPendingMutationsInternal } from './offlineSyncMutationProcessor';
import { createOfflineSyncHistoricalHelpers } from './offlineSyncHistorical';
import { createOfflineSyncPriorityHelpers } from './offlineSyncPriority';
import { queueEntityRequest } from './requestQueue';
import { applyPendingAppUserMutations } from './pendingAppUserMutations';
import { applyPendingEntityMutations } from './pendingEntityMutations';

export {
  pauseOfflineSync,
  resumeOfflineSync,
  isOfflineSyncPaused,
  subscribeSyncStatus,
  notifySyncStatus
};

// Configuration
const {
  PATIENT_BATCH_SIZE,
  PATIENT_SYNC_COOLDOWN,
  BATCH_COOLDOWN,
  DELIVERY_DATE_RANGE_DAYS,
  PATIENT_SYNC_INTERVAL_HOURS,
  BACKGROUND_SYNC_MIN_INTERVAL_MS,
  HISTORICAL_SYNC_COOLDOWN_MS,
  HISTORICAL_PATIENT_STORE_BATCH_SIZE
} = offlineSyncConfig;

const {
  offlineDB,
  Patient,
  Delivery,
  AppUser,
  City,
  Store,
  Company,
  InterStoreLocation,
  RxTempLogs,
  fetchAppUsersDedup,
  fetchDeliveriesDedup,
  fetchPatientsDedup,
  fetchCitiesDedup,
  fetchStoresDedup,
  invalidateEntityCache
} = offlineSyncDeps;

const entityService = createOfflineSyncEntityService({
  offlineDB,
  getOfflineStoreName,
  PATIENT_BATCH_SIZE,
  PATIENT_SYNC_COOLDOWN
});

const patientService = createOfflineSyncPatientService({
  offlineDB,
  Patient,
  invalidateEntityCache
});

const {
  getSyncMetaTimestamp,
  checkIfEntityNeedsSync,
  syncPatientsBatched,
  syncEntityWithTimestampCheck
} = entityService;

const { syncPatientsByIds } = patientService;

// ==================== TIMESTAMP-BASED SYNC HELPERS ====================

const getHistoricalSyncMeta = async () => {
  const metadata = await offlineDB.getSyncMetadata('Historical_Mobile_Sync');
  return metadata || {};
};

const updateHistoricalSyncMeta = async (updates = {}) => {
  const current = await getHistoricalSyncMeta();
  await offlineDB.updateSyncMetadata('Historical_Mobile_Sync', null, new Date().toISOString(), {
    ...current,
    ...updates
  });
};

const {
  shouldRunMobileHistoricalSync,
  getHistoricalDeliveryIndex,
  getHistoricalPatientStoreIndex,
  syncHistoricalPatientsByStore,
  getNextDeliveryDateToSync
} = createOfflineSyncHistoricalHelpers({
  HISTORICAL_PATIENT_STORE_BATCH_SIZE,
  HISTORICAL_SYNC_COOLDOWN_MS,
  DELIVERY_DATE_RANGE_DAYS,
  updateHistoricalSyncMeta,
  getHistoricalSyncMeta
});

const { performBackgroundSync } = createOfflineSyncBackgroundService({
  offlineDB,
  Delivery,
  RxTempLogs,
  syncPatientsByIds,
  invalidateEntityCache,
  shouldRunMobileHistoricalSync,
  getHistoricalSyncMeta,
  getNextDeliveryDateToSync,
  syncHistoricalPatientsByStore,
  updateHistoricalSyncMeta,
  getSyncInProgress,
  getSyncPaused,
  setSyncInProgress,
  getLastBackgroundSyncAt,
  setLastBackgroundSyncAt,
  notifySyncStatus,
  BATCH_COOLDOWN,
  DELIVERY_DATE_RANGE_DAYS,
  BACKGROUND_SYNC_MIN_INTERVAL_MS,
  format,
  subDays
});

const { quickReconcile } = createOfflineSyncReconcileService({
  offlineDB,
  Delivery,
  AppUser,
  fetchAppUsersDedup,
  invalidateEntityCache
});

const getPriorityHelpers = () => createOfflineSyncPriorityHelpers({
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
});

// ==================== PRIORITY DATA LOADING ====================

/**
 * CRITICAL: Priority sync that runs before every smart refresh cycle
 * Order: 1) ALL AppUsers (entire entity) 2) Active date deliveries (by city) 3) Associated patients
 * @param {string} selectedDateStr - The active/current date (YYYY-MM-DD)
 * @param {string} cityId - Optional city ID to filter by (for city-specific sync)
 * @param {object} smartRefreshMgr - SmartRefreshManager instance for rate limiting
 * @param {boolean} fetchAllDriversDeliveries - If true, fetches ALL drivers' deliveries (Show All/All Drivers mode)
 */
export const performPrioritySyncBeforeRefresh = async (selectedDateStr, cityId = null, smartRefreshMgr = null, fetchAllDriversDeliveries = false) => {
  if (getSyncPaused()) return { skipped: true };
  return getPriorityHelpers().performPrioritySyncBeforeRefresh(selectedDateStr, cityId, smartRefreshMgr, fetchAllDriversDeliveries);
};



/**
 * Load priority data for initial display on app load
 * Order: Cities → AppUsers → Deliveries (SELECTED DATE + CITY ONLY) → Patients for those deliveries ONLY
 * CRITICAL: Patients are synced only for the selected date's deliveries (lightweight priority load)
 * Background store-by-store patient sync happens separately after system cools down
 */
const PRIORITY_SYNC_KEY = 'rxdeliver_priority_sync_ts';
const PRIORITY_SYNC_FRESHNESS_MS = 5 * 60 * 1000; // 5 minutes

// ── Boot gates (owner spec Nov 6 2026) ────────────────────────────────────────
// A publish restarts every preview device within seconds, and a weak link makes
// the boot pass fail slowly. One boot used to fire City.list + AppUser deltas +
// deliveries + patients + Square configs/balances at once, which is how the
// 140/60s entity_list budget got blown on the owner's own devices.
const PRIORITY_SYNC_DEFER_MS = 90 * 1000;      // short hold after a gate skip
const PRIORITY_SYNC_LOCK_KEY = 'rxdeliver_priority_sync_lock';
const PRIORITY_SYNC_LOCK_TTL_MS = 3 * 60 * 1000;
const PRIORITY_SYNC_LOCK_ID = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

const isPrioritySyncFresh = (selectedDateStr) => {
  try {
    const raw = localStorage.getItem(PRIORITY_SYNC_KEY);
    if (!raw) return false;
    const { ts, date, short } = JSON.parse(raw);
    // Also invalidate if the selected date changed (e.g. day rolled over)
    if (date !== selectedDateStr) return false;
    // A deferred pass only holds off the reload storm; it must not make the
    // dashboard believe it has 5-minute-old data it never fetched.
    return Date.now() - ts < (short ? PRIORITY_SYNC_DEFER_MS : PRIORITY_SYNC_FRESHNESS_MS);
  } catch (_) { return false; }
};

/** GATE 3: record a skipped boot pass so the next restart does not re-pull. */
const markPrioritySyncDeferred = (selectedDateStr) => {
  try { localStorage.setItem(PRIORITY_SYNC_KEY, JSON.stringify({ ts: Date.now(), date: selectedDateStr, short: true })); } catch (_) {}
};

/** GATE 2: one boot pass at a time, across tabs and back-to-back restarts. */
const acquirePrioritySyncLock = () => {
  try {
    const raw = localStorage.getItem(PRIORITY_SYNC_LOCK_KEY);
    if (raw) {
      const held = JSON.parse(raw);
      if (held && held.id !== PRIORITY_SYNC_LOCK_ID && Date.now() - (held.ts || 0) < PRIORITY_SYNC_LOCK_TTL_MS) {
        return false;
      }
    }
    localStorage.setItem(PRIORITY_SYNC_LOCK_KEY, JSON.stringify({ id: PRIORITY_SYNC_LOCK_ID, ts: Date.now() }));
    return true;
  } catch (_) {
    return true; // localStorage unavailable - never block the sync
  }
};

const releasePrioritySyncLock = () => {
  try {
    const raw = localStorage.getItem(PRIORITY_SYNC_LOCK_KEY);
    if (!raw) return;
    const held = JSON.parse(raw);
    if (!held || held.id === PRIORITY_SYNC_LOCK_ID) localStorage.removeItem(PRIORITY_SYNC_LOCK_KEY);
  } catch (_) { /* ignore */ }
};

/** GATE 1: offline, poor link, or an active rate-limit backoff defers the pass. */
const networkAllowsPrioritySync = async () => {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
  try {
    const mod = await import('./connectionMonitor');
    const cm = mod?.connectionMonitor;
    if (cm?.canAttemptNetwork) return !!cm.canAttemptNetwork();
    if (cm?.quality === 'offline' || cm?.quality === 'poor') return false;
  } catch (_) { /* monitor unavailable - trust navigator */ }
  return true;
};

const markPrioritySyncComplete = (selectedDateStr) => {
  try {
    localStorage.setItem(PRIORITY_SYNC_KEY, JSON.stringify({ ts: Date.now(), date: selectedDateStr }));
  } catch (_) {}
};

export const invalidatePrioritySyncCache = () => {
  try { localStorage.removeItem(PRIORITY_SYNC_KEY); } catch (_) {}
};

/**
 * Forced priority sync — bypasses the 5-min freshness guard.
 * Used when the app returns from background / minimized / screen-on so the
 * dashboard always reflects the latest server data on resume, regardless of
 * how recently the last priority sync ran. Write semantics are merge-only
 * (same as loadPriorityData — existing offline records are upserted, never cleared).
 */
export const loadPriorityDataForced = async (selectedDateStr, cityId = null, filters = {}) => {
  invalidatePrioritySyncCache();
  return loadPriorityData(selectedDateStr, cityId, filters);
};

// ── Incremental boot sync (owner spec, Oct 13 2026) ───────────────────────────
// Priority sync fetches only records CHANGED since the last successful pass
// (per date+city scope) and merges them into the offline DB (bulkSave is
// upsert-only, so partial pulls never clear data). Stamps live in the IDB
// SYNC_STATUS store; a missing stamp falls back to a full pull (self-heals
// after storage loss). A 60s overlap guards writes racing the stamp update.
const PRIORITY_DELTA_OVERLAP_MS = 60 * 1000;
const isRateLimitError = (e) => /429|rate.?limit|volume limit/i.test(String(e?.message || e));
const readSyncStamp = (key) =>
  offlineDB.getSyncStatus(key).then(r => (r && r.lastSyncDate) || null).catch(() => null);
const overlapIso = (stamp) =>
  new Date(new Date(stamp).getTime() - PRIORITY_DELTA_OVERLAP_MS).toISOString();

export const loadPriorityData = async (selectedDateStr, cityId = null, filters = {}) => {
  if (getSyncPaused()) return { skipped: true };

  // ── FRESHNESS GUARD: skip if we synced this date within the last 5 minutes ──
  if (isPrioritySyncFresh(selectedDateStr)) {
    console.log('⏭️ [PrioritySync] Skipped — data is fresh (< 5min old). Relying on SmartRefresh.');
    return { skipped: true, fresh: true };
  }

  // ── GATE 1: network health — the dashboard is already rendered from IDB, so a
  // boot on a dead or poor link waits for the reconnect/background sync instead
  // of burning the request budget on calls that will time out anyway.
  if (!(await networkAllowsPrioritySync())) {
    markPrioritySyncDeferred(selectedDateStr);
    console.log('⏭️ [PrioritySync] Deferred — offline, poor network, or rate-limit backoff');
    return { skipped: true, deferred: 'network' };
  }

  // ── GATE 2: single flight — two app_start events 9s apart (publish restart)
  // must not both run the full pass.
  if (!acquirePrioritySyncLock()) {
    markPrioritySyncDeferred(selectedDateStr);
    console.log('⏭️ [PrioritySync] Deferred — another boot pass is already running');
    return { skipped: true, deferred: 'in-flight' };
  }

  setSyncInProgress(true);
  notifySyncStatus({ status: 'syncing', entity: 'Starting priority load...', progress: 5 });
  
  try {
    // Step 1: Sync Cities (lightweight) — merge-only (never clear existing offline records)
    const cities = await queueEntityRequest(() => City.list(), 'City.list');
    if (cities && cities.length > 0) {
      await offlineDB.bulkSave(offlineDB.STORES.CITIES, cities);
    }
    invalidateEntityCache('City');
    notifySyncStatus({ status: 'syncing', entity: 'Cities', progress: 10, count: cities?.length || 0 });
    
    // Step 2: Sync AppUsers — INCREMENTAL (Oct 13 2026): only users changed
    // since the last successful pass; falls back to a full pull when no stamp
    // exists, and to a full pull on any non-rate-limit delta failure.
    const auStampKey = 'AppUser:priority';
    const auStamp = await readSyncStamp(auStampKey);
    const auDeltaFrom = auStamp ? overlapIso(auStamp) : null;
    let appUsersRaw;
    let appUsersPartial = false;
    try {
      appUsersRaw = await fetchAppUsersDedup(auDeltaFrom ? { deltaFrom: auDeltaFrom } : {});
      appUsersPartial = !!auDeltaFrom;
    } catch (err) {
      if (isRateLimitError(err)) {
        notifySyncStatus({ status: 'error', error: 'AppUser sync rate-limited — aborting boot pass (WebSockets will catch up)' });
        console.warn('⏸️ [PrioritySync] Rate-limited on AppUser delta fetch — aborting pass without stamp updates');
        return { error: 'rate_limited', aborted: true };
      }
      appUsersRaw = await fetchAppUsersDedup();
    }
    const appUsersByUserId = new Map();
    appUsersRaw.forEach(au => {
      if (!au || !au.user_id) return;
      const existing = appUsersByUserId.get(au.user_id);
      if (!existing) {
        appUsersByUserId.set(au.user_id, au);
      } else {
        const newLocTime = au.location_updated_at ? new Date(au.location_updated_at).getTime() : 0;
        const exLocTime = existing.location_updated_at ? new Date(existing.location_updated_at).getTime() : 0;
        if (newLocTime > exLocTime) appUsersByUserId.set(au.user_id, au);
      }
    });
    const appUsers = await applyPendingAppUserMutations(Array.from(appUsersByUserId.values()));
    // Merge-only: bulkSave upserts by id and never clears existing offline AppUsers
    if (appUsers && appUsers.length > 0) {
      await offlineDB.bulkSave(offlineDB.STORES.APP_USERS, appUsers);
    }
    // Stamp only after a successful merge so a failed pass re-pulls the same delta
    await offlineDB.updateSyncStatus(auStampKey, { status: 'synced', recordCount: appUsers.length });
    invalidateEntityCache('AppUser');
    notifySyncStatus({ status: 'syncing', entity: 'AppUsers', progress: 25, count: appUsers.length });
    await new Promise(r => setTimeout(r, BATCH_COOLDOWN));
    
    // Step 3: Sync Deliveries for SELECTED DATE + CITY ONLY — INCREMENTAL
    // (Oct 13 2026): delta-fetch only rows updated since the last successful
    // pass for this date+city scope. First pass (no stamp) = full day pull.
    notifySyncStatus({ status: 'syncing', entity: 'Deliveries', progress: 40 });
    const cityStores = [];
    const deliveryFilter = { delivery_date: selectedDateStr };
    if (cityId) {
      const allCityStores = (await offlineDB.getAll(offlineDB.STORES.STORES) || [])
        .filter(s => s && s.city_id === cityId)
        .map(s => s.id);
      cityStores.push(...allCityStores);
      if (cityStores.length > 0) deliveryFilter.store_id = { $in: cityStores };
    }
    const dStampKey = `Delivery:priority:${selectedDateStr}:${cityId || 'all'}`;
    const dStatus = await offlineDB.getSyncStatus(dStampKey).catch(() => null);
    const dStamp = dStatus?.lastSyncDate || null;
    // OWNER REPORT (Dec 9 2026, all five surfaces at once): "every time I load
    // Robert Dec 8 there is only 2 stops ... Dec 9 only 11 ... it is like the IDB
    // only has a partial data set and never updates". A delta stamp is only a valid
    // base if a FULL pull for this scope actually put its rows in the store. A stamp
    // can outlive the rows it described (store wipe, DB upgrade, data clear), and
    // then every pass fetches just the handful of rows changed since that stamp, so
    // the date never refills and every device shows the same short slice. Two hard
    // requirements now: a scope with no recorded full pull does one, and a local
    // slice smaller than the last full pull's row count does one too.
    const lastFullCount = Number(dStatus?.recordCount) || 0;
    const dHadFullPull = !!dStatus?.lastFullSync;
    let localDateCount = -1;
    const fetchFilter = { ...deliveryFilter };
    if (dStamp && dHadFullPull) {
      const _localNow = await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, selectedDateStr).catch(() => []);
      localDateCount = Array.isArray(_localNow) ? _localNow.length : 0;
      if (localDateCount >= lastFullCount) {
        fetchFilter.updated_date = { $gte: overlapIso(dStamp) };
      } else {
        console.warn(`[PrioritySync] local store short for ${selectedDateStr} — ${localDateCount} rows vs ${lastFullCount} from the last full pull; pulling the whole date instead of a delta`);
      }
    } else if (dStamp) {
      console.warn(`[PrioritySync] no full pull on record for ${selectedDateStr} — pulling the whole date, not a delta`);
    }
    // BOOT GRACE (w32): inside the first minute, if IDB already holds this date,
    // answer from IDB and skip the heavy server filter + its write entirely.
    // Tightened: only when the local slice is as complete as the last full pull,
    // otherwise the grace would keep a short store short forever.
    let serverDeliveries = null;
    let servedFromIdb = false;
    const bootGraceMs = Date.now() - BOOT_AT;
    if (bootGraceMs < BOOT_GRACE_MS) {
      const localRows = await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, selectedDateStr).catch(() => []);
      const _graceCount = Array.isArray(localRows) ? localRows.length : 0;
      if (_graceCount > 0 && dHadFullPull && _graceCount >= lastFullCount) {
        servedFromIdb = true;
        console.log(`[PrioritySync] boot grace (${Math.round(bootGraceMs / 1000)}s) — ${localRows.length} ${selectedDateStr} deliveries served from IDB; server delta deferred to the next pass`);
        notifySyncStatus({ status: 'syncing', entity: 'Deliveries', progress: 55, count: localRows.length });
      } else if (_graceCount > 0) {
        console.warn(`[PrioritySync] boot grace skipped — local store has ${_graceCount} rows for ${selectedDateStr}, last full pull had ${lastFullCount}; going to the server`);
      }
    }
    if (!servedFromIdb) {
      serverDeliveries = await queueEntityRequest(() => Delivery.filter(fetchFilter, '-updated_date', 5000), 'Delivery.filter:priority')
        .catch((err) => {
          if (isRateLimitError(err)) {
            notifySyncStatus({ status: 'error', error: 'Delivery sync rate-limited — aborting boot pass (WebSockets will catch up)' });
            console.warn('⏸️ [PrioritySync] Rate-limited on Delivery delta fetch — aborting pass without stamp updates');
            return { __rateLimited: true };
          }
          throw err;
        });
      if (serverDeliveries && serverDeliveries.__rateLimited) {
        return { error: 'rate_limited', aborted: true };
      }
    }
    let deliveriesPartial = !!dStamp;
    const deliveries = servedFromIdb ? [] : filterDeleted(await applyPendingEntityMutations({
      entityName: 'Delivery',
      serverRows: serverDeliveries || [],
      storeName: offlineDB.STORES.DELIVERIES,
      filter: deliveryFilter,
    }));
    // CRITICAL: Use bulkSave to merge, not replaceRecordsByIndex which clears data
    if (getSyncPaused()) {
      console.log('⏸️ [LoadPriorityData] Skipping deliveries bulkSave — paused during action');
      return { skipped: true, reason: 'paused_during_action' };
    }
    if (deliveries && deliveries.length > 0) {
      await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, deliveries);
    }
    // No stamp write on the IDB-served boot path: the next pass must still pull
    // the real delta (a stamp here would make it look already synced).
    if (!servedFromIdb) {
      // recordCount is the FULL-pull row count, kept as the completeness reference.
      // A delta pass must not overwrite it with its own small count, or the "store
      // is short" test above would start believing a short store is complete.
      if (fetchFilter.updated_date) {
        await offlineDB.updateSyncStatus(dStampKey, { status: 'synced' });
      } else {
        await offlineDB.updateSyncStatus(dStampKey, {
          status: 'synced',
          recordCount: (deliveries || []).length,
          lastFullSync: new Date().toISOString(),
        });
      }
    }
    invalidateEntityCache('Delivery');
    notifySyncStatus({ status: 'syncing', entity: 'Deliveries', progress: 55, count: deliveries.length });
    await new Promise(r => setTimeout(r, BATCH_COOLDOWN));

    // Step 3b: Future deliveries D+1..D+14 for the same city — ONE range query
    // (owner spec, Oct 13 2026; window widened to two weeks Nov 8 2026). Delta-filtered by the future stamp so steady
    // boots pull only the handful of rows that changed.
    // LIGHT PROFILE (owner spec Oct 14 2026): secondary owner instances (every
    // owner device except THE-DESKTOP(Editor)) pass skipFutureDates — they
    // converge future-dated rows via WebSockets and the shared snapshot instead.
    if (filters?.skipFutureDates) {
      console.log('⏭️ [PrioritySync] Future 7-day pass skipped — secondary owner instance (light profile)');
    } else try {
      const fStampKey = `Delivery:future:${cityId || 'all'}`;
      const fStamp = await readSyncStamp(fStampKey);
      const futureFilter = {
        delivery_date: { $gte: format(addDays(new Date(), 1), 'yyyy-MM-dd'), $lte: format(addDays(new Date(), 14), 'yyyy-MM-dd') }
      };
      if (cityStores.length > 0) futureFilter.store_id = { $in: cityStores };
      if (fStamp) futureFilter.updated_date = { $gte: overlapIso(fStamp) };
      const futureRows = await queueEntityRequest(() => Delivery.filter(futureFilter, 'delivery_date', 3000), 'Delivery.filter:future14');
      if (futureRows && futureRows.length > 0) {
        await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, futureRows);
      }
      await offlineDB.updateSyncStatus(fStampKey, { status: 'synced', recordCount: (futureRows || []).length });
      console.log(`🚀 [PrioritySync] Future 14-day delta: ${(futureRows || []).length} rows`);
    } catch (futureErr) {
      // Non-fatal — future dates are also covered by WebSockets + historical cycle
      console.warn('⚠️ [PrioritySync] Future 7-day pass failed:', futureErr?.message || futureErr);
    }
    
    // Step 3c (owner directive Oct 31 2026): keep EVERY store's patients
    // resident, not just the ones on today's route. Runs at most once per 12h
    // per device, additive only, fire-and-forget so boot is untouched.
    try {
      const { hydrateAllPatients } = await import('./fullPatientHydrate');
      hydrateAllPatients({ cityId }).then((r) => {
        if (!r?.skipped) console.log(`🩺 [PrioritySync] Patient mirror kept resident: ${r.saved} across ${r.stores || 0} stores`);
      }).catch((e) => console.warn('[PrioritySync] patient hydrate skipped:', e?.message || e));
    } catch (e) {
      console.warn('[PrioritySync] patient hydrate import failed:', e?.message || e);
    }

    // Step 4: Sync ONLY patients for these deliveries (priority light-weight sync)
    notifySyncStatus({ status: 'syncing', entity: 'Patients (priority)', progress: 60 });
    const patientIds = Array.from(new Set(
      (deliveries || [])
        .filter(d => d && d.patient_id)
        .map(d => d.patient_id)
    ));
    
    let syncedPatients = [];
    if (patientIds.length > 0) {
      const { freshPatients = [] } = await syncPatientsByIds(patientIds);
      const protectedPatients = await applyPendingEntityMutations({
        entityName: 'Patient',
        serverRows: freshPatients,
        storeName: offlineDB.STORES.PATIENTS,
      });
      if (protectedPatients.length > 0) {
        await offlineDB.bulkSave(offlineDB.STORES.PATIENTS, protectedPatients);
        syncedPatients = protectedPatients;
      }
    }
    // CRITICAL: tell the UI about the synced patients. The boot priority sync
    // previously ONLY wrote IndexedDB — the patients React state stayed frozen
    // at the boot IDB snapshot, so a patient missing from IDB at boot kept its
    // stop card showing "Unknown" for the WHOLE SESSION even though the record
    // was already saved offline.
    if (Array.isArray(syncedPatients) && syncedPatients.length > 0) {
      try { window.dispatchEvent(new CustomEvent('patientsSyncedFromServer', { detail: { patients: syncedPatients } })); } catch (_) {}
    }
    invalidateEntityCache('Patient');
    notifySyncStatus({ status: 'syncing', entity: 'Patients', progress: 85, count: patientIds.length });
    
    // Step 4b: Sync StatHolidays (tiny dataset — full replace, no date filter)
    try {
      const { StatHoliday } = await import('@/entities/StatHoliday');
      const statHolidays = await StatHoliday.list();
      if (statHolidays && statHolidays.length > 0) {
        await offlineDB.replaceAllRecords(offlineDB.STORES.STAT_HOLIDAYS, statHolidays);
      }
    } catch (_) {}

    // Step 5: Sync RxTempLogs — prune records deleted server-side
    // TEMP MONITORING KILL SWITCH (Oct 19 2026): skip all temp log reads/writes.
    if (!TEMP_MONITORING_DISABLED) try {
      const serverTempLogs = await RxTempLogs.filter({ delivery_date: selectedDateStr });
      const serverIds = new Set((serverTempLogs || []).map(l => l?.id).filter(Boolean));
      const localTempLogs = (await offlineDB.getAll(offlineDB.STORES.RX_TEMP_LOGS))
        .filter(l => l?.delivery_date === selectedDateStr);
      const toDeleteTemp = localTempLogs.filter(l => l?.id && !serverIds.has(l.id));
      if (toDeleteTemp.length > 0) {
        await Promise.all(toDeleteTemp.map(l =>
          offlineDB.deleteRecord(offlineDB.STORES.RX_TEMP_LOGS, l.id).catch(() => {})));
        console.log(`🧹 [TempLogSync] Pruned ${toDeleteTemp.length} stale offline temp log(s) for ${selectedDateStr}`);
      }
      if (serverTempLogs && serverTempLogs.length > 0) {
        await offlineDB.bulkSave(offlineDB.STORES.RX_TEMP_LOGS, serverTempLogs);
      }
    } catch (_) {}

    // Update sync status
    const now = new Date().toISOString();
    await Promise.all([
      offlineDB.updateSyncStatus('City', { recordCount: cities.length, status: 'synced', lastSync: now, lastFullSync: now }),
      offlineDB.updateSyncStatus('AppUser', { recordCount: appUsers.length, status: 'synced', lastSync: now, lastFullSync: now }),
      offlineDB.updateSyncStatus('Delivery', { recordCount: deliveries.length, status: 'synced', lastSync: now }),
      offlineDB.updateSyncStatus('Patient', { status: 'synced', lastSync: now })
    ]);
    
    markPrioritySyncComplete(selectedDateStr);
    notifySyncStatus({ status: 'complete', progress: 100 });
    return {
      success: true, cities, appUsers, deliveries, patients: syncedPatients,
      // Consumers with replace-semantics (appLoadDataSync) merge partial rows
      // into the offline snapshot; full pulls keep the old replace semantics.
      partial: { appUsers: appUsersPartial, deliveries: deliveriesPartial }
    };
  } catch (error) {
    notifySyncStatus({ status: 'error', error: error.message });
    return { error: error.message };
  } finally {
    releasePrioritySyncLock();
    setSyncInProgress(false);
  }
};

// ── Boot catch-up layer (owner spec, Oct 13 2026) ──────────────────────────────
// Root cause of the Oct 13 stale-dashboard incident: a device opened 12h after
// its last session booted into a 429 storm; the boot priority pass aborted on
// the first rate-limit error and NOTHING retried it — WebSockets cannot replay
// the backlog, the 60s smart refresh never fetches deliveries, so the UI sat
// on the stale IDB snapshot until a manual refresh.

/**
 * Retry wrapper around loadPriorityData. Retries ONLY rate-limit failures
 * (the pass aborts without writing stamps, so a retry re-pulls the same
 * delta — never a partial state). Freshness/paused skips are returned as-is.
 */
export const loadPriorityDataWithRetry = async (
  selectedDateStr, cityId = null, filters = {},
  { maxAttempts = 4, baseDelayMs = 45000 } = {}
) => {
  let last = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    last = await loadPriorityData(selectedDateStr, cityId, filters);
    if (!last) return null;
    if (!last.error && !last.skipped) return last;            // success
    if (last.skipped) return last;                             // paused / fresh — never retry
    const isRateLimited = last.error === 'rate_limited' || isRateLimitError(last.error);
    if (!isRateLimited) return last;                           // real failure — surface it
    if (attempt < maxAttempts) {
      const delay = baseDelayMs * attempt + Math.floor(Math.random() * 15000);
      console.warn(`⏳ [PrioritySync] Rate-limited (attempt ${attempt}/${maxAttempts}) — retrying boot sync in ${Math.round(delay / 1000)}s`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  return last;
};

/**
 * Push a successful priority-sync result to the React UI. loadPriorityData only
 * writes IndexedDB; without this the dashboard keeps rendering the boot IDB
 * snapshot until a manual pull-to-sync (the Oct 13 stale-UI bug). Reads the
 * merged IDB date slice (full, not delta) and dispatches the same event the
 * PullToSync priority path uses — every consumer already guards against empty
 * payloads and merges by date.
 * Returns true if the UI event was dispatched.
 */
export const applyPrioritySyncResultToUI = async (selectedDateStr, priorityResult, reason = 'bootPrioritySync') => {
  try {
    if (!priorityResult || priorityResult.success !== true) return false;
    const slice = await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, selectedDateStr);
    if (!Array.isArray(slice) || slice.length === 0) return false;
    window.dispatchEvent(new CustomEvent('pullToSyncDataReady', {
      detail: {
        deliveryDate: selectedDateStr,
        deliveries: slice,
        patients: [],   // patientsSyncedFromServer already dispatched inside loadPriorityData
        appUsers: [],
        cities: [],
        stores: [],
        triggeredBy: reason,
        batchedUiUpdate: true,
        preserveLocalState: false, // AppDataContext pulls skip (replace consumers take it)
      },
    }));
    console.log(`✅ [PrioritySync] UI catch-up applied for ${selectedDateStr} (${reason}) — ${slice.length} deliveries`);
    return true;
  } catch (e) {
    console.warn('⚠️ [PrioritySync] UI apply failed:', e?.message || e);
    return false;
  }
};

/**
 * Mark the boot priority data fresh WITHOUT running a pass. Used when real-time
 * WebSocket delivery events are flowing for today: the dashboard catch-up cycle
 * then knows the UI is live and skips redundant delta pulls (5-min freshness
 * guard). When WS goes quiet the stamp ages out and the next cycle pulls a
 * delta — self-healing any WS gap.
 */
export const markBootDataFresh = (selectedDateStr) => {
  markPrioritySyncComplete(selectedDateStr);
};

// ==================== BACKGROUND SYNC ====================

/**
 * Background sync with timestamp-based incremental strategy for deliveries
 * Syncs one delivery date at a time over past 90 days
 */
export { performBackgroundSync };

/**
 * Slow store-by-store patient sync for offline DB enrichment
 * Runs AFTER priority sync, with long delays between batches to respect rate limits
 * Does NOT clear existing patients — only merges new/updated ones
 */
export const performSlowStorePatientSync = async () => {
  if (getSyncPaused() || getSyncInProgress()) return { skipped: true };
  // CRITICAL: Never run while PullToSync or any other active sync is running
  if (window.__dashboardSyncing || window.__activePullToSyncRunId) return { skipped: true, reason: 'pull_to_sync_active' };
  
  setSyncInProgress(true);
  notifySyncStatus({ status: 'syncing', entity: 'Background patient sync...', progress: 5 });
  
  try {
    // Get all stores (already synced during priority load)
    const stores = await offlineDB.getAll(offlineDB.STORES.STORES) || [];
    if (stores.length === 0) {
      notifySyncStatus({ status: 'complete' });
      return { skipped: true };
    }
    
    console.log(`🐢 [SlowPatientSync] Starting store-by-store sync (${stores.length} stores)...`);
    
    let totalSyncedPatients = 0;
    const STORE_BATCH_COOLDOWN = 8000; // 8 sec between stores — conservative to avoid rate limits
    
    for (let i = 0; i < stores.length; i++) {
      const store = stores[i];
      if (!store || !store.id) continue;
      // Abort if PullToSync or another sync starts mid-run
      if (window.__dashboardSyncing || window.__activePullToSyncRunId || getSyncPaused()) break;
      
      try {
        // Fetch ALL patients for this store (active + inactive) in batches
        let slowOffset = 0;
        const SLOW_BATCH = 200;
        while (true) {
          const storePatients = await Patient.filter({ store_id: store.id }, '-updated_date', SLOW_BATCH, slowOffset);
          if (!storePatients || storePatients.length === 0) break;
          await offlineDB.bulkSave(offlineDB.STORES.PATIENTS, storePatients);
          totalSyncedPatients += storePatients.length;
          if (storePatients.length < SLOW_BATCH) break;
          slowOffset += SLOW_BATCH;
          await new Promise(r => setTimeout(r, 300));
        }
        
        const progress = 5 + Math.floor((i / stores.length) * 90);
        notifySyncStatus({ 
          status: 'syncing', 
          entity: `Patients (${store.name || 'Store'})`, 
          progress,
          count: totalSyncedPatients
        });
        
        // Wait before next store to avoid rate limits
        await new Promise(r => setTimeout(r, STORE_BATCH_COOLDOWN));
      } catch (storeError) {
        console.warn(`⚠️ [SlowPatientSync] Failed to sync store ${store.name}:`, storeError.message);
        // Continue to next store on error
      }
    }
    
    invalidateEntityCache('Patient');
    notifySyncStatus({ status: 'complete', progress: 100 });
    console.log(`✅ [SlowPatientSync] Complete — synced ${totalSyncedPatients} patients from all stores`);
    
    return { success: true, totalSyncedPatients };
  } catch (error) {
    console.error('❌ [SlowPatientSync] Error:', error.message);
    notifySyncStatus({ status: 'error', error: error.message });
    return { error: error.message };
  } finally {
    setSyncInProgress(false);
  }
};




// ==================== ON-DEMAND DATA LOADING ====================

/**
 * Load and cache deliveries for a specific date (when user navigates to historical date)
 * This adds to the offline DB for faster access later
 */
export const loadAndCacheDeliveriesForDate = async (dateStr) => {
  if (getSyncPaused()) return [];
  
  try {
    const deliveries = filterDeleted(await Delivery.filter({ delivery_date: dateStr }));
    // Upsert fresh records, then prune any offline records that no longer exist on the server
    // (filterDeleted first: an in-flight fetch captured BEFORE a delete's backend commit
    // can still return the deleted row — never bulkSave it back into IDB).
    const incomingIds = new Set((deliveries || []).map(d => d?.id).filter(Boolean));
    const existingForDate = await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, dateStr);
    const toDelete = existingForDate.filter(d => d?.id && !d.id.startsWith('temp_') && !incomingIds.has(d.id));
    if (getSyncPaused()) {
      console.log('⏸️ [LoadAndCacheDeliveries] Skipping bulkSave — paused during action');
      return [];
    }
    if (deliveries && deliveries.length > 0) {
      await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, deliveries);
    }
    if (toDelete.length > 0) {
      await Promise.all(toDelete.map(d => offlineDB.deleteRecord(offlineDB.STORES.DELIVERIES, d.id).catch(() => {})));
    }
    invalidateEntityCache('Delivery');
    return deliveries || [];
  } catch (error) {
    // On error (e.g. rate limit), return whatever is in the offline DB for this date
    const cached = await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, dateStr);
    return cached;
  }
};

// ==================== QUICK RECONCILIATION ====================

/**
 * Quick check: compares server vs offline DB by timestamp for Deliveries (selected date) and AppUsers.
 * If server has newer data, syncs offline DB and fires UI update events.
 * Lightweight - only 1 API call per entity to check the latest updated_date.
 *
 * @param {string} selectedDateStr - Active date (YYYY-MM-DD)
 * @returns {Promise<{deliveriesUpdated, freshDeliveries, appUsersUpdated, freshAppUsers}>}
 */
export { quickReconcile };

// ==================== INITIAL SYNC (ENTRY POINT) ====================

/**
 * Main entry point for initial sync
 * CRITICAL: For new users, always sync ALL patients to populate offline DB
 */
export const performInitialSync = async (selectedDate = null, cityId = null) => {
  if (getSyncInProgress() || getSyncPaused()) {
    return { skipped: true };
  }
  
  const selectedDateStr = selectedDate 
    ? format(selectedDate, 'yyyy-MM-dd') 
    : format(new Date(), 'yyyy-MM-dd');
  
  const priorityResult = await loadPriorityData(selectedDateStr, { city_id: cityId, status: { $in: ['pending', 'in_transit', 'en_route', 'completed', 'failed', 'cancelled'] } });
  
  if (priorityResult.error) {
    return priorityResult;
  }
  
  setTimeout(() => {
    performBackgroundSync(selectedDateStr).catch(() => {});
  }, 10000);
  
  return priorityResult;
};

// ==================== LEGACY EXPORTS (COMPATIBILITY) ====================

export const processPendingMutations = async () => processPendingMutationsInternal();

export const forceSyncAll = async () => {
  if (getSyncPaused()) return { skipped: true };
  
  setSyncInProgress(true);
  notifySyncStatus({ status: 'force_syncing', entity: 'Starting...', progress: 0 });
  
  try {
    const selectedDateStr = getLocalDateString();

    notifySyncStatus({ status: 'syncing', entity: 'AppUsers', progress: 5 });
    const appUsersRaw = await fetchAppUsersDedup();
    const appUsersByUserId = new Map();
    appUsersRaw.forEach(au => {
      if (!au || !au.user_id) return;
      const existing = appUsersByUserId.get(au.user_id);

      if (!existing) {
        appUsersByUserId.set(au.user_id, au);
      } else {
        const newLocationTime = au.location_updated_at ? new Date(au.location_updated_at).getTime() : 0;
        const existingLocationTime = existing.location_updated_at ? new Date(existing.location_updated_at).getTime() : 0;
        const newUpdatedTime = au.updated_date ? new Date(au.updated_date).getTime() : 0;
        const existingUpdatedTime = existing.updated_date ? new Date(existing.updated_date).getTime() : 0;

        if (newLocationTime > existingLocationTime) {
          appUsersByUserId.set(au.user_id, au);
        } else if (newLocationTime === existingLocationTime && newUpdatedTime > existingUpdatedTime) {
          appUsersByUserId.set(au.user_id, au);
        }
      }
    });
    const appUsers = Array.from(appUsersByUserId.values());
    // replaceAllRecords already handles orphan pruning for AppUsers (full replace)
    await offlineDB.replaceAllRecords(offlineDB.STORES.APP_USERS, appUsers);
    invalidateEntityCache('AppUser');
    notifySyncStatus({ status: 'syncing', entity: 'AppUsers', progress: 10, count: appUsers.length });
    await new Promise(r => setTimeout(r, BATCH_COOLDOWN));
    
    notifySyncStatus({ status: 'syncing', entity: 'Cities', progress: 15 });
    const cities = await City.list();
    await offlineDB.replaceAllRecords(offlineDB.STORES.CITIES, cities);
    invalidateEntityCache('City');
    notifySyncStatus({ status: 'syncing', entity: 'Cities', progress: 20, count: cities.length });
    await new Promise(r => setTimeout(r, BATCH_COOLDOWN));

    notifySyncStatus({ status: 'syncing', entity: 'Stores', progress: 22 });
    const stores = await Store.list();
    await offlineDB.replaceAllRecords(offlineDB.STORES.STORES, stores);
    invalidateEntityCache('Store');
    notifySyncStatus({ status: 'syncing', entity: 'Stores', progress: 24, count: stores.length });
    await new Promise(r => setTimeout(r, BATCH_COOLDOWN));

    notifySyncStatus({ status: 'syncing', entity: 'Companies', progress: 25 });
    const companies = await Company.list();
    await offlineDB.replaceAllRecords(offlineDB.STORES.COMPANIES, companies);
    invalidateEntityCache('Company');
    notifySyncStatus({ status: 'syncing', entity: 'Companies', progress: 27, count: companies.length });
    await new Promise(r => setTimeout(r, BATCH_COOLDOWN));

    notifySyncStatus({ status: 'syncing', entity: 'InterStore Locations', progress: 29 });
    const interStoreLocsFull = await InterStoreLocation.list();
    if (interStoreLocsFull && interStoreLocsFull.length > 0) {
      await offlineDB.replaceAllRecords(offlineDB.STORES.INTER_STORE_LOCATIONS, interStoreLocsFull);
    }
    await new Promise(r => setTimeout(r, BATCH_COOLDOWN));

    // Sync ALL patients store-by-store (both active AND inactive) for a complete offline DB
    notifySyncStatus({ status: 'syncing', entity: 'Patients', progress: 25 });
    console.log('🔄 [ForceSyncAll] Syncing ALL patients from all stores (active + inactive)...');

    const allStores = await Store.list();
    const STORE_COOLDOWN = 1500; // 1.5s between stores
    const PATIENT_BATCH_SIZE_FORCE = 200;
    let allOnlinePatientIds = new Set(); // track all IDs for orphan pruning
    let totalSyncedPatients = 0;
    // SAFETY: only prune orphaned patients if EVERY store's fetch completed
    // successfully. If any store errors out or we hit a rate limit and break
    // early, allOnlinePatientIds is INCOMPLETE — pruning against an incomplete
    // set would delete valid patients that simply weren't fetched this pass,
    // instantly blanking any delivery card that joins on that patient (while
    // cycling markers, which don't join patients, stay visible). This exact
    // failure mode was reported live: deliveries vanishing from the dashboard
    // the moment the Patients phase of a force sync ran.
    let patientSyncFullyCompleted = true;

    for (let i = 0; i < allStores.length; i++) {
      const store = allStores[i];
      if (!store?.id) continue;
      try {
        // Fetch ALL patients for this store (no status filter) in batches
        let offset = 0;
        while (true) {
          const storePatients = await Patient.filter({ store_id: store.id }, '-updated_date', PATIENT_BATCH_SIZE_FORCE, offset);
          if (!storePatients || storePatients.length === 0) break;
          await offlineDB.bulkSave(offlineDB.STORES.PATIENTS, storePatients);
          storePatients.forEach(p => { if (p?.id) allOnlinePatientIds.add(p.id); });
          totalSyncedPatients += storePatients.length;
          if (storePatients.length < PATIENT_BATCH_SIZE_FORCE) break;
          offset += PATIENT_BATCH_SIZE_FORCE;
          await new Promise(r => setTimeout(r, 300));
        }
        const progress = 25 + Math.floor((i / allStores.length) * 20);
        notifySyncStatus({ status: 'syncing', entity: `Patients (${store.name || 'Store'} ${i+1}/${allStores.length})`, progress, count: totalSyncedPatients });
        await new Promise(r => setTimeout(r, STORE_COOLDOWN));
      } catch (storeError) {
        patientSyncFullyCompleted = false;
        if (storeError?.response?.status === 429 || storeError?.message?.includes('429')) {
          console.warn('⏰ [ForceSyncAll] Rate limited during patient sync, stopping — skipping orphan prune this pass');
          break;
        }
        console.warn(`⚠️ [ForceSyncAll] Failed to sync patients for store ${store.name}:`, storeError.message);
      }
    }

    // Prune patients that exist offline but no longer exist online — ONLY when
    // we're confident allOnlinePatientIds reflects every store (see safety note above).
    if (patientSyncFullyCompleted && allOnlinePatientIds.size > 0) {
      const allOfflinePatients = await offlineDB.getAll(offlineDB.STORES.PATIENTS);
      const orphanPatients = (allOfflinePatients || []).filter(p => p?.id && !p.id.startsWith('temp_') && !allOnlinePatientIds.has(p.id));
      if (orphanPatients.length > 0) {
        await Promise.all(orphanPatients.map(p => offlineDB.deleteRecord(offlineDB.STORES.PATIENTS, p.id).catch(() => {})));
        console.log(`🗑️ [ForceSyncAll] Pruned ${orphanPatients.length} deleted patients from offline DB`);
      }
    } else if (!patientSyncFullyCompleted) {
      console.warn('⏭️ [ForceSyncAll] Skipping patient orphan prune — sync was interrupted for one or more stores');
    }
    invalidateEntityCache('Patient');

    const cleanPatients = { length: await offlineDB.countStore(offlineDB.STORES.PATIENTS) }; // IDB-FIRST: count only
    console.log(`✅ [ForceSyncAll] Synced ${totalSyncedPatients} patients; offline DB now has ${cleanPatients.length} total`);
    
    notifySyncStatus({ status: 'syncing', entity: 'Patients', progress: 45, count: cleanPatients.length });
    await new Promise(r => setTimeout(r, BATCH_COOLDOWN));

    notifySyncStatus({ status: 'syncing', entity: 'Deliveries', progress: 40 });
    const deliveries = filterDeleted(await Delivery.filter({ delivery_date: selectedDateStr }));
    // Upsert + prune deleted — never clear the date's data before writing
    // (filterDeleted: drop rows deleted on this device that arrived via stale in-flight fetches).
    {
      const fsIncomingIds = new Set((deliveries || []).map(d => d?.id).filter(Boolean));
      const fsExisting = await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, selectedDateStr);
      const fsToDelete = fsExisting.filter(d => d?.id && !d.id.startsWith('temp_') && !fsIncomingIds.has(d.id));
      if (getSyncPaused()) {
        console.log('⏸️ [ForceSyncAll] Skipping deliveries bulkSave — paused during action');
        return { skipped: true, reason: 'paused_during_action' };
      }
      if (deliveries && deliveries.length > 0) await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, deliveries);
      if (fsToDelete.length > 0) await Promise.all(fsToDelete.map(d => offlineDB.deleteRecord(offlineDB.STORES.DELIVERIES, d.id).catch(() => {})));
    }
    invalidateEntityCache('Delivery');
    notifySyncStatus({ status: 'syncing', entity: 'Deliveries', progress: 50, count: deliveries.length });
    await new Promise(r => setTimeout(r, BATCH_COOLDOWN));

    await Promise.all([
      offlineDB.updateSyncStatus('City', { recordCount: cities.length, status: 'synced', lastSync: new Date().toISOString(), lastFullSync: new Date().toISOString() }),
      offlineDB.updateSyncStatus('Store', { recordCount: stores.length, status: 'synced', lastSync: new Date().toISOString(), lastFullSync: new Date().toISOString() }),
      offlineDB.updateSyncStatus('Company', { recordCount: companies.length, status: 'synced', lastSync: new Date().toISOString(), lastFullSync: new Date().toISOString() }),
      offlineDB.updateSyncStatus('AppUser', { recordCount: appUsers.length, status: 'synced', lastSync: new Date().toISOString(), lastFullSync: new Date().toISOString() }),
      offlineDB.updateSyncStatus('Delivery', { recordCount: deliveries.length, status: 'synced', lastSync: new Date().toISOString(), lastFullSync: new Date().toISOString() }),
      offlineDB.updateSyncStatus('Patient', { recordCount: cleanPatients.length, status: 'synced', lastSync: new Date().toISOString(), lastFullSync: new Date().toISOString() })
    ]);

    notifySyncStatus({ status: 'syncing', entity: 'Finalizing', progress: 90 });
    // Background sync will handle remaining patients incrementally
    await performBackgroundSync(selectedDateStr);
    notifySyncStatus({ status: 'complete', progress: 100 });
    return { success: true };
  } catch (error) {
    notifySyncStatus({ status: 'error', error: error.message });
    return { error: error.message };
  } finally {
    setSyncInProgress(false);
  }
};

export const manualSyncSelected = async (selectedDateStr, selectedCityId = null, priorityOnly = false) => {
  if (getSyncInProgress() || getSyncPaused()) return { skipped: true };
  setSyncInProgress(true);
  notifySyncStatus({ status: priorityOnly ? 'syncing' : 'force_syncing', entity: 'Starting...', progress: 0 });

  // We need stores to filter deliveries by city — fetch stores first (lightweight)
  let stores = [], cities = [], appUsers = [], companies = [];

  try {
    // ── PHASE 1 (PRIORITY): Deliveries + Patients for selected date/city ─────
    // Fetch stores quickly so we can filter deliveries by city
    notifySyncStatus({ status: 'syncing', entity: 'Stores', progress: 5 });
    stores = await Store.list();
    await offlineDB.replaceAllRecords(offlineDB.STORES.STORES, stores);
    invalidateEntityCache('Store');

    const cityStoreIds = (stores || []).filter((store) => !selectedCityId || store?.city_id === selectedCityId).map((store) => store.id);

    // Fetch deliveries for selected date + city
    notifySyncStatus({ status: 'syncing', entity: 'Deliveries', progress: 15 });
    const deliveryFilter = { delivery_date: selectedDateStr };
    if (cityStoreIds.length > 0) {
      deliveryFilter.store_id = { $in: cityStoreIds };
    }
    const deliveries = filterDeleted(await Delivery.filter(deliveryFilter, '-updated_date', 5000));

    // CRITICAL: Merge deliveries, never delete — user edits must be preserved
    // (filterDeleted: drop rows deleted on this device that arrived via stale in-flight fetches).
    if (getSyncPaused()) {
      console.log('⏸️ [ManualSyncSelected] Skipping deliveries bulkSave — paused during action');
      return { skipped: true, reason: 'paused_during_action' };
    }
    if (deliveries && deliveries.length > 0) {
      await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, deliveries);
    }
    invalidateEntityCache('Delivery');
    notifySyncStatus({ status: 'syncing', entity: 'Deliveries', progress: 35, count: deliveries.length });

    // Sync patients for these deliveries immediately
    notifySyncStatus({ status: 'syncing', entity: 'Patients', progress: 40 });
    const patientIds = Array.from(new Set((deliveries || []).filter(d => d && d.patient_id).map(d => d.patient_id)));
    const { totalPatients, freshPatients = [] } = await syncPatientsByIds(patientIds);
    if (freshPatients.length > 0) {
      await offlineDB.bulkSave(offlineDB.STORES.PATIENTS, freshPatients);
    }
    invalidateEntityCache('Patient');
    notifySyncStatus({ status: 'syncing', entity: 'Patients', progress: 60, count: freshPatients.length });

    // ── PRIORITY UI UPDATE: Push deliveries + patients to UI immediately ─────
    // This is the key change — callers get fresh data right away before secondary sync
    const priorityResult = {
      success: true,
      priority: true,
      deliveries,
      patients: freshPatients,
      appUsers: [],
      cities: [],
      stores,
      companies: [],
    };
    window.dispatchEvent(new CustomEvent('manualSyncPriorityDataReady', { detail: priorityResult }));

    // ── PRIORITY-ONLY EARLY RETURN ───────────────────────────────────────────
    // Manual refresh via the spinner only needs Phase 1 (deliveries + patients
    // for all drivers on the selected date+city). Skip the secondary AppUser /
    // Cities / Companies sync so the manual refresh stays fast and scoped.
    if (priorityOnly) {
      const syncTime = new Date().toISOString();
      // Use in-memory counts — avoids two getAll calls that queue behind the
      // bulkSaves this function just issued (the root cause of IDB read timeouts).
      await Promise.all([
        offlineDB.updateSyncStatus('Store', { recordCount: stores.length, status: 'synced', lastSync: syncTime, lastFullSync: syncTime }),
        offlineDB.updateSyncStatus('Delivery', { recordCount: deliveries.length, status: 'synced', lastSync: syncTime }),
        offlineDB.updateSyncStatus('Patient', { recordCount: freshPatients.length, status: 'synced', lastSync: syncTime })
      ]);
      markPrioritySyncComplete(selectedDateStr);
      notifySyncStatus({ status: 'complete', progress: 100 });
      return {
        success: true,
        priority: true,
        deliveries,
        patients: freshPatients,
        appUsers: [],
        cities: [],
        stores,
        companies: [],
        counts: {
          deliveries: deliveries.length,
          patients: totalPatients,
          appUsers: 0,
          cities: 0,
          stores: stores.length,
          companies: 0
        }
      };
    }

    // ── PHASE 2 (SECONDARY): AppUsers, Cities, Companies in background ───────
    await new Promise(r => setTimeout(r, BATCH_COOLDOWN));
    notifySyncStatus({ status: 'syncing', entity: 'AppUsers & Cities', progress: 65 });

    const [citiesResult, appUsersRaw] = await Promise.all([
      City.list(),
      fetchAppUsersDedup()
    ]);
    cities = citiesResult;
    await offlineDB.replaceAllRecords(offlineDB.STORES.CITIES, cities);
    invalidateEntityCache('City');

    const appUsersByUserId = new Map();
    appUsersRaw.forEach(au => {
      if (!au || !au.user_id) return;
      const existing = appUsersByUserId.get(au.user_id);
      if (!existing) {
        appUsersByUserId.set(au.user_id, au);
      } else {
        const newLoc = au.location_updated_at ? new Date(au.location_updated_at).getTime() : 0;
        const exLoc = existing.location_updated_at ? new Date(existing.location_updated_at).getTime() : 0;
        const newUpd = au.updated_date ? new Date(au.updated_date).getTime() : 0;
        const exUpd = existing.updated_date ? new Date(existing.updated_date).getTime() : 0;
        if (newLoc > exLoc || (newLoc === exLoc && newUpd > exUpd)) {
          appUsersByUserId.set(au.user_id, au);
        }
      }
    });
    appUsers = Array.from(appUsersByUserId.values());
    await offlineDB.replaceAllRecords(offlineDB.STORES.APP_USERS, appUsers);
    invalidateEntityCache('AppUser');
    notifySyncStatus({ status: 'syncing', entity: 'AppUsers & Cities', progress: 82, count: appUsers.length });

    await new Promise(r => setTimeout(r, BATCH_COOLDOWN));
    notifySyncStatus({ status: 'syncing', entity: 'Companies', progress: 87 });
    companies = await Company.list();
    await offlineDB.replaceAllRecords(offlineDB.STORES.COMPANIES, companies);
    invalidateEntityCache('Company');

    await new Promise(r => setTimeout(r, BATCH_COOLDOWN));
    notifySyncStatus({ status: 'syncing', entity: 'InterStore Locations', progress: 93 });
    const interStoreLocations = await InterStoreLocation.list();
    if (interStoreLocations && interStoreLocations.length > 0) {
      await offlineDB.replaceAllRecords(offlineDB.STORES.INTER_STORE_LOCATIONS, interStoreLocations);
    }

    // Update sync status records — use in-memory counts (no IDB re-read that
    // would queue behind the bulkSaves just issued, causing read timeouts).
    const syncTime = new Date().toISOString();
    await Promise.all([
      offlineDB.updateSyncStatus('Store', { recordCount: stores.length, status: 'synced', lastSync: syncTime, lastFullSync: syncTime }),
      offlineDB.updateSyncStatus('Delivery', { recordCount: deliveries.length, status: 'synced', lastSync: syncTime }),
      offlineDB.updateSyncStatus('Patient', { recordCount: freshPatients.length, status: 'synced', lastSync: syncTime }),
      offlineDB.updateSyncStatus('AppUser', { recordCount: appUsers.length, status: 'synced', lastSync: syncTime, lastFullSync: syncTime }),
      offlineDB.updateSyncStatus('City', { recordCount: cities.length, status: 'synced', lastSync: syncTime, lastFullSync: syncTime }),
      offlineDB.updateSyncStatus('Company', { recordCount: companies.length, status: 'synced', lastSync: syncTime, lastFullSync: syncTime })
    ]);

    notifySyncStatus({ status: 'complete', progress: 100 });
    return {
      success: true,
      deliveries,
      patients: freshPatients,
      appUsers,
      cities,
      stores,
      companies,
      counts: {
        deliveries: deliveries.length,
        patients: totalPatients,
        appUsers: appUsers.length,
        cities: cities.length,
        stores: stores.length,
        companies: companies.length
      }
    };
  } catch (error) {
    notifySyncStatus({ status: 'error', error: error.message });
    return { error: error.message };
  } finally {
    setSyncInProgress(false);
  }
};

export const performBidirectionalSync = forceSyncAll;

export const handleDeleteBroadcast = async (entityName, recordId) => {
  if (!entityName || !recordId) return;
  
  try {
    const storeName = getOfflineStoreName(offlineDB, entityName) || (entityName === 'SquareTransaction' ? offlineDB.STORES.SQUARE_TRANSACTIONS : null);
    if (!storeName) return false;
    await offlineDB.deleteRecord(storeName, recordId);
    return true;
  } catch (error) {
    return false;
  }
};

/**
 * Restart sync cycle for deliveries and patients only
 * Deliveries: Restart from today, go back 90 days
 * Patients: Only sync patients from last week's deliveries (deduplicated)
 * Other entities: Complete full sync
 * Background sync handles remaining patients incrementally
 */
export const restartDeliveryPatientSync = async () => {
  if (getSyncInProgress()) return { skipped: true };
  
  setSyncInProgress(true);
  notifySyncStatus({ status: 'restart_syncing' });
  
  try {
    const selectedDateStr = getLocalDateString();
    
    // CRITICAL: Reset delivery sync cycle to restart from today
    console.log('🔄 [OfflineSync] Restarting delivery sync cycle from today...');
    await offlineDB.updateSyncMetadata('Delivery_DateCycle', null, new Date().toISOString(), { cycleIndex: 0, lastCycleDate: new Date().toISOString() });
    
    // Clear delivery sync metadata to restart fresh
    const db = await offlineDB.openDatabase();
    const transaction = db.transaction([offlineDB.STORES.SYNC_METADATA], 'readwrite');
    const store = transaction.objectStore(offlineDB.STORES.SYNC_METADATA);
    
    // Reset delivery timestamp to force refetch
    const deliveryMetadata = await new Promise((resolve) => {
      const request = store.get('Delivery');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    });
    
    if (deliveryMetadata) {
      deliveryMetadata.last_synced_timestamp = null;
      await new Promise((resolve) => {
        const putRequest = store.put(deliveryMetadata);
        putRequest.onsuccess = () => resolve();
        putRequest.onerror = () => resolve();
      });
    }
    
    notifySyncStatus({ status: 'syncing', entity: 'Deliveries (restarting)', progress: 10 });
    
    // Sync deliveries from today back 90 days
    for (let i = 0; i < DELIVERY_DATE_RANGE_DAYS; i++) {
      const dateToSync = format(subDays(new Date(), i), 'yyyy-MM-dd');
      const deliveryFilter = { delivery_date: dateToSync };
      
      await syncEntityWithTimestampCheck('Delivery', Delivery, deliveryFilter, deliveryFilter);
      
      const deliveryMetadataUpdate = {
        entity_name: 'Delivery_DateCycle',
        cycleIndex: (i + 1) % DELIVERY_DATE_RANGE_DAYS,
        lastCycleDate: new Date().toISOString()
      };
      await offlineDB.updateSyncMetadata('Delivery_DateCycle', null, new Date().toISOString(), deliveryMetadataUpdate);
      
      // Update progress
      const progress = Math.floor((i / DELIVERY_DATE_RANGE_DAYS) * 40) + 10;
      notifySyncStatus({ status: 'syncing', entity: 'Deliveries', progress, date: dateToSync });
      
      await new Promise(r => setTimeout(r, 500));
    }
    
    // Step 1: Get deliveries from last 7 days and extract unique patient IDs
    notifySyncStatus({ status: 'syncing', entity: 'Patients (gathering IDs)', progress: 50 });
    console.log('🔄 [OfflineSync] Step 1: Gathering unique patient IDs from last 7 days...');
    
    const weekAgoDateStr = format(subDays(new Date(), 7), 'yyyy-MM-dd');
    
    // Fetch deliveries in batches to avoid timeout
    let allDeliveriesLastWeek = [];
    let deliveryOffset = 0;
    const DELIVERY_BATCH_SIZE = 500;
    
    try {
      while (true) {
        const batchDeliveries = await Delivery.filter({ 
          delivery_date: { $gte: weekAgoDateStr } 
        }, '-delivery_date', DELIVERY_BATCH_SIZE, deliveryOffset);
        
        if (!batchDeliveries || batchDeliveries.length === 0) break;
        
        allDeliveriesLastWeek = allDeliveriesLastWeek.concat(batchDeliveries);
        deliveryOffset += DELIVERY_BATCH_SIZE;
        
        console.log(`   Fetched ${batchDeliveries.length} deliveries (total: ${allDeliveriesLastWeek.length})`);
        
        // Stop if we got fewer records than batch size
        if (batchDeliveries.length < DELIVERY_BATCH_SIZE) break;
        
        await new Promise(r => setTimeout(r, 300));
      }
    } catch (deliveryError) {
      console.warn('⚠️ [OfflineSync] Error fetching last week deliveries:', deliveryError.message);
    }
    
    // Extract ONLY unique patient IDs from last 7 days
    const uniquePatientIdsFromLastWeek = new Set(
      allDeliveriesLastWeek
        .filter(d => d && d.patient_id)
        .map(d => d.patient_id)
    );

    const uniquePatientIdsList = Array.from(uniquePatientIdsFromLastWeek);
    console.log(`📍 [OfflineSync] Found ${uniquePatientIdsList.length} unique patients in ${allDeliveriesLastWeek.length} deliveries from last 7 days`);

    // Step 2: Sync ALL patients store-by-store (active + inactive, batched)
    notifySyncStatus({ status: 'syncing', entity: 'Patients (all stores)', progress: 55 });
    console.log('🔄 [OfflineSync] Step 2: Syncing ALL patients store-by-store (active + inactive)...');

    const allStoresForPatients = await Store.list();
    let totalRestartPatients = 0;
    const allRestartOnlinePatientIds = new Set();
    const RESTART_STORE_COOLDOWN = 1500;
    const RESTART_PATIENT_BATCH = 200;
    // SAFETY: only prune orphaned patients if EVERY store's fetch completed
    // successfully — see matching note in forceSyncAll(). An incomplete fetch
    // (per-store error or rate-limit break) must never trigger a delete pass,
    // or valid patients simply missed this round get wiped, instantly
    // blanking any delivery card that joins on them.
    let restartPatientSyncFullyCompleted = true;

    for (let si = 0; si < allStoresForPatients.length; si++) {
      const store = allStoresForPatients[si];
      if (!store?.id) continue;
      try {
        let offset = 0;
        while (true) {
          const storePatients = await Patient.filter({ store_id: store.id }, '-updated_date', RESTART_PATIENT_BATCH, offset);
          if (!storePatients || storePatients.length === 0) break;
          await offlineDB.bulkSave(offlineDB.STORES.PATIENTS, storePatients);
          storePatients.forEach(p => { if (p?.id) allRestartOnlinePatientIds.add(p.id); });
          totalRestartPatients += storePatients.length;
          if (storePatients.length < RESTART_PATIENT_BATCH) break;
          offset += RESTART_PATIENT_BATCH;
          await new Promise(r => setTimeout(r, 300));
        }
        const batchProgress = 55 + Math.floor((si / allStoresForPatients.length) * 20);
        notifySyncStatus({ status: 'syncing', entity: `Patients (${store.name || 'Store'} ${si+1}/${allStoresForPatients.length})`, progress: batchProgress, count: totalRestartPatients });
        await new Promise(r => setTimeout(r, RESTART_STORE_COOLDOWN));
      } catch (err) {
        restartPatientSyncFullyCompleted = false;
        if (err?.response?.status === 429 || err?.message?.includes('429')) {
          console.warn('⏰ [OfflineSync] Rate limited during patient sync, stopping — skipping orphan prune this pass');
          break;
        }
        console.warn(`⚠️ [OfflineSync] Failed store ${store.name}:`, err.message);
      }
    }

    // Prune patients no longer in the online DB — ONLY when confident the
    // fetch above covered every store (see safety note above).
    if (restartPatientSyncFullyCompleted && allRestartOnlinePatientIds.size > 0) {
      const allOfflineForRestart = await offlineDB.getAll(offlineDB.STORES.PATIENTS);
      const orphans = (allOfflineForRestart || []).filter(p => p?.id && !p.id.startsWith('temp_') && !allRestartOnlinePatientIds.has(p.id));
      if (orphans.length > 0) {
        await Promise.all(orphans.map(p => offlineDB.deleteRecord(offlineDB.STORES.PATIENTS, p.id).catch(() => {})));
        console.log(`🗑️ [RestartSync] Pruned ${orphans.length} deleted patients`);
      }
    } else if (!restartPatientSyncFullyCompleted) {
      console.warn('⏭️ [RestartSync] Skipping patient orphan prune — sync was interrupted for one or more stores');
    }
    invalidateEntityCache('Patient');

    const cleanPatients = { length: await offlineDB.countStore(offlineDB.STORES.PATIENTS) }; // IDB-FIRST: count only
    console.log(`✅ [OfflineSync] Synced ${totalRestartPatients} patients; offline DB has ${cleanPatients.length} total`);
    
    notifySyncStatus({ status: 'syncing', entity: `Patients (total: ${cleanPatients.length})`, progress: 75 });
    await new Promise(r => setTimeout(r, 1000));
    
    // Full sync for OTHER entities (Cities, Stores, AppUsers)
    notifySyncStatus({ status: 'syncing', entity: 'Cities', progress: 80 });
    const cities = await City.list();
    await offlineDB.replaceAllRecords(offlineDB.STORES.CITIES, cities);
    await new Promise(r => setTimeout(r, BATCH_COOLDOWN));
    
    notifySyncStatus({ status: 'syncing', entity: 'Stores', progress: 85 });
    const stores = await Store.list();
    await offlineDB.replaceAllRecords(offlineDB.STORES.STORES, stores);
    await new Promise(r => setTimeout(r, BATCH_COOLDOWN));
    
    notifySyncStatus({ status: 'syncing', entity: 'AppUsers', progress: 90 });
    console.log('👤 [ForceSyncAll] Fetching AppUsers...');
    const appUsersRaw2 = await fetchAppUsersDedup();
    const appUsersByUserId2 = new Map();
    appUsersRaw2.forEach(au => {
      if (!au || !au.user_id) return;
      const existing = appUsersByUserId2.get(au.user_id);

      if (!existing) {
        appUsersByUserId2.set(au.user_id, au);
      } else {
        const newLocationTime = au.location_updated_at ? new Date(au.location_updated_at).getTime() : 0;
        const existingLocationTime = existing.location_updated_at ? new Date(existing.location_updated_at).getTime() : 0;
        const newUpdatedTime = au.updated_date ? new Date(au.updated_date).getTime() : 0;
        const existingUpdatedTime = existing.updated_date ? new Date(existing.updated_date).getTime() : 0;

        if (newLocationTime > existingLocationTime) {
          appUsersByUserId2.set(au.user_id, au);
        } else if (newLocationTime === existingLocationTime && newUpdatedTime > existingUpdatedTime) {
          appUsersByUserId2.set(au.user_id, au);
        }
      }
    });
    const appUsers = Array.from(appUsersByUserId2.values());
    console.log(`👤 [ForceSyncAll] Fetched ${appUsers?.length || 0} AppUsers, saving to offline DB...`);
    const appUserSaveResult = await offlineDB.bulkSave(offlineDB.STORES.APP_USERS, appUsers);
    invalidateEntityCache('AppUser');
    console.log(`✅ [ForceSyncAll] AppUsers save result:`, appUserSaveResult);

    // Verify the save
    const verifyAppUsers = await offlineDB.getAll(offlineDB.STORES.APP_USERS);
    console.log(`✅ [ForceSyncAll] Verified offline DB now has ${verifyAppUsers?.length || 0} AppUsers`);
    
    // Update sync status for all entities
    const deliveries = await offlineDB.getAll(offlineDB.STORES.DELIVERIES);
    
    // CRITICAL: Get actual offline DB counts (merged data, not just synced)
    // IDB-FIRST (Oct 22 2026): metadata-only counts — no full-store decrypt.
    const [offlinePatientsForStatus, offlineDeliveriesForStatus] = await Promise.all([
      offlineDB.countStore(offlineDB.STORES.PATIENTS),
      offlineDB.countStore(offlineDB.STORES.DELIVERIES),
    ]);
    
    await Promise.all([
      offlineDB.updateSyncStatus('City', { recordCount: cities.length, status: 'synced', lastSync: new Date().toISOString(), lastFullSync: new Date().toISOString() }),
      offlineDB.updateSyncStatus('Store', { recordCount: stores.length, status: 'synced', lastSync: new Date().toISOString(), lastFullSync: new Date().toISOString() }),
      offlineDB.updateSyncStatus('AppUser', { recordCount: appUsers.length, status: 'synced', lastSync: new Date().toISOString(), lastFullSync: new Date().toISOString() }),
      offlineDB.updateSyncStatus('Delivery', { recordCount: offlineDeliveriesForStatus.length, status: 'synced', lastSync: new Date().toISOString(), lastFullSync: new Date().toISOString() }),
      offlineDB.updateSyncStatus('Patient', { recordCount: offlinePatientsForStatus.length, status: 'synced', lastSync: new Date().toISOString() })
    ]);
    
    notifySyncStatus({ status: 'complete', progress: 100 });
    window.dispatchEvent(new CustomEvent('offlineSyncComplete'));
    
    console.log('✅ [OfflineSync] Restart sync complete');
    return { success: true, deliveries: deliveries.length, patients: cleanPatients.length };
  } catch (error) {
    console.error('❌ [OfflineSync] Restart sync error:', error);
    notifySyncStatus({ status: 'error', error: error.message });
    return { error: error.message };
  } finally {
    setSyncInProgress(false);
  }
};

/**
 * Initialize offline DB with fresh data before Dashboard renders
 * Call this in Dashboard useEffect BEFORE any render of map/markers
 * @param {object} smartRefreshMgr - SmartRefreshManager instance for rate limiting
 * @param {object} currentUser - Current authenticated user (for location upload)
 */
export const initializeOfflineDBBeforeRender = async (smartRefreshMgr = null, currentUser = null) => {
  try {
    // Pre-render sync: force fresh AppUsers and Cities
    const preRenderResult = await getPriorityHelpers().preRenderFreshSync(smartRefreshMgr, currentUser);
    
    if (!preRenderResult.success) {
      console.warn('⚠️ [InitOfflineDB] Pre-render sync had issues, continuing...');
    }
    
    // Return fresh data for initial render
    return preRenderResult;
  } catch (error) {
    console.error('❌ [InitOfflineDB] Error:', error);
    return { success: false, appUsers: [], cities: [], error: error.message };
  }
};

if (typeof window !== 'undefined' && !window.__rxdeliverReconnectSyncRegistered) {
  window.__rxdeliverReconnectSyncRegistered = true;

  const triggerOfflineBackgroundSync = () => {
    setTimeout(async () => {
      // Push local intent first. Pulling server state concurrently used to let a
      // stale AppUser.driver_status overwrite an offline duty toggle before its
      // queued mutation reached the server.
      try {
        await processPendingMutations();
        const { flushPendingBreadcrumbMasters } = await import('./locationBreadcrumbService');
        await flushPendingBreadcrumbMasters();
      } catch (error) {
        console.warn('[OfflineSync] Reconnect upload replay failed:', error?.message);
      }
      await performBackgroundSync(getLocalDateString()).catch(() => {});
    }, 1500);
  };

  // ── RECONNECT CATCH-UP (gates Nov 6 2026) ──────────────────────────────────
  // A boot pass deferred for network reasons must retry the moment the link is
  // back; otherwise the dashboard sits on the boot IDB snapshot (Oct 13 class).
  const retryDeferredPrioritySync = async () => {
    try {
      const raw = localStorage.getItem(PRIORITY_SYNC_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!parsed?.short || !parsed.date) return;
      localStorage.removeItem(PRIORITY_SYNC_KEY);
      console.log('🔄 [PrioritySync] Link restored — retrying the deferred boot pass for', parsed.date);
      const res = await loadPriorityDataWithRetry(parsed.date);
      await applyPrioritySyncResultToUI(parsed.date, res, 'reconnectDeferredSync');
    } catch (_) { /* ignore */ }
  };
  window.addEventListener('online', retryDeferredPrioritySync);

  window.addEventListener('online', triggerOfflineBackgroundSync);
  window.addEventListener('offlineSyncResumed', triggerOfflineBackgroundSync);
}

export const getSyncStats = async () => {
  const stats = await offlineDB.getStats();
  const pendingMutations = await offlineDB.getPendingMutations();
  // getStats already reads every sync-status row inside its single transaction
  // (Nov 10 2026). Re-reading them here cost 7 more transactions per refresh of
  // the offline indicator, which is exactly the read burst that was timing out.
  const raw = stats.rawSyncStatus || {};
  const patientStatus = raw.Patient || null;
  const deliveryStatus = raw.Delivery || null;
  const cityStatus = raw.City || null;
  const storeStatus = raw.Store || null;
  const companyStatus = raw.Company || null;
  const appUserStatus = raw.AppUser || null;
  const squareTxStatus = raw.SquareTransaction || null;

  return {
    ...stats,
    pendingMutations: pendingMutations.length,
    fullSyncStatus: {
      patients: {
        completed: !!patientStatus?.lastFullSync,
        lastFullSync: patientStatus?.lastFullSync,
        lastSync: patientStatus?.lastSync
      },
      deliveries: {
        completed: !!deliveryStatus?.lastFullSync,
        lastFullSync: deliveryStatus?.lastFullSync,
        lastSync: deliveryStatus?.lastSync
      },
      cities: {
        completed: !!cityStatus?.lastFullSync,
        lastFullSync: cityStatus?.lastFullSync,
        lastSync: cityStatus?.lastSync
      },
      stores: {
        completed: !!storeStatus?.lastFullSync,
        lastFullSync: storeStatus?.lastFullSync,
        lastSync: storeStatus?.lastSync
      },
      companies: {
        completed: !!companyStatus?.lastFullSync,
        lastFullSync: companyStatus?.lastFullSync,
        lastSync: companyStatus?.lastSync
      },
      appUsers: {
        completed: !!appUserStatus?.lastFullSync,
        lastFullSync: appUserStatus?.lastFullSync,
        lastSync: appUserStatus?.lastSync
      },
      squareTransactions: {
        completed: !!squareTxStatus?.lastFullSync,
        lastFullSync: squareTxStatus?.lastFullSync,
        lastSync: squareTxStatus?.lastSync
      }
    }
  };
};