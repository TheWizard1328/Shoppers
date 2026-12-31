import { format, subDays } from 'date-fns';
import { offlineDB } from './offlineDatabase';
import { fetchDeliveriesPaged } from './datedDeliveryFetch';
import { entities } from './dataManagerEntities';
import { waitForRateLimit, triggerGlobalRateLimitPause } from './dataManagerRateLimit';

export const getDeliveriesForDateRange = async (startDate, endDate, filters = {}, forceRefresh = false) => {
  try {
    const allOfflineDeliveries = await offlineDB.getDeliveriesByDateRange(startDate, endDate);
    const filtered = (allOfflineDeliveries || []).filter((d) => {
      if (!d?.delivery_date) return false;
      if (d.delivery_date < startDate || d.delivery_date > endDate) return false;
      for (const [key, value] of Object.entries(filters)) {
        if (d[key] !== value) return false;
      }
      return true;
    });

    // Return offline data if available OR if not forcing a refresh
    // This prevents expensive $gte/$lte range queries that cause 429s
    if (filtered.length > 0 || !forceRefresh) {
      return filtered;
    }
  } catch {}

  const rangeFilters = {
    ...filters,
    delivery_date: {
      $gte: startDate,
      $lte: endDate
    }
  };

  try {
    await waitForRateLimit();
    // PAGED: a month range is far bigger than one page, so the tail used to be
    // dropped and a past date could sit in IDB missing rows nothing refetched.
    const paged = await fetchDeliveriesPaged(
      (f, limit, skip) => entities.Delivery.filter(f, '-updated_date', limit, skip),
      rangeFilters
    );
    const deliveries = paged.rows || [];
    if (deliveries.length > 0) {
      await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, deliveries);
    }
    return deliveries;
  } catch {
    try {
      const allOfflineDeliveries = await offlineDB.getDeliveriesByDateRange(startDate, endDate);
      return (allOfflineDeliveries || []).filter((d) => {
        if (!d?.delivery_date) return false;
        return d.delivery_date >= startDate && d.delivery_date <= endDate;
      });
    } catch {
      return [];
    }
  }
};

export const loadDeliveriesForDate = async (dateStr, filters = {}, forceRefresh = false) => {
  const { driver_id, ...filtersWithoutDriver } = filters;

  try {
    let offlineData = await offlineDB.getByIndex(offlineDB.STORES.DELIVERIES, 'delivery_date', dateStr);
    if (filtersWithoutDriver.store_id) {
      const storeIds = filtersWithoutDriver.store_id.$in || [filtersWithoutDriver.store_id];
      offlineData = offlineData.filter((d) => storeIds.includes(d.store_id));
    }
    if (offlineData && offlineData.length > 0 && !forceRefresh) {
      return offlineData;
    }
  } catch {}

  const dateFilters = {
    ...filtersWithoutDriver,
    delivery_date: dateStr
  };

  try {
    await waitForRateLimit();
    // PAGED (owner report Dec 30 2026): one filter call returns one page, and a
    // busy past date overflows it. The tail used to be silently dropped, which is
    // why "only a few markers and cards appear and nothing I do will bring any of
    // the missing data back". Page to the last page and save every page.
    const paged = await fetchDeliveriesPaged(
      (f, limit, skip) => entities.Delivery.filter(f, '-updated_date', limit, skip),
      dateFilters
    );
    const deliveries = paged.rows || [];
    if (deliveries.length > 0) {
      await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, deliveries);
      await offlineDB.updateSyncMetadata('Delivery', new Date().toISOString());
    }
    if (!paged.complete) {
      console.warn(`⚠️ [DeliveryLoader] ${dateStr} read incomplete (${deliveries.length} row(s)${paged.failed ? ', read failed' : ', page cap hit'}) — keeping the offline copy as-is`);
    }
    return deliveries;
  } catch (error) {
    try {
      const offlineData = await offlineDB.getByIndex(offlineDB.STORES.DELIVERIES, 'delivery_date', dateStr);
      if (offlineData && offlineData.length > 0) {
        return offlineData;
      }
    } catch {}

    if (error.message?.includes('WebSocket') || error.message?.includes('closed without opened') || error.response?.status === 429 || error.message?.includes('429')) {
      return [];
    }

    throw error;
  }
};

export const loadPriorityDeliveriesForSelection = async (dateStr, selectedDriverId = 'all', forceRefresh = true, extraFilters = {}) => {
  const apiFilters = { delivery_date: dateStr, ...extraFilters };
  const deliveries = await loadDeliveriesForDate(dateStr, apiFilters, forceRefresh);
  await offlineDB.updateCacheSnapshot('Delivery', deliveries || [], {
    scopeKey: `selection:${dateStr}:all`,
    syncType: 'selection_priority'
  });
  return deliveries || [];
};

