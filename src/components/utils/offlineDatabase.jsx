import { encryptRecord, decryptRecord, decryptRecords, isEncrypting as isCryptoActive, hasDegradedRecords, resetDecryptFailCounters } from './idbCrypto';
import { edmontonTodayKey } from '@/components/utils/albertaTime';
// Ghost rows (server 404) must never be restored: the restore itself was the
// "blocked stale next-stop clear" row count in every hourly digest (owner fix
// Nov 26 2026). deadEntityGuard has no static imports, so this cannot cycle.
import { isEntityDead } from './deadEntityGuard';
// OWNER REQUEST (Dec 23 2026): "the entire app should be only showing the demo data
// and not the real world data when in Demo mode". The offline cache is shared by both
// modes, so a demo boot used to hydrate the REAL deliveries, patients, stores and
// drivers cached from regular use — real driver names, home pins and routes on the
// map, and real payroll/Square rows on those pages. Every row the demo generators
// write carries is_demo: true and nothing real does, so in demo mode a read of a
// real-world store returns demo rows only. Regular mode is untouched.
import { isDemoModeActiveSync } from './demoModeFlag';
import { DEMO_SCOPED_IDB_STORES } from './demoEntityPolicy';

const scopeRowsToMode = (storeName, rows) => {
  if (!Array.isArray(rows)) return rows;
  if (!DEMO_SCOPED_IDB_STORES.has(storeName)) return rows;
  // SYMMETRIC ISOLATION (owner report Dec 23 2026): "The Desktop(PWA) still shows
  // the 20 Stores and 321 patients with no Company ID's."
  // Demo rows are cached in the SAME IDB store as the real ones (DemoStore ->
  // 'stores', DemoPatient -> 'patients'), and regular mode used to return every
  // row, so a device that had run a demo counted its demo stores and patients as
  // real: 15 real stores + 5 demo stores read as 20, and demo patients whose store
  // rows carry no company id landed in the "no company" bucket. The server has 15
  // stores, all stamped. A demo row now only ever answers demo mode.
  if (!isDemoModeActiveSync()) return rows.filter((row) => !row || row.is_demo !== true);
  return rows.filter((row) => row && row.is_demo === true);
};
/**
 * Offline Database Manager using IndexedDB
 * Stores Patient and Delivery entities locally for offline access
 */

const DB_NAME = 'rxdeliver_persistent_offline_v2';
const DB_VERSION = 28; // v28: Added entity_read_cache store (entity reads served from IDB first)
const CACHE_SCHEMA_VERSION = 1;
const DEFAULT_CACHE_SCOPE = 'global';
const IDB_OPERATION_TIMEOUT_MS = 8000;

// Store names
const STORES = {
  PATIENTS: 'patients',
  DELIVERIES: 'deliveries',
  APP_USERS: 'app_users',
  CITIES: 'cities',
  STORES: 'stores',
  COMPANIES: 'companies',
  SQUARE_LOCATION_CONFIGS: 'square_location_configs',
  SQUARE_CATALOG_ITEMS: 'square_catalog_items',
  SQUARE_TRANSACTIONS: 'square_transactions',
  DRIVER_OVERVIEW_STATS: 'driver_overview_stats',
  ADMIN_METRICS_CACHE: 'admin_metrics_cache',
  PAYROLL: 'payroll',
  SYNC_STATUS: 'sync_status',
  PENDING_MUTATIONS: 'pending_mutations',
  SYNC_METADATA: 'sync_metadata', // Timestamp tracking per entity
  PENDING_BREADCRUMBS: 'pending_breadcrumbs', // Temporary GPS breadcrumbs [lat, lng, timestamp_ms] being collected for current route
  DELIVERY_BREADCRUMBS: 'delivery_breadcrumbs', // Historical breadcrumbs by driver/date
  INTER_STORE_LOCATIONS: 'inter_store_locations',
  TILE_CACHE_META: 'tile_cache_meta',  // city-scoped tile hash metadata
  TILE_COVERAGE: 'tile_coverage',         // collective driver tile discovery — mirrors TileCoverage Base44 entity
  RX_TEMP_LOGS: 'rx_temp_logs',           // cooler temperature logs per driver/date
  STAT_HOLIDAYS: 'stat_holidays',         // statutory holidays for date lookups
  DRIVER_DAILY_ACTIVITY: 'driver_daily_activity', // v20: driver on-duty activity segments
  SQUARE_LEDGER: 'square_ledger', // v21: Square finance audit ledger entries (sales, refunds, declines, payouts)
  SQUARE_BALANCES_SUMMARY: 'square_balances_summary', // v22: offline-first snapshot of the Square Balances summary (badge + page)
  APP_SETTINGS: 'app_settings', // v23: offline-first AppSettings rows keyed by setting_key
  CRYPTO_META: 'crypto_meta', // v25: idbCrypto key-material backup (survives localStorage eviction)
  DRIVER_SCHEDULE_OVERRIDES: 'driver_schedule_overrides', // v26: offline-first DriverScheduleOverride mirror (boot must not burn entity_list reads)
  MESSAGES: 'messages', // v27: offline-first chat mirror (staff + patient threads)
  PAYROLL_PAGE_CACHE: 'payroll_page_cache', // v24: offline-first DriverPayroll full-year payload snapshot per year+city
  ENTITY_READ_CACHE: 'entity_read_cache' // v28: last answer per exact entity read, so a boot/reload costs no entity_list calls
};

// PHI-bearing stores — these get encrypted at rest via AES-GCM
const PHI_STORES = new Set([
  STORES.PATIENTS,
  STORES.DELIVERIES,
  STORES.APP_USERS,
  STORES.PAYROLL,
  STORES.SQUARE_TRANSACTIONS,
  STORES.RX_TEMP_LOGS,
  STORES.PAYROLL_PAGE_CACHE, // contains patient names/addresses from the payroll payload
  STORES.MESSAGES, // chat bodies + patient names
  STORES.ENTITY_READ_CACHE, // cached answers can contain whole Delivery/Patient/AppUser rows
]);

const isPHIStore = (storeName) => PHI_STORES.has(storeName);

// ─── Write-read coordination ────────────────────────────────────────────
// IndexedDB serializes ALL transactions on the same database — a readwrite
// transaction (bulkSave, clearStore) holds the lock until it commits, blocking
// every readonly getAll. During boot/pull-to-sync, a burst of readwrite
// transactions (encrypting + writing hundreds of PHI records) can hold the
// lock for 10–20s, causing every concurrent getAll to hit its 6s timeout
// simultaneously. The counter below lets getAll WAIT for writes to drain
// instead of false-failing.
// PER-STORE write gate (owner spec Oct 14 2026): IndexedDB transactions lock
// PER OBJECT STORE — a readwrite tx on `deliveries` never blocks a readonly tx
// on `patients`/`payroll`/`app_users`. The old GLOBAL counter made one
// bulkSave(deliveries) (historical backfill, boot sync, WS event caching)
// block reads of EVERY store: cross-store reads waited 10s, failed, returned
// [] — and callers fell back to SERVER reads, pinning the shared account-wide
// pool (store-PC chronic stall pattern, Oct 14 logs). Only SAME-store reads
// wait now, matching real IDB semantics.
const _activeWritesByStore = new Map();
const _writeDrainResolversByStore = new Map();

const _beginWrite = (storeName) => {
  _activeWritesByStore.set(storeName, (_activeWritesByStore.get(storeName) || 0) + 1);
};
const _endWrite = (storeName) => {
  const n = _activeWritesByStore.get(storeName) || 0;
  if (n <= 1) _activeWritesByStore.delete(storeName);
  else _activeWritesByStore.set(storeName, n - 1);
  if (!_activeWritesByStore.has(storeName)) {
    const resolvers = _writeDrainResolversByStore.get(storeName);
    if (resolvers) {
      _writeDrainResolversByStore.delete(storeName);
      resolvers.forEach((resolve) => resolve());
    }
  }
};

/**
 * Wait for all in-flight write transactions to complete (up to timeoutMs).
 * Returns true if writes drained, false if timed out.
 */
const waitForWritesToDrain = (storeName, timeoutMs = 10000) => {
  if (!_activeWritesByStore.has(storeName)) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (drained) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const resolvers = _writeDrainResolversByStore.get(storeName);
      if (resolvers) {
        const index = resolvers.indexOf(onDrain);
        if (index >= 0) resolvers.splice(index, 1);
        if (!resolvers.length) _writeDrainResolversByStore.delete(storeName);
      }
      resolve(drained);
    };
    const onDrain = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    let resolvers = _writeDrainResolversByStore.get(storeName);
    if (!resolvers) {
      resolvers = [];
      _writeDrainResolversByStore.set(storeName, resolvers);
    }
    resolvers.push(onDrain);
  });
};

let dbInstance = null;
let dbOpenPromise = null; // CRITICAL: Prevent multiple simultaneous opens
// Degraded-mode window: after an open times out (stale blocking connection from a
// previous editor-preview session), every subsequent offlineDB operation would
// otherwise re-trigger its own 8s open timeout — cascading 32s+ of delays that
// trap the app on the loading screen and never release before the 60s auto-reload.
// Once we time out, fast-fail ALL opens until this timestamp so the boot proceeds
// instantly with empty offline data; the background/patient syncs retry normally
// once the stale connection clears (usually on the next preview reload).
let _dbDegradedUntil = 0;

const buildMetadataKey = (entityName, scopeKey = DEFAULT_CACHE_SCOPE) => {
  if (!scopeKey || scopeKey === DEFAULT_CACHE_SCOPE) return entityName;
  return `${entityName}::${scopeKey}`;
};

const getLatestRecordTimestamp = (records = []) => {
  if (!Array.isArray(records) || records.length === 0) return null;
  let latest = 0;
  records.forEach((record) => {
    const value = record?.updated_date || record?.last_generated_at || record?.created_date || null;
    const ts = value ? new Date(value).getTime() : 0;
    if (ts > latest) latest = ts;
  });
  return latest ? new Date(latest).toISOString() : null;
};

const buildDataVersion = (records = []) => {
  if (!Array.isArray(records) || records.length === 0) {
    return '0:empty';
  }

  const latestTimestamp = getLatestRecordTimestamp(records) || 'none';
  const sortedIds = records.map((record) => record?.id).filter(Boolean).sort();
  const firstId = sortedIds[0] || 'none';
  const lastId = sortedIds[sortedIds.length - 1] || 'none';

  return `${records.length}:${latestTimestamp}:${firstId}:${lastId}`;
};

const DB_OPEN_TIMEOUT_MS = 15000;

/**
 * Best-effort wipe of the entire offline database. Only ever called when the
 * open sequence itself is broken (blocked/stuck) — everything in here is a
 * disposable cache of server data, so deleting and letting it re-populate on
 * next sync is always safe.
 */
const deleteDatabaseSilently = () => new Promise((resolve) => {
  try {
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => resolve();
    req.onblocked = () => resolve();
  } catch (_) {
    resolve();
  }
});

/**
 * Initialize and open the IndexedDB database
 * CRITICAL: Uses promise pooling to prevent race conditions
 */
