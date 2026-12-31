import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { beginSquareSync, setSquareSyncStage } from '@/components/utils/squareSyncBus';
import { getAppSettingRows, getFreshAppSettingRows } from '@/components/utils/appSettingsCache';
import { base44 } from '@/api/base44Client';
import { isCashLikeType } from '@/components/utils/codPaymentTypes';
import { edmontonBusinessDayKey, edmontonWallString } from '@/components/utils/albertaTime';
// w110: isSquareCardCollected() calls codIsCollectedOnCard but the import was
// missing, so every balances reload threw "codIsCollectedOnCard is not defined",
// retried four times and left the page on a stale snapshot (missing Collected
// rows and stale rows that never cleared). Import it explicitly.
import { codIsCollectedOnCard } from '@/components/square/codTenderAuthority';
import { saveSummarySnapshot, getSummarySnapshot, deserializeSummary, saveLedgerWindows, getLedgerWindows } from '@/components/square/squareBalancesOfflineManager';
import { buildSummaryPayload, publishSharedSnapshot, fetchLatestSharedSnapshot, subscribeSharedSnapshot } from '@/components/square/squareBalancesSharedSnapshot';
import { countedCodCentsByLocOf, pendingSwipeCentsFor, dismissedSwipeCreditCentsFor } from '@/components/square/pendingSwipeDeduction';
import { seedCodCardSpendFromMarks } from '@/components/square/codCardSpendStore';
import { offlineDB } from '@/components/utils/offlineDatabase';
import { EDITOR_HOST_DEVICE_NAME } from '@/components/utils/deviceManager';
// w329 moved these to ./balanceLevels.js. The re-export below does NOT create a local
// binding, so line ~2112's getBalanceLevel() call became a free variable and every balance
// compute threw 'getBalanceLevel is not defined' (rollup does not catch it). w332 imports
// them locally as well.
import { BALANCE_BAND, BALANCE_LEVELS, getBalanceLevel, safeBalanceLevel } from './balanceLevels';
import { sumManualTransfersByLoc } from '@/components/utils/cardTransfers';
import { edmontonTodayKey } from '@/components/utils/albertaTime';
import { isCodRefundRequested } from './codRefundState';

/**
 * useSquareBalancesSummary — lightweight per-card balance estimates for the
 * sidebar badge (and any non-owner surface). Mirrors the math in
 * SquareBalancesView (card_start + sales − fee − folder 2% − loan% − CODs out)
 * but fetches only what a badge needs. Subscribes to the same live sources so
 * the badge tracks the page: AppSettings (true-up), SquareLedgerEntry (sales)
 * and Delivery (CODs out), all debounced.
 */

const SETTING_KEY = 'square_balances';
// Same key the SquareBalancesView toggle writes (Oct 6 2026): entries with
// notTappedAt are "Not Tapped" overrides — their COD never deducts from the card.
const SPEND_MARKS_KEY = 'square_card_spend_marks';
// OWNER SPEC (Oct 8 2026): manual "mark refunded" for FAILED CODs — the
// backup when auto refund detection misses (broken Square link chains).
// Clicking the red Failed badge writes {at, by} here; the delivery drops off
// the Balances page and its amount returns to the card estimate.
const FAILED_REFUND_MARKS_KEY = 'square_failed_refund_marks';

/**
 * REFUND REQUESTS ARE NOT MONEY COLLECTED (owner rule Dec 22 2026): "the
 * Refunding state is supposed to keep the COD amount off the card until I mark
 * it as Refunded."
 * A Refund row in cod_payments records that the store has to hand the customer
 * their COD back; the money has NOT moved and the card is still short it. It
 * must therefore never be subtracted from the amount to collect, because that
 * subtraction is exactly what made a refund-requested COD read as $0
 * outstanding, drop off the Uncollected lists and release its card deduction
 * before the refund was processed. Only refundCodDelivery's stamp
 * (cod_refunded_at) returns money to the card.
 */
const codCollectedNonCashCents = (payments) =>
  (Array.isArray(payments) ? payments : [])
    .filter((p) => {
      const t = String(p?.type || '').toLowerCase();
      if (t === 'cash') return false;
      if (t.startsWith('refund')) return false; // a request, not a collection
      return true;
    })
    .reduce((sum, p) => sum + Math.round(Number(p?.amount || 0) * 100), 0);

// ── IDB-FIRST READS (owner report, Oct 2 2026: boot rate-limit storm) ────────
// One badge reload used to fire ~25 entity API calls (3 full status scans,
// 4-page + 6-page Delivery.list sweeps, Store/SquareLocationConfig/Patient
// lists ×2, ledger scans). Every COD-relevant WS delivery event forced a full
// reload, and each 429 retry repeated the whole volley — the badge itself was
// a major contributor to the boot rate-limit storm. The app's own realtime
// sync already keeps DELIVERIES / STORES / SQUARE_LOCATION_CONFIGS / PATIENTS
// fresh in IDB (same user-scoped view the API would return), so all delivery
// math now reads IDB instead. Remaining per-reload API calls: config + the
// three Square ledger scans (ledger rows only change via squareLedgerSync).
// TTLs: deliveries 60s (coalesces with the summary cache), reference data 5min.
const IDB_DELIVERIES_TTL = 60_000;
const IDB_REF_TTL = 5 * 60_000;
const idbReadCaches = {
  deliveries: { at: 0, rows: null },
  stores: { at: 0, rows: null },
  locCfgs: { at: 0, rows: null },
  patients: { at: 0, rows: null },
};
const IDB_FRESH_INSTALL_MIN_ROWS = 20;

// OWNER FIX (Oct 8 2026, late): page-side writes (e.g. the Cash→Debit/Credit
// tender conversion) must also update the local IDB delivery mirror + this
// in-memory read cache — the fee / outstanding math reads IDB, and the WS
// echo for our own write is suppressed for 5 minutes, so without this the
// fees stayed stale and the converted row double-showed (cash in IDB-driven
// lists, card in the server-driven Collected list).
export function invalidateIdbReadCache(key) {
  // The shared server overlay rides on the deliveries read cache — any
  // deliveries invalidation (local tender conversion, mirror heal) must drop
  // it too or a 60s-cached overlay would mask the change.
  if (!key || key === 'deliveries') { serverOverlay.at = 0; serverOverlay.rows = null; }
  const c = key ? idbReadCaches[key] : null;
  if (c) {c.at = 0;c.rows = null;return;}
  Object.values(idbReadCaches).forEach((c2) => {c2.at = 0;c2.rows = null;});
}

async function readIdbRows(storeName, cacheKey, ttlMs) {
  const c = idbReadCaches[cacheKey];
  if (c.rows && Date.now() - c.at < ttlMs) return c.rows;
  // No .catch — a failed IDB read must throw so the caller retries (with
  // backoff at the reload level), NOT silently report empty data.
  const rows = await offlineDB.getAll(storeName);
  c.at = Date.now();
  c.rows = rows || [];
  return c.rows;
}

// Deliveries straight from the local mirror the app sync maintains. Returns
// ALL statuses — callers filter client-side. If the local DB clearly hasn't
// been bootstrapped yet (fresh install / pre-sync), fall back to the API so
// the badge is still correct on first runs.
// SHARED SERVER OVERLAY (owner report Oct 9 2026): three instances showed
// three different 7-day averages, folder balances and Londonderry totals
// because every figure was computed from each device's OWN IDB mirror
// (20,816 vs 30,905 rows) — and server-side writes (ledger confirmations,
// card-spend stamps, backfills) never broadcast, so a mirror can hold a stale
// shape forever. The Square math only ever needs recent COD-bearing rows
// (7-day averages, true-up window, outstanding/deduction scans), a few hundred
// records. So every device now pulls that window from the SERVER in one
// paged query (cached 60s, shared by badge + page) and overlays it onto its
// IDB rows BY ID — the server version always wins. All devices therefore
// compute from the identical data set, no matter how stale their mirror is.
const SERVER_OVERLAY_DAYS = 45;
// DELTA OVERLAY (owner directive Oct 27 2026 — "why is the square compute
// hitting so many reads"): the overlay used to re-pull the ENTIRE 45-day
// delivery window (up to 20 pages x 500 rows) on every compute pass, because
// its cache lives only 60s and the compute runs every 90s while CODs are
// flowing — that was the bulk of the 140/min read pile-up. After the first
// full pull, only rows whose updated_date moved since the last successful
// fetch are pulled (every server write moves updated_date) and merged into
// the accumulated overlay by id. The stamp uses SERVER-generated updated_date
// values (clock-skew safe, same pattern as the boot priority sync). Missing /
// stale stamp, delta failure, or a >20-page delta falls back to one full pull.
const OVERLAY_STAMP_KEY = 'Delivery:square-overlay-delta';
const OVERLAY_STAMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const serverOverlay = { at: 0, rows: null, inflight: null, stamp: null, stampRead: false };

async function readOverlayStamp() {
  if (serverOverlay.stampRead) return serverOverlay.stamp;
  serverOverlay.stampRead = true;
  try {
    const rec = await offlineDB.getSyncStatus(OVERLAY_STAMP_KEY);
    serverOverlay.stamp = rec?.lastSync || null;
  } catch { serverOverlay.stamp = null; }
  return serverOverlay.stamp;
}
async function writeOverlayStamp(stampIso) {
  if (!stampIso) return;
  serverOverlay.stamp = stampIso;
  try { await offlineDB.updateSyncStatus(OVERLAY_STAMP_KEY, { lastSync: stampIso, status: 'synced' }); } catch {}
}
const maxUpdatedDate = (rows) => (rows || []).reduce(
  (m, d) => (String(d?.updated_date || '') > String(m || '') ? d.updated_date : m), null
);

async function loadServerDeliveryOverlay() {
  if (serverOverlay.rows && Date.now() - serverOverlay.at < IDB_DELIVERIES_TTL) return serverOverlay.rows;
  if (serverOverlay.inflight) return serverOverlay.inflight;
  serverOverlay.inflight = (async () => {
    const since = edmontonTodayKey(new Date(Date.now() - SERVER_OVERLAY_DAYS * 86400000));
    // ── DELTA PASS: only rows changed since the stamp ────────────────────
    const stamp = await readOverlayStamp();
    let stampOk = false;
    try { stampOk = !!stamp && (Date.now() - new Date(stamp).getTime()) < OVERLAY_STAMP_MAX_AGE_MS; } catch { stampOk = false; }
    if (stampOk) {
      try {
        const delta = [];
        let hitCap = false;
        let skip = 0;
        for (let page = 0; page < 20; page++) {
          const list = await base44.entities.Delivery.filter(
            { updated_date: { $gte: stamp } }, '-updated_date', 500, skip
          );
          const rows = list || [];
          delta.push(...rows);
          if (rows.length < 500) break;
          if (page === 19) hitCap = true;
          skip += 500;
        }
        if (!hitCap) {
          const byId = new Map((serverOverlay.rows || []).map((d) => [String(d?.id), d]));
          for (const d of delta) if (d?.id) byId.set(String(d.id), d);
          const merged = [...byId.values()];
          serverOverlay.rows = merged; serverOverlay.at = Date.now();
          await writeOverlayStamp(maxUpdatedDate(delta) || stamp); // 0 changes → keep stamp
          return merged;
        }
        // cap hit → too much churn since the stamp: fall through to full pull
      } catch { /* delta failed → full pull */ }
    }
    // ── FULL PULL (first run, stale stamp, delta failure) ─────────────────
    const out = [];
    let skip = 0;
    for (let page = 0; page < 20; page++) {
      const list = await base44.entities.Delivery.filter(
        { delivery_date: { $gte: since } }, '-delivery_date', 500, skip
      );
      out.push(...(list || []));
      if ((list || []).length < 500) break;
      skip += 500;
    }
    serverOverlay.rows = out; serverOverlay.at = Date.now();
    await writeOverlayStamp(maxUpdatedDate(out));
    return out;
  })().finally(() => { serverOverlay.inflight = null; });
  return serverOverlay.inflight;
}
// The stamp is KEPT on invalidation: unchanged rows are fresh by definition,
// IDB covers everything else, and the next fetch delta-fetches cheaply.
export function invalidateServerOverlay() { serverOverlay.at = 0; serverOverlay.rows = null; }

/**
 * Resolve the store ids a driver's card badge should be scoped to.
 *
 * Owner spec (Nov 11 2026): the gate is the SELECTED date, not the current
 * date. A driver's badge shows the cards for the stores on the route for the
 * date picked in the global filters; when that date has no assigned stops the
 * card scope is EMPTY and the badge shows "N/A" instead of a stale number or
 * an endless "…". (Earlier the scope came from "today", so a route dated
 * yesterday left the badge blank.)
 */
export function resolveDriverRouteStoreIds(rows, driverId, dateStr) {
  const day = String(dateStr || '').slice(0, 10);
  if (!day) return [];
  const ids = (rows || [])
    .filter((d) => d && d.store_id &&
      String(d?.driver_id || '') === String(driverId || '') &&
      String(d?.delivery_date || '').slice(0, 10) === day &&
      String(d?.status || '').toLowerCase() !== 'cancelled')
    .map((d) => String(d.store_id));
  return [...new Set(ids)];
}

/** Selected-date scheduled stores for a driver (DriverScheduleOverride). */
let _schedCache = { at: 0, rows: null };
export async function getScheduleOverrides() {
  if (_schedCache.rows && Date.now() - _schedCache.at < 30_000) return _schedCache.rows;
  let rows = null;
  try { rows = await offlineDB.getAll(offlineDB.STORES.DRIVER_SCHEDULE_OVERRIDES); } catch (_) { rows = null; }
  if (!rows || !rows.length) {
    rows = await base44.entities.DriverScheduleOverride.list().catch(() => []);
  }
  _schedCache = { at: Date.now(), rows: rows || [] };
  return _schedCache.rows;
}

/**
 * Resolve the store scope for a DRIVER's Square Balances badge.
 *
 * Owner spec (Nov 11 2026), gates in order:
 *   1. the driver's DEFAULT assigned stores (AppUser.store_ids);
 *   2. the stores they are SCHEDULED at for the SELECTED date (DriverScheduleOverride);
 *   3. the stores on the deliveries actually assigned to them that date;
 *   4. nothing → empty scope, and the badge shows "N/A".
 * The gate date is always the SELECTED date, never the current date.
 *
 * STAT HOLIDAY RULE (mirrors DriverScheduleCalendar): on a stat holiday the
 * default weekly schedule and slot overrides do not apply — only stops that
 * really exist for that day count. So gates 1 and 2 are skipped and the day is
 * delivery-driven; no stops means "N/A".
 */
export async function resolveDriverBadgeStoreIds({ driverId, dateStr, defaultStoreIds, deliveries }) {
  const day = String(dateStr || '').slice(0, 10);
  const id = String(driverId || '');
  if (!day || !id) return { storeIds: [], source: 'no_date' };

  let holiday = null;
  try {
    const { loadStatHolidays } = await import('@/components/utils/statHolidayResolver');
    const holidays = await loadStatHolidays();
    holiday = (holidays || []).find((h) => String(h?.date || '').slice(0, 10) === day) || null;
  } catch (_) { holiday = null; }

  const routeIds = resolveDriverRouteStoreIds(deliveries, id, day);

  if (holiday) {
    return {
      storeIds: routeIds,
      source: routeIds.length ? 'holiday_route' : 'holiday_none',
      holiday: holiday.holiday_name || 'Stat holiday',
    };
  }

  const defaults = (defaultStoreIds || []).map(String).filter(Boolean);
  if (defaults.length) return { storeIds: defaults, source: 'default' };

  try {
    const rows = await getScheduleOverrides();
    const sched = [...new Set((rows || [])
      .filter((o) => o && String(o?.driver_id || '') === id &&
        String(o?.date || '').slice(0, 10) === day && o?.store_id &&
        String(o?.driver_id || '') !== '__booked_off__')
      .map((o) => String(o.store_id)))];
    if (sched.length) return { storeIds: sched, source: 'schedule' };
  } catch (_) { /* fall through to the route stores */ }

  return { storeIds: routeIds, source: routeIds.length ? 'route' : 'none' };
}

export async function getAllDeliveriesIdb() {
  const idbRows = await getAllDeliveriesIdbRaw();
  try {
    const fresh = await loadServerDeliveryOverlay();
    if (!fresh?.length) return idbRows;
    const byId = new Map();
    for (const d of idbRows || []) if (d?.id) byId.set(String(d.id), d);
    // Server wins by id; rows the server window doesn't cover stay as IDB has them.
    for (const d of fresh) if (d?.id) byId.set(String(d.id), d);
    // Heal the local mirror in the background so the rest of the app also
    // converges (non-blocking, chunked inside bulkSave).
    try { offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, fresh).catch(() => {}); } catch {}
    return [...byId.values()];
  } catch {
    // Offline / rate-limited: fall back to the local mirror (offline-first).
    return idbRows;
  }
}

async function getAllDeliveriesIdbRaw() {
  // API fallback backfills fresh installs (no synced data yet) — one volley
  // per cold start; warmed IDB makes every later reload IDB-only.
  const apiFetch = async () => {
    const all = [];
    // 'failed' included (owner spec Oct 8 2026): a failed delivery keeps its
    // COD in the Uncollected lists and deducted off the card until refunded.
    for (const status of ['pending', 'in_transit', 'en_route', 'failed', 'completed']) {
      all.push(...await filterAllDeliveries(status));
    }
    return all;
  };
  return idbOrApi(offlineDB.STORES.DELIVERIES, 'deliveries', IDB_DELIVERIES_TTL, apiFetch, IDB_FRESH_INSTALL_MIN_ROWS);
}

function deliveriesWithStatus(rows, status) {
  return (rows || []).filter((d) => d?.status === status);
}

// IDB-first read with an API fallback for fresh installs (IDB not yet
// bootstrapped) and read failures. The API result is cached too so a
// fresh-install badge converges to IDB-less operation until the app's
// own sync populates IDB.
async function idbOrApi(storeName, cacheKey, ttlMs, apiFetch, minRows = 1) {
  let rows = null;
  try {
    rows = await readIdbRows(storeName, cacheKey, ttlMs);
  } catch { rows = null; }
  if (rows && rows.length >= minRows) return rows;
  const apiRows = await apiFetch().catch(() => []);
  if ((apiRows || []).length > (rows?.length || 0)) {
    const c = idbReadCaches[cacheKey];
    c.at = Date.now(); c.rows = apiRows;
    return apiRows;
  }
  return rows || apiRows || [];
}

// Unlimited .filter({status}) calls silently truncate at the server's default
// page size — fine for a quiet system, but once active (pending/in_transit/
// en_route) deliveries exceed that default, the badge's COD-outstanding scan
// under-counts and the card total shows too HIGH, intermittently, exactly
// matching when the system is busiest (Oct 1 2026 "badge mis-loads" report).
// Every delivery-status scan below now pages fully, same pattern already used
// for the 2000-row history scans in this file.
async function filterAllDeliveries(status) {
  const out = [];
  let skip = 0;
  for (let page = 0; page < 20; page++) {
    // No .catch here — a failed status scan must throw so the caller can
    // RETRY instead of silently reporting zero outstanding CODs.
    const rows = await base44.entities.Delivery.filter({ status }, undefined, 500, skip);
    const list = rows || [];
    out.push(...list);
    if (list.length < 500) break;
    skip += 500;
  }
  return out;
}

// Last non-empty Card Spend marks seen by the compute (429-proof).
const lastGoodSpendMarks = new Map();

async function loadConfig(fresh = false) {
  // No .catch here (Oct 2 2026 boot-race fix) — a failed AppSettings fetch
  // must THROW so the caller's retry-with-backoff runs, instead of silently
  // resolving to "no config" (empty badge) and caching that wrong empty
  // result for the full 60s TTL.
  // OWNER REPORT (Nov 26 2026: two instances showing two different card
  // balances, and a Not Tapped toggle that never moved the balance). A manual
  // refresh and a badge click must see the row the server holds right now, not
  // the 60s memory / 10-min IDB copy.
  const rows = fresh ? await getFreshAppSettingRows(SETTING_KEY) : await getAppSettingRows(SETTING_KEY);
  const rec = (rows || [])[0];
  return rec?.setting_value?.locations?.length ? rec.setting_value : null;
}

// ── Ledger windows cache (Oct 2 2026, "100% offline-first" owner request) ──
// The summary snapshot renders instantly, but every refresh still re-fetched
// the SAME SquareLedgerEntry windows from the entity API (5-8 calls per run),
// joining the boot rate-limit storm (owner report: red/orange heartbeat dots
// on every app open, 429 reload attempts in console). Ledger rows only change
// via squareLedgerSync, so the fetched windows are cached in IDB and served
// to every subsequent refresh — the badge computes entirely offline unless
// something actually changed money. Invalidation: true-up change
// (trued_up_at mismatch), a 10-minute TTL, or a SquareLedgerEntry WS
// broadcast (invalidateLedgerWindows).
const LEDGER_CACHE_TTL = 10 * 60_000;
const ledgerCache = { data: null, idbRead: false, invalidatedAt: 0 };
let ledgerSaveTimer = null;

async function freshLedgerWindows(cfg, userId) {
  if (!ledgerCache.data && !ledgerCache.idbRead) {
    ledgerCache.idbRead = true;
    const rec = await getLedgerWindows(userId).catch(() => null);
    if (rec?.saved_at) ledgerCache.data = rec;
  }
  const w = ledgerCache.data;
  if (!w?.saved_at) return null;
  if (cfg?.trued_up_at && w.trued_up_at !== cfg.trued_up_at) return null; // true-up moved
  if (ledgerCache.invalidatedAt && new Date(w.saved_at).getTime() < ledgerCache.invalidatedAt) return null;
  if (Date.now() - new Date(w.saved_at).getTime() > LEDGER_CACHE_TTL) return null;
  return w;
}

// FETCH-TRACKING FIX (Oct 6 2026, owner report: card balances way too high —
// Bonnie Doon showed $123.76 when card_start+real net credits only computes to
// ~$71.92). Root cause: ALL loaders (loadCardSales/loadCardPayouts/loadCardTopups)
// share ONE windows record and ONE `saved_at` freshness stamp. loadSales() in
// SquareBalancesView calls loadCardSales() FIRST — a cache miss fetches real
// sales from the API and writeLedgerCache() stamps a fresh saved_at. The VERY
// NEXT call, loadCardPayouts(), then calls freshLedgerWindows() — sees the
// record IS fresh (saved_at just set by the sales write) and returns
// `cached.payouts` — but payouts was NEVER actually fetched yet this session;
// it's still the empty-array default from ledgerCache's initial shape. So
// swept bank-sweeps silently serve as [] forever while credits (sales) are
// real — the card estimate adds real money in but never subtracts the
// matching sweep. Fix: track exactly which fields were populated by a REAL
// fetch (not the initial default) in `fetched`; each loader's cache check
// below now also requires `cached.fetched?.<key>` before trusting the cache
// for THAT field, so an unfetched field always falls through to a real fetch
// instead of silently returning stale/default data.
// ── A FAILED READ IS NOT AN EMPTY RESULT (owner report Dec 29 2026) ─────────
// "the Square balance for the Callingwood card keeps bouncing between $150.91
// and $122.17 and many COD cards keep appearing and disappearing and the
// Cash/Debit/Credit badges keep flickering to pending when the refresh cycle is
// running, while I am just staring at the page."
// Every ledger loader below read with `.catch(() => [])` and then wrote that
// empty (or half-paged) array into the shared 10-minute windows cache with a
// FRESH saved_at, so ONE 429 turned a whole window into zeros and every later
// pass served those zeros as fresh truth. A completed card COD then dropped out
// of the pending deduction (the card jumped by its own amount), its Collected
// row disappeared and its tender badge fell back to Pending. A failed read is
// now distinct from an empty one: it returns null, the loader keeps the last
// good rows and the cache is never overwritten with a failed read.
const ledgerRead = (query, sort, limit, skip) =>
base44.entities.SquareLedgerEntry.filter(query, sort, limit, skip).
then((rows) => Array.isArray(rows) ? rows : []).
catch(() => null);

// Survives invalidateLedgerWindows (a true-up or a ledger-sync stamp clears the
// windows cache, and a 429 landing right after that must still not blank a
// window that this device read successfully a minute ago).
const ledgerLastGood = new Map();

function lastGoodLedgerField(field, label) {
  const prev = ledgerLastGood.get(field) || (ledgerCache.data?.fetched?.[field] ? ledgerCache.data[field] : null);
  if (Array.isArray(prev) && prev.length) {
    console.warn(`[SquareBalances] ${label} read failed — keeping the last good ${prev.length} row(s)`);
    return prev;
  }
  console.warn(`[SquareBalances] ${label} read failed — nothing cached yet, empty this pass`);
  return [];
}

/**
 * REFUNDED CODs MUST NOT DEPEND ON THE GENERAL DELIVERY SET
 * (owner report Dec 30 2026: "The callingwood card is showing the correct balance
 * of $3.71 for a split sec as the page loads but then looses $3.05 for the
 * processed refund a few days ago." + "it's not charging it 2x, it is removing it
 * a fraction of a sec after the page loads.")
 *
 * A refunded COD credits its amount back to the card from the DELIVERY ROW
 * (cod_refunded_at + cod_refunded_amount), and that row is only in the credit
 * pass if the local delivery set happens to hold it. Two gaps make it vanish:
 *   1. the IDB mirror holds the days the dashboard actually loads (today and a
 *      day back), so a refund stamped six days ago is not in it;
 *   2. the server overlay is a DELTA since a stamp (rows updated since the last
 *      overlay write), so once the stamp moves past the refund date that row is
 *      never fetched again.
 * The +amount then silently stops crediting and the card drops by exactly the
 * refunded amount a fraction of a second after the page paints — the cached
 * summary still had it, the fresh compute does not. Ali Abrishamian's $3.05
 * (Callingwood, refunded 2026-12-26) is the case that surfaced it.
 *
 * So refunded deliveries are read on their OWN bounded window — stamped at or
 * after the last true-up, which is exactly the set that is allowed to credit —
 * and cached in the shared ledger windows like every other money read. A failed
 * read keeps the last good set instead of crediting nothing.
 */
async function loadRefundedDeliveriesSince(cfg, userId) {
  const tuIso = cfg?.trued_up_at || null;
  if (!tuIso) return [];
  try {
    const cached = await freshLedgerWindows(cfg, userId);
    if (cached && cached.refunded_deliveries_since === tuIso && cached.fetched?.refunded_deliveries) {
      return cached.refunded_deliveries || [];
    }
  } catch { /* fall through to a real read */ }
  const out = [];
  let failed = false;
  for (let page = 0; page < 6; page++) {
    try {
      const list = await base44.entities.Delivery.filter(
        { cod_refunded_at: { $gte: tuIso } }, '-cod_refunded_at', 500, page * 500
      );
      const rows = list || [];
      out.push(...rows);
      if (rows.length < 500) break;
    } catch {
      failed = true;
      break;
    }
  }
  if (failed) return lastGoodLedgerField('refunded_deliveries', 'refunded deliveries');
  writeLedgerCache({ trued_up_at: tuIso, refunded_deliveries_since: tuIso, refunded_deliveries: out }, userId);
  return out;
}

function writeLedgerCache(patch, userId) {
  const w = ledgerCache.data || { saved_at: null, trued_up_at: null, sales: [], payouts: [], topups: [], cod_sales: [], window_sales: [], window_since: null, evidence_sales: [], evidence_declines: [], evidence_since: null, fetched: {} };
  const fetchedPatch = {};
  for (const k of Object.keys(patch)) {
    if (k === 'trued_up_at' || k === 'window_since' || k === 'evidence_since' || k === 'collected_since') continue; // metadata, not a data field
    fetchedPatch[k] = true;
  }
  ledgerCache.data = { ...w, ...patch, fetched: { ...(w.fetched || {}), ...fetchedPatch }, saved_at: new Date().toISOString() };
  // Remember every successful window for the failure fallbacks above.
  for (const k of Object.keys(fetchedPatch)) {
    const v = ledgerCache.data[k];
    if (Array.isArray(v)) ledgerLastGood.set(k, v);
  }
  if (ledgerSaveTimer) clearTimeout(ledgerSaveTimer);
  // Single debounced flush — all loaders write the SAME IDB record.
  ledgerSaveTimer = setTimeout(() => {
    ledgerSaveTimer = null;
    const snap = { ...ledgerCache.data };
    saveLedgerWindows(snap, userId).catch?.(() => {});
  }, 1500);
}