export const loadDeliveries = async (
  selectedDateStr,
  priorityFilters = {},
  backgroundFilters = {},
  forceRefresh = false,
  onInitialLoadComplete = () => {},
  onFullMonthLoadComplete = () => {}
) => {
  let initialDeliveries = [];

  if (!forceRefresh) {
    try {
      const offlineDeliveries = await offlineDB.getByIndex(offlineDB.STORES.DELIVERIES, 'delivery_date', selectedDateStr);
      if (offlineDeliveries && offlineDeliveries.length > 0) {
        initialDeliveries = offlineDeliveries;
        setTimeout(() => {
          onInitialLoadComplete(offlineDeliveries);
        }, 0);
      }
    } catch {}
  }

  const shouldRefreshSelectedDate = forceRefresh || initialDeliveries.length === 0;

  if (shouldRefreshSelectedDate) {
    const selectedDateDeliveries = await loadDeliveriesForDate(selectedDateStr, priorityFilters, forceRefresh);
    if (Array.isArray(selectedDateDeliveries) && selectedDateDeliveries.length > 0) {
      initialDeliveries = selectedDateDeliveries;
      setTimeout(() => {
        onInitialLoadComplete(selectedDateDeliveries);
      }, 0);
    } else if (initialDeliveries.length > 0) {
      setTimeout(() => {
        onInitialLoadComplete(initialDeliveries);
      }, 0);
    }
  } else {
    loadDeliveriesForDate(selectedDateStr, priorityFilters, true)
      .then((freshDeliveries) => {
        if (Array.isArray(freshDeliveries) && freshDeliveries.length > 0) {
          onInitialLoadComplete(freshDeliveries);
        }
      })
      .catch(() => {});
  }

  return initialDeliveries;
};

export const loadFullMonthDeliveries = async (filters = {}, forceRefresh = false) => {
  const today = new Date();
  const deliveryMap = new Map();

  const past30Start = subDays(today, 30);
  const chunk1 = await getDeliveriesForDateRange(
    format(past30Start, 'yyyy-MM-dd'),
    format(today, 'yyyy-MM-dd'),
    filters,
    forceRefresh
  );
  chunk1.forEach((d) => deliveryMap.set(d.id, d));

  await new Promise((resolve) => setTimeout(resolve, 2000));

  const past60Start = subDays(today, 60);
  const past31Day = subDays(today, 31);
  const chunk2 = await getDeliveriesForDateRange(
    format(past60Start, 'yyyy-MM-dd'),
    format(past31Day, 'yyyy-MM-dd'),
    filters,
    forceRefresh
  );
  chunk2.forEach((d) => deliveryMap.set(d.id, d));

  await new Promise((resolve) => setTimeout(resolve, 2000));

  const past90Start = subDays(today, 90);
  const past61Day = subDays(today, 61);
  const chunk3 = await getDeliveriesForDateRange(
    format(past90Start, 'yyyy-MM-dd'),
    format(past61Day, 'yyyy-MM-dd'),
    filters,
    forceRefresh
  );
  chunk3.forEach((d) => deliveryMap.set(d.id, d));

  return Array.from(deliveryMap.values());
};

/* ─── METRICS SPAN LOADER (owner request Dec 3 2026) ───────────────────────────
 * The Route Metrics page used to ask the offline cache for the WHOLE year and
 * only fall back to the server when that cache came back completely empty, so
 * "previous period" was whatever days the device happened to be holding: the
 * current week looked right and the week before it read low or missing.
 *
 * This loads exactly the span the page needs (current + previous period as ONE
 * contiguous query) and is deliberately careful with the API, because
 * waitForRateLimit() spaces entity calls 10s apart and a 429 pauses everything:
 *   1. ONE range query per span, never one per period and never one per day.
 *   2. A persisted marker per exact span (SYNC_METADATA scope key), so a reload,
 *      a realtime refresh or a second tab inside the TTL costs zero API calls.
 *      5 minutes for a span that touches today and is 31 days or shorter,
 *      6 hours otherwise (so a Full Year range never re-pulls every 5 minutes).
 *   3. A span whose every past day already has rows in IDB is never re-pulled.
 *   4. Spans wider than 400 days (a year plus the year before it) are not pulled
 *      at all; the caller narrows to the current window instead.
 *   5. Server rows are MERGED into the local set by id, never replacing it, and
 *      the row with the newer updated_date wins (a local edit is not clobbered).
 *   6. A 429 arms the global pause and the local set is returned unchanged.
 */
const METRICS_RANGE_SCOPE = 'metrics_range';
const METRICS_LIVE_TTL_MS = 5 * 60 * 1000;
const METRICS_PAST_TTL_MS = 6 * 60 * 60 * 1000;
const METRICS_MAX_SPAN_DAYS = 400;
const METRICS_LIVE_MAX_DAYS = 31;

const spanDayKeys = (spanStart, spanEnd, todayKey) => {
  const keys = [];
  const cursor = new Date(`${spanStart}T00:00:00`);
  const end = new Date(`${spanEnd}T00:00:00`);
  if (Number.isNaN(cursor.getTime()) || Number.isNaN(end.getTime())) return keys;
  let guard = 0;
  while (cursor <= end && guard < 1000) {
    const key = format(cursor, 'yyyy-MM-dd');
    if (key <= todayKey) keys.push(key);
    cursor.setDate(cursor.getDate() + 1);
    guard++;
  }
  return keys;
};