const openDatabase = async () => {
  // If already open, return immediately
  if (dbInstance && !dbInstance.isClosing) {
    return Promise.resolve(dbInstance);
  }

  // If currently opening, wait for that operation to complete
  if (dbOpenPromise) {
    return dbOpenPromise;
  }

  // Degraded mode: a previous open timed out (stale blocking connection).
  // Fast-fail instead of retrying — otherwise every caller across the whole
  // boot sequence re-triggers its own 8s open timeout, cascading into 32s+ of
  // delays that hold the loading screen indefinitely.
  if (Date.now() < _dbDegradedUntil) {
    return Promise.reject(new Error('IndexedDB degraded — offline cache skipped this session'));
  }

  // Start new open operation
  dbOpenPromise = new Promise((resolve, reject) => {
    let settled = false;
    let wasBlocked = false;

    // CRITICAL: indexedDB.open() can hang FOREVER with no onsuccess/onerror ever
    // firing — this happens when another connection to an OLDER version of this
    // same-origin database is still alive (a stale tab/iframe left open across a
    // DB_VERSION bump) and blocks the upgrade transaction from starting. Without
    // this timeout, dbOpenPromise stays permanently pending, every caller across
    // the whole app (including the entire boot sequence's Promise.all) awaits it
    // forever, and even reloading the page doesn't help if the stale blocking
    // connection survives the reload elsewhere. Self-heal instead: give up after
    // a bounded wait, wipe the (disposable, cache-only) database, and let the
    // next call start completely clean.
    const timeoutId = setTimeout(() => {
      if (settled) return;
      settled = true;
      console.error(`[OfflineDB] Open timed out after ${DB_OPEN_TIMEOUT_MS}ms${wasBlocked ? ' (was blocked by another connection)' : ''} — entering 30s degraded mode (data preserved, not wiped)`);
      dbOpenPromise = null;
      dbInstance = null;
      // Fast-fail every subsequent open for 30s so the boot proceeds instantly
      // with empty offline data instead of cascading 8s×N timeouts.
      _dbDegradedUntil = Date.now() + 30000;
      // CRITICAL: Do NOT delete the database. The previous version called
      // deleteDatabaseSilently() here, which permanently destroyed ALL offline
      // data (deliveries, patients, app users, everything) whenever the open
      // took longer than 8 seconds — common on phones with thousands of
      // encrypted records. Instead, just skip the cache for this session;
      // the data is still there and will be available on the next boot once
      // the blocking connection clears.
      reject(new Error('IndexedDB open timed out — entering degraded mode, data preserved'));
    }, DB_OPEN_TIMEOUT_MS);

    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      dbOpenPromise = null;
      reject(request.error);
    };

    request.onblocked = () => {
      // Don't hang silently — log it so we can see this in the wild, and let the
      // timeout above self-heal if the blocking connection doesn't clear in time.
      wasBlocked = true;
      console.warn(`[OfflineDB] Open blocked by another connection to ${DB_NAME} — will self-heal after ${DB_OPEN_TIMEOUT_MS}ms if it doesn't clear`);
    };

    request.onsuccess = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      dbInstance = request.result;
      
      // CRITICAL: Handle unexpected close events
      dbInstance.onclose = () => {
        console.warn(`[OfflineDB] Database connection closed unexpectedly: ${DB_NAME}`);
        dbInstance = null;
        dbOpenPromise = null;
      };
      
      dbInstance.onversionchange = () => {
        console.warn('[OfflineDB] Database version change detected - closing gracefully');
        dbInstance.close();
        dbInstance = null;
        dbOpenPromise = null;
      };
      
      dbOpenPromise = null;
      resolve(dbInstance);
    };

    request.onupgradeneeded = (event) => {
      const db = event.target.result;

      if (!db.objectStoreNames.contains(STORES.PATIENTS)) {
        const patientStore = db.createObjectStore(STORES.PATIENTS, { keyPath: 'id' });
        patientStore.createIndex('store_id', 'store_id', { unique: false });
        patientStore.createIndex('updated_date', 'updated_date', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.DELIVERIES)) {
        const deliveryStore = db.createObjectStore(STORES.DELIVERIES, { keyPath: 'id' });
        deliveryStore.createIndex('delivery_date', 'delivery_date', { unique: false });
        deliveryStore.createIndex('driver_id', 'driver_id', { unique: false });
        deliveryStore.createIndex('store_id', 'store_id', { unique: false });
        deliveryStore.createIndex('updated_date', 'updated_date', { unique: false });
        deliveryStore.createIndex('date_driver', ['delivery_date', 'driver_id'], { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.APP_USERS)) {
        const appUserStore = db.createObjectStore(STORES.APP_USERS, { keyPath: 'id' });
        appUserStore.createIndex('user_id', 'user_id', { unique: true });
        appUserStore.createIndex('app_roles', 'app_roles', { multiEntry: true });
        appUserStore.createIndex('updated_date', 'updated_date', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.CITIES)) {
        const cityStore = db.createObjectStore(STORES.CITIES, { keyPath: 'id' });
        cityStore.createIndex('name', 'name', { unique: false });
        cityStore.createIndex('updated_date', 'updated_date', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.STORES)) {
        const storeStore = db.createObjectStore(STORES.STORES, { keyPath: 'id' });
        storeStore.createIndex('city_id', 'city_id', { unique: false });
        storeStore.createIndex('name', 'name', { unique: false });
        storeStore.createIndex('updated_date', 'updated_date', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.COMPANIES)) {
        const companyStore = db.createObjectStore(STORES.COMPANIES, { keyPath: 'id' });
        companyStore.createIndex('name', 'name', { unique: false });
        companyStore.createIndex('status', 'status', { unique: false });
        companyStore.createIndex('updated_date', 'updated_date', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.SQUARE_LOCATION_CONFIGS)) {
        const configStore = db.createObjectStore(STORES.SQUARE_LOCATION_CONFIGS, { keyPath: 'id' });
        configStore.createIndex('square_location_id', 'square_location_id', { unique: false });
        configStore.createIndex('updated_date', 'updated_date', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.SQUARE_CATALOG_ITEMS)) {
        const squareCatalogStore = db.createObjectStore(STORES.SQUARE_CATALOG_ITEMS, { keyPath: 'id' });
        squareCatalogStore.createIndex('delivery_id', 'delivery_id', { unique: false });
        squareCatalogStore.createIndex('location_id', 'location_id', { unique: false });
        squareCatalogStore.createIndex('status', 'status', { unique: false });
        squareCatalogStore.createIndex('updated_date', 'updated_date', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.SQUARE_TRANSACTIONS)) {
        const squareTxStore = db.createObjectStore(STORES.SQUARE_TRANSACTIONS, { keyPath: 'id' });
        squareTxStore.createIndex('delivery_id', 'delivery_id', { unique: false });
        squareTxStore.createIndex('updated_date', 'updated_date', { unique: false });
        squareTxStore.createIndex('status', 'status', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.SYNC_STATUS)) {
        db.createObjectStore(STORES.SYNC_STATUS, { keyPath: 'entity' });
      }

      if (!db.objectStoreNames.contains(STORES.PENDING_MUTATIONS)) {
        const mutationStore = db.createObjectStore(STORES.PENDING_MUTATIONS, { keyPath: 'mutationId', autoIncrement: true });
        mutationStore.createIndex('entity', 'entity', { unique: false });
        mutationStore.createIndex('recordId', 'recordId', { unique: false });
        mutationStore.createIndex('timestamp', 'timestamp', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.DRIVER_OVERVIEW_STATS)) {
        const statsStore = db.createObjectStore(STORES.DRIVER_OVERVIEW_STATS, { keyPath: 'id' });
        statsStore.createIndex('year', 'year', { unique: false });
        statsStore.createIndex('store_ids_hash', 'store_ids_hash', { unique: false });
        statsStore.createIndex('updated_date', 'updated_date', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.ADMIN_METRICS_CACHE)) {
        const adminMetricsStore = db.createObjectStore(STORES.ADMIN_METRICS_CACHE, { keyPath: 'id' });
        adminMetricsStore.createIndex('year', 'year', { unique: false });
        adminMetricsStore.createIndex('city_id', 'city_id', { unique: false });
        adminMetricsStore.createIndex('updated_date', 'updated_date', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.PAYROLL)) {
        const payrollStore = db.createObjectStore(STORES.PAYROLL, { keyPath: 'id' });
        payrollStore.createIndex('driver_id', 'driver_id', { unique: false });
        payrollStore.createIndex('pay_period_start', 'pay_period_start', { unique: false });
        payrollStore.createIndex('pay_period_end', 'pay_period_end', { unique: false });
        payrollStore.createIndex('updated_date', 'updated_date', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.SYNC_METADATA)) {
        db.createObjectStore(STORES.SYNC_METADATA, { keyPath: 'entity_name' });
      }

      if (!db.objectStoreNames.contains(STORES.PENDING_BREADCRUMBS)) {
        const breadcrumbStore = db.createObjectStore(STORES.PENDING_BREADCRUMBS, { keyPath: 'id' });
        breadcrumbStore.createIndex('driver_id', 'driver_id', { unique: false });
        breadcrumbStore.createIndex('delivery_id', 'delivery_id', { unique: false });
        breadcrumbStore.createIndex('timestamp', 'timestamp', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.DELIVERY_BREADCRUMBS)) {
        const deliveryBreadcrumbStore = db.createObjectStore(STORES.DELIVERY_BREADCRUMBS, { keyPath: 'id' });
        deliveryBreadcrumbStore.createIndex('driver_id', 'driver_id', { unique: false });
        deliveryBreadcrumbStore.createIndex('delivery_date', 'delivery_date', { unique: false });
        deliveryBreadcrumbStore.createIndex('date_driver', ['delivery_date', 'driver_id'], { unique: false });
        deliveryBreadcrumbStore.createIndex('updated_date', 'updated_date', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.INTER_STORE_LOCATIONS)) {
        const interStoreStore = db.createObjectStore(STORES.INTER_STORE_LOCATIONS, { keyPath: 'id' });
        interStoreStore.createIndex('store_name', 'store_name', { unique: false });
        interStoreStore.createIndex('city', 'city', { unique: false });
        interStoreStore.createIndex('last_transaction_date', 'last_transaction_date', { unique: false });
        interStoreStore.createIndex('updated_date', 'updated_date', { unique: false });
      }

      // v15: tile_cache_meta — city-scoped tile hash metadata for driver-driven cache validation
      if (!db.objectStoreNames.contains(STORES.TILE_CACHE_META)) {
        const tileMetaStore = db.createObjectStore(STORES.TILE_CACHE_META, { keyPath: 'tile_key' });
        tileMetaStore.createIndex('city_id', 'city_id', { unique: false });
        tileMetaStore.createIndex('last_verified', 'last_verified', { unique: false });
        tileMetaStore.createIndex('city_verified', ['city_id', 'last_verified'], { unique: false });
      }

      // v18: rx_temp_logs — cooler temperature logs keyed by driver_id + delivery_date
      if (!db.objectStoreNames.contains(STORES.RX_TEMP_LOGS)) {
        const tempLogStore = db.createObjectStore(STORES.RX_TEMP_LOGS, { keyPath: 'id' });
        tempLogStore.createIndex('driver_id', 'driver_id', { unique: false });
        tempLogStore.createIndex('delivery_date', 'delivery_date', { unique: false });
        tempLogStore.createIndex('date_driver', ['delivery_date', 'driver_id'], { unique: false });
        tempLogStore.createIndex('updated_date', 'updated_date', { unique: false });
      }

      // v20: driver_daily_activity — on-duty activity segments per driver/date
      if (!db.objectStoreNames.contains(STORES.DRIVER_DAILY_ACTIVITY)) {
        const driverActivityStore = db.createObjectStore(STORES.DRIVER_DAILY_ACTIVITY, { keyPath: 'id' });
        driverActivityStore.createIndex('driver_id', 'driver_id', { unique: false });
        driverActivityStore.createIndex('activity_date', 'activity_date', { unique: false });
        driverActivityStore.createIndex('date_driver', ['activity_date', 'driver_id'], { unique: false });
        driverActivityStore.createIndex('updated_date', 'updated_date', { unique: false });
      }

      // v21: square_ledger — Square finance audit entries (payments, cash tenders, refunds, declines, payouts)
      if (!db.objectStoreNames.contains(STORES.SQUARE_LEDGER)) {
        const squareLedgerStore = db.createObjectStore(STORES.SQUARE_LEDGER, { keyPath: 'id' });
        squareLedgerStore.createIndex('square_id', 'square_id', { unique: false });
        squareLedgerStore.createIndex('entry_kind', 'entry_kind', { unique: false });
        squareLedgerStore.createIndex('location_id', 'location_id', { unique: false });
        squareLedgerStore.createIndex('occurred_at', 'occurred_at', { unique: false });
        squareLedgerStore.createIndex('delivery_id', 'delivery_id', { unique: false });
        squareLedgerStore.createIndex('card_fingerprint', 'card_fingerprint', { unique: false });
        squareLedgerStore.createIndex('updated_date', 'updated_date', { unique: false });
      }

      // v22: square_balances_summary — ONE record snapshot of the last computed
      // Square Balances summary (config, sales, payouts, CODs outstanding,
      // per-location card math) written after each successful server load.
      // Hydrated instantly at app boot so the sidebar badge and the Square
      // Balances page render real numbers offline-first, before any server
      // fetch (owner report Oct 2 2026: badge sometimes blank/not loading at
      // boot, forcing a deferred-delay band-aid that this store replaces).
      if (!db.objectStoreNames.contains(STORES.SQUARE_BALANCES_SUMMARY)) {
        db.createObjectStore(STORES.SQUARE_BALANCES_SUMMARY, { keyPath: 'id' });
      }

      // v23: app_settings — AppSettings rows mirrored offline-first. Read path:
      // memory TTL -> IndexedDB (stale-while-revalidate) -> API fallback.
      // Updated live by the appSettingsUpdated WebSocket event (cache module).
      if (!db.objectStoreNames.contains(STORES.APP_SETTINGS)) {
        const appSettingsStore = db.createObjectStore(STORES.APP_SETTINGS, { keyPath: 'id' });
        appSettingsStore.createIndex('setting_key', 'setting_key', { unique: false });
      }

      // v24: payroll_page_cache — ONE record per year+city holding the full-year
      // payroll page payload (deliveries, patients, stores, appUsers, drivers,
      // payrollRecords) from getAdminMetricsAndPayrollData. Rendered instantly
      // on page open; the page then resyncs silently in the background
      // (owner report Oct 4 2026: ~30s spinner before any payroll data shows).
      if (!db.objectStoreNames.contains(STORES.PAYROLL_PAGE_CACHE)) {
        db.createObjectStore(STORES.PAYROLL_PAGE_CACHE, { keyPath: 'id' });
      }

      // v25: crypto_meta — the AES key material + salt used to encrypt PHI stores.
      // Normally lives in localStorage, but Android WebView can evict localStorage
      // while keeping IDB alive — without this backup the key regenerates and every
      // encrypted record becomes undecryptable (full purge + resync, recurring).
      // This store must NEVER be encrypted (it is read before the key exists).
      if (!db.objectStoreNames.contains(STORES.CRYPTO_META)) {
        db.createObjectStore(STORES.CRYPTO_META, { keyPath: 'id' });
      }

      // v26: driver_schedule_overrides — DriverScheduleOverride records mirrored
      // offline-first (owner directive Oct 25 2026: editor-preview boots + device
      // boots rate-limited because the dashboard mount read schedule overrides
      // straight from the server). Dashboard renders instantly from this store;
      // a throttled background refresh keeps it current and the entity WS
      // subscription mirrors live changes back into it.
      // v27: messages — every chat row this user may see, mirrored locally so
      // opening the panel or switching tabs/threads costs ZERO entity reads.
      if (!db.objectStoreNames.contains(STORES.MESSAGES)) {
        const msgStore = db.createObjectStore(STORES.MESSAGES, { keyPath: 'id' });
        msgStore.createIndex('conversation_id', 'conversation_id', { unique: false });
        msgStore.createIndex('patient_id', 'patient_id', { unique: false });
        msgStore.createIndex('driver_id', 'driver_id', { unique: false });
        msgStore.createIndex('store_id', 'store_id', { unique: false });
        msgStore.createIndex('created_date', 'created_date', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.DRIVER_SCHEDULE_OVERRIDES)) {
        const soStore = db.createObjectStore(STORES.DRIVER_SCHEDULE_OVERRIDES, { keyPath: 'id' });
        soStore.createIndex('driver_id', 'driver_id', { unique: false });
      }

      // v28: entity_read_cache — the LAST ANSWER for each exact entity read
      // (entity + method + arguments), keyed by that signature. OWNER SPEC
      // (Dec 22 2026): "we do need to get the reads to the offline DB first. with
      // WS and background syncs to do the work to keep the IDB updated. There are
      // still way too many Rate limits happening every time the app loads."
      // A reload asks the same questions again; with this store those are answered
      // from disk instead of spending entity_list calls, and the answer is dropped
      // the moment that entity is written or a WS update lands for it.
      if (!db.objectStoreNames.contains(STORES.ENTITY_READ_CACHE)) {
        const readCacheStore = db.createObjectStore(STORES.ENTITY_READ_CACHE, { keyPath: 'key' });
        readCacheStore.createIndex('entity', 'entity', { unique: false });
        readCacheStore.createIndex('at', 'at', { unique: false });
      }

      // v19: stat_holidays — statutory holidays for offline date lookups
      if (!db.objectStoreNames.contains(STORES.STAT_HOLIDAYS)) {
        const statHolidayStore = db.createObjectStore(STORES.STAT_HOLIDAYS, { keyPath: 'id' });
        statHolidayStore.createIndex('date', 'date', { unique: true });
        statHolidayStore.createIndex('updated_date', 'updated_date', { unique: false });
      }

      // v16: tile_coverage — local mirror of the TileCoverage Base44 entity
      // Keyed by tile_key (same format as buildTileCacheKey). city_id index lets us
      // bulk-read all discovered tiles for the active city without a DB call.
      // Updated by realtimeSync on TileCoverage entity changes, and by
      // tileCoverageManager on local tile discovery.
      if (!db.objectStoreNames.contains(STORES.TILE_COVERAGE)) {
        const tcStore = db.createObjectStore(STORES.TILE_COVERAGE, { keyPath: 'tile_key' });
        tcStore.createIndex('city_id', 'city_id', { unique: false });
        tcStore.createIndex('zoom', 'zoom', { unique: false });
        tcStore.createIndex('city_zoom', ['city_id', 'zoom'], { unique: false });
        tcStore.createIndex('last_seen', 'last_seen', { unique: false });
      }

      };
  });
};

/**
 * Save a single record to a store
 */
/**
 * Save a single record to a store.
 * CRITICAL: IndexedDB `put` REPLACES the entire existing record by ID — it does NOT
 * perform a shallow merge. If you save `{ id, driver_status: 'off_duty' }`, the
 * existing record's `app_roles`, `user_name`, and all other fields are PERMANENTLY
 * lost. Always read the existing record first and merge before saving.
 * See DriverStatusToggle for the correct merge pattern.
 */