/** A SquareLedgerEntry WS write arrived (page sync, manual ops) — refetch next time. */
export function invalidateLedgerWindows() {
  ledgerCache.invalidatedAt = Date.now();
  ledgerCache.data = null; // keep idbRead so the stale IDB copy is NOT re-served
}

// ═══════════════════════════════════════════════════════════════════════════
// Card fee sheet + net-collected math (owner spec Oct 7 2026: balances sync
// STRICTLY through delivery data). A FINISHED delivery's recorded cod_payments
// are the single authority for how much money came back onto the Square card:
//   Debit (Interac): amount − ($0.07 + 0.75%) − loan% − folder%
//   Credit:          amount − 2.5% − loan% − folder%
//   Cash / Cheque:    never touch the card (no net shown, no credit math)
// ═══════════════════════════════════════════════════════════════════════════
export const DEFAULT_FOLDER_RATE = 0.02;
export const CARD_FEE_SHEET = {
  debit: (amt) => 0.07 + amt * 0.0075,     // Interac
  interac: (amt) => 0.07 + amt * 0.0075,
  credit: (amt) => amt * 0.025,            // flat-rate credit swipe
};
export function estimateCardFee(amount, cardType) {
  const key = String(cardType || '').toLowerCase();
  const fn = CARD_FEE_SHEET[key] || CARD_FEE_SHEET.credit; // default to credit's flat rate when unknown
  return Math.max(0, fn(Number(amount) || 0));
}

// OWNER SPEC (Oct 7 2026, "CW shows $10.64, should be $10.65"): every fee
// component — Square fee, folder %, loan % — is rounded to the CENT per
// transaction (exactly how Square itself charges), and the settled net is
// computed in INTEGER CENTS. The old float-dollar math (0.07 + amt*0.0075,
// summed as doubles, rounded once at the end) drifted a cent on the card
// estimate.
export function estimateCardFeeCents(amountCents, cardType) {
  const key = String(cardType || '').toLowerCase();
  const fn = CARD_FEE_SHEET[key] || CARD_FEE_SHEET.credit;
  return Math.max(0, Math.round(fn(Number(amountCents || 0) / 100) * 100));
}

// Owner spec (Oct 7 2026, verified against Square's ACTUAL payouts): the
// FOLDER % rounds DOWN to the cent (Square's SIMPLE payout truncates —
// 16.38×2%=0.3276 pays 0.32; 34.49→0.68; 34.95→0.69; 54.42→1.08), while the
// Square fee and loan % round to the NEAREST cent. Old round-everything /
// float math was a cent low on some collections ($10.64 vs $10.65).
export function folderCentsFor(grossC, folderRate) {
  return Math.floor(grossC * Number(folderRate ?? DEFAULT_FOLDER_RATE));
}

export function computeNetCollected(grossAmount, { cardType = null, loanRate = 0, folderRate = DEFAULT_FOLDER_RATE } = {}) {
  const grossC = Math.round((Number(grossAmount) || 0) * 100);
  const feeC = estimateCardFeeCents(grossC, cardType);
  const loanC = Math.round(grossC * Number(loanRate || 0));
  const folderC = folderCentsFor(grossC, folderRate);
  return Math.max(0, grossC - feeC - loanC - folderC) / 100;
}

/**
 * loadDeliveryCardCredits — per-location card credits computed STRICTLY from
 * finished deliveries since true-up (owner spec Oct 7 2026). Every Debit /
 * Credit cod_payment on a completed, counted delivery brings money back onto
 * the Square card: gross − fee (rate sheet) − loan% − folder%. Cash and Cheque
 * payments never touch the card. Replaces the Square-ledger sale scan as the
 * credit side of the balance estimate — the ledger only ever held half the
 * collections (broken link chains, pending entries, unlinked manual rings).
 * Returns Map(location_id → { gross, fees, loan, folder, credits, count, lastAt }).
 */
// ── THE CARD SQUARE RANG IT ON (owner report Dec 29 2026) ────────────────────
// "Somehow the balances on the Square Balance page are off too ... The error is
// coming from the Bonnie Doon Card mostly but also Callingwood is out by these
// values. Card: +$36.73, Fees: +$0.73, Loan: -$6.06."
// A COD's card was decided ONLY by the store's configured Square location, but
// Square books the money against whichever CARD THE DRIVER RANG IT ON. Scona's
// CODs ring on the Callingwood card (every one of them: Ksenia Arontz 12/24 and
// 12/28, Gerald Chiselett, Anastasia Lasaga, Jennifer Dubr, Wendy Paustian),
// while Scona's store record points at the Bonnie Doon location — so the
// $36.73 Ksenia Arontz Credit of 12/28 was credited to Bonnie Doon at BD's
// 16.5% loan rate (fee 0.92 / loan 6.06 / folder 0.73 / settled 29.02) instead
// of Callingwood's real 17.25% cut (92 / 634 / 73 / 2874), and its 36.73 COD
// charge was deducted from Bonnie Doon too. Callingwood then ALSO picked up the
// same money through the unlinked-arrival pass, because that pass only knew what
// was already credited on ITS OWN card.
// Result: Callingwood's card read $36.73 high (the missing charge), Bonnie
// Doon's loan $6.06 low and its folder $0.73 high — exactly the three deltas.
// Square's ledger is the authority for which card took the money, so a collected
// COD is now routed by its own collected row; the store's configured card is
// only the fallback (and the only answer for a COD Square has not seen yet).
export async function loadDeliveryCardLocationMap(cfg, userId = null) {
  try {
    const rows = await loadSquareCardCollectedRows(cfg, userId);
    const m = new Map();
    for (const r of rows || []) {
      if (!r?.delivery_id || !r?.location_id) continue;
      const k = String(r.delivery_id);
      if (!m.has(k)) m.set(k, String(r.location_id));
    }
    return m;
  } catch { return new Map(); }
}

export async function loadDeliveryCardCredits(cfgArg, userId = null) {
  void userId; // deliveries are fetched from the shared IDB mirror / API — no user scoping on reads
  const cfg = cfgArg;
  const folderRate = Number(cfg?.folder_rate ?? DEFAULT_FOLDER_RATE);
  const loanRateByLoc = new Map();
  (cfg?.locations || []).forEach((l) => { if (l?.location_id) loanRateByLoc.set(l.location_id, Number(l.loan_rate || 0)); });
  const tu = cfg?.trued_up_at ? new Date(cfg.trued_up_at) : null;
  // OWNER RULE (Dec 4 2026): the city's local day, not the UTC day. The old
  // '-6h then toISOString' trick is only right on MDT and flips an hour early on MST.
  const cutoffDate = tu ? edmontonTodayKey(tu) : edmontonTodayKey();
  // OWNER SPEC (Oct 8 2026): the true-up value is the REAL card balance at the
  // true-up instant — every collection already made (and every card-spend /
  // not-tapped classification already on record) is baked into that number and
  // must NOT be re-credited afterwards. The old date-window filter
  // (delivery_date >= true-up − 6h) re-added all of today's earlier
  // collections on top of the fresh true-up value. Credit a completed
  // delivery ONLY when it finished AFTER the true-up instant; collections
  // that finished before it are neutral. Deliveries missing a completion
  // timestamp fall back to the true-up snapshot (trued_up_counted_ids).
  const tuMs = tu ? tu.getTime() : null;
  const countedSnapshot = new Set((cfg?.trued_up_counted_ids || []).map(String));
  const isCounted = (d) => {
    if (tuMs == null) return String(d?.delivery_date || '') >= cutoffDate;
    // OWNER FIX (Oct 9 2026): a CASH-collected delivery converted to Debit /
    // Credit AFTER the true-up (cod_card_spend_at stamped by the Square
    // Balances tender conversion) is NEW card money — at true-up it was
    // drawer cash and was NOT baked into the card balance, so it must get
    // its credit (fees/loan/folder/settled) even though the delivery
    // finished before trued_up_at. Without this, converting a pre-true-up
    // completion moved nothing on the page (Londonderry $1.18 report).
    const spendAt = d?.cod_card_spend_at ? new Date(d.cod_card_spend_at).getTime() : null;
    if (spendAt != null && Number.isFinite(spendAt) && spendAt >= tuMs) return true;
    const done = d?.actual_delivery_time ? new Date(d.actual_delivery_time).getTime() : null;
    if (done != null && Number.isFinite(done)) return done >= tuMs;
    const id = d?.id ? String(d.id) : null;
    if (id && countedSnapshot.has(id)) return false;
    return String(d?.delivery_date || '') >= cutoffDate;
  };
  const [cfgsRaw, allDeliveries] = await Promise.all([
    idbOrApi(offlineDB.STORES.SQUARE_LOCATION_CONFIGS, 'locCfgs', IDB_REF_TTL, () => base44.entities.SquareLocationConfig.list(), 1),
    getAllDeliveriesIdb(),
  ]);
  const cfgLoc = new Map();
  (cfgsRaw || []).forEach((c) => { if (c?.id && c?.square_location_id) cfgLoc.set(c.id, c.square_location_id); });
  // store→location map needs Stores too
  const storesRaw = await idbOrApi(offlineDB.STORES.STORES, 'stores', IDB_REF_TTL, () => base44.entities.Store.list(), 5);
  const storeToLoc = new Map();
  (storesRaw || []).forEach((st) => {
    const loc = st?.square_location_config_id ? cfgLoc.get(st.square_location_config_id) : null;
    if (st?.id && loc) storeToLoc.set(String(st.id), loc);
  });
  // The card Square actually took the money on wins over the store's card.
  const cardLocByDelivery = await loadDeliveryCardLocationMap(cfg, userId);
  const locOfDelivery = (d) => (d?.id && cardLocByDelivery.get(String(d.id))) || storeToLoc.get(String(d?.store_id || '')) || null;
  const byLoc = new Map();
  // Every (card, gross/settled) pair the delivery pass credits, so the
  // unlinked-arrival pass below never counts the same money twice.
  const creditedKeys = new Set();
  // Every individual credit per card, so a COMBINED swipe's single top-up can be
  // matched against the SUM of its per-item credits (see the unlinked pass).
  const creditedItemsByLoc = new Map();
  const markCredited = (locId, grossC, settledC) => {
    if (!locId) return;
    if (grossC > 0) creditedKeys.add(`${locId}|g|${grossC}`);
    if (settledC > 0) creditedKeys.add(`${locId}|s|${settledC}`);
    if (!creditedItemsByLoc.has(locId)) creditedItemsByLoc.set(locId, []);
    creditedItemsByLoc.get(locId).push({ g: grossC > 0 ? grossC : 0, s: settledC > 0 ? settledC : 0 });
  };
  // OWNER REPORT (Dec 3 2026, Londonderry inflated by exactly $79.74): one
  // Interac swipe paid Alice Bosma $78.77 + Teresa Duda $20.99. The ledger holds
  // ONE store_topup of 7974 cents, but the delivery pass credits the two items
  // separately (settled 6296 + 1678). The unlinked-arrival pass only matched a
  // top-up against ONE credit at a time, so the combined top-up never matched
  // and was credited a second time on top of both items. A top-up whose cents
  // equal the sum of ANY subset of this card's credits (2+ items) is the same
  // money. Capped to the 16 newest credits so the subset search stays trivial.
  const topupCoveredBySum = (locId, grossC, settledC) => {
    const items = (creditedItemsByLoc.get(locId) || []).slice(-16);
    const n = items.length;
    if (n < 2) return false;
    for (let mask = 3; mask < (1 << n); mask++) {
      if ((mask & (mask - 1)) === 0) continue; // single items are matched elsewhere
      let g = 0; let sv = 0;
      for (let i = 0; i < n; i++) if (mask & (1 << i)) { g += items[i].g; sv += items[i].s; }
      if (sv === settledC || g === grossC) return true;
    }
    return false;
  };
  // OWNER REPORT (Dec 7 2026): Bonnie Doon's 5:39 PM sweep credited the day
  // twice. Four older CODs rang in ONE sale (Square settled 84.19 and swept
  // 84.19), the delivery pass credited them as 84.20 because it estimates
  // fee/loan/folder from the rate sheet and lands a cent off Square's real
  // payout, and topupCoveredBySum demands an EXACT cent match, so the sweep was
  // credited on top of the collections it settled. A sweep's reason names the
  // payment that funded it ('STORE_CARD_TOPUP | BATCH | ... | <paymentId>'), so
  // tie the two: once any ledger row of that payment is credited to the card,
  // the sweep is the same money and must be skipped. Deterministic, so a cent
  // of estimate drift can never double a card again.
  const creditedPaymentsByLoc = new Map();
  // GLOBAL, not per card (owner report Dec 29 2026): the same $36.73 collection
  // was credited to Bonnie Doon as a delivery credit AND to Callingwood as an
  // unlinked arrival, because the "already credited" guard only looked at its
  // own card. One payment can only ever be credited once.
  const creditedPaymentsGlobal = new Set();
  const markCreditedPayment = (locId, squareId) => {
    const key = String(squareId || '').split(':')[0];
    if (!key) return;
    creditedPaymentsGlobal.add(key);
    if (!creditedPaymentsByLoc.has(locId)) creditedPaymentsByLoc.set(locId, new Set());
    creditedPaymentsByLoc.get(locId).add(key);
  };
  const aggFor = (locId) => {
    if (!byLoc.has(locId)) byLoc.set(locId, { gross: 0, fees: 0, loan: 0, folder: 0, credits: 0, count: 0, lastAt: null });
    return byLoc.get(locId);
  };
  // ── OWNER REQUEST (Oct 9 2026 night): cash-collected deliveries that were
  // actually SWIPED on Square as Debit/Credit must be reflected in the card
  // balance, loan fees and folder fees without waiting for a manual tender
  // fix. Linked ledger cod_collection rows with a card brand carry the REAL
  // fee/loan/folder/settled cents. The delivery stays recorded Cash in-app
  // (its amount still deducts as cash_awaiting_card); only the settled net
  // is credited here. A later Confirm gives it card payments and this pass
  // skips it — no double count. Mirrors the squareBalancesCompute backend.
  const swipeSinceIso = tuMs != null ? new Date(tuMs - 6 * 3600000).toISOString() : cutoffDate;
  // SWIPE WINDOW CACHE (owner directive Oct 20 2026 — offline-first compute):
  // this 20-page ledger scan ran on EVERY loadDeliveryCardCredits call (it
  // was the ONE uncached ledger read left in the pipeline). It now rides the
  // shared ledger windows cache (10-min TTL + WS invalidation) like every
  // other ledger window, keyed by its own swipe_since horizon.
  let swipeRows = [];
  try {
    const swipeCached = await freshLedgerWindows(cfg, userId);
    if (swipeCached && swipeCached.swipe_since === swipeSinceIso && swipeCached.fetched?.swipe_sales) {
      swipeRows = swipeCached.swipe_sales || [];
    } else {
      let swipeFailed = false;
      for (let page = 0; page < 20; page++) {
        const rows = await ledgerRead(
          { sale_class: 'cod_collection', occurred_at: { $gte: swipeSinceIso } },
          'created_date', 500, page * 500
        );
        if (rows === null) { swipeFailed = true; break; }
        swipeRows.push(...rows);
        if (rows.length < 500) break;
      }
      if (swipeFailed) {
        swipeRows = lastGoodLedgerField('swipe_sales', 'cash-swiped');
      } else {
        swipeRows = dedupeBySquareId(swipeRows);
        writeLedgerCache({ trued_up_at: cfg?.trued_up_at || null, swipe_since: swipeSinceIso, swipe_sales: swipeRows }, userId);
      }
    }
  } catch (_) { /* swiped-cash credit pass is best-effort on the fallback path */ }
  const swipeIdx = new Map();
  for (const r of swipeRows) {
    if (!r || String(r?.status || '').toUpperCase() !== 'COMPLETED') continue;
    if (!r?.delivery_id || !String(r?.card_brand || '')) continue;
    const k = String(r.delivery_id);
    if (!swipeIdx.has(k)) swipeIdx.set(k, []);
    swipeIdx.get(k).push(r);
  }
  const collectFrom = (d) => {
    if (d?.status !== 'completed') return;
    const payments = Array.isArray(d?.cod_payments) ? d.cod_payments : [];
    // ── A REFUND IS NOT A COLLECTION (owner report Dec 22 2026) ──────────────
    // "I just marked Susan McKay's COD as Refunded and all it did was remove it
    // from the Balances list. It did not add the COD amount back to the card
    // balance like it was supposed to."
    // The refund credit sat behind the COLLECTION window (isCounted: finished
    // after trued_up_at, or dated today), so refunding a COD that was already
    // counted at the last true-up credited NOTHING: the row left Uncollected and
    // the card never moved. Her $35 (Scona on the Callingwood card, delivered
    // Dec 18) was stamped Refunded at 03:46:42Z, five seconds AFTER the
    // 03:46:37Z true-up, and still credited nothing because the delivery DATE
    // predates the true-up's day. A refund returns money that was already off
    // the card, so it is gated by WHEN THE REFUND HAPPENED, not by the
    // collection window: stamped at or after the last true-up it credits now and
    // the next true-up absorbs it; a refund already baked into the trued-up
    // balance stays neutral so it can never credit twice.
    const _refundStamp = String(d?.cod_refunded_at || '');
    const _refundMs = _refundStamp ? new Date(_refundStamp).getTime() : null;
    const refundSinceTrueUp = _refundMs != null && Number.isFinite(_refundMs) && (tuMs == null || _refundMs >= tuMs);
    if (!isCounted(d) && !refundSinceTrueUp) return;
    const cardPayments = payments.filter((p) =>
      ['debit', 'credit'].includes(String(p?.type || '').toLowerCase()) && Number(p?.amount) > 0);
    // OWNER REPORT (Nov 29 2026): a COD collected on a card for a patient from
    // a store that has NO Square location/card (Beverly, Sherwood Park) was
    // dropped right here — the money showed up in Card Transfers (since
    // true-up) but never reached a card balance, leaving that card short by
    // exactly the collection. Fall back to the card the charge actually rang
    // on (the delivery's ledger row location) instead of dropping it.
    let locId = locOfDelivery(d);
    if (!locId) {
      const _swipeRows = swipeIdx.get(String(d?.id)) || [];
      const _swipeRow = _swipeRows.find((r) => r?.location_id) || null;
      locId = _swipeRow?.location_id ? String(_swipeRow.location_id) : null;
    }
    if (!locId) return;
    const loanRate = loanRateByLoc.get(locId) || 0;
    // REFUNDED COD (owner spec Nov 17 2026): marking a collected COD Refunded
    // hands the customer's money back, but the store card KEEPS the collection
    // story — the refund returns the settled money to the card, and the fee,
    // Square loan repayment and folder contribution already taken on that sale
    // are NOT reversed. refundCodDelivery clears cod_payments and stamps
    // cod_refunded_at + cod_refunded_amount, so the refunded gross is split with
    // the same rate sheet the live collection would have used.
    const refundTender = String(d?.cod_refunded_tender || '').toLowerCase();
    const refundOnCard = refundTender ? (refundTender === 'debit' || refundTender === 'credit') : true;
    // OWNER REPORT (Nov 24 2026): 'I just changed a Cash collected item to Refunded and
    // the item disappeared ... its amount did not return to the cards balance.' A COD that
    // was SWIPED off the card (cod_card_spend_at stamped) took money off the card, so a
    // refund must put that amount back even when the tender was cash. And a refunded row
    // must always stop here: its live cod_payments are the ORIGINAL collection and would
    // otherwise be counted a second time now that refundCodDelivery keeps them for display.
    const hadCardSpend = !!String(d?.cod_card_spend_at || '').trim() || Number(d?.cod_card_spend || 0) > 0;
    if (String(d?.cod_refunded_at || '')) {
      if (refundOnCard || hadCardSpend) {
        const grossC = Math.round(Number(d?.cod_refunded_amount || 0) * 100);
        if (grossC > 0) {
          const agg = aggFor(locId);
          // OWNER SPEC (Dec 7 2026): a refund takes NO fee, NO loan slice and
          // NO folder slice — the entire refunded amount settles back to the card.
          // Londonderry's 43.82 refund was crediting only 34.28 (fee 1.10, loan
          // 7.56, folder 0.88) before this.
          const feeC = 0;
          const loanC = 0;
          const folderC = 0;
          const settledC = grossC;
          agg.gross += grossC; agg.fees += feeC; agg.loan += loanC; agg.folder += folderC;
          agg.credits += settledC; agg.count += 1;
          markCredited(locId, grossC, settledC);
          const refundOcc = String(d?.cod_refunded_at || '');
          if (refundOcc && String(agg.lastAt || '') < refundOcc) agg.lastAt = refundOcc;
        }
      }
      return;
    }
    if (cardPayments.length === 0 && refundOnCard) {
      const grossC = Math.round(Number(d?.cod_refunded_amount || 0) * 100);
      if (grossC > 0) {
        const agg = aggFor(locId);
        // OWNER SPEC (Dec 7 2026): a refund takes NO fee, NO loan slice and
        // NO folder slice — the entire refunded amount settles back to the card.
        // Londonderry's 43.82 refund was crediting only 34.28 (fee 1.10, loan
        // 7.56, folder 0.88) before this.
        const feeC = 0;
        const loanC = 0;
        const folderC = 0;
        const settledC = grossC;
        agg.gross += grossC; agg.fees += feeC; agg.loan += loanC; agg.folder += folderC;
        agg.credits += settledC; agg.count += 1;
        markCredited(locId, grossC, settledC);
        const refundOcc = String(d?.cod_refunded_at || '');
        if (refundOcc && String(agg.lastAt || '') < refundOcc) agg.lastAt = refundOcc;
      }
      return;
    }
    if (cardPayments.length === 0) {
      const rows = swipeIdx.get(String(d?.id)) || [];
      if (!rows.length) return;
      const agg = aggFor(locId);
      for (const r of rows) {
        const grossC = Math.round(Number(r?.amount_cents || 0));
        if (!(grossC > 0)) continue;
        const brandTender = String(r.card_brand || '').toUpperCase() === 'INTERAC' ? 'debit' : 'credit';
        const feeC = Number.isFinite(r?.fee_cents) ? Math.round(Number(r.fee_cents)) : estimateCardFeeCents(grossC, brandTender);
        const loanC = Number.isFinite(r?.loan_cents) ? Math.round(Number(r.loan_cents)) : Math.round(grossC * loanRate);
        const folderC = Number.isFinite(r?.folder_cents) ? Math.round(Number(r.folder_cents)) : folderCentsFor(grossC, folderRate);
        const settledC = Number.isFinite(r?.settled_cents) ? Math.round(Number(r.settled_cents)) : Math.max(0, grossC - feeC - loanC - folderC);
        agg.gross += grossC; agg.fees += feeC; agg.loan += loanC; agg.folder += folderC;
        agg.credits += settledC; agg.count += 1;
        markCredited(locId, grossC, settledC);
        markCreditedPayment(locId, r?.square_id);
        const occ = String(r?.occurred_at || '');
        if (occ && String(agg.lastAt || '') < occ) agg.lastAt = occ;
      }
      return;
    }
    const agg = aggFor(locId);
    for (const p of cardPayments) {
      // Integer cents per payment (owner spec Oct 7 2026): each component is
      // rounded to the cent per transaction and accumulated in cents — float
      // dollar sums drifted the card estimate by a cent.
      const grossC = Math.round(Number(p.amount) * 100);
      const type = String(p.type || '').toLowerCase();
      // COMBINED-SWIPE SUPPORT (owner rule Oct 9 2026): the tender conversion
      // on the Square Balances page stores per-item fee/folder/loan/settled
      // cents ON the payment (fee_c etc.) — for a COMBINED swipe those are
      // proportional splits of ONE swipe's fees (total x 0.75% + $0.07,
      // loan% and folder% on the swipe TOTAL), NOT per-item estimates.
      // Marking items individually double-charges the flat $0.07 and lands
      // the settled amount cents off (owner's Londonderry $1.18 + $28.36 =
      // one $29.54 swipe report: settled off by $0.05). Stored cents win.
      // NULL-SAFE (owner report Oct 9 2026 night): Number(null)===0 is
      // "finite" — API reads return explicit nulls, which made driver-tapped
      // card payments read as stored 0-cent splits (fees/credits all 0).
      const storedC = Number.isFinite(p?.fee_c) && Number.isFinite(p?.folder_c) && Number.isFinite(p?.loan_c);
      // COMBINED-SWIPE LEDGER OVERRIDE (owner Oct 22 2026): mirrors
      // squareBalancesCompute — a card payment without stored split cents
      // that belongs to a multi-COD swipe uses the linked ledger entry's
      // REAL split cents instead of per-item estimates (which charge the
      // flat fee portion once per COD and leave settlements off).
      let feeC = estimateCardFeeCents(grossC, type);
      let loanC = Math.round(grossC * loanRate);
      let folderC = folderCentsFor(grossC, folderRate);
      let settledC = Number.isFinite(p?.settled_c) ? Math.round(Number(p.settled_c)) : -1;
      if (storedC) {
        feeC = Math.round(Number(p.fee_c));
        loanC = Math.round(Number(p.loan_c));
        folderC = Math.round(Number(p.folder_c));
      } else {
        const rows = swipeIdx.get(String(d?.id)) || [];
        const match = rows.find((r) => Math.round(Number(r?.amount_cents || 0)) === grossC) || (rows.length === 1 ? rows[0] : null);
        if (match) markCreditedPayment(locId, match?.square_id);
        if (match && Number.isFinite(match?.fee_cents)) {
          feeC = Math.round(Number(match.fee_cents));
          loanC = Number.isFinite(match.loan_cents) ? Math.round(Number(match.loan_cents)) : loanC;
          folderC = Number.isFinite(match.folder_cents) ? Math.round(Number(match.folder_cents)) : folderC;
          if (!Number.isFinite(p?.settled_c) && Number.isFinite(match.settled_cents)) settledC = Math.round(Number(match.settled_cents));
        }
      }
      if (settledC < 0) settledC = grossC - feeC - loanC - folderC;
      agg.gross += grossC; agg.fees += feeC; agg.loan += loanC; agg.folder += folderC;
      agg.credits += settledC;
      agg.count += 1;
      markCredited(locId, grossC, settledC);
    }
    const doneAt = String(d.actual_delivery_time || '');
    if (doneAt && String(agg.lastAt || '') < doneAt) agg.lastAt = doneAt;
  };
  // EVERY delivery this pass can see, plus the refunded rows fetched on their
  // own window (see loadRefundedDeliveriesSince) so a refund stamped days ago
  // still credits the card even when the local mirror no longer holds the row.
  const creditRows = [...(allDeliveries || [])];
  const creditRowIds = new Set(creditRows.map((d) => String(d?.id || '')).filter(Boolean));
  try {
    for (const d of await loadRefundedDeliveriesSince(cfg, userId)) {
      const id = String(d?.id || '');
      if (!id || creditRowIds.has(id)) continue;
      creditRowIds.add(id);
      creditRows.push(d);
    }
  } catch { /* the refunded tail is additive — never block the pass */ }
  for (const d of creditRows) collectFrom(d);
  // IDB prunes deliveries older than 60 days — sweep the API tail once when
  // the true-up window extends beyond that horizon (same pattern as
  // computeCodOutstandingDetailed).
  const idbHorizon = edmontonTodayKey(new Date(Date.now() - 59 * 86400000));
  if (cutoffDate < idbHorizon) {
    for (let page = 0; page < 4; page++) {
      const list = await base44.entities.Delivery.list('-created_date', 2000, page * 2000).catch(() => []);
      const rows = list || [];
      for (const d of rows) {
        if (String(d?.delivery_date || '') >= idbHorizon) continue; // IDB already covers these
        collectFrom(d);
      }
      if (rows.length < 2000) break;
    }
  }
  // FAILED + REFUNDED (owner report Nov 24 2026, Scona Nov 23 $112.51: 'the Callingwood
  // card is only at $1.58 instead of $114.09'): a failed COD that was swiped on the card
  // and then refunded puts its FULL amount back on the card, and a failed COD never had
  // fee / loan / folder taken, so there is no split here. The w323 attempt credited inside
  // the OUTSTANDING pass, whose aggregation only holds the Uncollected lists - those
  // credits are never read, which is why nothing moved. This is the credits aggregation.
  try {
    const [refundRowsF, marksF] = await Promise.all([
      loadFailedRefundEntries(cfg, userId).catch(() => []),
      loadFailedRefundMarksMap().catch(() => ({}))
    ]);
    // DEDUPE A REFUNDED FAILED PAIR (owner report Nov 27 2026: Paul's $50.75
    // failed COD was refunded on BOTH the original and its retry, so the card
    // was credited twice and two Refunded cards showed). Same patient + same
    // amount + same store counts ONCE, on the EARLIEST created row.
    const refundTwinEarliest = new Map();
    for (const d of (deliveriesWithStatus(creditRows, 'failed') || [])) {
      const req0 = Number(d?.cod_total_amount_required || 0);
      if (req0 <= 0 || !d?.id) continue;
      const k0 = `${d?.patient_id || ''}|${Math.round(Number(d?.cod_refunded_amount || req0) * 100)}|${d?.store_id || ''}`;
      const t0 = d?.created_date ? new Date(d.created_date).getTime() : 0;
      const prev = refundTwinEarliest.get(k0);
      if (!prev || t0 < prev.t) refundTwinEarliest.set(k0, { t: t0, id: String(d.id) });
    }
    for (const d of (deliveriesWithStatus(creditRows, 'failed') || [])) {
      const required = Number(d?.cod_total_amount_required || 0);
      if (required <= 0 || d?.cod_confirmed_collected || !d?.id) continue;
      const locId = locOfDelivery(d);
      if (!locId) continue;
      const _twinKey = `${d?.patient_id || ''}|${Math.round(Number(d?.cod_refunded_amount || required) * 100)}|${d?.store_id || ''}`;
      const _twin = refundTwinEarliest.get(_twinKey);
      if (_twin && _twin.id !== String(d.id)) continue; // a twin already owns this refund
      // TRUE-UP WINDOW (owner report Nov 24 2026: Callingwood read $127.49 instead of
      // $114.09). Without a window this pass re-credited EVERY old manual mark on every
      // load - the Oct 14 Scona $13.40 failed COD marked refunded Oct 15 was the exact
      // extra $13.40. Only a refund that landed inside the same window the rest of the
      // page uses (true-up minus 6h) is new money on the card.
      const refundAtStr = marksF[String(d.id)]?.at || String(d?.cod_refunded_at || '');
      const refundMs = refundAtStr ? new Date(refundAtStr).getTime() : null;
      if (tuMs != null && refundMs != null && refundMs < tuMs - 6 * 3600000) continue;
      if (tuMs != null && refundMs == null && !isCounted(d)) continue;
      const marked = !!marksF[String(d.id)] || !!String(d?.cod_refunded_at || '');
      const autoRefund = marked ? false : isFailedCodRefunded(
        { delivery_id: d.id, amount: required, date: String(d.delivery_date || '').slice(0, 10), store_id: d.store_id },
        refundRowsF,
        (sid) => storeToLoc.get(String(sid || ''))
      );
      if (!marked && !autoRefund) continue;
      const grossC = Math.round(required * 100);
      if (grossC <= 0) continue;
      const aggR = aggFor(locId);
      aggR.gross += grossC; aggR.credits += grossC; aggR.count += 1;
      const at = marksF[String(d.id)]?.at || String(d?.cod_refunded_at || '');
      if (at && String(aggR.lastAt || '') < at) aggR.lastAt = at;
    }
  } catch { /* page still renders without the refund credit */ }

  // UNLINKED CARD ARRIVALS (owner report Nov 29 2026: the Bonnie Doon card was
  // short by exactly the first Card Transfer, a $59.42 ring for a patient from
  // a store with no Square card). A card sale whose ledger row never got a
  // delivery link is invisible to the delivery-credit pass above, so the money
  // sat in Card Transfers (since true-up) and never reached a card balance.
  // Credit each store_topup arrival that no delivery credit already accounts
  // for, onto the card it actually landed on.
  try {
    const tuIso = cfg?.trued_up_at || null;
    if (tuIso) {
      let transferRows = [];
      const cachedT = await freshLedgerWindows(cfg, userId);
      if (cachedT && cachedT.transfers_since === tuIso && cachedT.fetched?.transfers) {
        transferRows = cachedT.transfers || [];
      } else {
        let transferFailed = false;
        for (let page = 0; page < 20; page++) {
          const list = await ledgerRead(
            { entry_kind: 'store_topup', occurred_at: { $gte: tuIso } },
            'created_date', 500, page * 500
          );
          if (list === null) { transferFailed = true; break; }
          transferRows.push(...list);
          if (list.length < 500) break;
        }
        if (transferFailed) {
          transferRows = lastGoodLedgerField('transfers', 'card transfers');
        } else {
          transferRows = dedupeBySquareId(transferRows);
          writeLedgerCache({ trued_up_at: tuIso, transfers_since: tuIso, transfers: transferRows }, userId);
        }
      }
      // A top-up the page already applied into card_start must NEVER be credited
      // here as a card arrival (owner suspicion Dec 5 2026, confirmed in the live
      // config: after the 8:12 AM true-up, BD 79.93, CW 80.68 and LD 79.93 were
      // applied to card_start and recorded in applied_topups, and this pass then
      // credited the same payout rows again into deliveryCredits, so each of those
      // cards carried one whole extra top-up).
      const appliedTopupIds = new Set();
      for (const a of (cfgArg?.applied_topups || [])) {
        if (a?.payment_id) appliedTopupIds.add(String(a.payment_id));
        if (a?.square_id) appliedTopupIds.add(String(a.square_id));
      }
      for (const r of transferRows) {
        const locId = String(r?.location_id || '');
        if (!locId) continue;
        const _topupIds = [r?.square_id, r?.source_payment_id, r?.payment_id].filter(Boolean).map(String);
        if (_topupIds.some((k) => appliedTopupIds.has(k))) continue;
        // the sweep of a payment already credited on this card is the same money
        const _srcPay = String(r?.reason || '').split('|').pop().trim();
        if (/^[A-Za-z0-9]{20,40}$/.test(_srcPay) && (creditedPaymentsGlobal.has(_srcPay) || creditedPaymentsByLoc.get(locId)?.has(_srcPay))) continue;
        const settledC = Math.round(Number(r?.settled_cents ?? r?.amount_cents ?? 0));
        if (!(settledC > 0)) continue;
        const feeC = Math.round(Number(r?.fee_cents || 0));
        const loanC = Math.round(Number(r?.loan_cents || 0));
        const folderC = Math.round(Number(r?.folder_cents || 0));
        const grossC = settledC + feeC + loanC + folderC;
        if (creditedKeys.has(`${locId}|g|${grossC}`) || creditedKeys.has(`${locId}|s|${settledC}`)) continue;
        if (topupCoveredBySum(locId, grossC, settledC)) continue;
        const agg = aggFor(locId);
        agg.gross += grossC; agg.fees += feeC; agg.loan += loanC; agg.folder += folderC;
        agg.credits += settledC; agg.count += 1;
        const occ = String(r?.occurred_at || '');
        if (occ && String(agg.lastAt || '') < occ) agg.lastAt = occ;
        markCredited(locId, grossC, settledC);
      }
    }
  } catch { /* the transfers panel still shows these arrivals */ }

  for (const agg of byLoc.values()) {
    // Accumulators are integer cents — divide once at the boundary.
    agg.gross = agg.gross / 100; agg.fees = agg.fees / 100; agg.loan = agg.loan / 100;
    agg.folder = agg.folder / 100; agg.credits = agg.credits / 100;
  }
  return byLoc;
}

