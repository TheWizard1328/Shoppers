/**
 * localFirstReads — serve entity READS from IndexedDB first.
 *
 * OWNER SPEC (Dec 22 2026): "we do need to get the reads to the offline DB first.
 * with WS and background syncs to do the work to keep the IDB updated. There are
 * still way too many Rate limits happening every time the app loads."
 *
 * WHAT WAS HAPPENING
 *   entityReadCoalescer already collapsed duplicate reads, held a 4s (config 60s)
 *   in-memory TTL and served last-good values under a 429, but every reload still
 *   started with an EMPTY memory cache, so the boot wave (dashboard filters, COD
 *   banner, stats, settings, cities, companies, stores) went to the server again.
 *   With the platform's 210 reads/60s cap shared by every device signed in as the
 *   same user, that boot wave is what produced the rate-limit balloons: measured
 *   Dec 22 09:35 on the owner's desktop, "[entityReadCoalescer] read budget hot —
 *   45 reads in 60s", with Delivery.filter({cod_refund_requested}) and
 *   Delivery.filter({status:'failed'}) each asked five times in the minute.
 *
 * WHAT THIS DOES
 *   1. Every successful read of a cacheable entity is written to IndexedDB under a
 *      signature of the exact question (entity + method + arguments), so it
 *      survives a reload. That store is encrypted at rest (PHI_STORES).
 *   2. A read is answered from that stored answer when it is younger than the
 *      entity's TTL. Nothing goes to the server, nothing is re-read to "confirm"
 *      what the cache already holds (owner's offline-first rule).
 *   3. The answer is DROPPED, not aged out, the moment the entity changes: a write
 *      through the SDK, or the app's own WS/background-sync events
 *      (deliveriesUpdated, patientsUpdated, appUserUpdated, storeUpdated,
 *      appSettingsUpdated, ...). That is the "WS and background syncs keep the IDB
 *      updated" half of the spec — freshness comes from the sync, not from asking
 *      the server again on every boot.
 *   4. One boot-window flush: 60s after install the whole cache is cleared once, so
 *      the first sync pass of this session replaces anything the last session left
 *      behind. Boot answers are instant; the next reads after sync are current.
 *
 * WHAT IS DELIBERATELY NOT CACHED
 *   Log and audit entities (RemoteLogEntry, GoogleAPILog, ApiUsageLog, DocAuditLog,
 *   KmRefreshLog), anything with a subscription, and every method other than
 *   list/filter. Verification reads (withFreshEntityReads) bypass this layer, as
 *   do reads issued while a write for that entity is still in flight.
 */

import { isDemoModeActiveSync } from './demoModeFlag';
import { offlineDB } from './offlineDatabase';

// Answers that only an admin edits, read by several consumers on every boot.
const CONFIG_ENTITIES = new Set([
  'AppSettings',
  'UserSettings',
  'City',
  'Company',
  'Store',
  'InterStoreLocation',
  'NotificationTemplate',
  'RemoteLoggingSettings',
  'CyclingLocation',
  'DriverScheduleOverride',
  'StatHoliday',
  'SquareLocationConfig',
  'MessageRule',
  // OWNER REPORT (Dec 22 2026, 11:36): the reload balloons named DemoSettings, which
  // was in neither list, so every boot read it from the server. It only changes when
  // someone flips the demo toggle, and that fires demoModeChanged.
  'DemoSettings'
]);

// Operational data: cached, but with a short TTL and dropped on every write/WS
// event for the entity, because a stale route is worse than a stale setting.
const DATA_ENTITIES = new Set([
  'Delivery',
  'Patient',
  'AppUser',
  // OWNER REPORT (Dec 22 2026, 11:36): Payroll and SquareBalancesSnapshot were never
  // cached here, so the sidebar payroll badge and every Square Balances pass re-read
  // them on each reload - both appeared in the rate-limit balloon. A payroll row and
  // a balance snapshot only move when a stop completes or a sync lands, and both
  // paths announce themselves, so a 5-minute answer is safe.
  'Payroll',
  'SquareBalancesSnapshot',
  'SquareLedgerEntry'
]);