// ── Locked-flag guard on every Delivery write ────────────────────────────────
// OWNER REPORT (Oct 29 2026): a next-delivery flag that was correctly set after
// completing a stop disappeared again on the way to that stop. The stale value
// was being re-written into IndexedDB by a pull / queued replay / snapshot, not
// by the completion flow (the WS merge already guards it). completionLockout
// pins the flag for a short window after a duty transition, so apply that pin to
// anything written here. Loaded lazily (and once) to keep this module free of a
// hard import cycle.
let _deliveryFlagGuard = null;
const _getDeliveryFlagGuard = async () => {
  if (_deliveryFlagGuard !== null) return _deliveryFlagGuard;
  try {
    const mod = await import('./completionLockout');
    _deliveryFlagGuard = typeof mod?.applyDeliveryNextFlagGuard === 'function' ? mod.applyDeliveryNextFlagGuard : false;
  } catch (_) {
    _deliveryFlagGuard = false;
  }
  return _deliveryFlagGuard;
};
// ── Finished stops can never be "next" ───────────────────────────────────────
// OWNER REPORT (Nov 2 2026): two stops carried the next-delivery flag, one of
// them his FIRST stop which was already completed. Nothing in the refresh
// managers ever stripped the flag from a finished stop, so any pull, queued
// replay, snapshot or background sync that wrote a stale copy back into
// IndexedDB could restore isNextDelivery: true on a completed stop and the map
// then painted two yellow markers. This is the hard rule at the write gate:
// a TERMINAL record is stored with the flag false, whatever the writer wanted.
const TERMINAL_STATUSES_FOR_NEXT_FLAG = ['completed', 'failed', 'cancelled'];
const _enforceTerminalNextFlag = (record) => {
  if (!record?.id) return record;
  if (record.isNextDelivery !== true) return record;
  const status = String(record.status || '').toLowerCase();
  if (!TERMINAL_STATUSES_FOR_NEXT_FLAG.includes(status)) return record;
  return { ...record, isNextDelivery: false };
};

// ── Stale-snapshot next-stop guard (owner report Nov 8 2026) ─────────────────
// A stale snapshot writer kept writing the route back with isNextDelivery false
// on every stop, so the dashboard self-heal had to restore the flag four times
// in a few minutes. Losing the next stop mid-route breaks navigation and the map
// highlight, so the write gate now refuses the clear itself: a delivery that is
// still ACTIVE, still holds the flag in IndexedDB, and is arriving with the flag
// cleared keeps it — UNLESS something else on the same route claims the flag in
// the same write (a real advance) or already holds it in IndexedDB.
const NEXT_FLAG_TERMINAL = ['completed', 'failed', 'cancelled', 'returned'];
const _nextFlagActive = (r) => !!r && !NEXT_FLAG_TERMINAL.includes(String(r?.status || '').toLowerCase());

// TODAY-ONLY NEXT FLAG (owner direction Nov 25 2026): "what should be getting
// checked is just today's deliveries for the is next delivery — we should be
// ignoring any future or past dates." Past-dated stops that still carry the flag
// are stale by definition and get cleared here; future-dated stops are left
// completely alone so each future route keeps its first stop marked.
let _edmontonTodayKey = null;
const _todayKey = async () => {
  if (_edmontonTodayKey) return _edmontonTodayKey;
  try {
    const { edmontonTodayKey } = await import('./albertaTime');
    _edmontonTodayKey = edmontonTodayKey();
  } catch (_) { _edmontonTodayKey = null; }
  return _edmontonTodayKey;
};

const _restoreStompedNextFlags = async (records) => {
  const list = Array.isArray(records) ? records : [];
  const _today = await _todayKey();
  // 1) SELF-HEAL PAST DATES: a stop from an earlier day can never be "next".
  //    Clear it locally (no server write from this hot path) so the guard below
  //    stops trying to restore it and the churn dies at the source.
  const _staleCleared = new Set();
  if (_today) {
    for (const r of list) {
      const _d = String(r?.delivery_date || '');
      if (r?.id && _d && _d < _today && r.isNextDelivery === true) _staleCleared.add(String(r.id));
    }
  }
  const _base = _staleCleared.size
    ? list.map((r) => (r?.id && _staleCleared.has(String(r.id)) ? { ...r, isNextDelivery: false, next_flag_owner: null } : r))
    : list;
  // 2) RESTORATION SCOPE: only TODAY's routes are guarded. Future dates are
  //    ignored outright (their first stop keeps its own flag).
  let candidates = _base.filter((r) => {
    if (!(r?.id && _nextFlagActive(r) && r.isNextDelivery !== true)) return false;
    if (!_today) return true;
    return String(r?.delivery_date || '') === _today;
  });
  if (candidates.length === 0) return _base;
  // DEAD RECORDS ARE NOT RESTORABLE (owner fix Nov 24 2026): this gate decided
  // from local IndexedDB alone, so a stop the server had deleted kept getting its
  // flag restored on every write batch — the guard restored it, the server 404'd,
  // and the cycle repeated (~22 rows/hour across 8 devices). A 404'd id is dead
  // for 24h; never restore a flag on it.
  try {
    const { isEntityDead } = await import('./deadEntityGuard');
    candidates = candidates.filter((r) => !isEntityDead(r.id));
    if (candidates.length === 0) return _base;
  } catch (_) { /* guard unavailable — fall through with the full list */ }
  // BREAK / OFF-DUTY GATE (owner fix Nov 26 2026): going on break or off duty
  // clears the flag ON PURPOSE (DriverStatusToggle). This gate restores from the
  // device's own IndexedDB copy and had no duty check at all, so the break clear
  // was stomped straight back to true — on the driver's own device and on every
  // watcher — which is the 463 "blocked stale next-stop clear" rows an hour
  // across 9 devices. While the route's driver is on_break / off_duty, an empty
  // flag is CORRECT: never restore it. Delivery.driver_id is AppUser.user_id,
  // never AppUser.id, so resolve by the user_id index first.
  try {
    const _dutyCache = new Map();
    const _dutySuppressed = async (driverId) => {
      const key = String(driverId || '');
      if (!key) return false;
      if (_dutyCache.has(key)) return _dutyCache.get(key);
      let suppressed = false;
      try {
        const rows = await getByIndex(STORES.APP_USERS, 'user_id', key);
        const rec = (Array.isArray(rows) && rows[0]) || (await getById(STORES.APP_USERS, key));
        const status = String(rec?.driver_status || '').toLowerCase();
        if (status === 'on_break' || status === 'off_duty') {
          // Safety valve: a stale copy must not disable the heal forever.
          const stamp = rec?.driver_status_updated_at || rec?.updated_date || '';
          const at = Date.parse(stamp);
          suppressed = !Number.isFinite(at) || Date.now() - at <= 12 * 60 * 60 * 1000;
        }
      } catch (_) { suppressed = false; }
      _dutyCache.set(key, suppressed);
      return suppressed;
    };
    const _dutyKept = [];
    for (const r of candidates) {
      if (await _dutySuppressed(r?.driver_id)) continue;
      _dutyKept.push(r);
    }
    candidates = _dutyKept;
    if (candidates.length === 0) return _base;
  } catch (_) { /* gate unavailable — fall through with the full list */ }
  // A write that promotes SOME stop to next is a legitimate advance — the
  // previous holder is meant to be cleared in that same payload.
  const claimants = list.filter((r) => r?.id && r.isNextDelivery === true && _nextFlagActive(r));
  // SCOPED READ (owner report Nov 10 2026): this guard used to decrypt the WHOLE
  // deliveries store on every write batch, which on a bloated local store cost
  // 6s+ per batch and produced the getAll(deliveries) timeout storms. Every
  // lookup below is per route (delivery_date + driver_id), so we ask the
  // date_driver index for exactly those routes and nothing else.
  let existingById = new Map();
  try {
    const routeKeys = new Set();
    for (const r of [...candidates, ...claimants]) {
      const dId = String(r?.driver_id || '');
      const dDate = String(r?.delivery_date || '');
      if (dId && dDate) routeKeys.add(`${dDate}|${dId}`);
    }
    for (const rk of routeKeys) {
      const [dDate, dId] = rk.split('|');
      try {
        const rows = await getByIndex(STORES.DELIVERIES, 'date_driver', [dDate, dId]);
        for (const d of rows || []) if (d?.id) existingById.set(String(d.id), d);
      } catch (_) { /* one bad route must not block the write */ }
    }
    if (existingById.size === 0) return _base;
  } catch (_) { return _base; }
  const claimedRouteKeys = new Set(claimants.map((r) => `${r.driver_id || ''}:${r.delivery_date || ''}`));
  const restored = new Map(); // id -> true
  for (const rec of candidates) {
    const key = String(rec.id);
    if (isEntityDead(key)) continue; // server says it is gone — never restore its flag
    const prev = existingById.get(key);
    if (!prev || prev.isNextDelivery !== true) continue;
    if (!_nextFlagActive(prev)) continue; // finished stop — clearing is correct
    // OWNER REPORT (Dec 1 2026, hourly digest: 96-151 "blocked stale next-stop
    // clear" rows an hour across 7-8 devices, many per minute, while the stop
    // exists on the server). This restore only asked "is my LOCAL copy still
    // active and flagged?" - it never asked whose copy is NEWER. When the server
    // legitimately advances the flag (stop 36 failed, stop 37 became next), every
    // device still holding its stale copy of 36 as in_transit + flagged read the
    // incoming clear as a stomp and put the flag back, which then synced out and
    // made the other devices do the same: a loop, not a 404 ghost. If the
    // incoming record is the same age or NEWER than what is stored, the clear is
    // the real advance and must stand. Only an OLDER incoming snapshot is a stale
    // stomp worth blocking (same rule the write gate already uses below).
    if (!isOlderDeliverySnapshot(rec, prev)) continue;
    const routeKey = `${rec.driver_id || prev.driver_id || ''}:${rec.delivery_date || prev.delivery_date || ''}`;
    if (claimedRouteKeys.has(routeKey)) continue;
    // Does another stop on this route already hold the flag in IndexedDB?
    const alt = [...existingById.values()].find((d) =>
      d && String(d.id) !== key && d.isNextDelivery === true && _nextFlagActive(d) &&
      `${d.driver_id || ''}:${d.delivery_date || ''}` === routeKey);
    if (alt) continue;
    restored.set(key, true);
  }
  if (restored.size === 0) return _base;
  console.warn(`[offlineDB] blocked stale next-stop clear on ${restored.size} stop(s) — restored isNextDelivery`);
  return _base.map((r) => (r?.id && restored.has(String(r.id)) ? { ...r, isNextDelivery: true } : r));
};

// ── SNAPSHOT VERSION GATE (owner fix Nov 16 2026) ───────────────────────────
// The hourly digest kept reporting the same loop: ~46 "blocked stale next-stop
// clear" events across 6 devices every hour. The write gate below was already
// REFUSING those clears, but a device holding an out-of-date snapshot still
// attempted them: it wrote, got refused, and tried again on the next refresh.
// Blocking the symptom is not a fix, so every next-stop CLEAR is now gated by
// record version BEFORE anything is written: if the incoming copy is older than
// the copy already in IndexedDB, that stop keeps its flag and the clear is never
// even attempted (no IDB write, no server call, no restore churn).
export const DELIVERY_SNAPSHOT_TOLERANCE_MS = 1500;

const _versionMs = (record) => {
  const t = new Date(record?.updated_date || 0).getTime();
  return Number.isFinite(t) && t > 0 ? t : 0;
};

export const isOlderDeliverySnapshot = (incoming, stored) => {
  if (!incoming?.id || !stored?.id) return false;
  const a = _versionMs(incoming);
  const b = _versionMs(stored);
  if (!a || !b) return false; // unknown version is never treated as stale
  return a + DELIVERY_SNAPSHOT_TOLERANCE_MS < b;
};

/**
 * Given records that are ABOUT to clear isNextDelivery, return the set of ids
 * whose incoming copy is older than the stored copy. Those clears are skipped.
 * Reads only the affected routes through the date_driver index (never a full
 * deliveries scan).
 */
export const filterStaleNextFlagClears = async (records) => {
  const skipped = new Set();
  try {
    const list = Array.isArray(records) ? records.filter((r) => r?.id) : [];
    if (list.length === 0) return skipped;
    const routeKeys = new Set();
    for (const r of list) {
      const dId = String(r?.driver_id || '');
      const dDate = String(r?.delivery_date || '');
      if (dId && dDate) routeKeys.add(`${dDate}|${dId}`);
    }
    if (routeKeys.size === 0) return skipped;
    const storedById = new Map();
    for (const rk of routeKeys) {
      const [dDate, dId] = rk.split('|');
      try {
        const rows = await getByIndex(STORES.DELIVERIES, 'date_driver', [dDate, dId]);
        for (const row of rows || []) if (row?.id) storedById.set(String(row.id), row);
      } catch (_) { /* a bad route must not block the write */ }
    }
    for (const rec of list) {
      const stored = storedById.get(String(rec.id));
      if (!stored) continue;
      if (stored.isNextDelivery !== true) continue; // nothing to protect
      if (!_nextFlagActive(stored)) continue;       // finished stop — clearing is correct
      if (isOlderDeliverySnapshot(rec, stored)) skipped.add(String(rec.id));
    }
    if (skipped.size > 0) {
      console.warn(`[offlineDB] version gate skipped ${skipped.size} stale next-stop clear(s) — incoming snapshot is older than stored`);
    }
  } catch (err) {
    console.warn('[offlineDB] filterStaleNextFlagClears failed (clears allowed):', err?.message || err);
  }
  return skipped;
};

const _guardDeliveryRecord = async (storeName, record) => {
  if (storeName !== STORES.DELIVERIES || !record?.id) return record;
  let out = _enforceTerminalNextFlag(record);
  const guard = await _getDeliveryFlagGuard();
  if (!guard) return out;
  try { return guard(out) || out; } catch (_) { return out; }
};

// WRITE GATEWAY GUARD (owner spec Nov 6 2026): a partial AppUser write (no
// user_id / user_name) is exactly how thousands of junk rows accumulated in the
// app_users store. 38 files write AppUser rows, so the gateway is the only place
// that covers every writer. Nothing legitimate is lost: the server table is the
// source of truth and carries both fields on every record.
const _isJunkAppUser = (r) =>
  !(r && r.id && r.user_id && r.user_id !== 'undefined' && r.user_name && r.user_name !== 'undefined');

const save = async (storeName, record) => {
  if (!record) {
    return { success: false, error: 'No record provided' };
  }
  if (storeName === STORES.APP_USERS && _isJunkAppUser(record)) {
    console.warn('[offlineDB] rejected partial AppUser write', record?.id || '(no id)');
    return { success: false, error: 'partial-app-user-rejected' };
  }
  record = await _guardDeliveryRecord(storeName, record);
  if (storeName === STORES.DELIVERIES && record?.id) {
    try {
      const [kept] = await _restoreStompedNextFlags([record]);
      if (kept) record = kept;
    } catch (_) { /* never block the write */ }
  }

  try {
    // Encrypt PHI records before storing
    const recordToStore = isPHIStore(storeName) ? await encryptRecord(record) : record;

    const db = await openDatabase();
    const transaction = db.transaction([storeName], 'readwrite');
    const store = transaction.objectStore(storeName);
    const keyPath = store.keyPath;
    const normalizedRecord = keyPath && typeof keyPath === 'string' && (recordToStore[keyPath] === undefined || recordToStore[keyPath] === null || recordToStore[keyPath] === '')
      ? { ...recordToStore, [keyPath]: record.id || `${storeName}_${Date.now()}_${Math.random().toString(36).slice(2, 9)}` }
      : recordToStore;

    try {
      return await withTimeout(new Promise((resolve, reject) => {
        const request = store.put(normalizedRecord);
        request.onsuccess = () => resolve({ success: true });
        request.onerror = () => reject(request.error);
        transaction.onabort = () => reject(transaction.error || new Error(`IDB save(${storeName}) aborted`));
      }), IDB_OPERATION_TIMEOUT_MS, `IDB save(${storeName})`);
    } catch (error) {
      try { transaction.abort(); } catch (_) {}
      throw error;
    }
  } catch (error) {
    return { success: false, error: error.message };
  }
};