// Both ledger windows (card sales + unlinked-ring sales pool) use the same
// Edmonton-day horizon: candidates are deliveries dated cutoff-onward, and a
// confirming ring can land at most 3 days before that.
// FAILED-DELIVERY REFUNDS (owner spec, Oct 8 2026): a failed delivery's COD
// stays deducted off the card ("the card spend amount still needs to be
// registered as off the card") and stays in the Uncollected lists — the amount
// only comes back on the card once the Square charge is actually refunded.
// Refunds are detected from the ledger (squareLedgerSync writes them as
// entry_kind 'refund', delivery_id-linked when the catalog link chain holds).
export async function loadFailedRefundEntries(cfgArg, userId = null) {
  const since = windowSinceFor(cfgArg);
  // REFUND WINDOW CACHE (owner directive Oct 20 2026 — offline-first compute):
  // this 20-page refund scan ran uncached on every summary load; it now rides
  // the shared ledger windows cache (10-min TTL + WS invalidation).
  const cached = await freshLedgerWindows(cfgArg, userId);
  if (cached && cached.refund_since === since && cached.fetched?.refund_rows) {
    return cached.refund_rows || [];
  }
  const out = [];
  let skip = 0;
  let failed = false;
  for (let page = 0; page < 20; page++) {
    const rows = await ledgerRead(
      { entry_kind: 'refund', occurred_at: { $gte: since } },
      'created_date', 500, skip
    );
    if (rows === null) { failed = true; break; }
    out.push(...rows);
    if (rows.length < 500) break;
    skip += 500;
  }
  if (failed) return lastGoodLedgerField('refund_rows', 'refunds');
  const deduped = dedupeBySquareId(out);
  writeLedgerCache({ trued_up_at: cfgArg?.trued_up_at || null, refund_since: since, refund_rows: deduped }, userId);
  return deduped;
}

// ── SQUARE CARD COLLECTIONS (owner report Dec 4 2026) ───────────────────────
// A COD whose money was actually taken on the Square card is COLLECTED, no
// matter what the delivery's local tender says. Robert's four rows on Dec 3
// (Dawn Mccoy $12.53 and Theresa Driscoll $51.45 at Bonnie Doon, Diana
// Watamaniuk $36.63 and Ksenia Arontz $60.27 at Callingwood) were stamped
// cod_confirmed_collected at 8:20 PM and Square holds APPROVED card collections
// for every one of them, yet they came back as Uncollected cash: the delivery's
// cod_payments still said 'Cash', and the cash rule then lists drawer money as
// uncollected forever. Square is the authority (owner rule), so the ledger
// decides here. Bounded, paginated, and cached in the shared ledger windows
// record exactly like the refund scan.
export async function loadSquareCardCollectedRows(cfgArg, userId = null, sinceOverride = null) {
  const since = sinceOverride || windowSinceFor(cfgArg);
  const cached = await freshLedgerWindows(cfgArg, userId);
  if (cached && cached.collected_since === since && cached.fetched?.card_collected_rows) {
    return cached.card_collected_rows || [];
  }
  const out = [];
  let skip = 0;
  let failed = false;
  for (let page = 0; page < 20; page++) {
    const rows = await ledgerRead(
      { entry_kind: 'collected', occurred_at: { $gte: since } },
      'created_date', 500, skip
    );
    if (rows === null) { failed = true; break; }
    out.push(...rows);
    if (rows.length < 500) break;
    skip += 500;
  }
  // THE CALLINGWOOD BOUNCE: this window feeds the pending deduction, so a 429
  // here used to drop a completed card COD out of the card's total and then
  // cache the loss for ten minutes.
  if (failed) return lastGoodLedgerField('card_collected_rows', 'card collections');
  const deduped = dedupeBySquareId(out);
  writeLedgerCache({ trued_up_at: cfgArg?.trued_up_at || null, collected_since: since, card_collected_rows: deduped }, userId);
  return deduped;
}

const CARD_TENDER_RE = /card|credit|debit/i;

/** '12/03(BD)-Dawn Mccoy' → 'dawn mccoy' */
export function codItemNameToPatient(name) {
  return String(name || '')
    .replace(/^\s*\d{1,2}\/\d{1,2}\s*\([A-Za-z]{2,4}\)\s*-?\s*/, '')
    .trim()
    .toLowerCase();
}

// A failed COD is released (money back on the card) when a refund entry is
// linked to its delivery_id, OR (link chains are routinely broken) by exact
// cents + same card location, with the refund landing after the delivery was
// created. Conservative: only releases on the exact amount match.
export function isFailedCodRefunded(item, refundRows, locIdForStore) {
  if (!item) return false;
  const id = item.delivery_id ? String(item.delivery_id) : null;
  const cents = Math.round(Number(item.amount || 0) * 100);
  // OWNER SPEC (Oct 8 2026): the refund must land ON OR AFTER the delivery's
  // DELIVERY DATE (not the created_date — a refund before the delivery date
  // is a different transaction, never this COD's release).
  const delivDate = String(item.date || '').slice(0, 10);
  const locId = locIdForStore ? String(locIdForStore(item.store_id)) : null;
  for (const r of refundRows || []) {
    if (id && String(r?.delivery_id || '') === id) return true;
    if (
      cents > 0 &&
      Math.round(Number(r?.amount_cents || 0)) === cents &&
      (!locId || String(r?.location_id || '') === locId) &&
      (!delivDate || !r?.occurred_at || String(edmontonWallString(new Date(r.occurred_at))).slice(0, 10) >= delivDate)
    ) return true;
  }
  return false;
}

// ============================================================================
// REFUND-POSTED ALERT (owner spec Oct 9 2026): when a FAILED COD's refund is
// auto-detected in the Square ledger, notify the App Owner AND the delivery's
// assigned driver — ONE in-app message + ONE push each, deduped to a single
// send when the owner and driver are the same user.
//   "Refund for [Patient] from [Date] has been posted."
//   "Funds are now available on the [Store] card."
// Idempotent per delivery via AppSettings 'square_refund_alerts'
// ({deliveryId: {at, by}}). Refunds older than 14 days are marked silently
// (no historical flood on first deploy). Owner-gated: only devices whose
// user id is the owner send (ownerId is null otherwise) — driver devices
// detect but never send, avoiding duplicate pushes.
const SQUARE_REFUND_ALERTS_KEY = 'square_refund_alerts';
const REFUND_ALERT_MAX_AGE_MS = 14 * 86400000;
async function loadRefundAlertMarksMap() {
  const rows = await getAppSettingRows(SQUARE_REFUND_ALERTS_KEY).catch(() => []);
  const rec = (rows || []).filter(Boolean).sort((a, b) => String(b?.updated_date || '').localeCompare(String(a?.updated_date || '')))[0];
  const val = rec?.setting_value;
  if (!val || typeof val !== 'object') return { marks: {}, recordId: rec?.id || null };
  const marks = {};
  for (const [k, v] of Object.entries(val)) if (v && typeof v === 'object' && v.at) marks[k] = v;
  return { marks, recordId: rec?.id || null };
}
export async function sendFailedRefundAlerts(cfg, refundedFailed, ownerId) {
  try {
    if (!ownerId || !Array.isArray(refundedFailed) || refundedFailed.length === 0) return;
    const { marks, recordId } = await loadRefundAlertMarksMap();
    const now = Date.now();
    const fresh = refundedFailed.filter((x) => x?.delivery_id && !marks[String(x.delivery_id)]);
    if (!fresh.length) return;
    const { sendDeliveryMessage, sendPushForNotification } = await import('../utils/deliveryMessaging');
    const locName = (locId) => ((cfg?.locations || []).find((l) => l?.location_id === locId)?.name) || 'store';
    const nextMarks = { ...marks };
    let changed = false;
    for (const x of fresh) {
      const key = String(x.delivery_id);
      const refundT = x.refund_at ? new Date(x.refund_at).getTime() : null;
      if (refundT != null && Number.isFinite(refundT) && now - refundT > REFUND_ALERT_MAX_AGE_MS) {
        nextMarks[key] = { at: new Date().toISOString(), by: ownerId }; changed = true; // stale — mark silently
        continue;
      }
      const dateLabel = (() => { const dd = String(x.date || ''); const m = dd.slice(5, 7); const day = dd.slice(8, 10); return (m && day) ? `${m}/${day}` : dd; })();
      // OWNER SPEC: exactly 2 lines.
      const content = `Refund for ${x.patient || 'the patient'} from ${dateLabel} has been posted.
Funds are now available on the ${locName(x.loc_id)} card.`;
      const recipients = [...new Set([ownerId, x.driver_id].filter(Boolean))]; // owner==driver → single send
      let delivered = false;
      for (const rid of recipients) {
        const msg = await sendDeliveryMessage({
          senderId: ownerId, senderName: 'RxDeliver', receiverId: rid, receiverName: null, content
        }).catch(() => null);
        const res = await sendPushForNotification({
          receiverId: rid, senderName: 'RxDeliver', titleOverride: 'Refund Posted', content, url: '/squarebalances'
        }).catch(() => null);
        if (msg?.id || res?.sent > 0) delivered = true;
      }
      if (delivered) { nextMarks[key] = { at: new Date().toISOString(), by: ownerId }; changed = true; }
    }
    if (!changed) return;
    if (recordId) await base44.entities.AppSettings.update(recordId, { setting_value: nextMarks });
    else await base44.entities.AppSettings.create({ setting_key: SQUARE_REFUND_ALERTS_KEY, setting_value: nextMarks, description: 'Auto refund-posted alerts — {at, by} per failed delivery whose Square refund was detected (owner + driver notified once)' });
  } catch (e) {
    console.error('[useSquareBalancesSummary] refund alert failed:', e);
  }
}

// Manual refund marks ({deliveryId: {at, by}}) — the owner's backup path when
// auto detection misses a refund (the red Failed badge click). Reads the most
// recently updated record with the key (defensive: duplicate records have
// appeared before).
export async function loadFailedRefundMarksMap() {
  const rows = await getAppSettingRows(FAILED_REFUND_MARKS_KEY).catch(() => []);
  // MERGE EVERY ROW (Dec 30 2026): two rows carry this key (a duplicate has sat
  // there since Oct 15), and reading only the newest meant a device that updated
  // the older one wrote marks nobody could see.
  const out = {};
  for (const rec of (rows || []).filter(Boolean)) {
    const val = rec?.setting_value;
    for (const [k, v] of Object.entries(val && typeof val === 'object' ? val : {})) {
      if (!v || typeof v !== 'object' || !(v.at || v.refundedAt)) continue;
      const at = v.at || v.refundedAt;
      const prev = out[k];
      if (!prev || String(at) > String(prev.at)) out[k] = { at, by: v.by || null };
    }
  }
  return out;
}

// Mark a FAILED COD as refunded (owner clicks the red Failed badge). Idempotent
// upsert into the AppSettings record — safe to call repeatedly.
export async function markFailedCodRefunded(deliveryId, byId = null) {
  if (!deliveryId) return { ok: false, message: 'No delivery to mark' };
  const key = String(deliveryId);
  // ── OWNER REPORT (Dec 30 2026): "I've tried to mark this delivery as
  // officially refunded five times but it won't go." ───────────────────────
  // The mark used to be written to AppSettings FIRST and then `return existing`
  // on any later call, so the first click that failed to stamp the delivery made
  // the button dead forever: the map said refunded, the delivery said nothing,
  // and the page kept painting the row as Refunding from cod_refund_requested
  // (Bibloh Abdul Rauf, $12.06, 5 attempts, delivery never written since Dec 28).
  // The delivery stamp is now the gate and the map is bookkeeping only, so a
  // retry always repairs a half-finished mark.
  const at = new Date().toISOString();
  const existing = await loadFailedRefundMarksMap().catch(() => ({}));
  // READ THE DELIVERY, NEVER TRUST A COLD READ: a hot entity read budget makes
  // filter() resolve empty (the log showed "read budget hot — 148 reads in 60s"),
  // which silently skipped the stamp. Fall back to the local mirror.
  let d = null;
  try {
    const rows = await base44.entities.Delivery.filter({ id: key }, undefined, 1, 0);
    d = (rows || [])[0] || null;
  } catch (e) { d = null; }
  if (!d) {
    try {
      const local = await getAllDeliveriesIdb();
      d = (local || []).find((x) => String(x?.id || '') === key) || null;
    } catch (e) { d = null; }
  }
  if (!d) return { ok: false, message: 'Could not read that delivery — try again' };
  const alreadyStamped = !!String(d.cod_refunded_at || '');
  if (!alreadyStamped) {
    const amt = Number(d.cod_total_amount_required || 0);
    const payload = {
      cod_refunded_at: at,
      cod_refunded_amount: amt,
      cod_refunded_tender: 'credit',
    };
    try {
      // NEVER SWALLOWED (owner report above): a failed write must surface, or the
      // row stays Refunding while the toast claims success.
      await base44.entities.Delivery.update(key, payload);
    } catch (e) {
      return { ok: false, message: `Could not mark the COD refunded: ${e?.message || 'save failed'}` };
    }
    await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, [{ ...d, ...payload }]).catch(() => {});
    invalidateIdbReadCache('deliveries');
  }
  // BOOKKEEPING ONLY — never a reason to skip the stamp above.
  const next = { ...existing, [key]: existing[key] || { at: alreadyStamped ? String(d.cod_refunded_at) : at, by: byId || null } };
  try {
    const rows = await getAppSettingRows(FAILED_REFUND_MARKS_KEY).catch(() => []);
    const rec = (rows || []).filter(Boolean).sort((a, b) => String(b?.updated_date || '').localeCompare(String(a?.updated_date || '')))[0];
    if (rec?.id) await base44.entities.AppSettings.update(rec.id, { setting_value: next });
    else await base44.entities.AppSettings.create({ setting_key: FAILED_REFUND_MARKS_KEY, setting_value: next, description: 'Manual Refunded marks — {at, by} per failed delivery; clicking the Failed badge releases the COD back onto the card balance' });
  } catch (e) { /* the delivery stamp above is what releases the row */ }
  return { ok: true, message: 'Marked refunded — amount returned to the card balance' };
}

function windowSinceFor(cfg) {
  const tu = cfg?.trued_up_at ? new Date(cfg.trued_up_at) : null;
  const cutoffD = tu ? edmontonTodayKey(tu) : edmontonTodayKey();
  return new Date(new Date(`${cutoffD}T00:00:00Z`).getTime() - 3 * 86400000).toISOString();
}

// One row per square_id, whatever the table holds (Oct 2 2026): a mid-storm
// ledger sync once re-created rows as duplicates, and each copy of a swipe
// re-counted its amount AND its ~7-cent fee in the card-balance math. The
// sync now dedupes on write; this dedupes on read so the math is correct
// even against pre-fix duplicate rows.
// Entry-kind transition (owner revamp, Oct 3 2026): sale -> collected,
// payout -> card_spend. The DB backfill rewrites old rows, but IDB window
// caches can still hold old-kind rows for up to 10 minutes — every reader
// accepts BOTH values until the migration fully settles.
const SALE_KINDS = ['sale', 'collected'];
const PAYOUT_KINDS = ['payout', 'card_spend'];
const isSaleKind = (e) => SALE_KINDS.includes(String(e?.entry_kind || ''));
const isPayoutKind = (e) => PAYOUT_KINDS.includes(String(e?.entry_kind || ''));