const CONFIG_TTL_MS = 30 * 60 * 1000;
const DATA_TTL_MS = 5 * 60 * 1000;
const BOOT_FLUSH_MS = 60 * 1000;
const PRUNE_AFTER_MS = 24 * 60 * 60 * 1000;
// A cached answer is a whole query result (up to a few hundred rows). Keep the
// store small: one oversized payload is skipped rather than written, and the prune
// keeps the newest N entries.
const MAX_ENTRY_BYTES = 1_500_000;
const MAX_ENTRIES = 160;

export const isLocalFirstEntity = (entityName) =>
  CONFIG_ENTITIES.has(entityName) || DATA_ENTITIES.has(entityName);

const ttlFor = (entityName) => (CONFIG_ENTITIES.has(entityName) ? CONFIG_TTL_MS : DATA_TTL_MS);

// Deterministic signature: sorted keys, so {a,b} and {b,a} are the same question.
const stableKey = (value, depth = 0) => {
  if (value === null || value === undefined) return String(value);
  if (typeof value !== 'object') return JSON.stringify(value);
  if (depth > 4) return '[deep]';
  if (Array.isArray(value)) return `[${value.map((v) => stableKey(v, depth + 1)).join(',')}]`;
  if (value instanceof Date) return `date:${value.getTime()}`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${k}:${stableKey(value[k], depth + 1)}`).join(',')}}`;
};

// OWNER REQUEST (Dec 23 2026): demo mode must never be answered from a real-mode
// cached answer. The key carries the mode, so switching modes cannot serve real
// rows (or hide demo rows) for up to the TTL.
export const buildLocalReadKey = (entityName, method, args) =>
  `${entityName}|${isDemoModeActiveSync() ? 'demo' : 'real'}|${method}|${stableKey(args)}`;

// Per-session counters, logged once so a reload can be verified from the log.
const stats = { served: 0, saved: 0, misses: 0, invalidated: 0, skippedLarge: 0, byEntity: {} };

export const getLocalReadStats = () => ({ ...stats, byEntity: { ...stats.byEntity } });
// Handy from a console or a device log: window.__localReadStats()
if (typeof window !== 'undefined') {
  window.__localReadStats = () => getLocalReadStats();
}

let installed = false;
let bootFlushTimer = null;

const noteEntity = (entityName) => {
  stats.byEntity[entityName] = (stats.byEntity[entityName] || 0) + 1;
};

/**
 * The stored answer for this exact read, or null when there is none / it is older
 * than the entity's TTL. Never throws: any IDB problem falls through to the server.
 */
export async function readLocalAnswer(key, entityName) {
  if (!key || !isLocalFirstEntity(entityName)) return null;
  try {
    const entry = await offlineDB.getReadCacheEntry(key);
    if (!entry) { stats.misses += 1; return null; }
    const at = Number(entry.at || 0);
    if (!at || Date.now() - at > ttlFor(entityName)) { stats.misses += 1; return null; }
    if (!Array.isArray(entry.value)) { stats.misses += 1; return null; }
    stats.served += 1;
    noteEntity(entityName);
    return entry.value;
  } catch {
    stats.misses += 1;
    return null;
  }
}

/** Remember the server's answer so the next boot can answer this read locally. */
export async function saveLocalAnswer(key, entityName, value) {
  if (!key || !isLocalFirstEntity(entityName) || !Array.isArray(value)) return;
  // Only plain rows belong in the cache; a value carrying functions (a live
  // subscription or a class instance) would not survive the round trip.
  if (value.length && typeof value[0] !== 'object') return;
  try {
    // A single huge answer (a whole month of deliveries) is not worth pinning to
    // disk: it would be evicted by the next prune anyway.
    const size = JSON.stringify(value).length;
    if (size > MAX_ENTRY_BYTES) { stats.skippedLarge = (stats.skippedLarge || 0) + 1; return; }
    await offlineDB.putReadCacheEntry({ key, entity: entityName, at: Date.now(), value });
    stats.saved += 1;
  } catch {}
}