/**
 * Save multiple records to a store (bulk insert/update)
 * CRITICAL: Deduplicates by ID before saving to prevent duplicates
 */
// PERF: large writes (boot sync, full resync) can push 10,000-30,000+ records
// in a single bulkSave call. One giant IDB transaction holds the readwrite
// lock for the ENTIRE write and fires every onsuccess callback back-to-back on
// the main thread — this blocks all concurrent reads (map renders, stop card
// expansion, the stats/offline-DB-indicator counts) and was the real source of
// recurring app-wide jank during sync, including the indicator sitting at 0
// for several seconds (owner report Oct 6 2026). Chunking + yielding between
// chunks releases the lock and the main thread periodically so reads/renders
// can interleave instead of queueing behind the whole burst.
// Deliveries are PHI: every record is encrypted before it is queued, so a
// 300-record chunk held the store's write lock long enough to starve the reads
// queued behind it (Nov 10 2026 timeout storm). Smaller chunks plus a yield
// between them let readers interleave instead of waiting the lock out.
const BULK_SAVE_CHUNK_SIZE = 300;
const DELIVERY_SAVE_CHUNK_SIZE = 100;

/**
 * TRANSFERRED-STOP WINDOWS — rule retired (owner Dec 16 2026).
 *
 * The Nov 25 2026 rule blanked the delivery window of a transferred stop that
 * was already in hand. The owner replaced it: "make sure the transferred stop
 * ... gets a delivery start time of 5 minutes after the assigned driver's first
 * pickup." That start is resolved once, in dateTransferWindows /
 * transferStopPlacement, so no bulk writer may blank it any more. The gate is
 * kept as a pass-through so every existing call site stays valid.
 */
const _enforceBlankTransferredWindow = (record) => record;

const _protectTransferredDate = async (records, dominantDate = '') => {
  const out = [];
  for (const rec of records) {
    try {
      if (!rec || !rec.id) { out.push(rec); continue; }
      // OWNER REPORT (Dec 4 2026): the note test was too narrow. A stop that was
      // never transferred can still be written with the wrong day by a stale full
      // route snapshot, and a wrong delivery_date hides that stop from every
      // date-filtered list — including the route-finished check, which then set
      // the driver off duty with the stop still to do. A row that is the odd date
      // out in its own batch is exactly that shape, so it gets the same test.
      const _noted = String(rec.delivery_notes || '').includes('Delivery Transferred');
      const _oddDate = !!dominantDate && String(rec.delivery_date || '') !== dominantDate;
      if (!_noted && !_oddDate) { out.push(rec); continue; }
      const stored = await getById(STORES.DELIVERIES, rec.id);
      if (!stored) { out.push(rec); continue; }
      const storedDate = String(stored.delivery_date || '');
      const incomingDate = String(rec.delivery_date || '');
      if (!storedDate || !incomingDate || storedDate === incomingDate) { out.push(rec); continue; }
      // OWNER RULE (Dec 16 2026): "we need to fix that so that it stays on the
      // date it was transferred to." Once a stop carries the transfer note, the
      // date it was transferred TO is authoritative and only another transfer (a
      // write that itself carries the note) may change it. Timestamp arbitration
      // alone let a stale route snapshot from the OLD day flip the moved stop
      // back, which is what bounced the Bonnie Doon PM stop between today and
      // tomorrow three times in a row.
      const _storedNoted = String(stored.delivery_notes || '').includes('Delivery Transferred');
      if (_storedNoted && !_noted) {
        console.warn('[WINDOW-GATE] kept the transferred date', storedDate, 'over', incomingDate, 'on', rec.id, '(writer carried no transfer note)');
        out.push({ ...rec, delivery_date: storedDate });
        continue;
      }
      const storedMs = new Date(stored.updated_date || 0).getTime();
      const incomingMs = new Date(rec.updated_date || 0).getTime();
      if (Number.isFinite(storedMs) && storedMs > incomingMs) {
        console.warn('[WINDOW-GATE] kept stored date', storedDate, 'over stale', incomingDate, 'on', rec.id, _noted ? '(transferred)' : '(odd date in batch)');
        out.push({ ...rec, delivery_date: storedDate });
      } else {
        out.push(rec);
      }
    } catch (_) {
      out.push(rec);
    }
  }
  return out;
};

const bulkSave = async (storeName, records) => {
  if (!records || records.length === 0) {
    return { success: true, count: 0 };
  }
  if (storeName === STORES.APP_USERS) {
    const before = records.length;
    records = records.filter((r) => !_isJunkAppUser(r));
    if (records.length !== before) {
      console.warn(`[offlineDB] dropped ${before - records.length} partial AppUser record(s) from bulk write`);
    }
    if (records.length === 0) {
      return { success: true, count: 0, rejected: before };
    }
  }

  // Apply the locked next-delivery flag to every record in this batch BEFORE the
  // dedupe/diff below (see the guard note above `save`).
  if (storeName === STORES.DELIVERIES) {
    const guard = await _getDeliveryFlagGuard();
    if (guard) {
      try { records = records.map((r) => guard(r) || r); } catch (_) { /* keep originals */ }
    }
    // Finished stops can never be "next" (owner report Nov 2 2026) — see
    // _enforceTerminalNextFlag above.
    try { records = records.map(_enforceTerminalNextFlag); } catch (_) { /* keep originals */ }
    // Stale-snapshot clear protection (owner report Nov 8 2026) — see
    // _restoreStompedNextFlags above.
    try { records = await _restoreStompedNextFlags(records); } catch (_) { /* keep originals */ }
    // Transferred-stop windows are resolved once (5 minutes after the assigned
    // driver's first pickup, owner Dec 16 2026) and are no longer blanked here.
    try { records = records.map(_enforceBlankTransferredWindow); } catch (_) { /* keep originals */ }
    // A STALE SNAPSHOT must never move a transferred stop back to its old date
    // (owner report Nov 25 2026: the stop "disappeared" from tomorrow until the
    // app was refreshed, because a local bulk write carrying the pre-transfer
    // date landed after the move). Keep the newer stored date.
    // The modal delivery_date of THIS batch: a row carrying a different day is the
    // shape that a stale route snapshot produces, so those rows get the stored-date
    // comparison too (reads stay limited to the odd rows, never the whole chunk).
    let _dominantDate = '';
    try {
      const _counts = new Map();
      for (const r of records) {
        const k = String(r?.delivery_date || '');
        if (k) _counts.set(k, (_counts.get(k) || 0) + 1);
      }
      let _best = 0;
      for (const [k, c] of _counts) { if (c > _best) { _best = c; _dominantDate = k; } }
      if (_best < 2) _dominantDate = '';
    } catch (_) { _dominantDate = ''; }
    try { records = await _protectTransferredDate(records, _dominantDate); } catch (_) { /* keep originals */ }
  }

  const isPHI = isPHIStore(storeName);

  // CRITICAL: Deduplicate by ID BEFORE saving (on the original, pre-encryption
  // records — square_catalog_object_id/square_transaction_id fallbacks live
  // on the raw record, not necessarily on the encrypted wrapper).
  // Fall back to square_catalog_object_id or square_transaction_id for records that
  // come directly from the Square API and don't yet have a Base44 entity id.
  const resolveKey = (record) =>
    record?.id ||
    record?.square_catalog_object_id ||
    record?.square_transaction_id ||
    null;

  const uniqueRecords = new Map();
  records.forEach(record => {
    const key = resolveKey(record);
    if (key) {
      uniqueRecords.set(key, record);
    } else {
      console.warn('[OfflineDB] bulkSave: record has no usable key, skipping', record);
    }
  });

  const deduplicatedRecords = Array.from(uniqueRecords.values());
  const duplicatesRemoved = records.length - deduplicatedRecords.length;

  if (duplicatesRemoved > 0) {
    console.warn(`[OfflineDB] bulkSave removed ${duplicatesRemoved} duplicate IDs before saving to ${storeName}`);
  }

  _beginWrite(storeName);
  try {
    let successCount = 0;
    let failedCount = 0;
    let firstError = '';

    const chunkSize = storeName === STORES.DELIVERIES ? DELIVERY_SAVE_CHUNK_SIZE : BULK_SAVE_CHUNK_SIZE;

    // OWNER REPORT (Dec 9 2026): "It is like the IDB only has a partial data set
    // and never updates with the Refresh spinner or offline DB sync button or the
    // background syncs." Every caller of bulkSave ignores its return value, so one
    // failed chunk used to abandon every remaining chunk of the batch AND leave the
    // caller believing the write landed — the store stayed permanently short for
    // that date and no sync could repair it. A chunk is now retried in small
    // sub-batches and the loop always continues, so a slow disk, a quota hiccup or
    // one bad row costs only that row instead of the rest of the date.
    const writeChunk = async (chunk) => {
      const chunkToWrite = (isPHI && isCryptoActive())
        ? await Promise.all(chunk.map(r => encryptRecord(r)))
        : chunk;

      const db = await openDatabase();
      const transaction = db.transaction([storeName], 'readwrite');
      const store = transaction.objectStore(storeName);

      // Fail-fast abort handling: a transaction that auto-aborts (quota,
      // version change) fires onabort — put requests that never started never
      // fire onsuccess/onerror, so without this the chunk would hang until the
      // 8s timeout while HOLDING the per-store write gate.
      const chunkPromise = new Promise((resolve, reject) => {
        const promises = chunkToWrite.map(record => {
          return new Promise((resolve, reject) => {
            const request = store.put(record);
            request.onsuccess = () => {
              successCount++;
              resolve();
            };
            request.onerror = () => reject(request.error);
          });
        });
        transaction.onabort = () => reject(transaction.error || new Error(`IDB bulkSave(${storeName}) transaction aborted`));
        Promise.all(promises).then(resolve, reject);
      });

      try {
        await withTimeout(chunkPromise, IDB_OPERATION_TIMEOUT_MS, `IDB bulkSave(${storeName})`);
      } catch (error) {
        try { transaction.abort(); } catch (_) {}
        throw error;
      }

    };

    for (let i = 0; i < deduplicatedRecords.length; i += chunkSize) {
      const chunk = deduplicatedRecords.slice(i, i + chunkSize);
      // Yield to the event loop between chunks so queued reads get the lock
      // between write transactions instead of timing out behind one long write.
      if (i > 0) await new Promise((r) => setTimeout(r, 0));
      try {
        await writeChunk(chunk);
      } catch (error) {
        const reason = error?.message || String(error);
        firstError = firstError || reason;
        let recovered = 0;
        const retrySize = Math.min(25, chunk.length);
        for (let j = 0; j < chunk.length; j += retrySize) {
          const sub = chunk.slice(j, j + retrySize);
          try {
            await writeChunk(sub);
            recovered += sub.length;
          } catch (subError) {
            failedCount += sub.length;
            firstError = firstError || (subError?.message || String(subError));
          }
          await new Promise((r) => setTimeout(r, 0));
        }
        // warn, not log: production builds strip console.log, and a failed
        // offline write is exactly what has to reach RemoteLogEntry.
        console.warn(`[OfflineDB] bulkSave(${storeName}) chunk ${Math.floor(i / chunkSize) + 1} failed (${reason}) — retried in sub-batches: ${recovered}/${chunk.length} recovered, ${failedCount} failed so far`);
      }
    }

    if (failedCount > 0) {
      console.warn(`[OfflineDB] bulkSave(${storeName}) INCOMPLETE — ${failedCount} of ${deduplicatedRecords.length} record(s) did not reach the store (${firstError})`);
      return { success: false, count: successCount, failed: failedCount, error: firstError };
    }
    return { success: true, count: successCount };
  } catch (error) {
    return { success: false, error: error.message };
  } finally {
    _endWrite(storeName);
  }
};

/**
 * Get all records from a store
 */
/**
 * DATE-SCOPED DELIVERIES READ (owner direction Nov 29 2026).
 *
 * The dashboard boot used to getAll(DELIVERIES) over a store holding up to a
 * YEAR of rows (pruneOldDeliveries keeps 365 days). On slower tablets the PHI
 * decrypt of that many records blew the 6s window and the read silently came
 * back empty — "IDB deliveries read timed out after 6s" on Kingsway.
 *
 * This walks the delivery_date index with a bounded IDBKeyRange instead, so the
 * cost is proportional to the window asked for, not to the whole year. Same
 * write-drain gate, same decrypt, same timeout discipline as getAll — only the
 * candidate set changes. Older rows stay in IDB for the background stats
 * backfill and on-demand admin views.
 */
const getDeliveriesInRange = async (startKey, endKey) => {
  const startedAt = Date.now();
  try {
    if (_activeWritesByStore.has(STORES.DELIVERIES)) {
      const drained = await waitForWritesToDrain(STORES.DELIVERIES, 10000);
      if (!drained) throw new Error('IDB deliveries range read blocked by a stalled write');
    }
    const db = await openDatabase();
    const transaction = db.transaction([STORES.DELIVERIES], 'readonly');
    const index = transaction.objectStore(STORES.DELIVERIES).index('delivery_date');
    const range = IDBKeyRange.bound(String(startKey), String(endKey));

    const records = await withTimeout(new Promise((resolve, reject) => {
      const out = [];
      const request = index.openCursor(range);
      request.onsuccess = (event) => {
        const cursor = event.target.result;
        if (cursor) { out.push(cursor.value); cursor.continue(); }
        else resolve(out);
      };
      request.onerror = () => reject(request.error);
    }), GETALL_TIMEOUT_MS, `IDB deliveries range ${startKey}..${endKey}`);

    const rows = records.filter(Boolean);
    const decrypted = await withTimeout(
      decryptRecords(rows),
      GETALL_TIMEOUT_MS,
      'decryptRecords(deliveries range)'
    );
    const scoped = scopeRowsToMode(STORES.DELIVERIES, decrypted);
    console.log(`[OfflineDB] deliveries ${startKey}..${endKey}: ${scoped.length} rows in ${Date.now() - startedAt}ms`);
    return scoped;
  } catch (error) {
    console.warn(`[OfflineDB] getDeliveriesInRange(${startKey}..${endKey}) failed: ${error.message}`);
    return [];
  }
};

const GETALL_TIMEOUT_MS = 6000;

const withTimeout = (promise, ms, label = 'operation') =>
  Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
    ),
  ]);

// PERF (Oct 9 2026 deep dive): targeted batch read by primary key. Unlike
// getAll it skips the write-drain gate and decrypts ONLY the requested rows
// instead of materializing the whole store — used by the driver-location
// freshness guards that used to getAll(APP_USERS) on every 2-min poll + WS
// location event.
const getByIds = async (storeName, ids) => {
  const wanted = [...new Set((ids || []).filter(Boolean).map(String))];
  if (!wanted.length) return [];
  try {
    const db = await openDatabase();
    const transaction = db.transaction([storeName], 'readonly');
    const store = transaction.objectStore(storeName);
    const rows = await Promise.all(wanted.map((id) => new Promise((resolve) => {
      const req = store.get(id);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    })));
    const raw = rows.filter(Boolean);
    const hydrated = isPHIStore(storeName) ? await decryptRecords(raw) : raw;
    return scopeRowsToMode(storeName, hydrated);
  } catch {
    return [];
  }
};