function dedupeBySquareId(rows) {
  const seen = new Set();
  const out = [];
  for (const r of rows || []) {
    const key = r?.square_id || r?.id || null;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

export async function loadCardSales(cfg, userId = null) {
  if (!cfg?.trued_up_at) return [];
  const cached = await freshLedgerWindows(cfg, userId);
  if (cached && cached.fetched?.sales) return dedupeBySquareId(cached.sales);
  const out = [];
  let skip = 0;
  let failed = false;
  for (let page = 0; page < 40; page++) {
    const rows = await ledgerRead(
      { tender_type: 'CARD', status: 'COMPLETED', occurred_at: { $gte: cfg.trued_up_at } },
      'created_date', 500, skip
    );
    if (rows === null) { failed = true; break; }
    out.push(...rows);
    if (rows.length < 500) break;
    skip += 500;
  }
  if (failed) return lastGoodLedgerField('sales', 'card sales');
  const deduped = dedupeBySquareId(out).filter(isSaleKind);
  writeLedgerCache({ trued_up_at: cfg.trued_up_at, sales: deduped }, userId);
  return deduped;
}

// cod_collection ledger rows windowed to the candidate horizon (Oct 2 2026):
// previously an UNWINDOWED full scan — every confirmed COD ring ever recorded —
// on every refresh. Only candidates dated cutoff-onward can be confirmed, and
// a ring always lands AFTER its delivery's date, so the window is lossless.
// Fully paged (the old unpageed filter silently truncated at the server's
// default page size anyway).
async function loadCodSales(cfg, userId = null) {
  const since = windowSinceFor(cfg);
  const cached = await freshLedgerWindows(cfg, userId);
  if (cached && cached.window_since === since && cached.fetched?.cod_sales) return dedupeBySquareId(cached.cod_sales);
  const out = [];
  let skip = 0;
  for (let page = 0; page < 20; page++) {
    const rows = await ledgerRead(
      { sale_class: 'cod_collection', occurred_at: { $gte: since } },
      'created_date', 500, skip
    );
    if (rows === null) { failed = true; break; }
    out.push(...rows);
    if (rows.length < 500) break;
    skip += 500;
  }
  if (failed) return lastGoodLedgerField('cod_sales', 'COD collections');
  const deduped = dedupeBySquareId(out);
  writeLedgerCache({ trued_up_at: cfg?.trued_up_at || null, window_since: since, cod_sales: deduped }, userId);
  return deduped;
}

// Completed sales for the unlinked-ring fallback, same window as loadCodSales.
async function loadWindowSales(cfg, userId = null) {
  const since = windowSinceFor(cfg);
  const cached = await freshLedgerWindows(cfg, userId);
  if (cached && cached.window_since === since && cached.fetched?.window_sales) return dedupeBySquareId(cached.window_sales);
  const out = [];
  let skip = 0;
  let failed = false;
  for (let page = 0; page < 20; page++) {
    const rows = await ledgerRead(
      { status: 'COMPLETED', occurred_at: { $gte: since } },
      'created_date', 500, skip
    );
    if (rows === null) { failed = true; break; }
    out.push(...rows);
    if (rows.length < 500) break;
    skip += 500;
  }
  if (failed) return lastGoodLedgerField('window_sales', 'window sales');
  const dedupedW = dedupeBySquareId(out).filter(isSaleKind);
  writeLedgerCache({ trued_up_at: cfg?.trued_up_at || null, window_since: since, window_sales: dedupedW }, userId);
  return dedupedW;
}

// Card-spend EVIDENCE pool (owner spec, Oct 3 2026): a swiped COD appears in
// the ledger as either ONE sale or a COMBINATION of 2+ partial sales totaling
// the COD amount — same date, same store, same customer card — and the story
// almost always carries one or more FAILED (declined) entries on that card
// too. The badge/rows "Card Spend" pill needs BOTH sides of that story, so
// this loads 30 days of completed CARD sales plus every decline, riding the
// same 10-minute IDB windows cache. 30 days covers the full "Past
// uncollected" list; older CODs than that never had swipes detected anyway.
export async function loadCardSpendEvidence(cfg, userId = null) {
  // Day-aligned so the cache key is stable across calls within a day (the
  // 10-minute TTL guard in freshLedgerWindows still bounds staleness).
  const since = new Date(Math.floor(Date.now() / 86400000) * 86400000 - 30 * 86400000).toISOString();
  const cached = await freshLedgerWindows(cfg, userId);
  if (cached && cached.evidence_since === since && cached.fetched?.evidence_sales && cached.fetched?.evidence_declines) {
    return { sales: dedupeBySquareId(cached.evidence_sales).filter(isSaleKind), declines: dedupeBySquareId(cached.evidence_declines) };
  }
  const sales = [];
  const declines = [];
  let skip = 0;
  // Owner report (Oct 6 2026): Square's own app shows some card-spend swipes
  // under a "Pending" header — authorized but not yet settled (e.g. Elaine
  // Ash's 49.98). Those must be eligible for the Card Spend badge too, not
  // just COMPLETED ones, so pull all three in-flight-or-settled statuses.
  let evidenceFailed = false;
  for (const st of ['COMPLETED', 'APPROVED', 'PENDING']) {
    skip = 0;
    for (let page = 0; page < 20; page++) {
      const rows = await ledgerRead(
        { tender_type: 'CARD', status: st, occurred_at: { $gte: since } },
        'created_date', 500, skip
      );
      if (rows === null) { evidenceFailed = true; break; }
      sales.push(...rows);
      if (rows.length < 500) break;
      skip += 500;
    }
    if (evidenceFailed) break;
  }
  skip = 0;
  for (let page = 0; page < 20; page++) {
    const rows = await ledgerRead(
      { entry_kind: 'decline', occurred_at: { $gte: since } },
      'created_date', 500, skip
    );
    if (rows === null) { evidenceFailed = true; break; }
    declines.push(...rows);
    if (rows.length < 500) break;
    skip += 500;
  }
  if (evidenceFailed) {
    const cached = ledgerCache.data?.fetched?.evidence_sales ? ledgerCache.data : null;
    console.warn('[SquareBalances] card-spend evidence read failed — keeping the last good rows');
    return { sales: cached?.evidence_sales || [], declines: cached?.evidence_declines || [] };
  }
  const dedupedSales = dedupeBySquareId(sales).filter(isSaleKind);
  const dedupedDeclines = dedupeBySquareId(declines);
  writeLedgerCache({ trued_up_at: cfg?.trued_up_at || null, evidence_since: since, evidence_sales: dedupedSales, evidence_declines: dedupedDeclines }, userId);
  return { sales: dedupedSales, declines: dedupedDeclines };
}

// Bank sweeps (BATCH payouts) since the true-up. Square auto-transfers the
// card balance to the linked bank account — the real card DROPS by these,
// so the estimate must subtract them (owner mismatch report, Oct 2 2026:
// Bonnie Doon swept $75.59 the same day and the app kept showing it).
// SIMPLE payouts are EXCLUDED: they are Square's per-sale withholdings
// (loan/folder), which the credits formula already deducts via
// loan_rate/folder_rate — subtracting them again would double-count.
// Verified live: BATCH = sale − fee − loan% − 2% exactly, SIMPLE = 2% of sale.
// Only PAID/SENT have actually left the balance (PENDING/IN_PROGRESS have not,
// CANCELED/FAILED never will). Dedupe by square_id AND amount+time+type —
// duplicate payout rows exist in the ledger (Callingwood Oct 2: the same
// 05:37Z payout persisted twice).
export async function loadCardPayouts(cfg, userId = null) {
  if (!cfg?.trued_up_at) return [];
  const cached = await freshLedgerWindows(cfg, userId);
  if (cached && cached.fetched?.payouts) return cached.payouts || [];
  // OWNER REPORT Oct 7 2026 ("balances way off since true-up"): the previous
  // model subtracted each card sale's settled_cents as a "bank sweep" — but
  // that money never LEAVES the card. Square auto-sweeps each sale's net
  // FROM the store location balance ONTO the card (BATCH payout, destination
  // SQUARE_STORED_BALANCE — stored by squareLedgerSync as 'store_topup',
  // owner spec Oct 5: "actual collected, not the settled amounts").
  // Subtracting it while ALSO crediting the delivery net collection netted
  // every collection to ~zero while the real cards grew (CW was ~$113 low).
  // Only REAL withdrawals subtract now: negative payouts recorded by the
  // sync as entry_kind 'store_withdraw'. Topups/arrivals are display-only —
  // the delivery credits already represent them.
  const rows = [];
  let skip = 0;
  let payoutFailed = false;
  for (let page = 0; page < 20; page++) {
    const list = await ledgerRead(
      { occurred_at: { $gte: cfg.trued_up_at } },
      'created_date', 500, skip
    );
    if (list === null) { payoutFailed = true; break; }
    rows.push(...list);
    if (list.length < 500) break;
    skip += 500;
  }
  if (payoutFailed) return lastGoodLedgerField('payouts', 'bank sweeps');
  const seenId = new Set();
  const out = [];
  for (const r of rows || []) {
    if (String(r?.entry_kind || '') !== 'store_withdraw') continue;
    const st = String(r?.status || '').toUpperCase();
    if (st === 'PENDING' || st === 'IN_PROGRESS' || st === 'FAILED') continue;
    if (!r?.id || !r?.square_id || seenId.has(r.square_id)) continue;
    seenId.add(r.square_id);
    const cents = Math.abs(Math.round(Number(r.amount_cents || 0)));
    out.push({ id: r.id, location_id: r.location_id, amount: cents / 100, amount_cents: cents, occurred_at: r.occurred_at, status: r.status });
  }
  writeLedgerCache({ trued_up_at: cfg.trued_up_at, payouts: out }, userId);
  return out;
}

// Card top-ups — fund transfers ONTO the Square Cards (owner request, Oct 3
// 2026: "pull transfer records card-to-card / folder-to-card"). The sync
// stores them as entry_kind 'card_topup' at the card (MOBILE) locations:
// per-sale money moves (attributed to the source store) and, when Square
// exposes them, manual folder/card-to-card transfers (unattributed).
// They CREDIT the card — PAYOUT_KINDS above deliberately excludes
// card_topup so sweeps math can never subtract them. Not yet wired into
// cardEstimate (owner's call — see Oct 3 notes); shown as records on the
// Balances page so transfers finally show up.
export async function loadCardTopups(cfg, userId = null) {
  if (!cfg?.trued_up_at) return [];
  const cached = await freshLedgerWindows(cfg, userId);
  if (cached && cached.fetched?.topups) return cached.topups || [];
  const rows = [];
  let skip = 0;
  let topupFailed = false;
  for (let page = 0; page < 20; page++) {
    const list = await ledgerRead(
      { occurred_at: { $gte: cfg.trued_up_at } },
      'created_date', 500, skip
    );
    if (list === null) { topupFailed = true; break; }
    // 'card_topup' = manual folder/card-to-card transfers; 'store_topup' =
    // Square's auto-sweep of each card sale's net ONTO the card (owner spec
    // Oct 5) — both are ARRIVALS, display-only (the estimate credits
    // collections via delivery data, not these rows).
    rows.push(...list.filter((r) => ['card_topup', 'store_topup'].includes(String(r?.entry_kind || ''))));
    if (list.length < 500) break;
    skip += 500;
  }
  if (topupFailed) return lastGoodLedgerField('topups', 'card top-ups');
  // Resolve each sweep's SOURCE PAYMENT (the CHARGE id is the last segment of
  // reason) to its collected ledger row, which carries delivery/patient links and
  // the sale class. One batched read per 25 ids; any failure just leaves the row
  // unlabelled (owner spec Nov 16 2026: show the patient, not the card name).
  const deduped = dedupeBySquareId(rows);
  const srcIdOf = (r) => {
    const parts = String(r?.reason || '').split('|').map((x) => x.trim()).filter(Boolean);
    const last = parts[parts.length - 1] || '';
    return /^[A-Za-z0-9]{20,}$/.test(last) && !/^STORE_CARD/.test(last) ? last : null;
  };
  // ONE READ PER CHUNK, NOT ONE PER ID (owner report Dec 31 2026: "What is a
  // real issue still is the rate limits for the Square balance page"). This
  // resolved each sweep's source payment with its OWN filter call — 25 parallel
  // entity_list requests per chunk, so a page load with 150 sweeps spent 150 of
  // the 210 reads/min budget on labelling top-ups alone and the rest of the page
  // 429'd. One $in query per 100 ids answers the same question with a fraction
  // of the calls.
  const srcIds = [...new Set(deduped.map(srcIdOf).filter(Boolean))];
  const srcById = new Map();
  for (let i = 0; i < srcIds.length; i += 100) {
    const chunk = srcIds.slice(i, i + 100);
    const found = await base44.entities.SquareLedgerEntry
      .filter({ square_id: { $in: chunk } })
      .catch(() => null);
    if (Array.isArray(found)) {
      found.forEach((row) => { if (row?.square_id) srcById.set(String(row.square_id), row); });
    }
  }
  const out = [];
  for (const r of deduped) {
    const sid = srcIdOf(r);
    const src = sid ? srcById.get(sid) : null;
    out.push({
      id: r.id,
      square_id: r.square_id,
      card_location_id: r.location_id || null,
      card_name: r.location_name || null,
      amount: Number(r.amount_cents || 0) / 100,
      occurred_at: r.occurred_at || null,
      attributed_location_id: r.attributed_location_id || null,
      reason: r.reason || null,
      entry_kind: r.entry_kind || null,
      // 'top_up' (blue) | 'card_sale' (green); older rows fall back to the source sale
      sale_class: r.sale_class === 'top_up' || src?.sale_class === 'top_up' ? 'top_up' : (r.entry_kind === 'store_topup' ? 'card_sale' : null),
      gross: src ? Number(src.amount_cents || 0) / 100 : null,
      // OWNER REPORT (Dec 7 2026, Callingwood): the Card Top Up row printed
      // 79.93 on the full-amount line and 59.86 on the settled line. The feed
      // never carried settled_cents, so the row could not tell Square's net
      // (79.93) from a gross and fell back to net minus fees. Carry it through.
      settled_cents: r.settled_cents != null ? Number(r.settled_cents) : null,
      fee_cents: r.fee_cents != null ? Number(r.fee_cents) : null,
      loan_cents: r.loan_cents != null ? Number(r.loan_cents) : null,
      folder_cents: r.folder_cents != null ? Number(r.folder_cents) : null,
      source_payment_id: sid,
      delivery_id: src?.delivery_id || null,
      patient_id: src?.patient_id || null,
      cod_item_name: src?.cod_item_name || null,
      // OWNER REQUEST (Dec 5 2026): the top-up row's tender badge must read
      // Debit or Credit from the TRANSACTION data, not a guessed 'Pending'.
      // Square gives the card brand on the source collection row (INTERAC for a
      // debit card, VISA / MASTERCARD for credit), so carry both through.
      card_brand: src?.card_brand || r?.card_brand || null,
      tender_type: src?.tender_type || r?.tender_type || null,
    });
  }
  writeLedgerCache({ trued_up_at: cfg.trued_up_at, topups: out }, userId);
  return out;
}

export function payoutsByLocation(payouts) {
  const m = new Map();
  for (const p of payouts || []) {
    if (!p?.location_id) continue;
    m.set(p.location_id, (m.get(p.location_id) || 0) + (Number(p.amount) || 0) / 100);
  }
  return m;
}

export async function buildStoreNameMap() {
  // IDB-first (Oct 2 2026): the app sync keeps STORES fresh locally.
  const rows = await idbOrApi(offlineDB.STORES.STORES, 'stores', IDB_REF_TTL,
    () => base44.entities.Store.list(), 5);
  const m = new Map();
  (rows || []).forEach((s) => { if (s?.id) m.set(String(s.id), s?.name || String(s.id)); });
  return m;
}

export async function buildStoreToLocMap() {
  const [storesRaw, cfgsRaw] = await Promise.all([
    idbOrApi(offlineDB.STORES.STORES, 'stores', IDB_REF_TTL,
      () => base44.entities.Store.list(), 5),
    idbOrApi(offlineDB.STORES.SQUARE_LOCATION_CONFIGS, 'locCfgs', IDB_REF_TTL,
      () => base44.entities.SquareLocationConfig.list(), 1),
  ]);
  const cfgLoc = new Map();
  (cfgsRaw || []).forEach((c) => { if (c?.id && c?.square_location_id) cfgLoc.set(c.id, c.square_location_id); });
  const storeToLoc = new Map();
  (storesRaw || []).forEach((s) => {
    const loc = s?.square_location_config_id ? cfgLoc.get(s.square_location_config_id) : null;
    if (s?.id && loc) storeToLoc.set(String(s.id), loc);
  });
  return storeToLoc;
}

// Same COD-outstanding rules as SquareBalancesView: pending/in-transit CODs minus
// non-cash payments, plus completed cash CODs not yet rung at Square.
// SINGLE shared COD-outstanding computation (Oct 2 2026). This is the ONE
// source of truth used by BOTH the sidebar badge and the Square Balances page
// (ported verbatim from the page's computeLocalOutstanding — the two had
// drifted into identical-looking but separately-maintained copies, and a
// swallowed fetch failure in the badge's copy silently zeroed the owner's
// CODs-out while the page's copy computed correctly, producing the
// "badge says 565, page says 546.96" mismatch).
// Unlike the old badge copy, fetch helpers here DO NOT swallow errors — a
// failed Store/SquareLocationConfig/Delivery/SquareLedgerEntry call THROWS,
// the caller retries once, and only a second failure degrades to null (which
// loadSummary flags as degraded and self-heals with a delayed forced reload).
export async function computeCodOutstandingDetailed(cfgArg, userId = null) {
  // IDB-first for the app-synced reference data (no API cost); the Square
  // ledger scans stay on the API (ledger rows change only via squareLedgerSync,
  // so they are one bounded read each, windowed where possible).
  // OWNER SPEC (Oct 7 2026): outstanding is STRICTLY delivery data — pending /
  // in_transit / en_route deliveries with a required COD. All Square-ledger
  // reads are gone (they only ever held half the collections). A FINISHED
  // delivery is collected: its money is calculated into the card estimate via
  // loadDeliveryCardCredits (Debit/Credit) or lands as drawer cash (Cash badge)
  // — finished rows no longer linger here as "awaiting Square".
  const [storesRaw, cfgsRaw, patientsRaw, allDeliveries] = await Promise.all([
    idbOrApi(offlineDB.STORES.STORES, 'stores', IDB_REF_TTL, () => base44.entities.Store.list(), 5),
    idbOrApi(offlineDB.STORES.SQUARE_LOCATION_CONFIGS, 'locCfgs', IDB_REF_TTL, () => base44.entities.SquareLocationConfig.list(), 1),
    idbOrApi(offlineDB.STORES.PATIENTS, 'patients', IDB_REF_TTL, () => base44.entities.Patient.list(), 20),
    getAllDeliveriesIdb(),
  ]);
  const patientById = new Map();
  (patientsRaw || []).forEach((p) => { if (p?.id) patientById.set(String(p.id), p); if (p?.patient_id) patientById.set(String(p.patient_id), p); });
  const patientNameOf = (pid) => (pid ? (patientById.get(String(pid))?.full_name || null) : null);
  const cfgLoc = new Map();
  (cfgsRaw || []).forEach((c) => { if (c?.id && c?.square_location_id) cfgLoc.set(c.id, c.square_location_id); });
  const storeToLoc = new Map();
  // Store badge info (owner report Oct 5 2026: badges missing next to patient
  // names on Uncollected / Past uncollected rows). computeCodOutstandingDetailed
  // items only carried store_id — the render reads it.storeAbbrev/storeColor
  // which were always undefined for delivery-derived rows.
  const storeInfoById = new Map();
  (storesRaw || []).forEach((s) => {
    const loc = s?.square_location_config_id ? cfgLoc.get(s.square_location_config_id) : null;
    if (s?.id && loc) storeToLoc.set(String(s.id), loc);
    if (s?.id) storeInfoById.set(String(s.id), { abbreviation: s?.abbreviation || null, color: s?.color || null });
  });
  // A COD's CHARGE belongs to the same card its money settled on (owner report
  // Dec 29 2026): the Scona $36.73 was deducted off Bonnie Doon while Square
  // charged Callingwood, so Callingwood's card read $36.73 high and Bonnie
  // Doon's loan read $6.06 low. Square's own collected row decides the card.
  const cardLocByDelivery = await loadDeliveryCardLocationMap(cfgArg, userId);
  const locOfDelivery = (d) => (d?.id && cardLocByDelivery.get(String(d.id))) || storeToLoc.get(String(d?.store_id || '')) || null;
  const storeBadgeOf = (sid) => {
    const si = sid ? storeInfoById.get(String(sid)) : null;
    return si ? { storeAbbrev: si.abbreviation, storeColor: si.color } : { storeAbbrev: null, storeColor: null };
  };
  const cfg = cfgArg;
  const tu = cfg?.trued_up_at ? new Date(cfg.trued_up_at) : null;
  // OWNER DIRECTIVE (Oct 31 2026): "Charged to Card" must reflect ONLY the
  // CURRENT active/pending, uncollected COD. The old gate counted everything
  // dated since the last True-Up (minus 6h), so the total kept stacking days
  // of uncollected CODs and never looked like the current route. Outstanding
  // now counts ONLY the current window — yesterday, today and any future-dated
  // pending stop (Edmonton dates). Anything older is not money the card is
  // holding today and drops out of the total, the badge and the forecast.
  const edmDateString = (ms = Date.now()) => new Date(ms).toLocaleDateString('en-CA', { timeZone: 'America/Edmonton' });
  const oldestCountedDate = edmDateString(Date.now() - 86400000);
  const isCounted = (d) => {
    const dd = String(d?.delivery_date || '').slice(0, 10);
    if (!dd) return false;
    return dd >= oldestCountedDate;
  };
  // BALANCE-SIDE SCOPE (owner report Oct 31 2026: once Charged to Card was cut
  // to the current window, the ACTUAL card balance read too HIGH). Display and
  // the Charged-to-Card total stay current-window only, but the pending
  // DEDUCTION must keep counting every uncollected COD the card was already
  // charged for since the last True-Up. Otherwise a 3-day-old past-due stop
  // silently drops its deduction and the estimate inflates by that amount.
  // Cutoff mirrors computePendingCodDeduction (true-up − 6h, compared by date).
  const tuCutoffDate = tu != null ? edmontonTodayKey(tu) : null;
  // OWNER RULE (Dec 22 2026): "even if the Not tapped item was set before the
  // last true up it should still affect the card balance once I mark it as card
  // spend because the Not Tapped tag means it was never deducted off the card in
  // the first place." The PILL decides, not the window. A COD whose spend mark
  // was touched at or after the last True-Up is back in the deduction pool even
  // when its delivery date predates the window, so a Card Spend click on an old
  // Not Tapped row takes its amount off the card. It stays in the pool until the
  // next True-Up counts it, the same lifetime every other deduction has; a row
  // still wearing Not Tapped is skipped later by computePendingCodDeduction.
  const scopeMarkTouchedAt = await (async () => {
    try {
      const rows = await getAppSettingRows(SPEND_MARKS_KEY).catch(() => []);
      // TWO RECORDS SHARE THIS KEY (the stale 2-mark row from Nov 1 and the live
      // one). Reading rows[0] picked the stale record on some devices, so this
      // map came back EMPTY, no delivery ever entered the pool by touch, and a
      // Card Spend click moved nothing on the card. Read every row oldest-first
      // and let the newest value win per delivery, the same way the marks reader
      // above resolves duplicates.
      const ordered = (Array.isArray(rows) ? rows : [])
        .filter(Boolean)
        .sort((a, b) => String(a?.updated_date || '').localeCompare(String(b?.updated_date || '')));
      const out = {};
      for (const rec of ordered) {
        const val = rec?.setting_value;
        for (const [k, v] of Object.entries(val && typeof val === 'object' ? val : {})) {
          if (!v || typeof v !== 'object') continue;
          const raw = v.touchedAt || v.notTappedAt;
          if (!raw) continue;
          const t = new Date(raw).getTime();
          if (Number.isFinite(t)) out[k] = t;
        }
      }
      return out;
    } catch { return {}; }
  })();
  const inScopeByTouch = (d) => {
    const t = scopeMarkTouchedAt[String(d?.id || '')];
    return t != null && (tu == null || t >= tu);
  };
  const inBalanceScope = (d) => {
    if (isCounted(d)) return true;
    if (inScopeByTouch(d)) return true;
    const dd = String(d?.delivery_date || '').slice(0, 10);
    if (!dd) return false;
    return tuCutoffDate == null ? true : dd >= tuCutoffDate;
  };
  // Legacy-window items: they do NOT show in the Uncollected lists or the
  // Charged-to-Card total, they only ride into the deduction math.
  const legacyDeductByLoc = new Map();
  const pushLegacy = (locId, item) => {
    if (!locId || !item) return;
    if (!legacyDeductByLoc.has(locId)) legacyDeductByLoc.set(locId, []);
    legacyDeductByLoc.get(locId).push(item);
  };
  const centsOf = (n) => Math.round(Number(n || 0) * 100);

  const byLoc = new Map();
  const aggFor = (locId) => {
    if (!byLoc.has(locId)) byLoc.set(locId, { total: 0, pendingCount: 0, awaitingCount: 0, items: [] });
    return byLoc.get(locId);
  };

  // 'failed' included (owner spec Oct 8 2026): a failed delivery's COD is
  // still uncollected money off the card — it stays in the Uncollected lists
  // and keeps its pending deduction until a refund is detected (auto from the
  // Square ledger, or manual via the owner clicking the red Failed badge).
  // The true-up window can begin AFTER a collection that still has to be
  // recognised (Robert's Dec 3 rows were collected at 8:15 PM, minutes before
  // that evening's true-up), so the collection scan reaches back to the oldest
  // COD delivery the page can still list or deduct, capped at 60 days.
  const collectedSinceFloor = edmontonTodayKey(new Date(Date.now() - 60 * 86400000));
  const earliestCodDate = (allDeliveries || []).reduce((min, d) => {
    if (Number(d?.cod_total_amount_required || 0) <= 0) return min;
    const dd = String(d?.delivery_date || '').slice(0, 10);
    if (!dd || dd < collectedSinceFloor) return min;
    return (!min || dd < min) ? dd : min;
  }, null);
  const collectedSince = earliestCodDate ? `${earliestCodDate}T00:00:00Z` : null;
  const [refundRows, manualRefundMarks, cardCollectedRows] = await Promise.all([
    loadFailedRefundEntries(cfg, userId).catch(() => []),
    loadFailedRefundMarksMap().catch(() => ({})),
    loadSquareCardCollectedRows(cfg, userId, collectedSince).catch(() => [])
  ]);
  // SQUARE CARD COLLECTIONS (owner report Dec 4 2026): index the card
  // collections Square actually took, by location + cents, so a COD can be
  // recognised as collected even when its local tender still says 'Cash'.
  const cardCollectedByLocCents = new Map();
  for (const r of cardCollectedRows || []) {
    if (!CARD_TENDER_RE.test(String(r?.tender_type || ''))) continue;
    const st = String(r?.status || '').toUpperCase();
    if (st && st !== 'APPROVED' && st !== 'COMPLETED' && st !== 'CAPTURED') continue;
    const key = `${String(r?.location_id || '')}|${Math.round(Number(r?.amount_cents || 0))}`;
    if (!cardCollectedByLocCents.has(key)) cardCollectedByLocCents.set(key, []);
    cardCollectedByLocCents.get(key).push(r);
  }
  // ONE RULE (owner rule Dec 5 2026): the delivery's own cod_payments decide
  // whether a COD is collected on a card. Square's ledger annotates a collected
  // row with money detail (fee, loan, folder, settle) and never moves a COD
  // between Collected and Uncollected. The guards that used to live here
  // (updated_date, note markers, confirmed stamps, ledger cents+name matching)
  // are deleted on purpose: each one let money evidence outvote the delivery,
  // which is exactly the "confusing rules" the owner called out.
  const isSquareCardCollected = (d) => codIsCollectedOnCard(d);

  // LEGACY RETRY-PAIR INDEX (owner report Oct 8 2026, the $12.17 TR61/TR68
  // pair): a failed COD retried BEFORE the cod_retried_at stamp shipped (or
  // retried from a device still running pre-fix code, e.g. the lagging
  // production APK) has no stamp — the failed original kept showing in
  // Uncollected and kept its card-side total while the retry ALSO carried
  // the COD, double-counting the amount off the card. Runtime dedupe
  // (self-healing, no writes): a FAILED COD is hidden when a NEWER delivery
  // exists for the SAME patient with the SAME COD amount that is active or
  // completed — the retry signature. Index built once (patient → entries).
  // RETRY INDEXES (owner spec Oct 27 2026 evening): a FAILED COD SHOWS on
  // the store card UNLESS a successfully COMPLETED delivery exists later
  // (same day or another date) for the same patient + amount — that
  // completed retry collected the money, so the failed original must stop
  // showing/deducting. The cod_retried_at stamp and active-retry signatures
  // alone NO LONGER hide a failed row.
  // retryIdx (pending/in_transit/en_route/FAILED) pairs for the
  // EARLIEST-DATE rule below — failed retries are covered too, so
  // failed->failed chains collapse to the OLDEST failed row (charged once).
  const retryIdx = new Map();
  const completedRetryIdx = new Map();
  for (const x of allDeliveries || []) {
    if (!x?.patient_id || !x?.id || !x?.created_date) continue;
    const amt = Math.round(centsOf(x?.cod_total_amount_required));
    if (!(amt > 0)) continue;
    const st = String(x?.status || '');
    const target = ['pending', 'in_transit', 'en_route', 'failed'].includes(st) ? retryIdx
      : (st === 'completed' ? completedRetryIdx : null);
    if (!target) continue;
    const k = String(x.patient_id);
    if (!target.has(k)) target.set(k, []);
    target.get(k).push({ amt, createdT: new Date(x.created_date).getTime(), id: String(x.id) });
  }
  const hasCompletedRetry = (d, amtCents) => {
    const createdT = d?.created_date ? new Date(d.created_date).getTime() : 0;
    for (const e of completedRetryIdx.get(String(d?.patient_id || '')) || []) {
      if (e.amt === amtCents && e.createdT > createdT) return true;
    }
    return false;
  };
  // EARLIEST-DATE RULE (owner spec Oct 27 2026, Carmen St-Pierre $64.38):
  // a FAILED COD with an ACTIVE retry and NO refund in between was charged
  // ONCE — on the failed (earliest) day. The charge must account exactly
  // once, on that earliest date: the failed original KEEPS its row (dated
  // 10/26-style) and the ACTIVE retry's row is HIDDEN (its catalog row is
  // suppressed too via covers_retry_ids on the kept item). When a refund WAS
  // issued or manually marked between failed and retry, the original is
  // released (hidden) and the retry carries the charge on its own date.
  const failedKeepIds = new Set();
  const retryCoveredIds = new Set();
  const coversByFailed = new Map();
  const failedHiddenByCompleted = new Set(); // completed same-amount retry collected it
  // RETRY-PAIR REGISTRY (owner report Oct 27 2026 evening, Carmen $64.38
  // Callingwood): a retried COD's CHARGE belongs to its failed ORIGINAL.
  // The completed retry's deductItem is tagged with the ORIGINAL's
  // id/date/created so the true-up gates in computePendingCodDeduction
  // (counted-ids, pre-true-up neutral, amount-entered-since) judge the ONE
  // real charge — not a phantom brand-new one. Without this, a failed COD
  // already counted at a card true-up got re-deducted through its retry's
  // 'collected_charge', taking the amount off the card total twice.
  const retryPairById = new Map(); // retryDeliveryId -> { id, date, created } of the failed original
  // Oldest-first so failed->failed chains collapse to the EARLIEST row.
  const failedRowsAsc = [...(deliveriesWithStatus(allDeliveries, 'failed') || [])]
    .sort((a, b) => (new Date(a?.created_date || 0).getTime() - new Date(b?.created_date || 0).getTime()));
  for (const d of failedRowsAsc) {
    const required = Number(d?.cod_total_amount_required || 0);
    if (required <= 0 || !inBalanceScope(d) || d?.cod_confirmed_collected || !d?.id) continue;
    const amtC = Math.round(centsOf(required));
    const item0 = { delivery_id: d.id, amount: amtC / 100, date: String(d.delivery_date || '').slice(0, 10), store_id: d.store_id };
    const refunded = !!manualRefundMarks[String(d.id)]
      || isFailedCodRefunded(item0, refundRows, (sid) => storeToLoc.get(String(sid || '')));
    if (refunded) continue; // refund between failed and retry — retry counts on its own date
    const _createdT = d?.created_date ? new Date(d.created_date).getTime() : 0;
    const _pairOf = { id: String(d.id), date: String(d.delivery_date || '').slice(0, 10), created: d.created_date || null };
    const _setPair = (rid) => { if (rid && !retryPairById.has(String(rid))) retryPairById.set(String(rid), _pairOf); };
    if (d?.cod_retry_delivery_id) _setPair(d.cod_retry_delivery_id);
    const _pk = String(d?.patient_id || '');
    for (const e of (retryIdx.get(_pk) || [])) { if (e.amt === amtC && e.createdT > _createdT) _setPair(e.id); }
    for (const e of (completedRetryIdx.get(_pk) || [])) { if (e.amt === amtC && e.createdT > _createdT) _setPair(e.id); }
    if (retryCoveredIds.has(String(d.id))) continue; // covered by an OLDER kept failed — chain collapses
    // OWNER SPEC (Oct 27 2026 evening): hide the failed original ONLY when a
    // successfully COMPLETED delivery exists later (same day or another date)
    // for the same amount — it collected the money.
    if (hasCompletedRetry(d, amtC)) { failedHiddenByCompleted.add(String(d.id)); continue; }
    const createdT = d?.created_date ? new Date(d.created_date).getTime() : 0;
    const covers = [];
    for (const e of retryIdx.get(String(d?.patient_id || '')) || []) {
      if (e.amt === amtC && e.createdT > createdT) covers.push(e.id);
    }
    if (covers.length) {
      failedKeepIds.add(String(d.id));
      coversByFailed.set(String(d.id), covers);
      covers.forEach((cid) => retryCoveredIds.add(cid));
    }
  }
  const autoRefundedFailed = []; // owner+driver refund-posted alert payload
  for (const status of ['pending', 'in_transit', 'en_route', 'failed']) {
    const rows = deliveriesWithStatus(allDeliveries, status);
    for (const d of rows || []) {
      const required = Number(d?.cod_total_amount_required || 0);
      if (required <= 0 || !inBalanceScope(d) || d?.cod_confirmed_collected) continue;
      const locId = locOfDelivery(d);
      if (!locId) continue;
      const payments = Array.isArray(d?.cod_payments) ? d.cod_payments : [];
      const nonCash = codCollectedNonCashCents(payments);
      const outstanding = Math.max(0, centsOf(required) - nonCash);
      if (outstanding <= 0) continue;
      // EARLIEST-DATE RULE (Oct 27 2026): an ACTIVE retry whose charge is
      // already shown via its KEPT failed original (no refund in between)
      // is HIDDEN — the pair accounts once, on the failed (earliest) date.
      if (retryCoveredIds.has(String(d.id))) continue; // covered by an older kept failed (active OR failed retry)
      // FAILED + RETRIED (owner rule, Oct 8 2026): the retry delivery now
      // carries this COD — the original must NOT show at all and must stop
      // deducting, or the amount is taken off the card TWICE (original +
      // retry would double-count the amount off the card). Covers BOTH the
      // cod_retried_at stamp AND legacy stamp-less retry pairs (index above).
      // EXCEPTION (Oct 27 2026 earliest-date rule): failed originals with an
      // ACTIVE retry and NO refund are KEPT (they carry the charge on the
      // earliest date; the retry is hidden instead).
      // FAILED + COMPLETED retry (owner spec Oct 27 2026 evening): a
      // successfully completed delivery later for the same amount collected
      // the money — the failed original must NOT show or deduct. A stamp or
      // an active/pending retry alone no longer hides a failed row.
      if (status === 'failed' && failedHiddenByCompleted.has(String(d.id))) continue;
      // driver_id rides along so the Square Balances page can scope the
      // visible rows per driver (owner rule Oct 9 2026: a driver only sees
      // the delivery items assigned to them).
      // ASSIGNED DRIVER (owner request Nov 1 2026): every COD row on a store
      // card must name the driver it is assigned to, so driver_name rides
      // along next to driver_id (driver_id alone is unreadable on screen).
      // delivery_notes rides along (owner request Nov 3 2026): the row shows a
      // note-paper icon when the driver left one, so the balance page never
      // has to re-read deliveries just to know a note exists.
      // REFUND-REQUEST MARKER (owner rule Dec 29 2026): "the system needs to be
      // smart enough to be able to detect that a delivery with a cod matching a
      // recent refund request that has not yet been marked as refunded does not
      // need to be deducted off the square a second time." The money identity
      // (store + patient + cents) plus this flag is all computePendingCodDeduction
      // needs to collapse a re-added stop onto the charge that is already out.
      const item = { delivery_id: d.id, status, amount: outstanding / 100, reason: status === 'failed' ? 'failed_uncollected' : 'pending_or_in_transit', date: String(d.delivery_date || '').slice(0, 10), created_date: d.created_date || null, patient: patientNameOf(d.patient_id), store_id: d.store_id, driver_id: d.driver_id || null, driver_name: d.driver_name || null, delivery_notes: d.delivery_notes || null, refund_open: isCodRefundRequested(d), ...storeBadgeOf(d.store_id) };
      if (status === 'failed' && failedKeepIds.has(String(d.id))) item.covers_retry_ids = coversByFailed.get(String(d.id)) || [];
      // FAILED + REFUNDED (auto or manual) → resolved: the refund put the
      // money back on the card, so the row leaves the Uncollected lists and
      // the pending deduction releases. NOTE (owner spec Oct 8 2026): a
      // RETURNED failed COD KEEPS SHOWING here (cod_returned_at is audit
      // only) — the goods went back to the store, but the card only gets its
      // money back when the actual Square refund is detected or manually
      // marked on the badge.
      if (status === 'failed') {
        // OWNER REPORT (Nov 24 2026, Scona Nov 23 $112.51): a failed COD that was
        // swiped on the card and then refunded in Square was simply skipped here, so
        // the row vanished AND nothing was credited. The money came back onto the card,
        // so the FULL gross is credited (a failed COD never had fee/loan/folder taken).
        // The money side of a refunded failed COD is credited in loadDeliveryCardCredits
        // (the credits aggregation). This pass only builds the Uncollected lists, so it
        // must not try to credit anything here (w323 did, and nothing moved).
        // OWNER REPORT (Nov 27 2026, Paul's $50.75 Bonnie Doon COD): marking a
        // failed COD refunded stamped the DELIVERY, but this pass only looked at
        // the AppSettings marks and the ledger, so a throttled marks read left
        // the failed card sitting in Uncollected next to the new Refunded card.
        // The delivery's own stamp is authoritative now.
        // OWNER REPORT (Dec 25 2026, Bonnie Doon + Callingwood): "These were
        // refunded and cleared back ... and have returned and double refunded to
        // the card. Bonnie Doon should be at $2.57 Not $54.78." Marking a failed
        // COD Refunded on the badge is BOOKKEEPING: it closes the row because the
        // refund was already handled, NOT because money came back onto the store
        // card. The card paid for that prescription and the driver never
        // collected the cash, so the deduction has to STAY until Square itself
        // shows the refund. Only a refund the ledger can see releases the money
        // (that is the auto-detected path below). A manual mark — or the delivery
        // stamp a manual mark writes — now rides the legacy deduction instead of
        // vanishing, so the row leaves the lists and the card stays honest.
        const manualMarked = !!manualRefundMarks[String(d.id)] || !!String(d?.cod_refunded_at || '');
        const autoRefundNow = isFailedCodRefunded(item, refundRows, (sid) => storeToLoc.get(String(sid || '')));
        if (manualMarked && !autoRefundNow) { pushLegacy(locId, item); continue; }
        if (manualMarked) continue; // ledger refund + mark: money really came back
        if (autoRefundNow) {
          // AUTO-DETECTED refund — collect for the refund-posted alert
          // (owner spec Oct 9 2026: notify owner + assigned driver, one
          // message each, deduped when they are the same user).
          const amtC = Math.round(centsOf(required));
          const rr = (refundRows || []).find((r) =>
            String(r?.delivery_id || '') === String(d.id) ||
            (Math.round(Number(r?.amount_cents || 0)) === amtC && String(r?.location_id || '') === locId));
          autoRefundedFailed.push({ ...item, loc_id: locId, refund_at: rr?.occurred_at || null });
          continue;
        }
      }
      // A FAILED COD WITH AN OPEN REFUND REQUEST KEEPS ITS UNCOLLECTED ROW AND
      // ITS DEDUCTION (owner report Dec 30 2026: "my pending refund for Bibloh
      // Abdul Rauf for $12.06 is not showing up on the balances pages, so I am
      // unable to finalize the refund now"). Once the business day rolled past
      // the counting window this failed COD fell into the legacy bucket, which
      // by design never renders AND - because the legacy entry carries no
      // location for the deduction pass - stopped deducting too: Londonderry
      // read 109.92 against Square's 97.86, exactly the missing 12.06, and the
      // Refunding row the owner has to click was gone. The refund has not
      // landed, so the money is still off the card and the row must still be
      // actionable: it stays in the lists and keeps deducting like any other
      // uncollected COD. A failed COD with NO refund request is untouched.
      if (!isCounted(d)) {
        if (status === 'failed' && isCodRefundRequested(d)) { /* keep the row and the deduction */ }
        else { pushLegacy(locId, item); continue; }
      }
      const agg = aggFor(locId);
      agg.total += outstanding; agg.pendingCount += 1;
      agg.items.push(item);
    }
  }

  // CASH-COLLECTED completed CODs (owner rule, Oct 8 2026 late): a CASH
  // collection stays listed under the Uncollected sections until the COD is
  // actually set as collected — its tender converted to Debit/Credit via the
  // clickable 'Cash' badge. cod_confirmed_collected alone does NOT count
  // (Londonderry report): a cash tender is drawer money, not card money,
  // even when a ledger stamp exists.
  // cashItems drives the Uncollected 'Cash' rows. Since Oct 9 2026 the
  // SAME completed cash CODs also sit in deductItems (reason
  // 'cash_awaiting_card') and keep their deduction until converted — the
  // money is still not back on the card. They are excluded from `agg.total`
  // (display total unchanged); the deduction math runs off items +
  // deductItems in computeByLocId.
  // OLD CASH CODS: current window only, with ONE narrow rescue.
  // A blanket lookback was tried (w207) and flooded every card with months of
  // cash CODs that Square had already matched, so the display window stays as
  // it was. The one case that must still surface is a COD whose money went
  // BACK on the card as an UNLINKED Square refund while the delivery was never
  // stamped refunded (owner report Nov 19 2026, Amanda Klymchuk's Oct 28
  // $10.64 on the Collingwood card — its register item was rung/refunded and
  // cleaned up, which removed the only row that had been showing it). Those
  // rows are DISPLAY ONLY; the deduction math still runs off deductItems.
  const cashByLoc = new Map();
  // Rolling 180-day floor for the uncollected cash list (owner rule Dec 5 2026).
  const cashDisplayFloor = edmontonBusinessDayKey(new Date(Date.now() - 180 * 864e5));
  for (const d of deliveriesWithStatus(allDeliveries, 'completed') || []) {
    const required = Number(d?.cod_total_amount_required || 0);
    const _cashDay = String(d?.delivery_date || '').slice(0, 10);
    if (required <= 0 || !_cashDay) continue; // display only — deduction comes from deductItems
    if (d?.cod_refunded_at) continue; // refunded → not uncollected money
    // OWNER RULE (Dec 5 2026): "i really need to have any COD item that is cash
    // and that is uncollected to show on the Balances page even if it is dated
    // before the last true up. Why, because it was some how miss recorded as
    // collected debit or credit and I had to change it back to cash or E-Trans."
    // A COD corrected back to Cash/E-Trans is money still owed, and the true-up
    // window is a CARD-CREDIT concept: it decides what counts as new card money,
    // never whether an uncollected cash COD is visible. The only bound here is
    // the card's balance scope, the same scope the deduction math uses, so the
    // list cannot run away into ancient history. The old orphan-refund escape
    // hatch is gone with it, because the window that made it necessary is gone.
    // The bound is now a plain rolling 180 days on the delivery date: no true-up,
    // no card window, nothing about money that moved. Beverly Peitzsche's Sep 28
    // 16.89 is inside it, and it stops the list growing forever.
    if (_cashDay < cashDisplayFloor) continue;
    const payments = Array.isArray(d?.cod_payments) ? d.cod_payments : [];
    const hasCard = payments.some((p) => ['debit', 'credit'].includes(String(p?.type || '').toLowerCase()));
    // OWNER RULE (Dec 5 2026, Beverly Peitzsche report): a completed COD that
    // still owes money and carries NO card tender is drawer money, whether its
    // record says Cash, E-Trans, Cheque, or lists NO payment row at all. The old
    // test demanded an explicit cash-like row, so a COD whose payment rows were
    // never written (Beverly's 16.89 at Londonderry, cod_confirmed_collected but
    // no payments) listed nowhere: not Collected, because it is not card money,
    // and not Uncollected, because it had no cash row to prove it. Anything that
    // is not a card tender is uncollected now.
    if (hasCard) continue;
    // REFUND collection type (owner request Dec 18 2026): a delivery whose COD
    // is marked Refund collected nothing, so it must not also sit in the store's
    // Uncollected cash list as drawer money waiting for a deposit. It shows on
    // the store card as a Collected row with the red Refund badge instead
    // (SquareBalancesView derives that from the same stored type).
    // OWNER RULE (Dec 18 2026): "the amount should still be included in the
    // totals still till I mark it as Refunded on the Balances page. Refund
    // Requested is just a request which leaves the card swiped amount still
    // swiped till I mark it as Refunded." A REQUEST therefore stays in the
    // totals; only an actually refunded COD (cod_refunded_at) leaves the list.
    if (String(d?.cod_refunded_at || '')) continue;
    const locId = locOfDelivery(d);
    if (!locId) continue;
    // The card already took this money: it belongs in Collected, never in the
    // Uncollected cash rows, whatever the local tender still says.
    if (isSquareCardCollected(d)) continue;
    if (!cashByLoc.has(locId)) cashByLoc.set(locId, []);
    cashByLoc.get(locId).push({
      delivery_id: d.id, status: 'completed', amount: centsOf(required) / 100,
      reason: 'cash_collected', date: String(d.delivery_date || '').slice(0, 10),
      created_date: d.created_date || null,
      patient: patientNameOf(d.patient_id), store_id: d.store_id, driver_id: d.driver_id || null, driver_name: d.driver_name || null, delivery_notes: d.delivery_notes || null, ...storeBadgeOf(d.store_id)
    });
  }

  // COLLECTED-COD DEDUCTION ITEMS (owner report, Oct 7 2026, the $53.05
  // Londonderry case): a post-True-Up COD deducted from the estimate while it
  // was out (the order's goods were charged to the Square card) must KEEP
  // its deduction after the delivery completes — the charge already hit the
  // card; only the collected net (loadDeliveryCardCredits) comes back on top.
  // Without this, finishing a delivery released the pending deduction AND
  // added the net credit, double-counting the gross amount. Items use the
  // FULL required COD (not outstanding-minus-payments) — the charge was the
  // whole amount. computePendingCodDeduction applies the same pre-True-Up /
  // touched / not-Tapped / payout-matched rules via its whitelist ('completed').
  const deductByLoc = new Map();
  for (const d of deliveriesWithStatus(allDeliveries, 'completed') || []) {
    const required = Number(d?.cod_total_amount_required || 0);
    // BALANCE SCOPE, not display scope: a completed cash COD from before the
    // current window still holds its charge off the card until converted.
    if (required <= 0 || !inBalanceScope(d)) continue;
    const locId = locOfDelivery(d);
    if (!locId) continue;
    // CASH/CHEQUE completions KEEP their deduction (owner report Oct 9
    // 2026, the $29.26 Hamptons/callingwood case, SUPERSEDES the Oct 8 rule):
    // the collected_charge deduction models money charged to the Square card
    // when the order was fulfilled. A debit/credit collection pays the card
    // back immediately through loadDeliveryCardCredits. A CASH (or cheque)
    // collection does NOT — the money sits in the drawer and NOTHING is
    // returned to the card until the owner converts the tender (Cash badge
    // → Debit/Credit combined swipe), which creates the card payment and
    // lands the net credit. So a completed cash COD keeps deducting the full
    // amount until converted; once converted it stays in this pool like any
    // card collection (deduction until true-up, net credit on top — the
    // balance then correctly reflects only fees/loan/folder lost). Balance
    // math for the report case: card 135.18 with the 29.26 deduction still
    // held = 105.92, matching the real card.
    const _pays = Array.isArray(d?.cod_payments) ? d.cod_payments : [];
    const _cardCollected = _pays.some((p) => ['debit', 'credit'].includes(String(p?.type || '').toLowerCase()))
      || isSquareCardCollected(d);
    if (!deductByLoc.has(locId)) deductByLoc.set(locId, []);
    // RETRY PAIR (Oct 27 2026): a completed retry of a failed ORIGINAL
    // carries the ORIGINAL's charge identity — the true-up gates then see
    // one charge, counted once (excluded when the original was already
    // counted at true-up, deducted once when the original is post-true-up).
    const _pair = retryPairById.get(String(d.id));
    deductByLoc.get(locId).push({
      delivery_id: _pair ? _pair.id : d.id, status: 'completed', amount: centsOf(required) / 100,
      refund_open: isCodRefundRequested(d),
      // in_window drives the DISPLAY only (see computeByLocId): a past-window
      // completed charge still deducts but is not part of the current figure.
      in_window: isCounted(d) || inScopeByTouch(d),
      reason: _cardCollected ? 'collected_charge' : 'cash_awaiting_card',
      // CARD-SPEND STAMP (owner report Nov 1 2026, Callingwood/Scona Anastasia
      // $97.97): a COD collected as CASH first and converted to Debit/Credit on
      // the Square card AFTER the true-up is credited as new card money (see
      // the credit-side isCounted: cod_card_spend_at >= true-up). Its charge
      // must pull the same amount back off the card, so the deduction gate
      // needs the stamp too — without it the credit landed and the deduction
      // did not, leaving the balance exactly one COD too high.
      spend_at: _pair ? null : (d.cod_card_spend_at || null),
      date: _pair ? _pair.date : String(d.delivery_date || '').slice(0, 10),
      created_date: _pair ? _pair.created : (d.created_date || null),
      // DISPLAY IDENTITY (owner request Nov 3 2026): a completed COD marked
      // Not Tapped must stay visible on the store card after its collected date
      // passes, so the row needs who/what it was without a delivery lookup.
      patient_id: d.patient_id || null,
      patient: patientNameOf(d.patient_id), store_id: d.store_id || null,
      driver_id: d.driver_id || null, driver_name: d.driver_name || null,
      delivery_notes: d.delivery_notes || null,
      ...storeBadgeOf(d.store_id),
    });
  }

  const out = {};
  if (autoRefundedFailed.length) out.autoRefundedFailed = autoRefundedFailed;
  const allLocs = new Set([...byLoc.keys(), ...deductByLoc.keys(), ...cashByLoc.keys(), ...legacyDeductByLoc.keys()]);
  for (const locId of allLocs) {
    const agg = byLoc.get(locId) || { total: 0, pendingCount: 0, awaitingCount: 0, items: [] };
    out[locId] = { location_id: locId, total: agg.total / 100, pending_count: agg.pendingCount, awaiting_square_count: agg.awaitingCount, items: agg.items.slice(0, 50), deductItems: deductByLoc.get(locId) || [], cashItems: cashByLoc.get(locId) || [], legacyDeductItems: legacyDeductByLoc.get(locId) || [] };
  }
  return out;
}

/**
 * Required-COD totals per STORE over the last 7 days EXCLUDING today
 * (non-cancelled deliveries, cod_total_amount_required > 0). The 7-day window
 * gives a stable "typical day" figure — today is excluded so the average is
 * never skewed by a day that hasn't finished yet.
 * Returns Map(storeId → total $ over the window).
 */
export async function computeWeeklyCodTotalsByStore() {
  try {
    const today = edmontonBusinessDayKey(new Date());
    const from = new Date(new Date(today + 'T00:00:00Z').getTime() - 7 * 86400000).toISOString().slice(0, 10);
    const byStore = new Map();
    const list = await getAllDeliveriesIdb();
    for (const d of list) {
      const dd = String(d?.delivery_date || '');
      if (dd < from || dd >= today) continue;
      if (d?.status === 'cancelled') continue;
      const required = Number(d?.cod_total_amount_required || 0);
      if (required <= 0 || !d?.store_id) continue;
      byStore.set(String(d.store_id), (byStore.get(String(d.store_id)) || 0) + required);
    }
    return byStore;
  } catch (e) {
    console.error('[useSquareBalancesSummary] weekly COD totals failed:', e);
    return new Map();
  }
}

// Today's remaining CODs per STORE: count + total still to collect (pending/
// in-transit/en-route dated today, minus non-cash payments, not confirmed collected).
export async function computeDailyCodRemainingByStore() {
  try {
    const today = edmontonBusinessDayKey(new Date());
    const centsOf = (n) => Math.round(Number(n || 0) * 100);
    const byStore = new Map();
    const allRows = await getAllDeliveriesIdb();
    // 'failed' included (owner spec Oct 8 2026): a failed stop today still
    // holds its COD off the card — it counts toward the day's remaining.
    for (const status of ['pending', 'in_transit', 'en_route', 'failed']) {
      const rows = deliveriesWithStatus(allRows, status);
      for (const d of rows || []) {
        if (String(d?.delivery_date || '') !== today) continue;
        const required = Number(d?.cod_total_amount_required || 0);
        if (required <= 0 || d?.cod_confirmed_collected) continue;
        const payments = Array.isArray(d?.cod_payments) ? d.cod_payments : [];
        const nonCash = codCollectedNonCashCents(payments);
        const out = Math.max(0, centsOf(required) - nonCash);
        if (out <= 0) continue;
        const key = String(d?.store_id || '');
        const rec = byStore.get(key) || { count: 0, total: 0 };
        rec.count += 1;
        rec.total += out / 100;
        byStore.set(key, rec);
      }
    }
    return byStore;
  } catch (e) {
    console.error('[useSquareBalancesSummary] daily remaining failed:', e);
    return new Map();
  }
}

export const COD_WINDOW_DAYS = 7;

/** Roll store totals up to per-location daily averages: Σ(store totals on card) / 7. */
export function weeklyAvgByLocFromStores(storeToLoc, weeklyByStore) {
  const totals = new Map();
  for (const [storeId, locId] of storeToLoc.entries()) {
    const t = Number(weeklyByStore?.get(String(storeId)) || 0);
    if (!t) continue;
    totals.set(locId, (totals.get(locId) || 0) + t);
  }
  const avg = {};
  for (const [locId, t] of totals.entries()) avg[locId] = t / COD_WINDOW_DAYS;
  return avg;
}

// BALANCE_BAND / getBalanceLevel / BALANCE_LEVELS moved to ./balanceLevels.js so light
// importers (sidebar legend, low-balance alert) no longer pull this whole module into the
// boot bundle. Re-exported here for existing importers.
export { BALANCE_BAND, getBalanceLevel, safeBalanceLevel, BALANCE_LEVELS } from './balanceLevels';

// A record/event touches a COD if it carries a COD amount, payments or a
// collection flag, a cod_* field was edited, or (for deletes, where we may not
// have the record) we conservatively allow it through.
function recordHasCod(d) {
  return !!d && (Number(d.cod_total_amount_required) > 0
    || (Array.isArray(d.cod_payments) && d.cod_payments.length > 0)
    || !!d.cod_confirmed_collected
    // A refund request / refunded stamp is COD state even when the amount and
    // the payment rows are gone (owner report Dec 18 2026: a Refund request made
    // on one device never reached the other devices' Card Balances page).
    || d.cod_refund_requested === true
    || !!String(d.cod_refunded_at || ''));
}
// ── COD-DATA-CHANGE RELEVANCE (owner spec Oct 9 2026: "limit it to only if
// the COD data for a delivery changes — anything on a delivery with a COD
// makes it fire") ───────────────────────────────────────────────────────────
// The old filter returned true for ANY event on a record that merely HAS a
// COD — status flips, stop_order writes, address edits, accepts, GPS-adjacent
// field writes all forced a compute. Only the fields below can move the
// balance math, so an event is relevant only when one of THEM actually
// changed value (per-delivery signature dedup — WS platforms that omit
// changedFields still get correct gating).
const COD_SIG_FIELDS = [
  'status', // completed/failed/returned moves outstanding ↔ collected
  'actual_delivery_time', // finished-after-true-up credit rule
  'driver_id', // driver scoping of rows (driver devices' own computes)
  'cod_total_amount_required',
  'cod_payments', // tender conversions, combined-swipe split cents
  'cod_confirmed_collected',
  'cod_card_spend_at',
  'cod_returned_at',
  'cod_retried_at',
  'cod_retry_delivery_id',
  // REFUND STATE (owner report Dec 18 2026): "I just updated her COD to Request
  // Refund and the Square Balances page did not update on other devices when the
  // WS came in." The refund fields were missing from this signature, so a WS
  // delivery event that only flipped the Refund request (or the Refunded stamp)
  // was judged COD-irrelevant noise and every other device skipped its reload.
  // Each one moves a row on the page: the orange 'Refunding' badge, the amount
  // still counting, then the Refunded badge and the money dropping off.
  'cod_refund_requested',
  'cod_refund_requested_at',
  'cod_refund_requested_by_name',
  'cod_refunded_at',
  'cod_refunded_amount',
  'cod_refunded_tender'
];
const codEventSigs = new Map(); // delivery id → { sig, hasCod }
// SIGNATURE NORMALIZATION (owner report Oct 19 2026 — "Start on a non-COD
// stop fired the COD checker anyway; the only COD is much further down the
// route"): the same record read from IDB carries cod_payments: [] (sanitizer
// default) while the server fetch returns cod_payments: null/undefined — the
// raw signature saw "cod_payments=[]" vs "cod_payments=" and treated EVERY
// full-route fetch after a Start as a COD-relevant change, firing the compute
// even though no COD field actually moved. Normalize: null / undefined / ''
// / [] all read as EMPTY; numbers through Number() (0.0 === 0).
const _sigVal = (v) => {
  if (v === null || v === undefined || v === '') return '';
  if (Array.isArray(v)) return v.length === 0 ? '' : JSON.stringify(v);
  if (typeof v === 'object') return JSON.stringify(v);
  if (typeof v === 'number') return String(Number(v) || 0);
  return String(v);
};
const _codSig = (d) => {
  if (!d) return 'NONE';
  return COD_SIG_FIELDS.map((f) => `${f}=${_sigVal(d[f])}`).join('|');
};
function isCodRelevantEvent(ev) {
  if (!ev) return false;
  if (ev.type === 'delete') {
    if (ev?.data?.id) codEventSigs.delete(ev.data.id);
    return ev.data ? recordHasCod(ev.data) : true;
  }
  const d = ev.data || ev;
  if (!d?.id) return false;
  // Bound the signature map (45-day window scrolls; IDs never reused).
  if (codEventSigs.size > 4000) codEventSigs.clear();
  const sig = _codSig(d);
  const hasCod = recordHasCod(d);
  const prev = codEventSigs.get(d.id);
  const fields = {};
  for (const f of COD_SIG_FIELDS) fields[f] = _sigVal(d[f]);
  codEventSigs.set(d.id, { sig, hasCod, fields });
  if (prev?.sig === sig) return false; // same COD-relevant values — pure noise
  if (prev === undefined) {
    // First sighting: fire only if the record actually carries a COD now
    // (a plain non-COD delivery must not trigger a compute on boot).
    return hasCod;
  }
  // OWNER SPEC (Oct 19 2026): "Start, Complete or Mark Failed on a delivery
  // without a COD should be bypassing any and all COD checks — the Start
  // button shouldn't be affecting Square at all; only creating, finishing
  // and deleting stops, or editing a COD (type/amount/removed)."
  //   • non-COD record changing (Start/Complete/Fail on a non-COD stop):
  //     NEVER relevant.
  //   • status flip to en_route/in_transit (Start/Accept): NEVER relevant —
  //     even on a COD stop, starting changes nothing in the balance math.
  //   • status flip to a TERMINAL state (completed/failed/returned) on a
  //     COD stop: relevant (finishing).
  //   • any cod_* field edit (type/amount/payments/collected/returned/
  //     retried): relevant.
  //   • driver_id / actual_delivery_time / stop_order / ETA writes alone:
  //     NOT relevant.
  if (!hasCod && !prev.hasCod) return false;
  const newStatus = String(d.status || '').toLowerCase();
  const terminalNow = newStatus === 'completed' || newStatus === 'failed' || newStatus === 'returned';
  const prevFields = prev?.fields;
  if (prevFields) {
    for (const f of COD_SIG_FIELDS) {
      if (prevFields[f] === fields[f]) continue;
      if (String(f).startsWith('cod_')) return true;   // COD edit (amount/type/payment/removal)
      if (f === 'status' && terminalNow) return true;  // Complete / Mark Failed of a COD stop
      // every other field change alone (incl. Start's en_route/in_transit
      // flip) is not a Square event — keep scanning in case a cod field
      // also moved in the same batch.
    }
    return false;
  }
  // Legacy map entry (no per-field prev) — fall back to changedFields metadata.
  const changed = ev.changedFields || ev.changed_fields || [];
  if (Array.isArray(changed) && changed.length > 0) {
    return changed.some((f) => String(f).startsWith('cod_') || (String(f) === 'status' && terminalNow));
  }
  // No metadata at all: signature DID move on a COD record — conservative
  // fire (cannot prove it was only a Start flip).
  return true;
}


// ── Owner reconcile plan (Oct 3 2026) ───────────────────────────────────────
// Store-card fingerprint learning: a card swiped 5+ times at ONE location
// whose sales NEVER match a COD is the store's own business card (store-card
// spend), not a patient collection — exclude it from credit math and from COD
// matching. Fingerprints repeat over the whole window.
export function learnStoreCardFingerprints(sales) {
  const counts = new Map();
  const codLinked = new Set();
  for (const s of sales || []) {
    const fp = s?.card_fingerprint;
    if (!fp || !s?.location_id) continue;
    const key = `${s.location_id}:${fp}`;
    counts.set(key, (counts.get(key) || 0) + 1);
    if (s?.sale_class === 'cod_collection' || s?.delivery_id) codLinked.add(key);
  }
  const storeCardFps = new Set();
  for (const [key, n] of counts) {
    if (n >= 5 && !codLinked.has(key)) storeCardFps.add(String(key).split(':').slice(1).join(':'));
  }
  return storeCardFps;
}

// Payout-matched outstanding COD (owner rule Oct 3): an outstanding COD
// subtracts from the card balance ONLY when the store's payout(s) since
// true-up EXACTLY equal the COD amount (single payout, or a subset of 2-3
// combining to it — "amount or amounts that equal the COD to collect").
// Returns the matched payout indexes so they can be excluded from the bank
// sweep total (subtracting both the COD and its charge payout would
// double-count).
export function matchPayoutChargedCods(outstandingItems, payoutCents) {
  const outs = (outstandingItems || [])
    .map((it) => ({ cents: Math.round(Number(it?.amount || 0) * 100), id: it?.delivery_id ? String(it.delivery_id) : null }))
    .filter((x) => Number.isFinite(x.cents) && x.cents > 0);
  const payouts = (payoutCents || []).map((c) => Math.round(Number(c) || 0));
  const matched = new Set();
  const matchedItemIds = new Set();
  let chargedCents = 0;
  let chargedCount = 0;
  const available = () => payouts.map((c, i) => ({ c, i })).filter((x) => !matched.has(x.i) && x.c > 0);
  for (const target of outs) {
    const pool = available();
    let hit = null;
    for (const one of pool) if (one.c === target) { hit = [one]; break; }
    if (!hit) {
      outer: for (let i = 0; i < pool.length; i++) {
        for (let j = i + 1; j < pool.length; j++) {
          if (pool[i].c + pool[j].c === target) { hit = [pool[i], pool[j]]; break outer; }
          for (let k = j + 1; k < pool.length; k++) {
            if (pool[i].c + pool[j].c + pool[k].c === target) { hit = [pool[i], pool[j], pool[k]]; break outer; }
          }
        }
      }
    }
    if (hit) { hit.forEach((h) => matched.add(h.i)); chargedCents += target.cents; chargedCount += 1; if (target.id) matchedItemIds.add(target.id); }
  }
  return { matched, chargedCents, chargedCount, matchedItemIds };
}

// OWNER RULE (Oct 6-7 2026, corrected): the card_start counted at True-Up
// already reflects every COD outstanding AT THAT MOMENT — deducting them
// again would double-count. So an outstanding COD only affects the estimate
// going forward when the owner takes an action AFTER true-up:
//   - a brand-new delivery entered (created_date >= trued_up_at) deducts the
//     moment it's pending/in-transit (default assumption: Card Spend), OR
//   - an OLDER (pre-true-up) COD the owner explicitly clicks (its Card Spend
//     mark's touchedAt >= trued_up_at) then participates from that click
//     onward, using whatever state the click left it in.
// Everything else (pre-existing, never touched since true-up) stays neutral
// — "none of these should be added or deducted until I click a badge."
// marksMap: { [deliveryId]: { notTapped: boolean, touchedAt: iso } }.
export function computePendingCodDeduction(outstandingItems, marksMap, excludeIds, truedUpAt, countedKeys) {
  let deductCents = 0; let count = 0;
  // ONE CHARGE PER MONEY IDENTITY WHEN A REFUND IS STILL OPEN (owner rule
  // Dec 29 2026): "the system needs to be smart enough to be able to detect that
  // a delivery with a cod matching a recent refund request that has not yet been
  // marked as refunded does not need to be deducted off the square a second time."
  // The store re-sends a failed COD the next day as a brand-new delivery, so the
  // original charge (still out, refund requested, not processed) and the new stop
  // both wanted to deduct. Decisions are collected first and collapsed at the end,
  // so this can only ever turn TWO deductions into ONE: when a single money
  // identity (store + patient + cents) would deduct more than once and one of
  // those rows carries an open refund request, the group deducts once. A group
  // with a single deducting row is untouched, and a group with no open refund
  // request keeps every deduction it earned.
  const _decisions = [];
  const tu = truedUpAt ? new Date(truedUpAt).getTime() : null;
  // Delivery-date cutoff the true-up compute used (mirrors isCounted in
  // computeCodOutstandingDetailed) — decides whether a delivery was IN the
  // true-up snapshot's compute scope.
  const tuCutoffDate = tu != null ? edmontonTodayKey(new Date(tu)) : null;
  for (const it of outstandingItems || []) {
    // 'failed' included (owner spec Oct 8 2026): a failed delivery keeps its
    // COD off the card (card spend already registered) until refunded.
    if (!['pending', 'in_transit', 'en_route', 'failed', 'completed'].includes(String(it?.status || ''))) continue;
    const id = it?.delivery_id ? String(it.delivery_id) : null;
    const cents = Math.round(Number(it?.amount || 0) * 100);
    if (!(cents > 0)) continue;
    const mark = id ? marksMap?.[id] : null;
    // A BADGE CLICK IS AUTHORITATIVE (owner report Nov 26 2026: "marking Not
    // Tapped or Driver Tapped is supposed to add the COD back onto the card and
    // marking Card Spend is supposed to deduct it — currently nothing happens").
    // A click stamps touchedAt, so a delivery the owner has explicitly touched
    // since the last true-up now outranks the true-up snapshot's neutral set:
    // it was contributing ZERO to the estimate, so honouring the click can never
    // double-count, and the card moves by exactly that COD on the click.
    const clickedT = mark?.touchedAt ? new Date(mark.touchedAt).getTime() : null;
    const clickedNow = clickedT != null && Number.isFinite(clickedT) && (tu == null || clickedT >= tu);
    // SWITCHED TO CARD SPEND TODAY (owner spec Dec 21 2026): "When we finally
    // change the Not Swiped to Card Spend I need these items to remain in the
    // collected items list till the end of the current day and the amount
    // should be deducted from the card balance." A COD the owner switches to
    // Card Spend today is authoritative for TODAY: it deducts now even when
    // the true-up snapshot already counted it, because the click is newer
    // evidence than the snapshot. The rule expires with the business day, so
    // the next true-up picks the COD up under the normal rules.
    const switchedToCardToday = mark?.mode === 'card' && clickedT != null && Number.isFinite(clickedT) &&
      edmontonBusinessDayKey(new Date(clickedT)) === edmontonBusinessDayKey(new Date());
    // MONEY IDENTITY (owner report Dec 2 2026: the Londonderry true-up to
    // $100.88 kept reading $29.03, exactly $71.85 short, even though the saved
    // snapshot already listed that delivery's id). A device whose LOCAL mirror
    // holds a second copy of an already-counted COD under a DIFFERENT id could
    // never be excluded by id, so it deducted as if it were brand new. The
    // true-up therefore also snapshots each counted COD's money identity
    // (store + patient + cents): any item matching one of those was already
    // baked into the trued-up balance and is neutral, whatever its id.
    const moneyKey = it?.store_id && it?.patient_id && cents > 0
      ? `${it.store_id}|${it.patient_id}|${cents}`
      : null;
    const countedByMoney = !!(moneyKey && countedKeys && countedKeys.has(moneyKey));
    // Switched to Card Spend today: deduct it now, whatever the snapshot says.
    if (switchedToCardToday) {_decisions.push({ moneyKey, cents, refundOpen: it?.refund_open === true });continue;}
    if (id && excludeIds && excludeIds.has(id) && !clickedNow) continue;
    if (countedByMoney && !clickedNow) continue;
    const createdT = it?.created_date ? new Date(it.created_date).getTime() : null;
    const isNewSinceTrueUp = tu != null && createdT != null && createdT >= tu;
    // AMOUNT ENTERED SINCE TRUE-UP (owner report Oct 9 2026, the $29.26
    // Hamptons COD on the Callingwood card): a delivery created BEFORE the
    // true-up but whose COD amount was entered AFTER it was a plain
    // delivery at true-up time — it was in the true-up's compute scope
    // (delivery_date >= the true-up cutoff) yet absent from
    // trued_up_counted_ids, so the true-up balance never baked this charge
    // in. It must deduct like any new post-true-up COD. Only trusted when a
    // counted-ids snapshot exists; ids captured in the snapshot never
    // reach here (skipped above).
    const inScopeAtTrueUp = tuCutoffDate != null && excludeIds != null && String(it?.date || '') >= tuCutoffDate;
    const amountAddedSinceTrueUp = !isNewSinceTrueUp && inScopeAtTrueUp;
    const touchedT = clickedT;
    // No true-up at all (a store that has never trued up): the click still
    // counts — the old rule needed a true-up timestamp and so ignored every
    // toggle on such a store.
    const isTouchedSinceTrueUp = clickedNow;
    // Same rule as the credit side: a card-spend stamp after the true-up is
    // NEW card activity, so its charge deducts even when the delivery itself
    // predates the true-up (it was drawer cash at true-up, not card money).
    const spendT = it?.spend_at ? new Date(it.spend_at).getTime() : null;
    const isChargedSinceTrueUp = tu != null && spendT != null && Number.isFinite(spendT) && spendT >= tu;
    if (!isNewSinceTrueUp && !amountAddedSinceTrueUp && !isTouchedSinceTrueUp && !isChargedSinceTrueUp) continue; // neutral — untouched pre-existing COD
    // NOT TAPPED, UNLESS THE CARD WAS CHARGED AFTERWARDS (owner report Nov 1
    // 2026, Callingwood/Scona Anastasia $97.97): the mark means "this COD was
    // NOT charged to the card", so it must stop suppressing the deduction once
    // the delivery actually carries a card-spend stamp newer than the mark.
    // Collected first, charged later left the stale mark in place: the credit
    // landed and the charge did not, so the card read exactly one COD high.
    const markAt = mark?.touchedAt ? new Date(mark.touchedAt).getTime() : null;
    const spendMs = spendT != null && Number.isFinite(spendT) ? spendT : null;
    const markSupersededBySpend = spendMs != null && (markAt == null || !Number.isFinite(markAt) || spendMs >= markAt);
    if (mark?.notTapped === true && !markSupersededBySpend) continue; // explicitly not tapped — never deducts
    _decisions.push({ moneyKey, cents, refundOpen: it?.refund_open === true });
  }
  // Collapse a money identity that would deduct twice while its refund is open.
  const _seenMoney = new Map();
  for (const dec of _decisions) {
    if (dec.moneyKey) {
      const prev = _seenMoney.get(dec.moneyKey);
      if (prev) {
        if (prev.refundOpen || dec.refundOpen) continue; // the same charge is already off the card
        _seenMoney.set(dec.moneyKey, { refundOpen: false, n: prev.n + 1 });
      } else {
        _seenMoney.set(dec.moneyKey, { refundOpen: dec.refundOpen, n: 1 });
      }
    }
    deductCents += dec.cents; count += 1;
  }
  return { deductCents, count };
}

// CARD ADJUSTMENTS (owner rule Nov 18 2026, Londonderry $10.50): a COD that was
// deducted from the card estimate and then removed (COD cleared, or its
// delivery deleted) is added back here. Kept local to avoid an import cycle
// with cardBalanceAdjustments (which reads this module's store->location map).
function sumCardAdjustmentsByLoc(config, sinceIso = null) {
  const out = new Map();
  const since = sinceIso ? new Date(sinceIso).getTime() : null;
  // SAME SELF-HEAL as the page's sumAdjustmentsByLoc (owner report Dec 18 2026,
  // Lorne Edey 8.51 Bonnie Doon): a COD-removal reversal is only owed for a COD
  // counted AT the true-up, because only that charge is excluded from the live
  // deduction math. Anything else double-credits a deduction that clearing the
  // COD already released, so this compute — the one behind the sidebar badge and
  // the low-balance alerts — ignores it too.
  const countedIds = new Set((config?.trued_up_counted_ids || []).map(String));
  for (const a of Array.isArray(config?.card_adjustments) ? config.card_adjustments : []) {
    const loc = String(a?.location_id || '');
    if (!loc) continue;
    if (since != null) {
      const at = a?.at ? new Date(a.at).getTime() : null;
      if (at == null || !Number.isFinite(at) || at < since) continue;
    }
    const cents = Math.round(Number(a?.amount_cents || 0));
    if (!cents) continue;
    if (a?.delivery_id && !countedIds.has(String(a.delivery_id))) continue;
    out.set(loc, (out.get(loc) || 0) + cents);
  }
  return out;
}

function computeByLocId({ config, deliveryCredits, weeklyAvgByLoc, payoutsByLoc, payoutCentsByLoc, codOutstandingDetailed, marksMap, truedUpAt, countedIdsSet, pendingSwipesByLoc, manualSwipeRows, dismissedSwipeRows, storeToLoc }) {
  // The true-up's counted money identity, once for every location (see
  // pendingSwipeDeduction.js).
  const swipeCountedCents = countedCodCentsByLocOf(config?.trued_up_counted_keys, storeToLoc);
  // OWNER SPEC (Oct 7 2026): the credit side of the estimate comes STRICTLY
  // from delivery data — finished deliveries' Debit/Credit cod_payments,
  // net of the rate-sheet fee + loan% + folder% (loadDeliveryCardCredits).
  // The Square-ledger sale scan is gone: it only ever held half the
  // collections (broken link chains, pending entries, unlinked rings).
  const byLocId = new Map();
  const adjustmentCentsByLoc = sumCardAdjustmentsByLoc(config, config?.trued_up_at || null);
  // MANUAL CARD TRANSFERS (owner report Dec 4 2026: "I'm getting notifications
  // for balances that are not even correct to what's in the app. Just got one
  // for Londonderry that said the Londonderry card was negative but it's
  // actually not negative in the app or on the Square card.") The Balances page
  // has always applied the owner's own card-to-card / folder moves, but THIS
  // compute — the one behind the sidebar badge, the low-balance balloon and the
  // low-balance push — never did, so a card that had just received a transfer
  // still read short by exactly that amount. Londonderry: true-up 10.94 minus
  // 41.89 of CODs charged to the card reads -30.95 without its +70.00 BD->LD
  // move and 39.05 with it, which is what the page shows and what the push
  // quoted as negative. Same rule as the page: the source card loses it, the
  // destination card gains it, folder moves are handled on the folder total.
  const transferCentsByLoc = sumManualTransfersByLoc(config, config?.trued_up_at || null);
  for (const loc of (config.locations || [])) {
    const _dc = deliveryCredits?.get?.(loc.location_id) || {};
    const credits = Number(_dc.credits || 0);
    const loan = Number(_dc.loan || 0);
    const storeCardSpend = 0;
    // UN-SWIPED CODs DO NOT REDUCE THE BALANCE (owner rule, Oct 2 2026,
    // Londonderry $528.17 report): a COD only registers as money removed from
    // the card once its actual card spend exists in the Square records. The
    // spend arrives as a card sale (counted in credits above) and the delivery
    // gets cod_confirmed_collected, so outstanding CODs — pending, in
    // transit, or collected cash awaiting the Square ring — are tracked in the
    // Uncollected lists and drive the low-balance forecast, but they do NOT
    // subtract from the estimate. The estimate reflects only real card
    // activity: starting balance + net sale credits − bank sweeps.
    // BATCH bank sweeps since true-up also leave the card (Oct 2 2026 fix).
    // PAYOUT-MATCHED OUTSTANDING CODs (owner rule Oct 3 2026): a COD to collect
    // subtracts from the card balance ONLY when the store's payouts contain an
    // amount (or amounts combining to) exactly the COD cents — the charge has
    // hit the card. Matched payouts drop out of the sweep total so the COD and
    // its charge are never counted twice.
    // REAL card withdrawals only (owner report Oct 7 2026): a sale's
    // settled/net cents auto-sweep ONTO the card ('store_topup'), they never
    // leave it — subtracting them netted every collection to ~zero while the
    // real cards grew. Only 'store_withdraw' payouts (negative BATCH
    // reversals) are money leaving the card.
    const withdrawn = (payoutCentsByLoc?.get?.(loc.location_id) || []).reduce((sum, c) => sum + (Number(c) || 0), 0) / 100;
    // Estimate-side COD list = ACTIVE uncollected items + the collected-charge
    // deduction items (owner report Oct 7 2026: a deducted COD keeps its
    // deduction after completion — the order's charge already hit the card).
    const outstandingItems = [
      ...((codOutstandingDetailed?.[loc.location_id]?.items) || []),
      ...((codOutstandingDetailed?.[loc.location_id]?.deductItems) || []),
      // Past-window uncollected CODs: hidden from the lists/total (Oct 31
      // directive) but they still hold their charge off the card.
      ...((codOutstandingDetailed?.[loc.location_id]?.legacyDeductItems) || []),
    ];
    // PENDING SWIPES (owner report Dec 19 2026: "Drivers are not getting the
    // Pending swipe totals calculated into their balances"). A store card has ONE
    // balance, so the app-wide pipeline now applies the same deduction the Square
    // Balances page applies, through the same helper. The guards are identical:
    // a swipe from before the last true-up, a swipe that is the same money as a
    // listed COD, and a logged swipe that matches a COD already deducting are all
    // skipped.
    const swipeListedKeys = new Set();
    const swipeDeductedCents = new Set();
    for (const it of outstandingItems) {
      const c = Math.round(Number(it?.amount || 0) * 100);
      if (!(c > 0)) continue;
      swipeDeductedCents.add(c);
      const nm = String(it?.patient || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      if (nm) swipeListedKeys.add(`${nm}|${c}`);
    }
    const swipeCents = pendingSwipeCentsFor({
      locId: loc.location_id,
      squareRows: pendingSwipesByLoc?.[loc.location_id] || [],
      manualRows: manualSwipeRows || [],
      listedKeys: swipeListedKeys,
      deductedCents: swipeDeductedCents,
      countedCentsByLoc: swipeCountedCents,
      truedUpAt,
      storeToLoc
    }).cents;
    // OWNER RULE (Dec 25 2026, refined Dec 28 2026): a dismissed swipe hands its
    // amount back to the card, but only for a dismissal that came AFTER the
    // latest true-up. A true-up types the REAL Square balance, so a dismissal
    // older than it is already inside the typed balance and crediting it again
    // double-counts (that was the $150.79 vs the real $41.13).
    const dismissedSwipeCreditCents = dismissedSwipeCreditCentsFor({
      locId: loc.location_id,
      rows: dismissedSwipeRows || [],
      deductedCents: swipeDeductedCents,
      // A dismissal already folded into the typed true-up balance must not be
      // credited again (owner report Dec 28 2026 — $150.79 vs the real $41.13).
      truedUpAt
    });
    // Owner rule Oct 6 2026 + Oct 7 2026 fix: deducted CODs (active OR
    // completed post-True-Up) keep deducting; "Not Tapped" marks never deduct.
    // Pre-True-Up CODs flagged "already counted" (Oct 8 2026): IDs snapshotted
    // at true-up time are neutralized via excludeIds so the trued-up starting
    // balance isn't re-deducted; only CODs created/collected after deduct.
    const { deductCents: pendingDeductCents, count: pendingDeductCount } = computePendingCodDeduction(outstandingItems, marksMap, countedIdsSet || null, truedUpAt);
    // DISPLAY figure (owner report Oct 31 2026: "the balances are correct but
    // the charged to cards is way in the negative" — the line read −$444 while
    // the Uncollected lists only showed the current window). The card math
    // keeps the FULL balance scope above; the "CODs charged to card" line shows
    // ONLY the charges still listed on the page (current window + current
    // completed charges), so the number always matches the rows the owner can
    // see.
    // The displayed figure mirrors the ROWS the card shows (owner report Oct 31
    // 2026: still not matching the store cards). Every uncollected row wears a
    // Card Spend pill unless it is marked Not Tapped; a completed card-collected
    // COD wears one too (collected_charge); a completed cash COD only does once
    // it is marked. Sum exactly those, with NO true-up neutrality gate — a
    // visible pill is a visible charge.
    const isChargedRow = (it) => {
      const id = it?.delivery_id ? String(it.delivery_id) : null;
      const mark = id ? marksMap?.[id] : null;
      if (mark?.notTapped === true) return false;
      if (String(it?.status || '') === 'completed') {
        if (it?.reason === 'collected_charge') return true;
        return !!mark;
      }
      return true;
    };
    const displayItems = [
      ...((codOutstandingDetailed?.[loc.location_id]?.items) || []),
      ...((codOutstandingDetailed?.[loc.location_id]?.deductItems) || []).filter((it) => it?.in_window !== false),
    ].filter(isChargedRow);
    let displayDeductCents = 0, displayDeductCount = 0;
    for (const it of displayItems) {
      const c = Math.round(Number(it?.amount || 0) * 100);
      if (!(c > 0)) continue;
      displayDeductCents += c; displayDeductCount += 1;
    }
    // Full integer-cent estimate (owner spec Oct 7 2026): float dollar
    // addition (e.g. 96.85 + 97.64 − 53.05) can land a cent off — sum cents.
    // CARD ADJUSTMENTS (owner rule Nov 18 2026, Londonderry $10.50): a COD
    // that was deducted and then removed (COD cleared, or its delivery deleted)
    // is added back so the estimate stops reading short by that amount.
    const adjCents = adjustmentCentsByLoc.get(String(loc.location_id)) || 0;
    const transferCents = transferCentsByLoc.get(String(loc.location_id)) || 0;
    // A DISMISSED SWIPE IS NOT MONEY COMING BACK (owner report Dec 30 2026:
    // "the side bar and mobile nav bar totals for the Square Balances are showing
    // $304 instead of the correct $296.33. This is now $7.67 off from the actual
    // amount." — Callingwood $11.38 in the badge against $3.71 on the page, and
    // Bonnie Doon $60.44 against $56.89, the two exactly 767c and 355c apart.)
    // The dismissal credit only ever made sense while the row was STILL pending:
    // the deduction and the hand-back were two halves of one phantom. A dismissed
    // row leaves the pending set, so swipeCents stops holding its money off the
    // card — the release IS the money returning. Adding the credit on top paid it
    // back a second time, and the badge, the published snapshot and the driver
    // badges read high by exactly that amount while the page (which never carried
    // either term) matched Square. Keep -swipeCents (owner rule Dec 19 2026: a
    // LIVE pending swipe holds money off the card) and keep the figure on the row
    // for display, but never let it move the estimate.
    const cardEstimate = (Math.round(Number(loc.card_start || 0) * 100) + Math.round(credits * 100) - Math.round(withdrawn * 100) - pendingDeductCents - swipeCents + adjCents + transferCents) / 100;
    const codAvg = Math.round(Number(weeklyAvgByLoc?.[loc.location_id] || 0) * 100) / 100;
    byLocId.set(loc.location_id, {
      name: loc.name || loc.location_id,
      cardEstimate,
      cardTransfers: Math.round(transferCents) / 100,
      loanRemaining: Math.round(Math.max(0, Number(loc.loan_start || 0) - loan) * 100) / 100,
      codAvg,
      sweptOut: Math.round(withdrawn * 100) / 100, // real withdrawals since true-up
      chargedToCard: 0, // payout-matching retired Oct 7: sale nets ARRIVE on the card, they don't leave
      chargedCount: 0,
      pendingDeducted: Math.round(displayDeductCents) / 100,
      pendingDeductCount: displayDeductCount,
      // Full balance-scope deduction (incl. past-window rows the page hides).
      balanceDeduction: Math.round(pendingDeductCents) / 100,
      storeCardSpend: Math.round(storeCardSpend * 100) / 100,
      pendingSwipeCents: Math.round(swipeCents) / 100,
      dismissedSwipeCredit: Math.round(dismissedSwipeCreditCents) / 100,
      level: safeBalanceLevel(cardEstimate, codAvg),
    });
  }
  return byLocId;
}

// ── Performance guards ─────────────────────────────────────────────────────
// The sidebar mounts this hook on EVERY page (dashboard included), and one
// full reload lists up to ~20k Delivery rows. During active driving the
// Delivery WS stream fires constantly, which re-triggered the full fetch
// every 15-20s and froze card swipes (owner report, Oct 1 2026).
//  - SUMMARY_CACHE_TTL: a cached full result satisfies any non-forced reload
//    (mounts + delivery-driven refreshes). Money events (true-up, Square
//    ledger) bypass the cache with force=true.
//  - WEEKLY_CACHE_TTL: the 7-day average only changes once a day — cache it
//    for 10 minutes so the heaviest scan (6 pages × 2000 rows) stops
//    re-running on every refresh.
const SUMMARY_CACHE_TTL = 60_000;
const WEEKLY_CACHE_TTL = 10 * 60_000;
const summaryCache = { at: 0, data: null };
const weeklyCache = { at: 0, value: null };
let inflight = null;

async function computeWeeklyCached() {
  if (weeklyCache.value && Date.now() - weeklyCache.at < WEEKLY_CACHE_TTL) return weeklyCache.value;
  const value = await computeWeeklyCodTotalsByStore();
  weeklyCache.at = Date.now();
  weeklyCache.value = value;
  return value;
}

// FIX (Oct 3 2026): loadSummary was hoisted to MODULE scope for the
// summaryCache/inflight coalescing, but still referenced `userIdRef` — a ref
// that lives INSIDE the hook. Module scope can never see hook locals, so every
// load threw `userIdRef is not defined` and the badge fell into the retry loop
// (observed as "reload attempt 1-4 failed"). The uid now travels as a
// parameter from the hook's reload().
async function loadSummary(force, uid, fresh = false) {
  const now = Date.now();
  if (!force && summaryCache.data && now - summaryCache.at < SUMMARY_CACHE_TTL) {
    return { cached: true, data: summaryCache.data, degraded: false };
  }
  // Coalesce concurrent requests (mount + a WS debounce firing together)
  if (inflight) return inflight;
  inflight = (async () => {
    const config = await loadConfig(fresh === true);
    const [deliveryCredits, stl, names, spendMarkRows] = await Promise.all([
      config ? loadDeliveryCardCredits(config, uid).catch(() => new Map()) : Promise.resolve(new Map()),
      buildStoreToLocMap().catch(() => new Map()),
      buildStoreNameMap().catch(() => new Map()),
      // Not Tapped overrides (owner Card Spend badge toggle, Oct 6 2026) —
      // a "Not Tapped" COD is added back to the card estimate, never deducted.
      (fresh ? getFreshAppSettingRows(SPEND_MARKS_KEY) : getAppSettingRows(SPEND_MARKS_KEY)).catch(() => []),
    ]);
    // Defensive: multiple records with the same setting_key have appeared
    // before — always read the most recently updated one.
    const marksRec = (spendMarkRows || []).filter(Boolean).sort((a, b) => String(b?.updated_date || '').localeCompare(String(a?.updated_date || '')))[0];
    const spendMarksVal = marksRec?.setting_value;
    // Normalize legacy {notTappedAt} shape and the new {notTapped,touchedAt}
    // shape into one marksMap: { [id]: { notTapped, touchedAt } }.
    const marksMap = {};
    for (const [k, v] of Object.entries(spendMarksVal && typeof spendMarksVal === 'object' ? spendMarksVal : {})) {
      if (!v || typeof v !== 'object') continue;
      if (v.notTappedAt) marksMap[k] = { notTapped: true, touchedAt: v.notTappedAt };
      else if (v.touchedAt) marksMap[k] = { notTapped: !!v.notTapped, touchedAt: v.touchedAt };
    }
    // A THROTTLED READ IS NOT AN EMPTY MARK SET (owner report Nov 26 2026, the
    // Card Spend toggle that never moved the card: `429 on
    // appSettingsCache:square_card_spend_marks` every few seconds). An empty
    // map makes every COD deduct again, so the toggle appeared to do nothing.
    // Reuse the last good marks until a real read lands.
    if (Object.keys(marksMap).length === 0 && lastGoodSpendMarks.size > 0) {
      for (const [k, v] of lastGoodSpendMarks) marksMap[k] = v;
    } else if (Object.keys(marksMap).length > 0) {
      lastGoodSpendMarks.clear();
      for (const [k, v] of Object.entries(marksMap)) lastGoodSpendMarks.set(k, v);
    }
    // SEED THE PILLS FROM THE SAME MARKS THE PAGE USES (owner rule Dec 25 2026):
    // "all of the Card tapped badges on the stop cards, and Edit Delivery form
    // show the correct Green or red to match the Balances page." This hook runs
    // in the app shell for every role, so seeding here means a stop card paints
    // the owner's last choice even when its own delivery row is stale.
    try { seedCodCardSpendFromMarks(marksMap); } catch (_) { /* never break the compute */ }
    // One detailed pass — the totals map used by the card math is derived from
    // it, and the detailed output (items/patient names) is kept so the Square
    // Balances page can hydrate offline from the IDB snapshot without a
    // second compute.
    const [codDetailedRaw, weekly, dailyRemaining, payouts] = await Promise.all([
      config ? computeCodOutstandingDetailed(config, uid) : Promise.resolve({}),
      computeWeeklyCached(),
      computeDailyCodRemainingByStore(),
      config ? loadCardPayouts(config, uid) : Promise.resolve([]),
    ]);
    // null = both attempts failed (e.g. transient entity rate limit). Cache the
    // degraded result so the badge still shows something, but flag it so the
    // hook schedules a self-heal forced reload.
    const degraded = codDetailedRaw === null;
    const codOutstandingDetailed = degraded ? {} : (codDetailedRaw || {});
    const codOutstanding = {};
    for (const [locId, agg] of Object.entries(codOutstandingDetailed)) {
      if (locId === 'autoRefundedFailed') continue; // alert payload, not a location
      codOutstanding[locId] = agg?.total ?? agg;
    }
    const payoutsLoc = payoutsByLocation(payouts);
    const payoutCentsByLoc = new Map();
    for (const pw of payouts || []) {
      if (!pw?.location_id) continue;
      if (!payoutCentsByLoc.has(pw.location_id)) payoutCentsByLoc.set(pw.location_id, []);
      payoutCentsByLoc.get(pw.location_id).push(Math.round(Number(pw.amount_cents || 0)));
    }
    // PENDING SWIPE INPUTS (owner report Dec 19 2026). Read-only and best-effort:
    // Square's live swipes for these locations plus the manually logged ones. A
    // failed probe must never break the badge, so both fall back to empty and the
    // card simply shows no swipe deduction until the next pass. The backend keeps
    // a short cache of the Square answer (see squarePendingSwipes) so N devices do
    // not each spend a Square call on it.
    const swipeLocIds = (config?.locations || []).map((l) => String(l?.location_id || '')).filter(Boolean);
    const [squareSwipesRes, manualSwipePage] = await Promise.all([
      swipeLocIds.length
        ? base44.functions.invoke('squarePendingSwipes', { hours: 18, location_ids: swipeLocIds }).catch(() => null)
        : Promise.resolve(null),
      base44.entities.PendingCardSwipe.filter(
        { status: { $in: ['open', 'cleared', 'dismissed'] } },
        { sort: '-swiped_at', limit: 200 }
      ).catch(() => [])
    ]);
    const pendingSwipesByLoc = (squareSwipesRes?.data || squareSwipesRes || {})?.by_location || {};
    const manualSwipeRows = (Array.isArray(manualSwipePage) ? manualSwipePage : (manualSwipePage?.items || []))
      .filter((r) => String(r?.status || '') === 'open');
    // Dismissed swipes are read for the credit side only (owner rule Dec 25 2026).
    const dismissedSwipeRows = (Array.isArray(manualSwipePage) ? manualSwipePage : (manualSwipePage?.items || []))
      .filter((r) => String(r?.status || '') === 'dismissed');
    const data = {
      byLocId: config ? computeByLocId({ config, deliveryCredits, codOutstanding, weeklyAvgByLoc: weeklyAvgByLocFromStores(stl, weekly), payoutsByLoc: payoutsLoc, payoutCentsByLoc, codOutstandingDetailed, marksMap, truedUpAt: config?.trued_up_at || null, countedIdsSet: new Set((config?.trued_up_counted_ids || []).map(String)), pendingSwipesByLoc, manualSwipeRows, dismissedSwipeRows, storeToLoc: stl }) : new Map(),
      payoutsByLoc: payoutsLoc,
      storeToLoc: stl,
      weeklyByStore: weekly,
      storeNames: names,
      dailyRemainingByStore: dailyRemaining,
      codOutstandingDetailed,
      autoRefundedFailed: codOutstandingDetailed?.autoRefundedFailed || [],
      config: config || null,
      deliveryCredits: deliveryCredits || new Map(),
      sales: [], // legacy field — sale-based math retired Oct 7 2026
      payouts: payouts || [],
    };
    summaryCache.at = Date.now();
    summaryCache.data = data;
    return { cached: false, data, degraded };
  })().finally(() => { inflight = null; });
  return inflight;
}

// ─── SINGLETON SUMMARY STORE (owner report Oct 9 2026) ──────────────────────
// Every hook instance (sidebar badge, mobile bottom-nav badge) used to run
// its OWN pipeline: own boot snapshot load, own event subscriptions, own
// reloads, own 429 backoffs. Two pipelines doubled the API quota draw and
// could diverge — one instance rate-limited while the other succeeded — so
// the mobile nav balance lagged behind the sidebar badge (owner saw it stuck
// ~$23 off). Now ONE pipeline lives at module level; every consumer
// subscribes to the SAME state object and every badge updates at the same
// instant from the same numbers.

const EMPTY_SUMMARY_STATE = {
  ready: false,
  byLocId: new Map(),
  storeToLoc: new Map(),
  weeklyByStore: new Map(),
  storeNames: new Map(),
  dailyRemainingByStore: new Map(),
  payoutsByLoc: new Map(),
};

let storeCurrent = EMPTY_SUMMARY_STATE;
const storeSubs = new Set();
let storeRunningFor = null; // userId currently served by the pipeline
let teardownStore = null;

// ── module-level pipeline state (was per-hook-instance) ──
let storeUserId = null;
let storeIsOwner = false;
let storeSeq = 0;
let storeHydratedFromIdb = false;
let storeBootDelayFired = false;
let storeFirstLoadDone = false;
let storeBootTimer = null;
let storeCfgTimer = null;
let storeCodTimer = null;
let storeHealTimer = null;
let storeLastAppliedAt = 0;
// SHARED ONLINE SNAPSHOT (owner spec Oct 9 2026): version of the last
// snapshot APPLIED or PUBLISHED by this device (echo + staleness guard —
// Date.now() at compute time is monotonic across devices).
let storeSharedVersion = 0;
let storeSharedPullTimer = null;
let storeSharedSubTimer = null;

const persistSnapshotModule = (data) => {
  if (!data) return;
  const payload = buildSummaryPayload(data);
  if (!payload) return;
  // Carry the shared-snapshot version so a boot-hydrated device knows how
  // fresh its mirror is and never applies an OLDER remote snapshot over it.
  payload.sharedVersion = storeSharedVersion || 0;
  saveSummarySnapshot(storeUserId, payload).catch?.(() => {});
};

// HEAL THE IDB DELIVERY MIRROR (owner report Oct 9 2026): balance math
// credits/deductions are computed from the local IDB mirror, but
// server-side writes (ledger sync confirmations, owner backfills via
// service context) never broadcast — so a phone's mirror can keep a
// stale record shape indefinitely and its badge computes a different
// number than a desktop that saw the write. Pull the most-recently-
// updated deliveries into the mirror, drop the read cache, THEN reload.
export async function healDeliveryMirror() {
  try {
    const rows = await base44.entities.Delivery.list('-updated_date', 500, 0).catch(() => []);
    if (rows?.length) await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, rows);
    // PURGE PHANTOMS (owner report Dec 2 2026, the $29.03 Londonderry
    // true-up): bulkSave only adds or overwrites, so a terminal delivery row
    // that exists ONLY in this device's mirror survived every heal and kept
    // deducting its COD from the card as if it were new. Delete local
    // deliveries the server no longer has when they are terminal, are not
    // waiting on a queued mutation, and have not been touched in the last 10
    // minutes (so an offline completion still in flight is never dropped).
    try {
      const serverIds = new Set((rows || []).map((r) => String(r?.id || '')).filter(Boolean));
      if (serverIds.size) {
        const [local, queued] = await Promise.all([
          offlineDB.getAll(offlineDB.STORES.DELIVERIES).catch(() => []),
          offlineDB.getPendingMutations().catch(() => []),
        ]);
        const busy = new Set();
        for (const m of queued || []) {
          [m?.payload?.id, m?.recordId, m?.entityId, m?.payload?.delivery_id, m?.id]
            .forEach((v) => { if (v) busy.add(String(v)); });
        }
        const cutoff = Date.now() - 10 * 60000;
        for (const d of local || []) {
          const id = String(d?.id || '');
          if (!id || serverIds.has(id) || busy.has(id)) continue;
          if (!['completed', 'failed', 'cancelled'].includes(String(d?.status || ''))) continue;
          const upd = d?.updated_date ? new Date(d.updated_date).getTime() : 0;
          if (!Number.isFinite(upd) || upd >= cutoff) continue;
          await offlineDB.deleteRecord(offlineDB.STORES.DELIVERIES, id).catch(() => {});
        }
      }
    } catch { /* purge is best-effort */ }
    idbReadCaches.deliveries = { at: 0, rows: null };
  } catch { /* non-critical */ }
}

const storeApply = (data) => {
  // IMPOSSIBLE-SUMMARY GATE (owner report Dec 28 2026): the badge and the
  // sidebar swung from $151 to -$53 and back to $41 within a minute, and every
  // device followed the -$53 the moment the balances page recomputed. A Square
  // Card has no overdraft, so a NEGATIVE card estimate can never be real (it is
  // an app math error by definition, owner rule Dec 4 2026) — which means a
  // summary carrying one is a PARTIAL or broken compute (for example the pending
  // deductions landed but the collected credits had not yet). Publishing it is
  // what made every device paint a number that cannot exist. Reject the whole
  // summary instead: keep the last good state, and name the offender so the
  // underlying compute can be chased from the log.
  try {
    const bad = [];
    for (const [locId, row] of (data?.byLocId || new Map())) {
      const est = Number(row?.cardEstimate);
      if (Number.isFinite(est) && est < -0.005) bad.push(`${locId}=${est.toFixed(2)}`);
    }
    if (bad.length) {
      console.warn(`[SquareSummary] rejected an impossible summary (negative card estimate cannot exist, no overdraft): ${bad.join(', ')} — keeping the last good balances`);
      return false;
    }
  } catch (_) { /* a shape we cannot read is not grounds to block a valid apply */ }

  storeLastAppliedAt = Date.now();
  storeCurrent = {
    ready: true,
    byLocId: data.byLocId,
    storeToLoc: data.storeToLoc,
    weeklyByStore: data.weeklyByStore,
    storeNames: data.storeNames,
    dailyRemainingByStore: data.dailyRemainingByStore,
    payoutsByLoc: data.payoutsByLoc || new Map(),
    // PROVENANCE (owner report Nov 25 2026): the Square Balances page publishes
    // its own fresh math through publishFromBalancesPage. Tagging the snapshot
    // lets a push tell "the owner's page computed this" apart from "the gated
    // pipeline guessed this", so it never re-quotes a stale number.
    publishedFrom: data.publishedFrom || null,
    publishedAt: Number(data.publishedAt || 0),
  };
  storeSubs.forEach((fn) => { try { fn(); } catch {} });
  return true;
};

// RETRY (Oct 2 2026): loadSummary()/loadConfig() can throw outright (not
// just return a degraded result) — e.g. during the boot-loader race where
// the pipeline starts before the SDK's auth token is actually attached.
// Hard failures retry with backoff (2s, 4s, 8s); 429s use the slow path.
// EVENT-PATH COMPUTE COOLDOWN (rate-limit storm fix, Oct 9 2026): see
// scheduleEventForcedReload in startSummaryStore.
const STORE_EVENT_COMPUTE_COOLDOWN_MS = 90_000;
let storeLastEventComputeAt = 0;
let storeEventTimers = {};
// SERVER-SIDE COMPUTE (owner spec Oct 9 2026, "take the load off the drivers'
// devices"): the whole badge/balance summary now runs in the
// squareBalancesCompute backend function — devices invoke it (page load,
// Refresh, debounced COD delivery events), apply the finished payload, and
// the INITIATING device writes the shared snapshot record client-side (a
// client entity write broadcasts over WS, converging every other device with
// one small read). No 5-minute schedule — delivery events, page load and
// Refresh are the only initiators. The local loadSummary pipeline stays as
// the FALLBACK for the deploy window and function failures.
// ── Owner-spec gates (Oct 14 2026, rate-limit storm) ─────────────────────────
// (1) DRIVER-ON-DUTY GATE: automatic computes only run while ≥1 driver is
//     on_duty. With no drivers working, the summary cannot change — the
//     cached snapshot/IDB mirror is served instead and the heavy server
//     compute + its config/marks reads are skipped entirely. Manual refresh
//     (Refresh Square button) always computes.
// (2) SINGLE-HOST GATE: only ONE owner device computes at a time.
//     THE-DESKTOP(Editor) is the designated host (always-running instance)
//     and always computes. Every other owner device first pulls the shared
//     snapshot: if the host published within the last 90s it applies it and
//     skips the compute; if the host looks mid-cycle (stale snapshot right
//     after an event) it waits 12s and re-pulls once before falling back to
//     its own compute (host offline / no publish). This stops the multi-
//     device compute stampede that burned the account's rate budget.
let storeDegradedHeals = 0; // consecutive degraded local computes — grows the heal delay
// OWNER DIRECTIVE (Oct 19 2026): a SUCCESSFUL compute (fresh retry landed, or
// a real COD-triggered calculate returned) must CANCEL every retry still
// sitting in the wings from previous failures — heal-ladder timers and queued
// event pokes. Without this, an old 5-minute retry could fire right after a
// newer success and burn the pool on data that is already fresh.
const clearPendingRetryTimers = () => {
  if (storeHealTimer) { clearTimeout(storeHealTimer); storeHealTimer = null; }
  Object.keys(storeEventTimers).forEach((k) => {
    if (storeEventTimers[k]) { clearTimeout(storeEventTimers[k]); storeEventTimers[k] = null; }
  });
};
let storeDutyCache = { at: 0, onDuty: null };
const hasDriverOnDuty = async () => {
  try {
    if (storeDutyCache.onDuty !== null && Date.now() - storeDutyCache.at < 60_000) return storeDutyCache.onDuty;
    const users = await offlineDB.getAll(offlineDB.STORES.APP_USERS).catch(() => []);
    const onDuty = (users || []).some((u) => u?.driver_status === 'on_duty');
    storeDutyCache = { at: Date.now(), onDuty };
    return onDuty;
  } catch (_) { return true; } // fail open — never strand the badge
};

let storeDeviceName = null;
const loadStoreDeviceName = async () => {
  if (storeDeviceName) return storeDeviceName;
  try {
    const { getCurrentDevice } = await import('@/components/utils/deviceManager');
    const rec = await getCurrentDevice(storeUserId);
    storeDeviceName = rec?.device_name || 'Unknown Device';
  } catch (_) { storeDeviceName = 'Unknown Device'; }
  return storeDeviceName;
};
const DESIGNATED_COMPUTE_HOST = EDITOR_HOST_DEVICE_NAME;
// PRE-COMPUTE SQUARE SYNC throttle (owner directive Oct 27 2026): every
// balances sync on the designated host — auto or manual — first runs the
// Square sync (fresh ledger pull + catalog verification). Shared with the
// page's manual sync via the squareBalances_lastCodSyncAt localStorage
// marker so the two paths never double-run inside the window.
let _lastPreComputeSquareSyncMs = 0;
const LS_BAL_COD_SYNC_KEY = 'squareBalances_lastCodSyncAt';
async function runPreComputeSquareSync() {
  const nowMs = Date.now();
  const lastSyncMs = Math.max(_lastPreComputeSquareSyncMs, Number(localStorage.getItem(LS_BAL_COD_SYNC_KEY) || 0));
  if (nowMs - lastSyncMs < STORE_EVENT_COMPUTE_COOLDOWN_MS) return; // inside the 90s compute cadence
  _lastPreComputeSquareSyncMs = nowMs;
  // 1) Fresh ledger pull — recent driver-card swipes for cash-collected CODs
  //    land in SquareLedgerEntry before the balances math reads them.
  try {
    await base44.functions.invoke('squareLedgerSync', {
      startDate: new Date(nowMs - 3 * 86400000).toISOString(),
      includeCodOutstanding: true,
    });
    localStorage.setItem(LS_BAL_COD_SYNC_KEY, String(nowMs));
    // Service-side writes broadcast nothing — force the next compute to
    // re-pull the ledger windows instead of serving the cache.
    invalidateLedgerWindows();
    // Same for the delivery mirror: the sync stamps collections
    // (cod_confirmed_collected) server-side — heal so the compute below
    // sees them and collected rows leave the Uncollected lists.
    try { await healDeliveryMirror(); } catch {}
  } catch (e) {
    console.warn('[useSquareBalancesSummary] pre-compute ledger sync failed (continuing with cached ledger):', e?.message || e);
  }
  // 2) Catalog verification (owner spec Oct 27 2026): recheck the CURRENT
  //    active Square Catalog items for collected transactions across their
  //    own full age window — NOT the old 90-day reconcile. Collected items
  //    clear; uncollected items are never touched, however old.
  try {
    await base44.functions.invoke('squareVerifyCatalog', {});
  } catch (e) {
    console.warn('[useSquareBalancesSummary] pre-compute catalog verify failed (continuing):', e?.message || e);
  }
}
const HOST_PUBLISH_FRESH_MS = 90_000;
const snapshotIsFresh = (rec) => {
  const at = Date.parse(rec?.computed_at || rec?.savedAt || '') || Number(rec?.version) || 0;
  return at > 0 && Date.now() - at < HOST_PUBLISH_FRESH_MS;
};

// ── DUTY-GRACE WINDOW (owner directive Oct 20 2026) ──────────────────────────
// Computes run while drivers are on duty, plus 30 minutes after the last one
// goes off duty (final collections, Square ring-outs, ledger syncs land in
// that tail), then the compute loop goes idle until the next on-duty flip or
// a manual Refresh Square (manual bypasses this gate entirely).
let storeLastDutySeenAt = 0;
const DUTY_GRACE_WINDOW_MS = 30 * 60_000;
const computeWithinDutyWindow = async () => {
  const onDuty = await hasDriverOnDuty();
  if (onDuty) { storeLastDutySeenAt = Date.now(); return true; }
  if (storeLastDutySeenAt > 0 && Date.now() - storeLastDutySeenAt < DUTY_GRACE_WINDOW_MS) return true;
  // Boot fallback: nobody on duty at boot and no in-session transition yet —
  // anchor the grace window to the most recent driver AppUser updated_date
  // (GPS heartbeats refresh it while any driver is out), so a compute started
  // right after the last driver clocks out still lands inside the window.
  try {
    const users = await offlineDB.getAll(offlineDB.STORES.APP_USERS).catch(() => []);
    const latest = Math.max(0, ...(users || []).map((u) => Date.parse(u?.updated_date || '') || 0));
    if (latest > 0 && Date.now() - latest < DUTY_GRACE_WINDOW_MS) { storeLastDutySeenAt = latest; return true; }
  } catch (_) { return true; } // fail open — never strand the badge
  return false;
};

const storeReloadInner = async (force = false, attempt = 0, opts = {}) => {
  const seq = ++storeSeq;
  // A manual Refresh Square (or a badge click that broadcasts the same event)
  // must bypass the cached AppSettings copies so the compute sees the true-up
  // baseline and the Card Spend marks the server holds right now.
  const freshRead = opts?.manual === true;
  // OWNER-ONLY COMPUTE (owner spec Oct 13 2026, rate-limit storm): only
  // owner devices may invoke the heavy squareBalancesCompute. Store PCs and
  // driver devices previously polled it every ~60s and, once traffic was
  // exhausted, each poll became a 429 that fed the storm. Non-owners now
  // converge the cheap way: pull the shared snapshot ONE device published
  // (a small read), and only when no usable snapshot exists fall back to
  // the local loadSummary pipeline (the pre-Oct-9 behavior). Non-owners
  // never publish the shared record — publishing stays with the owner
  // device that ran the compute.
  if (!storeIsOwner) {
    try {
      const rec = await fetchLatestSharedSnapshot().catch(() => null);
      if (rec && applyRemoteSharedSnapshot(rec)) return;
      const { data } = await loadSummary(true, storeUserId, freshRead);
      if (seq !== storeSeq) return;
      storeApply(data);
      persistSnapshotModule(data);
    } catch (e2) {
      console.warn('[useSquareBalancesSummary] non-owner reload failed:', String(e2?.message || e2));
      if (seq !== storeSeq) return;
      if (attempt < 2) setTimeout(() => storeReload(false, attempt + 1, opts), 30000);
    }
    return;
  }
  const manual = opts?.manual === true;
  // GATE 1 — duty window (skipped for manual refresh): computes run while
  // drivers are on duty, plus 30 minutes after the last one goes off duty
  // (final collections, Square ring-outs, ledger syncs land in that tail),
  // then stop entirely until the next on-duty flip or a manual Refresh Square
  // (owner directive Oct 20 2026).
  if (!manual) {
    const withinWindow = await computeWithinDutyWindow();
    if (!withinWindow) {
      console.log('⏭️ [useSquareBalancesSummary] No driver on duty (grace window elapsed) — skipping compute (cached snapshot served)');
      return;
    }
  }
  // GATE 2 — single compute host
  // OWNER DIRECTIVE (Oct 19 2026): "the calculate is only supposed to run on
  // the desktop editor" — non-Editor devices NEVER invoke
  // squareBalancesCompute, not even as a fallback host. When the Editor's
  // publishes stall (its publish reads rate-limit on a hot pool), the
  // tablet/phone were taking over the calculation and re-heating the pool
  // (tablet 'just sitting there monitoring the route' kept showing rate
  // limits). Non-hosts now: pull the shared snapshot, wait once for a
  // mid-flight host publish, then serve the cached snapshot with ONE delayed
  // pull. Computing is exclusively THE-DESKTOP(Editor)'s job.
  const deviceName = await loadStoreDeviceName();
  if (deviceName !== DESIGNATED_COMPUTE_HOST) {
    let rec = await fetchLatestSharedSnapshot().catch(() => null);
    if (rec && applyRemoteSharedSnapshot(rec)) return; // newer host publish applied
    if (snapshotIsFresh(rec)) return;                   // host published moments ago
    // The designated host may be mid-compute on the same event — give its
    // publish one chance to land.
    await new Promise((r) => setTimeout(r, 12_000));
    rec = await fetchLatestSharedSnapshot().catch(() => null);
    if (rec && applyRemoteSharedSnapshot(rec)) return;
    if (snapshotIsFresh(rec)) return;
    // No usable snapshot — serve the cached one and check again later.
    // NEVER fall through to the compute invoke from a non-Editor device.
    if (seq !== storeSeq) return;
    setTimeout(() => { void pullAndApplySharedSnapshot(); }, 120_000);
    return;
  }
  try {
    // OWNER DIRECTIVE (Oct 27 2026): every balances sync on the designated
    // host (auto or manual) FIRST runs the Square sync — fresh ledger pull +
    // catalog verification of the current items — so driver-card swipes for
    // cash-collected CODs are caught up BEFORE the balances math. Throttled
    // to the 90s compute cadence; failures never block the compute.
    await runPreComputeSquareSync();
    // OWNER DIRECTIVE (Oct 20 2026 — OFFLINE-FIRST COMPUTE): the designated
    // host no longer invokes the heavy squareBalancesCompute backend function.
    // That function re-scanned the database server-side on EVERY compute (5
    // delivery scans + 4 ledger scans + stores/settings/badge logs = 20-40
    // pool reads per run) and its 429-retry heal ladder kept the account
    // throttled through the busiest hours, splashing rate limits onto every
    // user's actions. The Editor's IDB mirrors are kept fresh all day (WS +
    // refresh managers; ledger windows TTL + WS invalidation; AppSettings
    // memory cache + WS), so the host now runs the FULL summary pipeline
    // LOCALLY — loadSummary(true) — which costs ~0 API calls with warm
    // caches and at most a few windowed ledger refreshes when the 10-minute
    // TTL lapses. Same math as the page and the old server compute
    // (identical computeByLocId formula), published to the shared snapshot
    // exactly as before, so every device converges unchanged.
    const { data: fdata, degraded } = await loadSummary(true, storeUserId, freshRead);
    if (!fdata) throw new Error('local compute returned no payload');
    if (seq !== storeSeq) return;
    if (degraded) {
      // One or more ledger windows failed to refresh — keep serving the
      // result but heal on the ladder (a degraded result must not count as
      // "healthy" for the event gates).
      storeDegradedHeals = Math.min(storeDegradedHeals + 1, 5);
    } else {
      storeDegradedHeals = 0; // compute healthy — reset the heal backoff
      clearPendingRetryTimers(); // owner Oct 19: success cancels every queued retry
    }
    storeSharedVersion = Date.now();
    fdata.autoRefundedFailed = fdata.autoRefundedFailed || [];
    storeApply(fdata);
    persistSnapshotModule(fdata);
    // REFUND-POSTED ALERT: owner devices notify owner + driver when a failed
    // COD's refund is auto-detected (once per delivery, AppSettings-guarded).
    if (storeIsOwner && storeUserId && Array.isArray(fdata.autoRefundedFailed) && fdata.autoRefundedFailed.length) {
      void sendFailedRefundAlerts(fdata.config, fdata.autoRefundedFailed, storeUserId);
    }
    // ACK → BROADCAST (owner spec Oct 9 2026): this device initiated the
    // sync, so IT publishes the shared record — the client-side entity
    // write fires the WS broadcast that pings every other device to its own
    // small pull. Publishing happens ONLY here and on the local-fallback
    // path (a remote-snapshot apply never publishes), so no loop.
    publishSharedSnapshot(fdata, { version: storeSharedVersion, userId: storeUserId, deviceName: storeDeviceName || deviceName }).catch?.(() => {});
    return;
  } catch (e) {
    // Deploy-window / function failure. Oct 14 2026 (rate-limit storm): the
    // local compute fallback fires a ~10-read volley (ledger windows, 45-day
    // deliveries, marks, config). When the compute fails because the ACCOUNT
    // is rate-limited (429, or 409 "config not initialized" — the function's
    // own reads 429'd), running that volley on EVERY owner device, with a 30s
    // degraded-heal loop, IS the storm. Now:
    //   • NON-HOST devices never run the local fallback — they keep serving
    //     the IDB snapshot and converge via one delayed shared pull when the
    //     host publishes.
    //   • The designated host keeps the fallback but its degraded heal delay
    //     GROWS (30s → 2min → 5min) instead of re-volleying every 30s.
    // STORM RULE (Oct 14 2026, owner report "and these still"): when the
    // failure IS the rate limit (429, or 409 "config not initialized" — the
    // function's own internal reads 429'd), even the designated host must NOT
    // fire the local volley — every one of those reads lands in the same
    // throttled bucket and deepens the storm. Serve the IDB snapshot and retry
    // on the heal ladder. The local fallback stays ONLY for non-rate failures
    // (deploy window, bad payload) where the account can actually honor it.
    const _em = String(e?.message || e);
    const _es = Number(e?.status || e?.response?.status || 0);
    // OWNER REPORT (Oct 19 2026, "square bounce transfer → 4 rate limits"):
    // 'compute returned no payload' means the backend function bailed on its
    // OWN internal entity reads — on a hot pool that IS the storm, but the
    // message never matched the 429/409 regex, so the designated host fell
    // through to the LOCAL compute volley (dozens of reads on the same
    // throttled pool) 4 times in 16 minutes, re-heating the account for every
    // device. Classify no-payload the same as a 429: cached snapshot + heal
    // ladder, no local volley.
    // OWNER REPORT (Oct 19 2026, "rate limits after completing my last
    // stop"): a 401 (expired session token — the SDK refreshes it) also ran
    // the local volley at noon on the hottest pool of the day. Transient
    // invoke failures (auth 401/403, pool 429/409, empty payload) all take
    // the SAME path: cached snapshot + heal ladder. The local fallback stays
    // only for genuine non-rate, non-auth failures (deploy window, bad
    // payload shape).
    const _rateLimited = _es === 429 || _es === 409 || _es === 401 || _es === 403 || /429|rate.?limit|no.?payload|unauthorized/i.test(_em);
    if (_rateLimited) {
      if (seq !== storeSeq) return;
      storeDegradedHeals = Math.min(storeDegradedHeals + 1, 5);
      const _healDelay = [30_000, 120_000, 300_000, 900_000, 1_800_000][storeDegradedHeals - 1] || 1_800_000;
      console.warn(`[useSquareBalancesSummary] compute rate-limited — serving cached snapshot, retrying in ${Math.round(_healDelay / 1000)}s`);
      if (storeHealTimer) clearTimeout(storeHealTimer);
      storeHealTimer = setTimeout(() => { storeHealTimer = null; storeReload(true, 0, opts); }, _healDelay);
      return;
    }
    if (deviceName !== DESIGNATED_COMPUTE_HOST) {
      // Non-host: no local volley — serve the IDB snapshot, converge via one
      // delayed shared pull when the host publishes again.
      if (seq !== storeSeq) return;
      console.warn('[useSquareBalancesSummary] compute unavailable — deferring to host, serving cached snapshot:', String(e?.message || e));
      setTimeout(() => { void pullAndApplySharedSnapshot(); }, 45_000);
      return;
    }
    console.warn('[useSquareBalancesSummary] server compute unavailable, using local compute:', String(e?.message || e));
    try {
      const { data, degraded } = await loadSummary(true, storeUserId, freshRead);
      if (seq !== storeSeq) return;
      storeApply(data);
      persistSnapshotModule(data);
      if (storeIsOwner && storeUserId && Array.isArray(data?.autoRefundedFailed) && data.autoRefundedFailed.length) {
        void sendFailedRefundAlerts(data.config, data.autoRefundedFailed, storeUserId);
      }
      publishSharedSnapshot(data, { version: Date.now(), userId: storeUserId, deviceName: storeDeviceName || deviceName }).catch?.(() => {});
      if (degraded) {
        storeDegradedHeals = Math.min(storeDegradedHeals + 1, 5);
        const healDelay = [30_000, 120_000, 300_000, 900_000, 1_800_000][storeDegradedHeals - 1] || 1_800_000;
        if (storeHealTimer) clearTimeout(storeHealTimer);
        storeHealTimer = setTimeout(() => { storeHealTimer = null; storeReload(true); }, healDelay);
      } else {
        storeDegradedHeals = 0;
        clearPendingRetryTimers(); // owner Oct 19: success cancels every queued retry
      }
      return;
    } catch (e2) {
      const msg = String(e2?.message || e2);
      const status = Number(e2?.status || e2?.response?.status || 0);
      const rateLimited = status === 429 || /429|rate limit|too many/i.test(msg);
      console.warn(`[useSquareBalancesSummary] reload attempt ${attempt + 1}${rateLimited ? ' (rate-limited)' : ''} failed:`, msg);
      if (seq !== storeSeq) return;
      if (attempt < 3) {
        // RATE-AWARE BACKOFF (Oct 2 2026): retries only need to EVENTUALLY
        // succeed — the badge renders the IDB snapshot meanwhile.
        const wait = rateLimited ? [30000, 90000, 180000][attempt] : 2000 * Math.pow(2, attempt);
        setTimeout(() => storeReload(true, attempt + 1, opts), wait);
      }
    }
  }
};

// Apply a remote shared snapshot (whole-database pull): paint UI + refresh
// the IDB mirror. Never republishes (that only happens on fresh local
// computes), so a publish → broadcast → apply chain can never loop.
// IN-FLIGHT GUARD (owner report Oct 19 2026, app restart → a bunch of rate
// limits): the Editor ran up to THREE concurrent compute reloads at once
// (three heal-ladder lines in the same second: retry 300s/900s/1800s), each a
// heavy invoke whose internal reads drain the same pool. Only ONE reload may
// run per device at a time; triggers arriving mid-flight coalesce onto it.
let storeReloadInFlight = null;
const storeReload = (force = false, attempt = 0, opts = {}) => {
  if (storeReloadInFlight) return storeReloadInFlight;
  storeReloadInFlight = (async () => {
    // OWNER REQUEST Dec 3 2026: every background sync reports its stage to the
    // shared bus, so the Square Balances page's Refresh Square button spins,
    // turns blue and names the step even when nobody tapped it. This is the
    // badge/summary reload — the compute + snapshot leg of the pipeline.
    const doneBus = beginSquareSync('Badge…');
    try {
      setSquareSyncStage('Balances…');
      return await storeReloadInner(force, attempt, opts);
    } finally {
      doneBus();
      storeReloadInFlight = null;
    }
  })();
  return storeReloadInFlight;
};

// FORCED RELOAD + SNAPSHOT READ (owner report Nov 25 2026): the low-balance
// push quoted "Bonnie Doon card is at $28" while the Square Balances page showed
// $54. The push reads whatever the shared pipeline holds, and that pipeline is
// duty-gated, cached up to 60s and boot-hydrated from an IDB snapshot, so it can
// lag the page's fresh math. Exported so a push can re-verify the exact number
// it is about to quote instead of trusting a stale snapshot.
export const refreshSquareBalancesNow = () => storeReload(true, 0, { manual: true });
export const getSquareBalancesSnapshot = () => storeCurrent;

const applyRemoteSharedSnapshot = (rec) => {
  try {
    const ver = Number(rec?.version || 0);
    if (!ver || ver <= storeSharedVersion) return false; // stale / echo / already applied
    const data = deserializeSummary(rec?.payload);
    if (!data) return false;
    storeSharedVersion = ver;
    storeApply(data);
    persistSnapshotModule(data);
    return true;
  } catch (e) {
    console.error('[useSquareBalancesSummary] remote snapshot apply failed:', e);
    return false;
  }
};
const pullAndApplySharedSnapshot = async (preferredId = null) => {
  const rec = await fetchLatestSharedSnapshot(preferredId).catch(() => null);
  if (rec) applyRemoteSharedSnapshot(rec);
};

// ── PAGE-TRUTH PUBLISH (owner fix Oct 20 2026): the Square Balances page
// computes FRESHER numbers than the shared snapshot (the sidebar badge's only
// source) whenever the compute pipeline is gated off — at night after the last
// driver goes off duty (duty gate skips server computes), while computes are
// rate-limit-degraded, or while the designated host is offline. Owner report:
// badge $9 vs page $280.36 — the evening card collections were baked into the
// page's fresh math (its credits reload from local delivery data on open + the
// 8s fast path) but the badge kept serving the last host snapshot from hours
// earlier, and nothing ever reconciled the two. The page's summary is now
// pushed into the shared pipeline: applied to the local store (this device's
// sidebar badge updates instantly), mirrored to IDB (boot hydration stays
// fresh), and published as the shared snapshot (every device's badge pulls it
// via the existing WS subscribe). The Date.now() version is monotonic, so the
// staleness/echo guards stay intact; a later fresh host compute still wins.
// ── PUBLISH ONLY WHEN THE NUMBERS MOVED (owner spec Dec 30 2026) ─────────────
// "if the offline database and the online databases match then we don't need to
// do any kind of publishing [to] other devices." Every publish writes the shared
// snapshot record, and a client write broadcasts to every device, so a page that
// recomputed the SAME numbers must not send that broadcast. The signature covers
// everything a viewer can see (card, loan, pending, level, COD rows, weekly
// averages, credits, payouts and the rate sheet) and rounds money to the cent so
// float noise cannot fake a change. Timestamps are excluded on purpose.
const _stableSig = (v, depth = 0) => {
  if (v == null) return 'null';
  if (typeof v === 'number') return String(Math.round(v * 100) / 100);
  if (typeof v !== 'object') return JSON.stringify(v);
  if (depth > 6) return '...';
  if (v instanceof Map) {
    return 'map{' + Array.from(v.entries()).map(([k, val]) => `${k}:${_stableSig(val, depth + 1)}`).sort().join(',') + '}';
  }
  if (Array.isArray(v)) return '[' + v.map((x) => _stableSig(x, depth + 1)).join(',') + ']';
  return '{' + Object.keys(v).sort().map((k) => `${k}:${_stableSig(v[k], depth + 1)}`).join(',') + '}';
};

export const summaryPayloadSignature = (payload = {}) => {
  const { byLocId, deliveryCredits, payouts, codOutstandingDetailed, weeklyByLoc, config } = payload || {};
  const locs = [];
  if (byLocId && typeof byLocId.forEach === 'function') {
    byLocId.forEach((v, k) => locs.push(`${k}=${_stableSig({
      n: v?.name, c: v?.cardEstimate, l: v?.loanRemaining, a: v?.codAvg, s: v?.sweptOut,
      p: v?.pendingDeducted, pc: v?.pendingDeductCount, sp: v?.storeCardSpend, lv: v?.level,
    })}`));
  }
  locs.sort();
  return [
    locs.join(';'),
    _stableSig({
      deliveryCredits, payouts, codOutstandingDetailed, weeklyByLoc,
      rates: { loan: config?.loan_rate, folder: config?.folder_rate, trued: config?.trued_up_at },
    }),
  ].join('#');
};

export const publishFromBalancesPage = async ({ byLocId, payoutsByLoc = null, deliveryCredits = null, sales = [], payouts = [], codOutstandingDetailed = null, config = null, configRecordId = null, weeklyByLoc = null }, { userId = null, userName = null } = {}) => {
  if (!byLocId || byLocId.size === 0) return false;
  const base = storeCurrent || EMPTY_SUMMARY_STATE;
  // The sidebar pipeline usually has the store→location map in the current
  // store; if it's cold (fresh boot, page opened before the pipeline primed),
  // load it the cheap IDB-first way.
  let storeToLoc = base.storeToLoc || new Map();
  if (!storeToLoc || storeToLoc.size === 0) {
    try { storeToLoc = await buildStoreToLocMap(); } catch (_) { storeToLoc = base.storeToLoc || new Map(); }
  }
  // weeklyByStore (store → 7-day TOTAL) rebuild from the page's per-location
  // averages when the store→location mapping is known.
  let weeklyByStore = base.weeklyByStore || new Map();
  if (weeklyByLoc && weeklyByLoc.size && storeToLoc && storeToLoc.size) {
    weeklyByStore = new Map(base.weeklyByStore || []);
    const locAvg = weeklyByLoc instanceof Map ? [...weeklyByLoc.entries()] : Object.entries(weeklyByLoc);
    for (const [sid, lid] of storeToLoc.entries()) {
      const hit = locAvg.find(([locId]) => String(locId) === String(lid));
      if (hit) weeklyByStore.set(String(sid), Number(hit[1] || 0) * 7);
    }
  }
  const data = {
    byLocId,
    storeToLoc,
    weeklyByStore,
    storeNames: base.storeNames,
    dailyRemainingByStore: base.dailyRemainingByStore,
    payoutsByLoc: payoutsByLoc || base.payoutsByLoc,
    deliveryCredits, sales, payouts, codOutstandingDetailed, config, configRecordId,
    publishedFrom: 'balances_page',
    publishedAt: Date.now(),
  };
  const ver = Date.now();
  if (ver > storeSharedVersion) storeSharedVersion = ver;
  storeApply(data);
  persistSnapshotModule(data);
  let deviceName = 'Unknown Device';
  try { deviceName = await loadStoreDeviceName(); } catch (_) {}
  try { publishSharedSnapshot(data, { version: ver, userId: userId || storeUserId, userName, deviceName }).catch?.(() => {}); } catch (_) {}
  return true;
};

function startSummaryStore(userId, isOwner = false) {
  if (storeRunningFor === String(userId)) return;
  if (teardownStore) { try { teardownStore(); } catch {} teardownStore = null; }
  storeRunningFor = String(userId);
  storeUserId = String(userId);
  storeIsOwner = !!isOwner;
  storeHydratedFromIdb = false;
  storeBootDelayFired = false;
  storeFirstLoadDone = false;

  const runFirstLoad = () => {
    if (storeBootDelayFired || storeFirstLoadDone) return;
    storeBootDelayFired = true;
    if (storeBootTimer) { clearTimeout(storeBootTimer); storeBootTimer = null; }
    storeReload();
  };
  (async () => {
    const snap = await getSummarySnapshot().catch(() => null);
    // Card balances are role/user-scoped — never render another user's
    // snapshot.
    if (snap?.payload && (!snap.user_id || snap.user_id === storeUserId)) {
      const data = deserializeSummary(snap.payload);
      storeSharedVersion = Number(snap.payload?.sharedVersion || 0); // don't apply an older remote snapshot over the mirror
      if (data && !storeBootDelayFired) {
        storeApply(data);
        storeHydratedFromIdb = true;
      }
    }
    if (!storeHydratedFromIdb) {
      // No usable snapshot (fresh install / cleared cache): deferred first
      // load — nothing to render offline.
      storeBootTimer = setTimeout(runFirstLoad, 4000);
    } else {
      // 10s (Oct 9 2026): the first load is now ONE backend-function invoke
      // (the heavy compute left the device entirely), so it no longer needs
      // to hide from the boot read-storm behind a 60s delay.
      storeBootTimer = setTimeout(runFirstLoad, 10000);
    }
  })();

  const unsubs = [];
  // True-Up writes AppSettings (SETTING_KEY) — the one non-delivery event
  // that directly changes the card starting balances. Card Spend marks
  // (SPEND_MARKS_KEY: pending CODs flipping between deducting and not) are a
  // SEPARATE record — owner report Oct 9 2026: the desktop badge showed
  // $197.64 while mobile stayed at $174.13 because a marks change from the
  // desktop never refreshed the mobile badge (filter was SETTING_KEY-only
  // and no COD delivery event fired afterwards). Both keys now force a
  // reload; reload must be FORCED because a marks change is invisible to the
  // 60s summary cache.
  try {
    unsubs.push(base44.entities.AppSettings.subscribe((ev) => {
      if (![SETTING_KEY, SPEND_MARKS_KEY].includes(ev?.data?.setting_key)) return;
      if (!storeBootDelayFired) return; // quiet boot window — snapshot still showing
      scheduleEventForcedReload('cfg');
    }));
  } catch {}
  // RATE-LIMIT STORM FIX (owner report Oct 9 2026: "lots of rate limits" +
  // polyline render flicker): every COD-relevant Delivery/SquareLedgerEntry
  // broadcast forced a FULL squareBalancesCompute invoke on EVERY device
  // 2.5s later (isCodRelevantEvent matches ~any write to a COD delivery —
  // status flips, stop_order writes, accepts). Busy afternoons = a heavy
  // invoke every few seconds per device; the resulting 429s then failed
  // unrelated delivery/polyline writes → straight-line fallbacks →
  // re-optimization retries → more 429s (the flicker loop). Now: entity-event
  // paths run a FORCED compute at most once per 90s per device; anything
  // arriving inside the cooldown converges via the cheap shared-snapshot
  // pull (the device that DID compute publishes; one small read instead of
  // a heavy invoke). Explicit user paths (Refresh button, foreground heal,
  // first load) are NOT cooldown-gated.
  // OWNER FIX (Oct 19 2026 — "rate limits after clicking Start"): while the
  // Editor host is silent, event pokes (Start/Complete taps on COD stops) were
  // making the FALLBACK host (My-Phone) invoke the heavy squareBalancesCompute
  // every 90s+ — each attempt's internal reads land in the same pool the Start
  // burst is saturating, so it failed ('config not initialized' 409) and the
  // balloon filled with ERROR + the failed Delivery GETs around it. Non-Editor
  // devices now converge via the cheap snapshot pull on events and attempt
  // their own compute at most once every 5 minutes (manual refresh / Square
  // page open are not affected).
  const FALLBACK_EVENT_COMPUTE_COOLDOWN_MS = 5 * 60 * 1000;
  let storeLastFallbackEventComputeAt = 0;
  const runEventCompute = async () => {
    // DEGRADED-STATE RULE (owner report Oct 19 2026, 15:24 — "still getting a
    // lot of regular rate limits"): while the account pool is throttling the
    // compute (storeDegradedHeals >= 2), event pokes must NOT invoke it —
    // the Editor was attempting a compute every 1-2 minutes for hours, every
    // attempt re-heating the pool it needs to recover from. Events converge
    // via the snapshot pull; ONLY the heal ladder (30s → 30 min backoff)
    // retries the compute until it lands.
    if (storeDegradedHeals >= 2) {
      scheduleSharedPull(3000);
      return;
    }
    try {
      const devName = await loadStoreDeviceName();
      if (devName !== DESIGNATED_COMPUTE_HOST) {
        const nowMs = Date.now();
        if (nowMs - storeLastFallbackEventComputeAt < FALLBACK_EVENT_COMPUTE_COOLDOWN_MS) {
          scheduleSharedPull(3000); // cheap convergence only — no compute
          return;
        }
        storeLastFallbackEventComputeAt = nowMs;
      }
    } catch (_) { /* device name unreadable — allow the compute */ }
    storeReload(true);
  };
  const scheduleEventForcedReload = (timerKey, delay = 2500) => {
    if (!storeBootDelayFired) return; // quiet boot window — snapshot still showing
    const now = Date.now();
    if (now - storeLastEventComputeAt < STORE_EVENT_COMPUTE_COOLDOWN_MS) {
      // Cooldown active — converge via the shared snapshot now, and queue ONE
      // trailing compute at cooldown expiry so the triggering change is
      // eventually computed + published even if no further events fire.
      scheduleSharedPull(3000);
      const waitMs = STORE_EVENT_COMPUTE_COOLDOWN_MS - (now - storeLastEventComputeAt) + 1000;
      clearTimeout(storeEventTimers.cooldownExpiry);
      storeEventTimers.cooldownExpiry = setTimeout(() => {
        storeEventTimers.cooldownExpiry = null;
        storeLastEventComputeAt = Date.now();
        void runEventCompute();
      }, waitMs);
      return;
    }
    clearTimeout(storeEventTimers[timerKey]);
    storeEventTimers[timerKey] = setTimeout(() => {
      storeEventTimers[timerKey] = null;
      storeLastEventComputeAt = Date.now();
      void runEventCompute();
    }, delay);
  };
  const scheduleCodReload = () => scheduleEventForcedReload('cod');
  // Remote WS delivery events — refresh only when the changed record is
  // COD-relevant.
  try {
    unsubs.push(base44.entities.Delivery.subscribe((ev) => {
      if (!isCodRelevantEvent(ev)) return;
      scheduleCodReload();
    }));
  } catch {}
  // SquareLedgerEntry broadcasts (page sync / manual ring bookkeeping): the
  // ledger windows cache MUST be dropped — the next reload refetches.
  try {
    unsubs.push(base44.entities.SquareLedgerEntry.subscribe(() => {
      invalidateLedgerWindows();
      if (!storeBootDelayFired) return; // quiet boot window — snapshot still showing
      scheduleEventForcedReload('ledger');
    }));
  } catch {}
  // Same-device user actions — WS echoes are suppressed after local writes,
  // so the app's own window event is the local signal.
  const onDeliveriesUpdated = (e) => {
    const records = e?.detail?.freshDeliveries;
    if (Array.isArray(records) && records.length && !records.some(isCodRelevantEvent)) return;
    scheduleCodReload();
  };
  window.addEventListener('deliveriesUpdated', onDeliveriesUpdated);
  // Backend ledger-sync stamp (Oct 7 2026): squareLedgerSync writes AppSettings
  // 'square_ledger_sync' when it changed links/splits/confirmations — its
  // entity writes are service-role and produce NO SquareLedgerEntry
  // broadcasts. Heal the IDB delivery mirror too.
  const onLedgerSyncStamp = async (e) => {
    const updated = e?.detail?.data || e?.detail;
    if (updated?.setting_key !== 'square_ledger_sync') return;
    invalidateLedgerWindows();
    invalidateServerOverlay();
    await healDeliveryMirror();
    if (!storeBootDelayFired) return; // quiet boot window — snapshot still showing
    scheduleEventForcedReload('ledgerStamp');
  };
  window.addEventListener('appSettingsUpdated', onLedgerSyncStamp);
  // Same-device Refresh Square click (Oct 8 2026): the page's refresh is
  // strictly local re-reads — no entity write, no WS echo — so without this
  // the badges keep rendering the stale summary (60s cache + up to
  // 10-min-stale ledger windows) while the page shows fresh card totals.
  const onSquareBalancesRefreshed = () => {
    invalidateLedgerWindows();
    invalidateServerOverlay();
    clearTimeout(storeCfgTimer);
    storeReload(true, 0, { manual: true }); // Refresh Square button — bypasses the driver-on-duty gate
  };
  window.addEventListener('squareBalancesRefreshed', onSquareBalancesRefreshed);
  // FOREGROUND FRESHNESS HEAL (owner report Oct 9 2026): updates are
  // event-driven only, so a backgrounded phone with no COD activity since
  // its last fetch can show a stale balance indefinitely. When the app
  // returns to the foreground and the last applied summary is >15 min old,
  // run ONE forced reload (fresh ledger windows + marks + config).
  const onVisibility = () => {
    if (document.visibilityState !== 'visible') return;
    if (!storeBootDelayFired) return;
    const ageMs = Date.now() - (storeLastAppliedAt || 0);
    if (ageMs < 15 * 60 * 1000) return;
    clearTimeout(storeCfgTimer);
    invalidateServerOverlay();
    // Heal the delivery mirror FIRST — the reload's credit/deduction math
    // reads the IDB mirror, so refreshing stale records (server-side
    // confirmation/backfill writes that never broadcast) is what lets a
    // phone converge with the desktop badge (Londonderry $23.51 report).
    storeCfgTimer = setTimeout(async () => { await healDeliveryMirror(); storeReload(true); }, 1500);
  };
  document.addEventListener('visibilitychange', onVisibility);

  // SHARED ONLINE SNAPSHOT: one cheap whole-record pull on any publish
  // broadcast (debounced — a sync can flip several events). One early pull
  // ~10s after boot converges a fresh device. NO 5-minute schedule (owner
  // spec Oct 9 2026): COD delivery events, page load and the Refresh button
  // are the only sync initiators — passive devices converge via the WS
  // broadcast, the boot pull and the foreground heal.
  let storeSharedHintId = null;
  const scheduleSharedPull = (delay = 3000) => {
    clearTimeout(storeSharedSubTimer);
    storeSharedSubTimer = setTimeout(() => {
      storeSharedSubTimer = null;
      const id = storeSharedHintId; storeSharedHintId = null;
      void pullAndApplySharedSnapshot(id);
    }, delay);
  };
  // A ping broadcast names the payload record, so the pull is ONE by-id read
  // (Nov 3 2026: the payload record itself is too big to broadcast).
  unsubs.push(subscribeSharedSnapshot((snapshotId) => {
    if (snapshotId) storeSharedHintId = snapshotId;
    scheduleSharedPull();
  }));
  const sharedBootPull = setTimeout(() => void pullAndApplySharedSnapshot(), 10000);

  teardownStore = () => {
    storeFirstLoadDone = true;
    if (storeBootTimer) clearTimeout(storeBootTimer);
    clearTimeout(storeCfgTimer);
    clearTimeout(storeCodTimer);
    Object.keys(storeEventTimers).forEach((k) => { clearTimeout(storeEventTimers[k]); delete storeEventTimers[k]; });
    if (storeHealTimer) clearTimeout(storeHealTimer);
    clearTimeout(storeSharedSubTimer);
    clearTimeout(sharedBootPull);
    unsubs.forEach((u) => { try { u?.(); } catch {} });
    window.removeEventListener('deliveriesUpdated', onDeliveriesUpdated);
    window.removeEventListener('appSettingsUpdated', onLedgerSyncStamp);
    window.removeEventListener('squareBalancesRefreshed', onSquareBalancesRefreshed);
    document.removeEventListener('visibilitychange', onVisibility);
  };
}

export function useSquareBalancesSummary(enabled = true, userId = null, isOwner = false) {
  const subscribe = useCallback((cb) => {
    storeSubs.add(cb);
    return () => storeSubs.delete(cb);
  }, []);
  // ONE pipeline for the whole app (see SINGLETON note above) — every
  // consumer reads the same state object and updates at the same instant.
  useEffect(() => {
    if (enabled && userId) startSummaryStore(String(userId), isOwner);
  }, [enabled, userId, isOwner]);
  const state = useSyncExternalStore(subscribe, () => storeCurrent, () => storeCurrent);
  if (!enabled) return EMPTY_SUMMARY_STATE;
  return state;
}
