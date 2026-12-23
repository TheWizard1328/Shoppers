// ── CALENDAR DOTS: LOCAL FLAGS + A MONTH-LEVEL HEAL (owner report Dec 19 2026) ──
//
// Owner: "there is an issue with the Blue, Green and red dots on the StatsCard
// calendar for the Pending, completed and failed stop identifiers being missing
// when the calendar is opened on some devices. This is likely due to again to the
// issue where there are missing delivery and/or patient data in the IDB again.
// I have viewed many past dates and there are missing deliveries being loaded
// from the IDB but then eventually synced from the online entities again. The
// historical sync is supposed to help fill these gaps of missing data, but is not
// doing so again."
//
// The dots are painted from IndexedDB only, so a date whose deliveries the cache
// never held simply shows no dot. The historical walk was supposed to close that
// gap, but it skipped a date whenever the COUNTS matched — and a date that holds
// one stale row plus one missing real row has equal counts, so it was skipped on
// every pass, forever.
//
// This module makes the calendar itself the repair point: opening it reads the
// visible month from the server in one paginated, scope-matched query, then
//   • upserts ONLY the rows the cache is missing (never overwrites a local row,
//     so an in-flight local edit can never be reverted by a heal),
//   • prunes local in-scope rows the server no longer has, only on dates BEFORE
//     today and never for a row touched in the last 10 minutes (an in-flight
//     create or completion is not an orphan),
//   • paints the dots from the server's own status for every date it fetched, so
//     a stale local status cannot hide a green or red dot either.
//
// Cost: one paginated query per month per scope, cached for 5 minutes, and no
// call at all when the device is offline (the local flags are served as-is).

import { base44 } from '@/api/base44Client';
import { offlineDB } from './offlineDatabase';
import { queueEntityRequest } from './requestQueue';

const TTL_MS = 5 * 60 * 1000;
const PAGE = 1000;
const PAGE_DELAY_MS = 250;
const IN_FLIGHT_GRACE_MS = 10 * 60 * 1000;

const _monthCache = new Map(); // key -> { at, rows }
const _inFlight = new Map();

const edmontonToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Edmonton' });

const buildScope = ({ driverId = null, storeIds = null } = {}) => {
  if (driverId && driverId !== 'all') return { driver_id: String(driverId) };
  const ids = Array.isArray(storeIds) ? storeIds.filter(Boolean).map(String) : [];
  if (ids.length > 0) return { store_id: { $in: ids } };
  return {};
};

const scopePredicate = (scope) => {
  if (scope?.driver_id) return (d) => String(d?.driver_id || '') === scope.driver_id;
  const ids = scope?.store_id?.$in;
  if (Array.isArray(ids) && ids.length > 0) {
    const set = new Set(ids.map(String));
    return (d) => set.has(String(d?.store_id || ''));
  }
  return () => true;
};

const emptyFlags = () => ({ hasAny: false, hasCompleted: false, hasFailed: false });

const addFlags = (flags, dateStr, delivery) => {
  if (!dateStr || !delivery?.id) return;
  const f = flags[dateStr] || (flags[dateStr] = emptyFlags());
  f.hasAny = true;
  if (delivery.status === 'completed') f.hasCompleted = true;
  if (delivery.status === 'failed') f.hasFailed = true;
};

/** Fetch the month's deliveries for this scope, paginated and cached. */
const fetchMonthRows = async (fromStr, toStr, scope) => {
  const key = `${fromStr}|${toStr}|${JSON.stringify(scope)}`;
  const cached = _monthCache.get(key);
  if (cached && Date.now() - cached.at < TTL_MS) return cached.rows;
  if (_inFlight.has(key)) return _inFlight.get(key);

  const promise = (async () => {
    const rows = [];
    let skip = 0;
    for (;;) {
      const page = await queueEntityRequest(
        () => base44.entities.Delivery.filter(
          { ...scope, delivery_date: { $gte: fromStr, $lte: toStr } },
          '-delivery_date',
          PAGE,
          skip
        ),
        `CalendarFlags.filter(${fromStr}..${toStr})`
      );
      if (!Array.isArray(page) || page.length === 0) break;
      rows.push(...page);
      if (page.length < PAGE) break;
      skip += PAGE;
      await new Promise((resolve) => setTimeout(resolve, PAGE_DELAY_MS));
    }
    _monthCache.set(key, { at: Date.now(), rows });
    return rows;
  })().finally(() => _inFlight.delete(key));

  _inFlight.set(key, promise);
  return promise;
};

/**
 * Per-date dot flags for a visible month, read from IndexedDB and then healed
 * against the server for the same scope.
 *
 * @returns {Promise<{flags: object, report: {source: string, dates: number, missingRows: number, extraRows: number, pruned: number}}>}
 */