/** A write or a WS update for this entity makes every stored answer for it stale. */
export async function invalidateLocalEntity(entityName) {
  if (!entityName || !isLocalFirstEntity(entityName)) return;
  try {
    const removed = await offlineDB.deleteReadCacheForEntity(entityName);
    stats.invalidated += removed || 0;
  } catch {}
}

/**
 * A backend function can write operational rows (bulkUpdateDeliveries and friends)
 * but it never edits the config tables. Dropping only the operational answers keeps
 * the boot win (settings, cities, companies, stores) while a post-function read of
 * route data still goes and looks.
 */
export async function invalidateOperationalAnswers() {
  for (const entityName of DATA_ENTITIES) {
    await invalidateLocalEntity(entityName);
  }
}

/** Drop only operational answers that are already older than the boot grace. */
export async function invalidateStaleDataAnswers(maxAgeMs = 15 * 60 * 1000) {
  for (const entityName of DATA_ENTITIES) {
    try {
      const removed = await offlineDB.deleteReadCacheForEntityOlderThan?.(entityName, maxAgeMs);
      if (typeof removed !== 'number') {
        // Older offlineDatabase builds have no age-scoped delete: drop the entity's
        // answers only when the whole set is past the grace window.
        const entries = await offlineDB.getReadCacheEntriesForEntity?.(entityName);
        if (Array.isArray(entries) && entries.length) {
          const newest = Math.max(...entries.map((e) => Number(e?.at || 0)));
          if (!newest || Date.now() - newest > maxAgeMs) await invalidateLocalEntity(entityName);
        }
      }
    } catch {}
  }
}

export async function invalidateAllLocalAnswers() {
  try {
    for (const entityName of new Set([...CONFIG_ENTITIES, ...DATA_ENTITIES])) {
      await offlineDB.deleteReadCacheForEntity(entityName);
    }
  } catch {}
}

// The app's own change events already tell every consumer that data moved; the
// same signals are what keep this cache honest.
const EVENT_ENTITY_MAP = {
  deliveriesUpdated: 'Delivery',
  deliveryUpdated: 'Delivery',
  patientsUpdated: 'Patient',
  patientUpdated: 'Patient',
  appUserUpdated: 'AppUser',
  appUsersUpdated: 'AppUser',
  driverLocationsUpdated: 'AppUser',
  driverPositionUpdated: 'AppUser',
  appSettingsUpdated: 'AppSettings',
  storeUpdated: 'Store',
  storeSettingsUpdated: 'Store',
  citiesUpdated: 'City',
  companiesUpdated: 'Company',
  driverScheduleOverridesUpdated: 'DriverScheduleOverride'
};

export function installLocalReadInvalidation() {
  if (installed || typeof window === 'undefined') return;
  installed = true;

  Object.entries(EVENT_ENTITY_MAP).forEach(([eventName, entityName]) => {
    window.addEventListener(eventName, () => { invalidateLocalEntity(entityName); });
  });

  // Boot window: the first sync of this session is the freshest source there is.
  // One flush after it settles means the instant boot answers are replaced by
  // post-sync ones instead of lingering for a full TTL.
  try {
    if (bootFlushTimer) clearTimeout(bootFlushTimer);
    bootFlushTimer = setTimeout(() => {
      // OWNER REPORT (Dec 22 2026, 11:36): this flush used to clear EVERY stored
      // answer one minute after boot, so the very next refresh cycle re-read the whole
      // boot wave from the server - a self-inflicted burst exactly when the app looks
      // settled. Only operational answers that the first sync has already had time to
      // refresh are dropped now; config answers (settings, stores, cities) survive
      // their full TTL because only an admin edits them, and every write or WS event
      // still drops its own entity the moment it lands.
      invalidateStaleDataAnswers();
      offlineDB.pruneReadCache?.(PRUNE_AFTER_MS, MAX_ENTRIES);
      const summary = getLocalReadStats();
      if (summary.served || summary.saved) {
        console.log(`[localReads] IndexedDB served ${summary.served} read(s), stored ${summary.saved}, misses ${summary.misses} — server reads avoided this session`);
      }
    }, BOOT_FLUSH_MS);
  } catch {}
}