// ── SCOPED READS (owner spec Nov 30 2026) ──────────────────────────────────
// The dashboard used to getAll(PATIENTS) and getAll(PAYROLL) on every boot and
// every refresh event. Those two full scans were the 6s IDB timeouts at 6:26 PM
// (patients + payroll), so the owner set the scope:
//   • patients: ONLY the patients that belong to the deliveries in scope —
//     the selected date, all drivers (or one driver when a driver filter is on).
//     That is the least data that still feeds the sidebar, the map and the
//     patient search, so no full scan is ever needed.
//   • payroll:  ONLY the selected driver's records for the pay period that
//     covers the selected date (what the sidebar and bottom tab show).
// Both use indexes that already exist (deliveries.delivery_date / date_driver,
// payroll.driver_id) and decrypt only the rows returned.

// Patients for an arbitrary delivery set already in hand.
const getPatientsForDeliveries = async (deliveries) => {
  try {
    const ids = [...new Set((deliveries || []).map((d) => d && d.patient_id).filter(Boolean))];
    if (!ids.length) return [];
    return await getByIds(STORES.PATIENTS, ids);
  } catch {
    return [];
  }
};

// Patients for one date's deliveries (all drivers unless driverId is given).
const getPatientsForDate = async (dateKey, driverId = null) => {
  if (!dateKey) return [];
  try {
    const deliveries = driverId
      ? await getByCompoundIndex(STORES.DELIVERIES, 'date_driver', [dateKey, String(driverId)])
      : await getByIndex(STORES.DELIVERIES, 'delivery_date', dateKey);
    return await getPatientsForDeliveries(deliveries);
  } catch {
    return [];
  }
};

// One driver's payroll row for the period covering dateKey (null when none).
const getPayrollForDriverPeriod = async (driverId, dateKey) => {
  if (!driverId || !dateKey) return null;
  try {
    const rows = await getByIndex(STORES.PAYROLL, 'driver_id', String(driverId));
    return (rows || []).find((p) => p && p.pay_period_start <= dateKey && p.pay_period_end >= dateKey) || null;
  } catch {
    return null;
  }
};

const getAll = async (storeName) => {
  try {
    // If write transactions are in progress (boot sync, pull-to-sync), wait
    // for them to drain before reading — a readwrite transaction holds the
    // IDB lock and blocks ALL reads, so the 6s getAll timeout would fire
    // simultaneously across every store during a write burst.
    if (_activeWritesByStore.has(storeName)) {
      const drained = await waitForWritesToDrain(storeName, 10000);
      if (!drained) throw new Error(`IDB getAll(${storeName}) blocked by a stalled write`);
    }
    const db = await openDatabase();
    const transaction = db.transaction([storeName], 'readonly');
    const store = transaction.objectStore(storeName);

    const records = await withTimeout(new Promise((resolve, reject) => {
      const request = store.getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }), GETALL_TIMEOUT_MS, `IDB getAll(${storeName})`);

    if (isPHIStore(storeName)) {
      const decrypted = await withTimeout(
        decryptRecords(records),
        GETALL_TIMEOUT_MS,
        `decryptRecords(${storeName})`
      );
      return scopeRowsToMode(storeName, decrypted);
    }
    return scopeRowsToMode(storeName, records);
  } catch (error) {
    console.warn(`[OfflineDB] getAll(${storeName}) failed: ${error.message}`);
    return [];
  }
};

/**
 * STRICT variant of getAll: on any failure (open timeout, write-drain stall,
 * getAll timeout, decrypt timeout) it REJECTS instead of silently resolving [].
 *
 * WHY THIS EXISTS (owner report, Sep 30 2026): the Square COD page rebuilds its
 * lists from IDB right after the sync's heavy write burst. On the owner's tablet,
 * getAll() on the big PHI stores didn't finish inside the 6s window (slower
 * storage + AES decrypt of thousands of records + the write-drain wait), so the
 * catch swallowed the timeout and returned []. The page then set every list —
 * deliveries, transactions, catalog, reconcile — to EMPTY. Same APK on the phone
 * finished the read in time and kept everything. Silent-[] reads must NEVER
 * feed a UI that treats [] as real data: use getAllStrict and handle the
 * rejection by keeping the current state.
 */
const getAllStrict = async (storeName) => {
  // Same write-drain discipline as getAll (a readwrite transaction holds the
  // IDB lock and blocks reads), but a stall REJECTS instead of returning [].
  if (_activeWritesByStore.has(storeName)) {
    const drained = await waitForWritesToDrain(storeName, 10000);
    if (!drained) throw new Error(`IDB getAllStrict(${storeName}) blocked by a stalled write`);
  }
  const db = await openDatabase();
  const transaction = db.transaction([storeName], 'readonly');
  const store = transaction.objectStore(storeName);

  const records = await withTimeout(new Promise((resolve, reject) => {
    const request = store.getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }), GETALL_TIMEOUT_MS, `IDB getAllStrict(${storeName})`);

  if (isPHIStore(storeName)) {
    const decrypted = await withTimeout(
      decryptRecords(records),
      GETALL_TIMEOUT_MS,
      `decryptRecords(${storeName}) [strict]`
    );
    return scopeRowsToMode(storeName, decrypted);
  }
  return scopeRowsToMode(storeName, records);
};

/**
 * Get records by index query
 */
const getByIndex = async (storeName, indexName, value) => {
  try {
    const db = await openDatabase();
    const transaction = db.transaction([storeName], 'readonly');
    const store = transaction.objectStore(storeName);
    const index = store.index(indexName);

    return await withTimeout(new Promise((resolve, reject) => {
      const request = index.getAll(value);
      request.onsuccess = async () => {
        const results = request.result;
        if (isPHIStore(storeName)) {
          resolve(scopeRowsToMode(storeName, await decryptRecords(results)));
        } else {
          resolve(scopeRowsToMode(storeName, results));
        }
      };
      request.onerror = () => reject(request.error);
    }), GETALL_TIMEOUT_MS, `IDB getByIndex(${storeName}.${indexName})`);
  } catch (error) {
    return [];
  }
};

/**
 * Get records whose index value falls inside [lower, upper].
 * Used to read one year of payroll by pay_period_start instead of the whole
 * store (owner spec Nov 30 2026: the payroll page only needs the current year's
 * periods, the sidebar only the period covering the selected date).
 */
const getRecordsInIndexRange = async (storeName, indexName, lower, upper) => {
  try {
    const db = await openDatabase();
    const transaction = db.transaction([storeName], 'readonly');
    const store = transaction.objectStore(storeName);
    const index = store.index(indexName);
    const range = IDBKeyRange.bound(lower, upper);
    return await withTimeout(new Promise((resolve, reject) => {
      const request = index.getAll(range);
      request.onsuccess = async () => {
        const results = request.result;
        if (isPHIStore(storeName)) {
          resolve(scopeRowsToMode(storeName, await decryptRecords(results)));
        } else {
          resolve(scopeRowsToMode(storeName, results));
        }
      };
      request.onerror = () => reject(request.error);
    }), GETALL_TIMEOUT_MS, `IDB getRecordsInIndexRange(${storeName}.${indexName})`);
  } catch (error) {
    return [];
  }
};

/**
 * Get records by compound index (e.g., date + driver)
 */
const getByCompoundIndex = async (storeName, indexName, values) => {
  try {
    const db = await openDatabase();
    const transaction = db.transaction([storeName], 'readonly');
    const store = transaction.objectStore(storeName);
    const index = store.index(indexName);

    return await withTimeout(new Promise((resolve, reject) => {
      const request = index.getAll(values);
      request.onsuccess = async () => {
        const results = request.result;
        if (isPHIStore(storeName)) {
          resolve(await decryptRecords(results));
        } else {
          resolve(results);
        }
      };
      request.onerror = () => reject(request.error);
    }), GETALL_TIMEOUT_MS, `IDB getByCompoundIndex(${storeName}.${indexName})`);
  } catch (error) {
    return [];
  }
};

/**
 * Get records by date (shorthand for getByIndex with delivery_date)
 */
const getByDate = async (storeName, dateStr) => {
  return getByIndex(storeName, 'delivery_date', dateStr);
};

/**
 * Deliveries in a [fromDate, toDate] range via the delivery_date index —
 * date-range consumers (stats loaders, finance windows) were getAll()-ing the
 * ENTIRE multi-month store and filtering in memory (owner rule, Oct 16 2026).
 */
const getDeliveriesByDateRange = async (fromDate, toDate) => {
  try {
    if (!fromDate || !toDate) return [];
    const db = await openDatabase();
    const transaction = db.transaction([STORES.DELIVERIES], 'readonly');
    const index = transaction.objectStore(STORES.DELIVERIES).index('delivery_date');
    return await withTimeout(new Promise((resolve, reject) => {
      const request = index.getAll(IDBKeyRange.bound(fromDate, toDate));
      request.onsuccess = async () => {
        const results = request.result;
        const hydrated = isPHIStore(STORES.DELIVERIES) ? await decryptRecords(results) : results;
        resolve(scopeRowsToMode(STORES.DELIVERIES, hydrated));
      };
      request.onerror = () => reject(request.error);
    }), GETALL_TIMEOUT_MS, `IDB getDeliveriesByDateRange(${fromDate}..${toDate})`);
  } catch (error) {
    return [];
  }
};

/**
 * Deliveries over a long span, read ONE CALENDAR MONTH AT A TIME through the
 * delivery_date index (owner directive Dec 1 2026: "reports that need more than
 * a 30-day window ... can it just read chunks like one month at a time").
 * A report that needs a year used to open one giant read over the whole store,
 * decrypt every row inside a single 6s budget and time out on tablets; here each
 * month is its own small indexed read, the loop yields to the main thread between
 * chunks so the UI keeps painting, and a slow month only loses that month.
 */