export const loadCalendarFlagsHealed = async ({ fromStr, toStr, driverId = null, storeIds = null, allowUnscoped = false } = {}) => {
  const report = { source: 'idb', dates: 0, missingRows: 0, extraRows: 0, pruned: 0 };
  if (!fromStr || !toStr) return { flags: {}, report };

  // The scope is needed BEFORE the local pass, not just for the server query.
  const scope = buildScope({ driverId, storeIds });
  const inScope = scopePredicate(scope);

  // 1. Local truth first — the fast path, and the only path when offline.
  // OWNER REPORT (Dec 22 2026): "the Green, Red and blue dots on the Dashboard
  // calendar are only supposed to be for the selected driver or Drivers when in
  // Show all or All Drivers modes." The local month holds EVERY driver's rows,
  // so painting it unscoped put another driver's green/red/blue dot on every date
  // the selected driver never worked: pick driver A and B's completed day still
  // lit up green. The local flags now pass through the same predicate the server
  // query uses, so both halves of the answer agree and 'All Drivers' (empty
  // scope) still counts everyone.
  let localRows = await offlineDB.getDeliveriesByDateRange(fromStr, toStr).catch(() => []);
  const localFlags = {};
  (localRows || []).forEach((d) => {
    if (!inScope(d)) return;
    const ds = String(d?.delivery_date || '').slice(0, 10);
    addFlags(localFlags, ds, d);
  });

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return { flags: localFlags, report };
  }

  // 2. The server's own month, in one scope-matched query.
  // An UNSCOPED month is the whole company's history: only an admin view (which
  // already loads that breadth) may pull it, so a driver's phone never fetches
  // every store's month just to paint dots. Those views keep the local read.
  if (Object.keys(scope).length === 0 && !allowUnscoped) {
    return { flags: localFlags, report: { ...report, source: 'unscoped-local' } };
  }
  let serverRows = [];
  try {
    serverRows = await fetchMonthRows(fromStr, toStr, scope);
  } catch (error) {
    console.warn('[CalendarFlags] month query failed — dots stay local:', error?.message || error);
    return { flags: localFlags, report };
  }
  if (!Array.isArray(serverRows) || serverRows.length === 0) {
    // An empty answer is never used to prune: a scoped or rate-limited reply must
    // not be able to empty a month of the cache.
    return { flags: localFlags, report: { ...report, source: 'server-empty' } };
  }
  report.source = 'server';

  const localByDate = new Map();
  (localRows || []).forEach((d) => {
    const ds = String(d?.delivery_date || '').slice(0, 10);
    if (!ds) return;
    const arr = localByDate.get(ds);
    if (arr) arr.push(d); else localByDate.set(ds, [d]);
  });
  const serverByDate = new Map();
  serverRows.forEach((d) => {
    const ds = String(d?.delivery_date || '').slice(0, 10);
    if (!ds || !d?.id) return;
    const arr = serverByDate.get(ds);
    if (arr) arr.push(d); else serverByDate.set(ds, [d]);
  });

  const flags = { ...localFlags };
  const toUpsert = [];
  const toPrune = [];
  const today = edmontonToday();
  let healedDates = 0;

  for (const [ds, srvRows] of serverByDate) {
    report.dates += 1;
    const localRowsForDate = (localByDate.get(ds) || []).filter(inScope);
    const localIds = new Set(localRowsForDate.map((d) => d?.id).filter(Boolean));
    const srvIds = new Set(srvRows.map((d) => d?.id).filter(Boolean));

    const missing = srvRows.filter((d) => d?.id && !localIds.has(d.id));
    if (missing.length > 0) toUpsert.push(...missing);

    // Prune only on a date that is already over, and never a row that was touched
    // moments ago: that is an in-flight create or completion, not an orphan.
    if (ds < today) {
      localRowsForDate.forEach((d) => {
        if (!d?.id || srvIds.has(d.id)) return;
        if (d.is_cycling_marker || String(d.id).startsWith('temp_')) return;
        const touched = Date.parse(d.updated_date || d.created_date || 0);
        if (Number.isFinite(touched) && Date.now() - touched < IN_FLIGHT_GRACE_MS) return;
        toPrune.push(d.id);
      });
    }

    if (missing.length > 0 || localRowsForDate.some((d) => d?.id && !srvIds.has(d.id))) healedDates += 1;

    // Dots come from the SERVER status for every date it answered for, so a stale
    // local status cannot hide a completed or failed dot.
    delete flags[ds];
    srvRows.forEach((d) => addFlags(flags, ds, d));
  }

  report.missingRows = toUpsert.length;
  report.extraRows = toPrune.length;

  if (toUpsert.length > 0) {
    try {
      await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, toUpsert);
    } catch (error) {
      console.warn('[CalendarFlags] heal write failed:', error?.message || error);
    }
  }
  if (toPrune.length > 0) {
    try {
      await Promise.all(toPrune.map((id) => offlineDB.deleteRecord(offlineDB.STORES.DELIVERIES, id).catch(() => {})));
      report.pruned = toPrune.length;
    } catch (_) { /* best effort */ }
  }
  if (toUpsert.length > 0 || toPrune.length > 0) {
    // Both the read and the heal go straight through offlineDB, so there is no
    // entity read cache to invalidate here; the caller repaints from the flags
    // this returns.
    console.warn(`[CalendarFlags] ${fromStr}..${toStr} healed ${healedDates} date(s): ${toUpsert.length} row(s) missing from IDB written, ${toPrune.length} orphan(s) pruned, ${serverByDate.size} date(s) checked`);
  }

  return { flags, report };
};

/** Test hook: drop the month cache so a spec can re-query. */
export const clearCalendarFlagsCache = () => {
  _monthCache.clear();
  _inFlight.clear();
};

export default loadCalendarFlagsHealed;