const mergeById = (local, serverRows) => {
  const merged = new Map();
  for (const row of local) if (row?.id) merged.set(row.id, row);
  for (const row of serverRows) {
    if (!row?.id) continue;
    const existing = merged.get(row.id);
    if (!existing) {
      merged.set(row.id, row);
      continue;
    }
    const existingMs = new Date(existing.updated_date || 0).getTime() || 0;
    const serverMs = new Date(row.updated_date || 0).getTime() || 0;
    if (serverMs >= existingMs) merged.set(row.id, row);
  }
  return Array.from(merged.values());
};

export const ensureMetricsDeliverySpan = async (spanStart, spanEnd, options = {}) => {
  const {
    forceRefresh = false,
    onLocal = null,
    todayKey: todayKeyOption = null,
    alwaysResync = false
  } = options;

  let local = [];
  try {
    local = (await offlineDB.getDeliveriesByDateRange(spanStart, spanEnd)) || [];
  } catch {
    local = [];
  }

  // IDB FIRST (owner report Dec 3 2026): hand the cached rows straight back so
  // the page can paint before any network work. The caller renders these, then
  // receives the merged set when the (gated) resync finishes.
  if (typeof onLocal === 'function') {
    try {
      onLocal(local);
    } catch {}
  }

  // The caller may hand in its own "today" (the metrics page rolls its day over
  // at 3:00 AM), so the live-resync TTL agrees with the window on screen.
  const todayKey = todayKeyOption || format(new Date(), 'yyyy-MM-dd');
  const pastDays = spanDayKeys(spanStart, spanEnd, todayKey);
  const todayInSpan = todayKey >= spanStart && todayKey <= spanEnd;
  const haveDates = new Set(local.map((d) => d?.delivery_date).filter(Boolean));
  const missingDays = pastDays.filter((key) => !haveDates.has(key));

  const scopeKey = `${METRICS_RANGE_SCOPE}:${spanStart}:${spanEnd}`;
  let lastPullMs = 0;
  try {
    const meta = await offlineDB.getSyncMetadata('Delivery', scopeKey);
    const stamp = meta?.last_sync_time || meta?.last_synced_timestamp;
    lastPullMs = stamp ? new Date(stamp).getTime() || 0 : 0;
  } catch {}

  // Short TTL only for a live-ish span. A wide span that still contains today
  // (Full Year, a quarter) must NOT re-pull every 5 minutes: it falls back to
  // the 6-hour TTL so a big range query happens at most a few times a day.
  const liveLike = todayInSpan && pastDays.length <= METRICS_LIVE_MAX_DAYS;
  const ttl = liveLike ? METRICS_LIVE_TTL_MS : METRICS_PAST_TTL_MS;
  const markerFresh = lastPullMs > 0 && Date.now() - lastPullMs < ttl;
  const tooWide = pastDays.length > METRICS_MAX_SPAN_DAYS;
  // OWNER REPORT (Dec 17 2026): "the route metrics keeps loading an old stale
  // snapshot then waits till I click the refresh data button to actually show the
  // real data. I need the Route Metrics page to do the same instant update as the
  // payroll and Admin metrics does." The marker TTL used to be the ONLY thing
  // deciding a pull, so a page load inside 5 minutes (6 hours for a past span)
  // painted the device copy and then sat still. The caller now asks for a resync
  // on the first load of a span (alwaysResync), which ignores the TTL but still
  // respects the 400-day cap; the TTL keeps guarding repeat pulls inside the same
  // session, so a realtime echo or a focus event still costs nothing.
  const needsPull = !tooWide && (
    alwaysResync ||
    (!markerFresh && (missingDays.length > 0 || local.length === 0 || todayInSpan))
  );

  if (!forceRefresh && !needsPull) return local;
  if (tooWide) return local;

  let serverRows = [];
  try {
    await waitForRateLimit();
    const _pagedSpan = await fetchDeliveriesPaged(
      (f, limit, skip) => entities.Delivery.filter(f, '-updated_date', limit, skip),
      { delivery_date: { $gte: spanStart, $lte: spanEnd } }
    );
    serverRows = _pagedSpan.rows || [];
    if (serverRows.length > 0) {
      await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, serverRows);
    }
    await offlineDB.updateSyncMetadata(
      'Delivery',
      new Date().toISOString(),
      new Date().toISOString(),
      {
        scope_key: scopeKey,
        source: 'metrics_span',
        span_start: spanStart,
        span_end: spanEnd,
        row_count: serverRows.length
      }
    );
  } catch (error) {
    const status = error?.response?.status;
    if (status === 429 || String(error?.message || '').includes('429')) {
      triggerGlobalRateLimitPause();
    }
    console.warn('[Metrics] Span pull skipped:', spanStart, spanEnd, error?.message || error);
    return local;
  }

  return mergeById(local, serverRows);
};