const getDeliveriesChunkedByMonth = async (months = 12, onChunk = null) => {
  const span = Math.min(24, Math.max(1, Number(months) || 12));
  const key = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const now = new Date();
  const all = [];
  for (let i = span - 1; i >= 0; i -= 1) {
    const start = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const end = new Date(now.getFullYear(), now.getMonth() - i + 1, 0);
    let rows = [];
    try {
      rows = await getDeliveriesByDateRange(key(start), key(end));
    } catch (error) {
      console.warn('[OfflineDB] month chunk failed:', key(start), error?.message || error);
      rows = [];
    }
    if (Array.isArray(rows) && rows.length) {
      all.push(...rows);
      if (onChunk) { try { onChunk(rows); } catch (_) { /* consumer error must not stop the sweep */ } }
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return all;
};

/**
 * Deliveries from the last `days` days, read through the delivery_date index.
 * OWNER DIRECTIVE (Dec 1 2026): "for the stores and dispatchers let's index it
 * to the last 30 days for the reads instead of read all". Store dashboards and
 * dispatcher views were getAll()-ing the WHOLE deliveries store, which keeps a
 * full year of PHI, so a 6s read timed out on The-Tablet (10 timeouts) and the
 * Londonderry Surface (5) during the 1-2 PM hour. Every caller below only ever
 * needed the current route or the visible window, so it now walks the date index
 * from today-30d forward: no full scan, no decrypting a year of rows.
 * Falls back to the date range the store already knows how to read.
 */
const getRecentDeliveries = async (days = 30) => {
  try {
    const span = Math.max(1, Number(days) || 30);
    const now = new Date();
    const from = new Date(now.getTime() - span * 24 * 60 * 60 * 1000);
    const key = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const rows = await getDeliveriesByDateRange(key(from), key(now));
    return Array.isArray(rows) ? rows : [];
  } catch (error) {
    console.warn('[OfflineDB] getRecentDeliveries failed:', error?.message || error);
    return [];
  }
};

/**
 * Get all deliveries sorted by delivery_date in descending order (most recent first)
 */
const getDeliveriesSortedByDate = async (limit = null) => {
  try {
    const db = await openDatabase();
    const transaction = db.transaction([STORES.DELIVERIES], 'readonly');
    const store = transaction.objectStore(STORES.DELIVERIES);
    const index = store.index('delivery_date');

    return new Promise((resolve, reject) => {
      const results = [];
      const request = index.openCursor(null, 'prev'); // 'prev' for descending order

      request.onsuccess = async (event) => {
        const cursor = event.target.result;
        if (cursor) {
          // Demo mode never sees a real stop here either.
          if (!isDemoModeActiveSync() || cursor.value?.is_demo === true) results.push(cursor.value);
          if (limit && results.length >= limit) {
            resolve(await decryptRecords(results));
            return;
          }
          cursor.continue();
        } else {
          resolve(await decryptRecords(results));
        }
      };
      request.onerror = () => reject(request.error);
    });
  } catch (error) {
    return [];
  }
};

/**
 * Clear all data from a store
 */
const clearStore = async (storeName) => {
  // LEAK FIX (owner spec Oct 14 2026): the old clearStore had NO timeout and NO
  // onabort handler — if the clear transaction aborted (quota, version change,
  // auto-abort), neither onsuccess nor onerror fired, the promise never
  // settled, and _endWrite never ran: the write gate was stuck OPEN forever,
  // making every subsequent read on the device wait 10s, fail, and fall back
  // to server reads (store-PC permanent-stall pattern). Now: fail-fast abort,
  // operation timeout, and a guaranteed gate release.
  _beginWrite(storeName);
  let transaction = null;
  try {
    const db = await openDatabase();
    transaction = db.transaction([storeName], 'readwrite');
    const store = transaction.objectStore(storeName);

    const result = await withTimeout(new Promise((resolve, reject) => {
      const request = store.clear();
      request.onsuccess = () => resolve({ success: true });
      request.onerror = () => reject(request.error);
      transaction.onabort = () => reject(transaction.error || new Error(`IDB clear(${storeName}) aborted`));
    }), IDB_OPERATION_TIMEOUT_MS, `IDB clear(${storeName})`);
    return result;
  } catch (error) {
    try { if (transaction) transaction.abort(); } catch (_) {}
    return { success: false, error: error?.message || String(error) };
  } finally {
    _endWrite(storeName);
  }
};

const replaceAllRecords = async (storeName, records = []) => {
  try {
    // CRITICAL: Never clear the store if records is empty — that would wipe offline data
    // on a failed/empty API response. Only clear when we have confirmed fresh data.
    if (!records || records.length === 0) {
      console.warn(`[OfflineDB] replaceAllRecords: received 0 records for ${storeName} — skipping clear to prevent data loss`);
      return { success: true, count: 0 };
    }
    
    // UPSERT-FIRST strategy: Write all new records BEFORE pruning old ones.
    // This guarantees the store is never empty mid-sync, preventing the UI
    // from reading an empty dataset during a concurrent offline DB read
    // (e.g. from a realtime event or intermediate render in syncOnFilterChange).
    const writeResult = await bulkSave(storeName, records);
    if (!writeResult.success) return writeResult;
    
    // Prune: delete local records that are NOT in the incoming set.
    // Only delete confirmed records (skip temp_ prefixed local-only IDs).
    const incomingIds = new Set(
      records.filter(r => r?.id && !r.id.startsWith('temp_')).map(r => r.id)
    );
    const allExisting = await getAll(storeName);
    const toDelete = allExisting.filter(r => r?.id && !r.id.startsWith('temp_') && !incomingIds.has(r.id));
    if (toDelete.length > 0) {
      await Promise.all(toDelete.map(r => deleteRecord(storeName, r.id).catch(() => {})));
    }
    
    return { success: true, count: records.length };
  } catch (error) {
    return { success: false, error: error.message };
  }
};

const replaceRecordsByIndex = async (storeName, indexName, indexValue, records = []) => {
  try {
    // Encrypt PHI records before storing
    const isPHI = isPHIStore(storeName);
    let recordsToProcess = records || [];
    if (isPHI && isCryptoActive()) {
      recordsToProcess = await Promise.all(recordsToProcess.map(r => encryptRecord(r)));
    }

    const db = await openDatabase();
    const transaction = db.transaction([storeName], 'readwrite');
    const store = transaction.objectStore(storeName);
    const index = store.index(indexName);

    await new Promise((resolve, reject) => {
      const request = index.openCursor(IDBKeyRange.only(indexValue));
      request.onsuccess = (event) => {
        const cursor = event.target.result;
        if (cursor) {
          cursor.delete();
          cursor.continue();
        } else {
          resolve();
        }
      };
      request.onerror = () => reject(request.error);
    });

    // Dedup by ID using original records, then map to processed (encrypted) records
    const uniqueOriginals = new Map();
    (records || []).forEach((record) => {
      if (record?.id) uniqueOriginals.set(record.id, record);
    });
    // Build a map of id -> encrypted record
    const encryptedMap = new Map();
    recordsToProcess.forEach((record, idx) => {
      const origId = (records || [])[idx]?.id || record?.id;
      if (origId) encryptedMap.set(origId, record);
    });
    const deduplicatedRecords = Array.from(uniqueOriginals.keys()).map(id => encryptedMap.get(id)).filter(Boolean);
    for (const record of deduplicatedRecords) {
      await new Promise((resolve, reject) => {
        const putRequest = store.put(record);
        putRequest.onsuccess = () => resolve();
        putRequest.onerror = () => reject(putRequest.error);
      });
    }

    await new Promise((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });

    return { success: true, count: deduplicatedRecords.length };
  } catch (error) {
    return { success: false, error: error.message };
  }
};

/**
 * Get sync status for an entity
 */
const getSyncStatus = async (entityName) => {
  try {
    const db = await openDatabase();
    const transaction = db.transaction([STORES.SYNC_STATUS], 'readonly');
    const store = transaction.objectStore(STORES.SYNC_STATUS);

    return new Promise((resolve, reject) => {
      const request = store.get(entityName);
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error);
    });
  } catch (error) {
    return null;
  }
};

/**
 * Update sync status for an entity
 * CRITICAL: Preserves existing fields and merges with new status
 */
const updateSyncStatus = async (entityName, status) => {
  try {
    const db = await openDatabase();
    const transaction = db.transaction([STORES.SYNC_STATUS], 'readwrite');
    const store = transaction.objectStore(STORES.SYNC_STATUS);

    // CRITICAL: Get existing record first to preserve lastFullSync
    const existingRecord = await new Promise((resolve) => {
      const getRequest = store.get(entityName);
      getRequest.onsuccess = () => resolve(getRequest.result || {});
      getRequest.onerror = () => resolve({});
    });

    const syncRecord = {
      ...existingRecord, // Preserve existing fields like lastFullSync
      entity: entityName,
      lastSyncTime: Date.now(),
      lastSyncDate: new Date().toISOString(),
      recordCount: status.recordCount || existingRecord.recordCount || 0,
      status: status.status || 'synced',
      // CRITICAL: Include lastSync and lastFullSync if provided
      lastSync: status.lastSync || new Date().toISOString(),
      ...(status.lastFullSync && { lastFullSync: status.lastFullSync })
    };

    return new Promise((resolve, reject) => {
      const request = store.put(syncRecord);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  } catch (error) {
    console.error('[OfflineDB] updateSyncStatus error:', error);
  }
};

/**
 * Check if initial sync is needed
 */
const needsInitialSync = async (entityName) => {
  const syncStatus = await getSyncStatus(entityName);
  if (!syncStatus) return true;
  const daysSinceSync = (Date.now() - syncStatus.lastSyncTime) / (1000 * 60 * 60 * 24);
  if (daysSinceSync > 7) return true;
  return false;
};

/**
 * Count records in a store WITHOUT materializing or decrypting them.
 * getAll() decrypts + JSON.parses every record (thousands of encrypted PHI
 * records) just to read .length — the stats card / sync indicator doing this
 * across 7 stores was blocking reads for seconds and starving the UI (map +
 * card jank, indicator showing 0 for 10-20s, Oct 6 2026). IDB count() is
 * metadata-only and runs in milliseconds.
 */
/**
 * Count deliveries by date bucket (past / today / future) WITHOUT decrypting
 * anything — walks the delivery_date index with a key-only cursor and counts.
 * IDB-first refactor (Oct 22 2026): replaces the old getAll(STORES.DELIVERIES)
 * full-store decrypt that the sync indicator ran on every sync cycle.
 */
const countDeliveryDateBuckets = async (todayStr) => {
  const buckets = { past: 0, today: 0, future: 0 };
  try {
    const db = await openDatabase();
    const transaction = db.transaction([STORES.DELIVERIES], 'readonly');
    const index = transaction.objectStore(STORES.DELIVERIES).index('delivery_date');
    await new Promise((resolve, reject) => {
      const request = index.openKeyCursor();
      request.onsuccess = (event) => {
        const cursor = event.target.result;
        if (cursor) {
          const d = String(cursor.key || '');
          if (d && d !== 'undefined' && d !== 'null') {
            if (!todayStr || d < todayStr) buckets.past++;
            else if (d === todayStr) buckets.today++;
            else buckets.future++;
          }
          cursor.continue();
        } else {
          resolve();
        }
      };
      request.onerror = () => reject(request.error);
    });
    return buckets;
  } catch (error) {
    console.warn('[OfflineDB] countDeliveryDateBuckets failed:', error.message);
    return buckets;
  }
};

/**
 * Calendar day flags (owner report Oct 23 2026: dashboard calendar red/green
 * dots only worked for the selected date after the v1.9.26 lazy-load boot —
 * in-memory deliveries now hold only the selected date's slice). Single pass
 * over the delivery_date index limited to the visible month's key range, so
 * only that month's records are decrypted — NOT a whole-store getAll. Returns
 * { 'YYYY-MM-DD': { hasAny, hasCompleted, hasFailed } }.
 */
const getDeliveryCalendarFlags = async (fromStr, toStr, driverId = null, storeIds = null) => {
  const flags = {};
  const storeSet = Array.isArray(storeIds) && storeIds.length > 0 ? new Set(storeIds) : null;
  try {
    const db = await openDatabase();
    const transaction = db.transaction([STORES.DELIVERIES], 'readonly');
    const index = transaction.objectStore(STORES.DELIVERIES).index('delivery_date');
    const range = IDBKeyRange.bound(fromStr, toStr);
    await withTimeout(new Promise((resolve, reject) => {
      const request = index.openCursor(range);
      request.onsuccess = (event) => {
        const cursor = event.target.result;
        if (!cursor) { resolve(); return; }
        const d = cursor.value;
        const ds = String(cursor.key || '');
        // Demo mode: calendar dots must describe the demo week, never real stops.
        if (isDemoModeActiveSync() && d && d.is_demo !== true) { cursor.continue(); return; }
        if (ds && d && d.driver_id
            && (!driverId || d.driver_id === driverId)
            && (!storeSet || storeSet.has(d.store_id))) {
          const f = flags[ds] || (flags[ds] = { hasAny: false, hasCompleted: false, hasFailed: false });
          f.hasAny = true;
          if (d.status === 'completed') f.hasCompleted = true;
          if (d.status === 'failed') f.hasFailed = true;
        }
        cursor.continue();
      };
      request.onerror = () => reject(request.error);
    }), IDB_OPERATION_TIMEOUT_MS * 4, 'IDB getDeliveryCalendarFlags');
  } catch (error) {
    console.warn('[OfflineDB] getDeliveryCalendarFlags failed:', error.message);
  }
  return flags;
};

const countStore = async (storeName) => {
  try {
    const db = await openDatabase();
    const transaction = db.transaction([storeName], 'readonly');
    const request = transaction.objectStore(storeName).count();
    return await withTimeout(new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result || 0);
      request.onerror = () => reject(request.error);
    }), IDB_OPERATION_TIMEOUT_MS, `IDB count(${storeName})`);
  } catch (error) {
    console.warn(`[OfflineDB] count(${storeName}) failed:`, error.message);
    return 0;
  }
};

/**
 * Get database statistics
 * CRITICAL: Always return valid stats object, never null
 */
// ── Batched stats snapshot (owner report Nov 10 2026) ───────────────────────
// getStats used to open ~15 separate readonly transactions (8 counts + 6 sync
// rows) while a sync pull or a write burst was draining, so every one of them
// queued behind the writer and tripped its 6s timeout. One readonly
// transaction answers all of them at once, and if a write burst is still in
// flight we serve the last snapshot instead of competing with it.
let _lastStatsSnapshot = null;
// PERSISTED LAST-GOOD SNAPSHOT (Kingsway tablet, owner report Nov 19 2026): on a bloated
// local DB the single-txn snapshot can time out on EVERY refresh, so the stats panel kept
// falling back to neutral defaults (all zeros) and read as blank. The last good snapshot is
// now written to localStorage and hydrated at startup, so a timeout serves real numbers from
// the previous successful read instead of zeros, even on a cold boot.
const STATS_SNAPSHOT_STORAGE_KEY = 'rx_stats_snapshot_v1';
const _persistStatsSnapshot = (snapshot) => {
  if (typeof localStorage === 'undefined' || !snapshot) return;
  try { localStorage.setItem(STATS_SNAPSHOT_STORAGE_KEY, JSON.stringify(snapshot)); } catch (_) {}
};
const _hydrateStatsSnapshot = () => {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(STATS_SNAPSHOT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && parsed.patients ? parsed : null;
  } catch (_) { return null; }
};
try { _lastStatsSnapshot = _hydrateStatsSnapshot(); } catch (_) {}
// TIMEOUT COOLDOWN (owner report Nov 14 2026): when the single-txn snapshot
// timed out, getStats fell straight into 15 parallel per-store reads that
// queued behind the SAME blocked writer and timed out too — a 32s stall with
// nine dead transactions (Sharuk's Windows PC, Oct/Nov logs). A timed-out
// snapshot now serves the cached snapshot and refuses to re-enter either read
// path until the cooldown expires.
const STATS_FAILURE_COOLDOWN_MS = 15000;
let _statsBlockedUntil = 0;
let _statsInFlight = null;

const isStatsTimeoutError = (error) => /timed out|timeout/i.test(String(error?.message || ''));

const _defaultStats = () => ({
  patients: { count: 0, lastSync: 'Never' },
  deliveries: { count: 0, lastSync: 'Never' },
  appUsers: { count: 0, lastSync: 'Never' },
  cities: { count: 0, lastSync: 'Never' },
  stores: { count: 0, lastSync: 'Never' },
  companies: { count: 0, lastSync: 'Never' },
  squareTransactions: { count: 0, lastSync: 'Never' },
  driverOverviewStats: { count: 0, lastSync: 'Never' }
});

const _readStatsSnapshot = async () => {
  const db = await openDatabase();
  const countStores = [
    STORES.PATIENTS, STORES.DELIVERIES, STORES.APP_USERS, STORES.CITIES,
    STORES.STORES, STORES.COMPANIES, STORES.SQUARE_TRANSACTIONS,
    STORES.DRIVER_OVERVIEW_STATS,
  ];
  const syncNames = ['Patient', 'Delivery', 'AppUser', 'City', 'Store', 'Company', 'SquareTransaction'];
  const transactions = [...countStores, STORES.SYNC_STATUS];
  const txn = db.transaction(transactions, 'readonly');
  const counts = {};
  const syncRows = {};
  return await withTimeout(new Promise((resolve, reject) => {
    txn.oncomplete = () => resolve({ counts, syncRows });
    txn.onerror = () => reject(txn.error || new Error('stats txn error'));
    txn.onabort = () => reject(txn.error || new Error('stats txn aborted'));
    for (const storeName of countStores) {
      try {
        const request = txn.objectStore(storeName).count();
        request.onsuccess = () => { counts[storeName] = request.result || 0; };
      } catch (_) { counts[storeName] = 0; }
    }
    const statusStore = txn.objectStore(STORES.SYNC_STATUS);
    for (const name of syncNames) {
      try {
        const request = statusStore.get(name);
        request.onsuccess = () => { syncRows[name] = request.result || null; };
      } catch (_) { syncRows[name] = null; }
    }
  // Counts over a bloated store are pure metadata reads but still O(n), and the Kingsway
  // tablet routinely needs longer than the standard 8s op timeout while a sync pull drains.
  // A longer budget is safe now that a timeout serves the persisted last-good snapshot.
  }), Math.max(15000, IDB_OPERATION_TIMEOUT_MS), 'IDB stats snapshot (single txn)');
};

const getStats = async () => {
  try {
    // PERF: countStore (metadata-only) instead of getAll — the old full
    // getAll on 7 stores decrypted + parsed every record (tens of thousands)
    // every time the sync indicator refreshed, starving the main thread.
    // BUSY GATE: never fight an in-flight write burst for the lock (this is
    // cosmetic UI data). Give the writer 1.5s to commit; if it is still busy,
    // answer from the last snapshot instead of queuing 15 doomed reads.
    const deliveriesBusy = (_activeWritesByStore.get(STORES.DELIVERIES) || 0) > 0;
    if (deliveriesBusy) {
      const drained = await waitForWritesToDrain(STORES.DELIVERIES, 1500).catch(() => false);
      if (!drained && _lastStatsSnapshot) return _lastStatsSnapshot;
    }

    // Cooldown: a recent timeout means the writer lock is still choked. Serve
    // the last snapshot (or neutral defaults if this is a cold boot) instead of
    // queuing more doomed reads behind it.
    if (_statsBlockedUntil > Date.now()) {
      if (_lastStatsSnapshot) return _lastStatsSnapshot;
      return _defaultStats();
    }

    let counts = {};
    let syncRows = {};
    try {
      // Single-flight: concurrent dashboard/sync-indicator refreshes share one
      // transaction instead of stacking their own.
      if (!_statsInFlight) {
        _statsInFlight = _readStatsSnapshot();
        _statsInFlight.catch(() => {}).finally(() => { _statsInFlight = null; });
      }
      const snapshot = await _statsInFlight;
      counts = snapshot.counts || {};
      syncRows = snapshot.syncRows || {};
    } catch (snapshotError) {
      if (isStatsTimeoutError(snapshotError)) {
        _statsBlockedUntil = Date.now() + STATS_FAILURE_COOLDOWN_MS;
        console.warn('[OfflineDB] stats snapshot timed out — serving ' + (_lastStatsSnapshot ? 'cached snapshot' : 'neutral defaults') + ' for ' + Math.round(STATS_FAILURE_COOLDOWN_MS / 1000) + 's (per-store fan-out skipped)');
        return _lastStatsSnapshot || _defaultStats();
      }
      console.warn('[OfflineDB] stats snapshot failed, using per-store fallback:', snapshotError?.message);
      const [patients, deliveries, appUsers, cities, stores, companies, squareTx, driverStats, patientSync, deliverySync, appUserSync, citySync, storeSync, companySync, squareTxSync] = await Promise.all([
        countStore(STORES.PATIENTS),
        countStore(STORES.DELIVERIES),
        countStore(STORES.APP_USERS),
        countStore(STORES.CITIES),
        countStore(STORES.STORES),
        countStore(STORES.COMPANIES),
        countStore(STORES.SQUARE_TRANSACTIONS),
        countStore(STORES.DRIVER_OVERVIEW_STATS),
        getSyncStatus('Patient'),
        getSyncStatus('Delivery'),
        getSyncStatus('AppUser'),
        getSyncStatus('City'),
        getSyncStatus('Store'),
        getSyncStatus('Company'),
        getSyncStatus('SquareTransaction')
      ]);
      counts = {
        [STORES.PATIENTS]: patients, [STORES.DELIVERIES]: deliveries, [STORES.APP_USERS]: appUsers,
        [STORES.CITIES]: cities, [STORES.STORES]: stores, [STORES.COMPANIES]: companies,
        [STORES.SQUARE_TRANSACTIONS]: squareTx, [STORES.DRIVER_OVERVIEW_STATS]: driverStats,
      };
      syncRows = {
        Patient: patientSync, Delivery: deliverySync, AppUser: appUserSync, City: citySync,
        Store: storeSync, Company: companySync, SquareTransaction: squareTxSync,
      };
    }

    const patients = counts[STORES.PATIENTS] || 0;
    const deliveries = counts[STORES.DELIVERIES] || 0;
    const appUsers = counts[STORES.APP_USERS] || 0;
    const cities = counts[STORES.CITIES] || 0;
    const stores = counts[STORES.STORES] || 0;
    const companies = counts[STORES.COMPANIES] || 0;
    const squareTx = counts[STORES.SQUARE_TRANSACTIONS] || 0;
    const driverStats = counts[STORES.DRIVER_OVERVIEW_STATS] || 0;
    const patientSync = syncRows.Patient;
    const deliverySync = syncRows.Delivery;
    const appUserSync = syncRows.AppUser;
    const citySync = syncRows.City;
    const storeSync = syncRows.Store;
    const companySync = syncRows.Company;
    const squareTxSync = syncRows.SquareTransaction;

    const result = {
      patients: {
        count: patients || 0,
        lastSync: patientSync?.lastSync || patientSync?.lastSyncDate || 'Never'
      },
      deliveries: {
        count: deliveries || 0,
        lastSync: deliverySync?.lastSync || deliverySync?.lastSyncDate || 'Never'
      },
      appUsers: {
        count: appUsers || 0,
        lastSync: appUserSync?.lastSync || appUserSync?.lastSyncDate || 'Never'
      },
      cities: {
        count: cities || 0,
        lastSync: citySync?.lastSync || citySync?.lastSyncDate || 'Never'
      },
      stores: {
        count: stores || 0,
        lastSync: storeSync?.lastSync || storeSync?.lastSyncDate || 'Never'
      },
      companies: {
        count: companies || 0,
        lastSync: companySync?.lastSync || companySync?.lastSyncDate || 'Never'
      },
      squareTransactions: {
        count: squareTx || 0,
        lastSync: squareTxSync?.lastSync || squareTxSync?.lastSyncDate || 'Never'
      },
      driverOverviewStats: {
        count: driverStats || 0,
        lastSync: deliverySync?.lastSync || deliverySync?.lastSyncDate || 'Never'
      }
    };
    result.rawSyncStatus = syncRows;
    _lastStatsSnapshot = result;
    _persistStatsSnapshot(result);
    return result;
  } catch (error) {
    // A timeout here means the per-store fallback also lost the lock race:
    // back off so the next refresh does not stack another 15 reads.
    if (isStatsTimeoutError(error)) {
      _statsBlockedUntil = Date.now() + STATS_FAILURE_COOLDOWN_MS;
      if (_lastStatsSnapshot) return _lastStatsSnapshot;
    }
    console.error('[OfflineDB] Error retrieving stats:', error);
    // CRITICAL: Return default stats structure instead of null
    return _defaultStats();
  }
};

/**
 * Add a pending mutation to the queue
 */
const addPendingMutation = async (mutation) => {
  try {
    const db = await openDatabase();
    const transaction = db.transaction([STORES.PENDING_MUTATIONS], 'readwrite');
    const store = transaction.objectStore(STORES.PENDING_MUTATIONS);

    const mutationRecord = {
      ...mutation,
      timestamp: Date.now(),
      createdAt: new Date().toISOString(),
      retryCount: 0,
      status: 'pending'
    };

    return new Promise((resolve, reject) => {
      const request = store.add(mutationRecord);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } catch (error) {
    throw error;
  }
};

/**
 * Get all pending mutations
 */
const getPendingMutations = async () => {
  try {
    const db = await openDatabase();
    const transaction = db.transaction([STORES.PENDING_MUTATIONS], 'readonly');
    const store = transaction.objectStore(STORES.PENDING_MUTATIONS);

    return new Promise((resolve, reject) => {
      const request = store.getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } catch (error) {
    return [];
  }
};

/**
 * STALE MUTATION PURGE (perf audit item 5, Oct 22 2026): the pending-mutation
 * queue built up 1,000+ failed-write records during rate-limit storms; every
 * sync pass walked all of them. Mutations that are older than 48h are stale
 * by definition — the retry cap (Oct 21) abandons failing mutations after 3
 * attempts anyway, so anything still sitting in the queue after two days was
 * never even attempted (sync paused/offline for days). Re-applying a 2-day-old
 * payload over fresher server data is worse than dropping it: user actions
 * re-apply anything still needed. Purged in bulk — ONE readwrite transaction.
 */
const STALE_MUTATION_MAX_AGE_MS = 48 * 60 * 60 * 1000;

const purgeStalePendingMutations = async (mutations, maxAgeMs = STALE_MUTATION_MAX_AGE_MS) => {
  const cutoff = Date.now() - maxAgeMs;
  const stale = (mutations || []).filter((m) => {
    const ts = Number(m?.timestamp) || Date.parse(m?.createdAt) || 0;
    return ts > 0 && ts < cutoff;
  });
  if (stale.length === 0) return 0;
  await removePendingMutations(stale.map((m) => m.mutationId)).catch(() => {});
  console.warn(`⚠️ [OfflineSync] purged ${stale.length} stale mutation(s) older than ${Math.round(maxAgeMs / 3600000)}h from the retry queue`);
  return stale.length;
};

/**
 * Bulk-remove pending mutations in a SINGLE readwrite transaction — one
 * transaction per queue pass instead of one per record (1,000+ serialized
 * transactions per pass was the retry-pass overhead driver).
 */
const removePendingMutations = async (mutationIds) => {
  const ids = (mutationIds || []).filter(Boolean);
  if (ids.length === 0) return;
  try {
    const db = await openDatabase();
    const transaction = db.transaction([STORES.PENDING_MUTATIONS], 'readwrite');
    const store = transaction.objectStore(STORES.PENDING_MUTATIONS);
    await new Promise((resolve, reject) => {
      ids.forEach((id) => store.delete(id));
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error || new Error('bulk remove aborted'));
    });
  } catch (error) {}
};

/**
 * Remove a pending mutation after successful sync
 */
const removePendingMutation = async (mutationId) => {
  try {
    const db = await openDatabase();
    const transaction = db.transaction([STORES.PENDING_MUTATIONS], 'readwrite');
    const store = transaction.objectStore(STORES.PENDING_MUTATIONS);

    return new Promise((resolve, reject) => {
      const request = store.delete(mutationId);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  } catch (error) {}
};

/**
 * Update retry count for a pending mutation
 */
const updateMutationRetry = async (mutationId, retryCount, notBefore) => {
  try {
    const db = await openDatabase();
    const transaction = db.transaction([STORES.PENDING_MUTATIONS], 'readwrite');
    const store = transaction.objectStore(STORES.PENDING_MUTATIONS);

    return new Promise((resolve, reject) => {
      const getRequest = store.get(mutationId);
      getRequest.onsuccess = () => {
        const mutation = getRequest.result;
        if (mutation) {
          mutation.retryCount = retryCount;
          if (typeof notBefore === 'number') mutation.notBefore = notBefore;
          mutation.lastRetryAt = new Date().toISOString();
          const updateRequest = store.put(mutation);
          updateRequest.onsuccess = () => resolve();
          updateRequest.onerror = () => reject(updateRequest.error);
        } else {
          resolve();
        }
      };
      getRequest.onerror = () => reject(getRequest.error);
    });
  } catch (error) {}
};

/**
 * Get a single record by ID
 */
const getById = async (storeName, recordId) => {
  try {
    const db = await openDatabase();
    const transaction = db.transaction([storeName], 'readonly');
    const store = transaction.objectStore(storeName);

    return await withTimeout(new Promise((resolve, reject) => {
      const request = store.get(recordId);
      request.onsuccess = async () => {
        const result = request.result || null;
        if (result && isPHIStore(storeName)) {
          resolve(await decryptRecord(result));
        } else {
          resolve(result);
        }
      };
      request.onerror = () => reject(request.error);
    }), GETALL_TIMEOUT_MS, `IDB getById(${storeName})`);
  } catch (error) {
    return null;
  }
};

/**
 * Delete a single record from a store by ID
 */
const deleteRecord = async (storeName, recordId) => {
  _beginWrite(storeName);
  try {
    const db = await openDatabase();
    const transaction = db.transaction([storeName], 'readwrite');
    const store = transaction.objectStore(storeName);

    try {
      return await withTimeout(new Promise((resolve, reject) => {
        const request = store.delete(recordId);
        request.onsuccess = () => resolve({ success: true });
        request.onerror = () => reject(request.error);
        transaction.onabort = () => reject(transaction.error || new Error(`IDB delete(${storeName}) aborted`));
      }), IDB_OPERATION_TIMEOUT_MS, `IDB delete(${storeName})`);
    } catch (error) {
      try { transaction.abort(); } catch (_) {}
      throw error;
    }
  } catch (error) {
    return { success: false, error: error.message };
  } finally {
    _endWrite(storeName);
  }
};

/**
 * Get sync metadata for an entity (latest server timestamp)
 */
const getSyncMetadata = async (entityName, scopeKey = DEFAULT_CACHE_SCOPE) => {
  try {
    const db = await openDatabase();
    const transaction = db.transaction([STORES.SYNC_METADATA], 'readonly');
    const store = transaction.objectStore(STORES.SYNC_METADATA);
    const metadataKey = buildMetadataKey(entityName, scopeKey);

    return new Promise((resolve, reject) => {
      const request = store.get(metadataKey);
      request.onsuccess = () => {
        const result = request.result || null;
        if (result && result.last_sync_date && !result.last_sync_time) {
          result.last_sync_time = result.last_sync_date;
        }
        resolve(result);
      };
      request.onerror = () => reject(request.error);
    });
  } catch (error) {
    return null;
  }
};

/**
 * Update sync metadata for an entity
 * Stores the last synced timestamp (updated_date from server's newest record)
 */
const updateSyncMetadata = async (entityName, latestServerTimestamp, lastSyncTime = null, additionalMetadata = {}) => {
  try {
    const db = await openDatabase();
    const transaction = db.transaction([STORES.SYNC_METADATA], 'readwrite');
    const store = transaction.objectStore(STORES.SYNC_METADATA);
    const scopeKey = additionalMetadata.scope_key || DEFAULT_CACHE_SCOPE;
    const metadataKey = buildMetadataKey(entityName, scopeKey);

    const metadata = {
      entity_name: metadataKey,
      source_entity_name: entityName,
      scope_key: scopeKey,
      last_synced_timestamp: latestServerTimestamp,
      last_sync_time: lastSyncTime || new Date().toISOString(),
      last_sync_date: new Date().toISOString(),
      ...additionalMetadata
    };

    return new Promise((resolve, reject) => {
      const request = store.put(metadata);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  } catch (error) {
    console.error('[OfflineDB] updateSyncMetadata error:', error);
  }
};

const getCacheValidation = async (entityName, options = {}) => {
  const {
    scopeKey = DEFAULT_CACHE_SCOPE,
    maxAgeMs = 5 * 60 * 1000,
    minRecordCount = 1,
    allowEmpty = false,
    requiredCacheSchemaVersion = CACHE_SCHEMA_VERSION
  } = options;

  // Demo mode keeps its own snapshots: a fresh real-mode snapshot must never tell
  // the demo boot that the (now filtered) cache is good enough to skip a fetch.
  const effectiveScopeKey = isDemoModeActiveSync() ? `demo:${scopeKey}` : scopeKey;

  const meta = await getSyncMetadata(entityName, effectiveScopeKey);
  if (!meta) {
    return { isValid: false, reason: 'missing', meta: null, ageMs: Infinity, recordCount: 0 };
  }

  const lastSyncMs = new Date(meta.last_sync_time || meta.last_sync_date || 0).getTime();
  const ageMs = lastSyncMs ? Date.now() - lastSyncMs : Infinity;
  const recordCount = typeof meta.record_count === 'number' ? meta.record_count : 0;
  const cacheSchemaVersion = meta.cache_schema_version || 0;

  if (cacheSchemaVersion !== requiredCacheSchemaVersion) {
    return { isValid: false, reason: 'schema_mismatch', meta, ageMs, recordCount };
  }

  if (ageMs > maxAgeMs) {
    return { isValid: false, reason: 'stale', meta, ageMs, recordCount };
  }

  if (!allowEmpty && recordCount < minRecordCount) {
    return { isValid: false, reason: 'insufficient_records', meta, ageMs, recordCount };
  }

  return { isValid: true, reason: 'fresh', meta, ageMs, recordCount };
};

const updateCacheSnapshot = async (entityName, records = [], options = {}) => {
  const {
    scopeKey = DEFAULT_CACHE_SCOPE,
    lastSyncTime = null,
    syncType = 'full',
    extra = {}
  } = options;

  const safeRecords = Array.isArray(records) ? records.filter(Boolean) : [];
  const latestTimestamp = getLatestRecordTimestamp(safeRecords);
  const dataVersion = buildDataVersion(safeRecords);

  const effectiveScopeKey = isDemoModeActiveSync() ? `demo:${scopeKey}` : scopeKey;

  await updateSyncMetadata(entityName, latestTimestamp, lastSyncTime, {
    scope_key: effectiveScopeKey,
    cache_schema_version: CACHE_SCHEMA_VERSION,
    data_version: dataVersion,
    record_count: safeRecords.length,
    sync_type: syncType,
    ...extra
  });

  return {
    scopeKey: effectiveScopeKey,
    dataVersion,
    recordCount: safeRecords.length,
    latestTimestamp
  };
};

/**
 * Clear all data from all stores (emergency recovery)
 */
// ── ENTITY READ CACHE (v28) ────────────────────────────────────────────────
// Small key/value surface used by localFirstReads.jsx. Entries are
// { key, entity, at, value } and go through the normal save/getByIds path, so the
// whole value is encrypted at rest like every other PHI store.
const putReadCacheEntry = async (entry) => {
  if (!entry?.key) return { success: false, error: 'no-key' };
  return save(STORES.ENTITY_READ_CACHE, entry);
};

const getReadCacheEntry = async (key) => {
  if (!key) return null;
  const [entry] = await getByIds(STORES.ENTITY_READ_CACHE, [key]);
  return entry || null;
};

const deleteReadCacheForEntity = async (entityName) => {
  if (!entityName) return 0;
  try {
    const db = await openDatabase();
    const transaction = db.transaction([STORES.ENTITY_READ_CACHE], 'readwrite');
    const store = transaction.objectStore(STORES.ENTITY_READ_CACHE);
    const index = store.index('entity');
    let removed = 0;
    await new Promise((resolve) => {
      const req = index.openCursor(IDBKeyRange.only(entityName));
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) { resolve(); return; }
        cursor.delete();
        removed += 1;
        cursor.continue();
      };
      req.onerror = () => resolve();
    });
    return removed;
  } catch {
    return 0;
  }
};

/**
 * Drop only the stored answers for ONE entity that are already older than maxAgeMs.
 * Used by the boot flush: an answer the last session left behind and this session's
 * first sync has had time to replace is dropped, while a fresh one survives instead
 * of being thrown away and re-read from the server a minute after boot (owner report
 * Dec 22 2026 - the flush was re-spending the whole boot wave).
 */
const deleteReadCacheForEntityOlderThan = async (entityName, maxAgeMs = 15 * 60 * 1000) => {
  if (!entityName) return 0;
  try {
    const db = await openDatabase();
    const cutoff = Date.now() - maxAgeMs;
    const transaction = db.transaction([STORES.ENTITY_READ_CACHE], 'readwrite');
    const store = transaction.objectStore(STORES.ENTITY_READ_CACHE);
    const index = store.index('entity');
    let removed = 0;
    await new Promise((resolve) => {
      const req = index.openCursor(IDBKeyRange.only(entityName));
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) { resolve(); return; }
        if (Number(cursor.value?.at || 0) < cutoff) { cursor.delete(); removed += 1; }
        cursor.continue();
      };
      req.onerror = () => resolve();
    });
    return removed;
  } catch {
    return 0;
  }
};

const pruneReadCache = async (maxAgeMs = 24 * 60 * 60 * 1000, maxEntries = 160) => {
  try {
    const db = await openDatabase();
    const cutoff = Date.now() - maxAgeMs;
    const survivors = [];
    const transaction = db.transaction([STORES.ENTITY_READ_CACHE], 'readwrite');
    const store = transaction.objectStore(STORES.ENTITY_READ_CACHE);
    await new Promise((resolve) => {
      const req = store.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) { resolve(); return; }
        const at = Number(cursor.value?.at || 0);
        if (at < cutoff) cursor.delete(); else survivors.push({ key: cursor.value.key, at });
        cursor.continue();
      };
      req.onerror = () => resolve();
    });
    // Still over the cap: drop the oldest answers, newest kept.
    if (survivors.length > maxEntries) {
      survivors.sort((a, b) => a.at - b.at);
      const doomed = survivors.slice(0, survivors.length - maxEntries);
      const tx2 = db.transaction([STORES.ENTITY_READ_CACHE], 'readwrite');
      const store2 = tx2.objectStore(STORES.ENTITY_READ_CACHE);
      doomed.forEach((row) => { try { store2.delete(row.key); } catch {} });
      await new Promise((resolve) => { tx2.oncomplete = () => resolve(); tx2.onerror = () => resolve(); tx2.onabort = () => resolve(); });
    }
  } catch {}
};

const clearAllData = async () => {
  try {
    const db = await openDatabase();
    const allStores = Object.values(STORES);
    
    for (const storeName of allStores) {
      await clearStore(storeName);
    }
    
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
};

/**
 * Deduplicate AppUser records - keep only the most recent per user_id
 * CRITICAL: Removes duplicate driver entries from offline database
 */
const deduplicateAppUsers = async () => {
  try {
    const allAppUsers = await getAll(STORES.APP_USERS);
    
    if (!allAppUsers || allAppUsers.length === 0) {
      console.log('[OfflineDB] No AppUsers to deduplicate');
      return { success: true, removed: 0 };
    }

    // Group by user_id
    const userIdMap = new Map();
    allAppUsers.forEach(appUser => {
      if (!appUser?.user_id) return;
      
      const existing = userIdMap.get(appUser.user_id);
      
      if (!existing) {
        userIdMap.set(appUser.user_id, appUser);
      } else {
        // Keep the one with the most recent updated_date
        const existingTime = new Date(existing.updated_date || 0).getTime();
        const newTime = new Date(appUser.updated_date || 0).getTime();
        
        if (newTime > existingTime) {
          userIdMap.set(appUser.user_id, appUser);
        }
      }
    });

    const deduplicated = Array.from(userIdMap.values());
    const removedCount = allAppUsers.length - deduplicated.length;

    if (removedCount > 0) {
      await clearStore(STORES.APP_USERS);
      await bulkSave(STORES.APP_USERS, deduplicated);
      return { success: true, removed: removedCount };
    }

    return { success: true, removed: 0 };
  } catch (error) {
    return { success: false, error: error.message };
  }
};

/**
 * Deduplicate Delivery records - keeps most recent based on status priority
 * CRITICAL: Groups by delivery_date, driver_id, and stop_id
 * Rules:
 * - If all have same status -> keep most recent
 * - If mixed statuses -> keep the completed one (prioritized)
 * - If no completed but mixed in_transit/en_route -> keep most recent
 */
/**
 * Delete all deliveries for a specific date using the delivery_date index
 * CRITICAL: Used by route importer to purge stale data before resync
 */
const deleteDeliveriesByDate = async (dateStr) => {
  try {
    const db = await openDatabase();
    const transaction = db.transaction([STORES.DELIVERIES], 'readwrite');
    const store = transaction.objectStore(STORES.DELIVERIES);
    const index = store.index('delivery_date');

    return new Promise((resolve, reject) => {
      const request = index.openCursor(IDBKeyRange.only(dateStr));
      let deleteCount = 0;
      
      request.onsuccess = (event) => {
        const cursor = event.target.result;
        if (cursor) {
          cursor.delete();
          deleteCount++;
          cursor.continue();
        } else {
          transaction.oncomplete = () => {
            resolve({ success: true, deleted: deleteCount });
          };
          transaction.onerror = () => {
            reject(new Error(`Transaction failed: ${transaction.error}`));
          };
        }
      };
      
      request.onerror = () => reject(request.error);
    });
  } catch (error) {
    throw error;
  }
};

const deduplicateDeliveries = async () => {
   try {
     const allDeliveries = await getAll(STORES.DELIVERIES);

     if (!allDeliveries || allDeliveries.length === 0) {
       return { success: true, removed: 0 };
     }

     // CRITICAL: Include driver_id in grouping to prevent cross-driver duplicates
     const groupKey = (d) => `${d.delivery_date}|${d.stop_id}|${d.driver_id || 'no-driver'}`;
     const deliveryGroups = new Map();

     allDeliveries.forEach(delivery => {
       if (!delivery?.delivery_date || !delivery?.stop_id) {
         return;
       }

       const key = groupKey(delivery);
       if (!deliveryGroups.has(key)) {
         deliveryGroups.set(key, []);
       }
       deliveryGroups.get(key).push(delivery);
     });

     const deduplicated = [];
     let removedCount = 0;

     for (const [key, group] of deliveryGroups) {
       if (group.length === 1) {
         deduplicated.push(group[0]);
         continue;
       }

       const statusCounts = {};
       group.forEach(d => {
         statusCounts[d.status] = (statusCounts[d.status] || 0) + 1;
       });

       const uniqueStatuses = Object.keys(statusCounts);
       let selectedDelivery;

       if (uniqueStatuses.length === 1) {
         selectedDelivery = group.reduce((latest, current) => {
           const latestTime = new Date(latest.updated_date || 0).getTime();
           const currentTime = new Date(current.updated_date || 0).getTime();
           return currentTime > latestTime ? current : latest;
         });
       } else {
         const completed = group.find(d => d.status === 'completed');
         if (completed) {
           selectedDelivery = completed;
         } else {
           selectedDelivery = group.reduce((latest, current) => {
             const latestTime = new Date(latest.updated_date || 0).getTime();
             const currentTime = new Date(current.updated_date || 0).getTime();
             return currentTime > latestTime ? current : latest;
           });
         }
       }

       deduplicated.push(selectedDelivery);
       removedCount += group.length - 1;
     }

     const pickupDeliveries = allDeliveries.filter(d => !d?.stop_id);
     deduplicated.push(...pickupDeliveries);

     if (removedCount > 0) {
       await clearStore(STORES.DELIVERIES);
       await bulkSave(STORES.DELIVERIES, deduplicated);
       return { success: true, removed: removedCount };
     }

     return { success: true, removed: 0 };
    } catch (error) {
      return { success: false, error: error.message };
    }
};

/**
 * Prune historical deliveries older than 1 year (365 days).
 * Keeps IndexedDB from growing unbounded during the historical backfill.
 * Runs on every device type as part of the off-peak historical sync cycle.
 */
const pruneOldDeliveries = async () => {
  try {
    // 1-year retention window — matches the historical sync backfill range
    const now = new Date();
    const cutoffDate = new Date(now.getTime() - 365 * 24 * 60 * 60 * 1000);
    const cutoffDateStr = edmontonTodayKey(cutoffDate);

    // SCOPED ENUMERATION (owner report Nov 10 2026): the old version decrypted the
    // WHOLE deliveries store just to find the expired rows, which timed out on a
    // bloated local store. Walk the delivery_date index with a key-only cursor up
    // to the cutoff instead: metadata only, no values decrypted, cost is O(expired).
    const expiredIds = [];
    try {
      const db = await openDatabase();
      await new Promise((resolve, reject) => {
        const txn = db.transaction([STORES.DELIVERIES], 'readonly');
        const index = txn.objectStore(STORES.DELIVERIES).index('delivery_date');
        const range = IDBKeyRange.upperBound(cutoffDateStr, true);
        const req = index.openKeyCursor(range);
        req.onsuccess = (event) => {
          const cursor = event.target.result;
          if (cursor) {
            if (cursor.primaryKey) expiredIds.push(cursor.primaryKey);
            cursor.continue();
          } else resolve();
        };
        req.onerror = () => reject(req.error);
      });
    } catch (e) {
      console.warn('[OfflineDB] prune index scan failed:', e?.message);
      return { success: true, removed: 0 };
    }

    if (expiredIds.length === 0) {
      return { success: true, removed: 0 };
    }

    // Per-record deletion — NO full-store wipe/rewrite.
    // Each delete is an O(1) IDB key removal, so total cost is O(expired) not O(all).
    // Batch in chunks of 50 to avoid opening too many transactions simultaneously.
    const BATCH_SIZE = 50;
    for (let i = 0; i < expiredIds.length; i += BATCH_SIZE) {
      const batch = expiredIds.slice(i, i + BATCH_SIZE);
      await Promise.all(batch.map(id => deleteRecord(STORES.DELIVERIES, id).catch(() => {})));
    }

    console.log(`[OfflineDB] Pruned ${expiredIds.length} deliveries older than 1 year (per-record delete)`);
    return { success: true, removed: expiredIds.length };
  } catch (error) {
    return { success: false, error: error.message };
  }
};

/**
 * Prune offline DeliveryBreadcrumbs by retention window.
 * OWNER SPEC (Oct 26 2026, v2):
 *   • MASTER trails (stop_order -1, the 10-50KB full-day records) — pruned
 *     after `masterRetentionDays` (default 7) on EVERY device: they exist to
 *     re-slice/re-render the recent week, never for long-term history.
 *   • Per-stop slices — pruned after `retentionDays` (call site: 7 on mobile
 *     phones, 30 on PC-class devices).
 * Mirrors pruneOldDeliveries: enumerate → collect expired ids → per-record delete.
 * The offline DB only holds THIS device's own breadcrumbs, so this is pure local
 * hygiene — it keeps the master 'TODAY' record's ancestors from accumulating
 * across route dates. Today's records (delivery_date >= cutoff) are always kept.
 */
const pruneOldBreadcrumbs = async (retentionDays = 14, masterRetentionDays = 7) => {
  try {
    const allBreadcrumbs = await getAll(STORES.DELIVERY_BREADCRUMBS);

    if (!allBreadcrumbs || allBreadcrumbs.length === 0) {
      return { success: true, removed: 0 };
    }

    // Edmonton-local date string N days ago — matches the delivery_date format
    // used by locationBreadcrumbService (also Edmonton-local).
    const d = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Edmonton',
      year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(d);
    const get = (t) => parts.find((p) => p.type === t)?.value;
    const cutoffStr = (days) => {
      const d2 = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
      const parts2 = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Edmonton',
        year: 'numeric', month: '2-digit', day: '2-digit'
      }).formatToParts(d2);
      const g = (t) => parts2.find((p) => p.type === t)?.value;
      return `${g('year')}-${g('month')}-${g('day')}`;
    };
    const sliceCutoff = cutoffStr(retentionDays);
    const masterCutoff = cutoffStr(masterRetentionDays);

    const expiredIds = [];
    for (const crumb of allBreadcrumbs) {
      if (!crumb?.id) continue;
      if (!crumb.delivery_date) continue; // keep records without a date (safety)
      // MASTER trails (stop_order -1) use the short master cutoff on EVERY device —
      // the 10-50KB day-trajectory records are the bulk of breadcrumb storage.
      const isMaster = Number(crumb.stop_order) === -1;
      const cutoff = isMaster ? masterCutoff : sliceCutoff;
      if (crumb.delivery_date < cutoff) expiredIds.push(crumb.id);
    }

    if (expiredIds.length === 0) {
      return { success: true, removed: 0 };
    }

    const BATCH_SIZE = 50;
    for (let i = 0; i < expiredIds.length; i += BATCH_SIZE) {
      const batch = expiredIds.slice(i, i + BATCH_SIZE);
      await Promise.all(batch.map((id) => deleteRecord(STORES.DELIVERY_BREADCRUMBS, id).catch(() => {})));
    }

    console.log(`[OfflineDB] Pruned ${expiredIds.length} breadcrumbs (slices > ${retentionDays}d, masters > ${masterRetentionDays}d)`);
    return { success: true, removed: expiredIds.length };
  } catch (error) {
    return { success: false, error: error.message };
  }
};

// Backward-compat alias — older callers reference the legacy name
const pruneDeliveriesOlderThan60Days = pruneOldDeliveries;


export const offlineDB = {
  STORES,
  hasDegradedRecords,
  resetDecryptFailCounters,
  PHI_STORES,
  isPHIStore,
  openDatabase,
  save,
  bulkSave,
  getAll,
  getByIds,
  getPatientsForDeliveries,
  getPatientsForDate,
  getPayrollForDriverPeriod,
  countStore,
  getAllStrict,
  waitForWritesToDrain,
  getById,
  getByIndex,
  getByDate,
  getByCompoundIndex,
  getRecordsInIndexRange,
  getDeliveriesByDateRange,
  getRecentDeliveries,
  getDeliveriesChunkedByMonth,
  getDeliveriesSortedByDate,
  clearStore,
  replaceAllRecords,
  replaceRecordsByIndex,
  clearAllData,
  getSyncStatus,
  updateSyncStatus,
  needsInitialSync,
  getStats,
  addPendingMutation,
  getPendingMutations,
  removePendingMutation,
  removePendingMutations,
  purgeStalePendingMutations,
  updateMutationRetry,
  deleteRecord,
  countDeliveryDateBuckets,
  getDeliveryCalendarFlags,
  deduplicateAppUsers,
  deduplicateDeliveries,
  deleteDeliveriesByDate,
  pruneDeliveriesOlderThan60Days,
  getDeliveriesInRange,
  pruneOldDeliveries,
  pruneOldBreadcrumbs,
  getSyncMetadata,
  updateSyncMetadata,
  getCacheValidation,
  updateCacheSnapshot,
  putReadCacheEntry,
  getReadCacheEntry,
  deleteReadCacheForEntity,
  deleteReadCacheForEntityOlderThan,
  pruneReadCache,
  CACHE_SCHEMA_VERSION
};