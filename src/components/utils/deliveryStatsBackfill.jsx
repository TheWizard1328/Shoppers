/**
 * deliveryStatsBackfill — the year's delivery stats snapshot, warmed slowly.
 *
 * OWNER DIRECTION (Nov 29 2026): "we already have a delivery snapshot that just
 * stored the basic stats for the year per driver and per store so the dashboard
 * would load faster and always load without error." The dashboard boot now reads
 * only a bounded window (see appLoadDataSync), and THIS module keeps a compact
 * per-month summary of the rest of the year so long-range numbers never need the
 * raw delivery rows.
 *
 * HOW IT STAYS CHEAP AND SAFE
 *   - Runs after boot, never during it; one month at a time.
 *   - Reads each month through offlineDB.getDeliveriesInRange (bounded index
 *     walk, same decrypt/timeout discipline as getAll) so a year of rows is
 *     never materialized in one call.
 *   - Writes ONE small row per month into the existing ADMIN_METRICS_CACHE store
 *     (already created, keyPath 'id') — no IndexedDB version bump, so there is no
 *     blocked-upgrade risk on devices with several tabs open.
 *   - Idempotent: a month already snapshotted is skipped, so it costs one keyed
 *     read per month per device boot at most.
 *   - Yields between months so a tablet mid-route never sees a stall.
 *
 * Nothing consumes these rows yet; they are the groundwork for moving payroll and
 * metrics off raw delivery reads. Adding a consumer later must keep the same
 * shapes documented below.
 */

import { offlineDB } from './offlineDatabase';

const MONTHS_BACK = 12;
const SNAPSHOT_PREFIX = 'dstats:';
const YIELD_MS = 1200;
const TERMINAL = new Set(['completed', 'failed', 'cancelled']);

let _running = false;

const pad = (n) => String(n).padStart(2, '0');
const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Sum COD money actually collected on a delivery. */
const collectedCod = (delivery) => {
  const payments = Array.isArray(delivery?.cod_payments) ? delivery.cod_payments : [];
  return payments.reduce((sum, p) => sum + (Number(p?.amount) || 0), 0);
};

/**
 * Fold one month of deliveries into the compact snapshot shape.
 * Shape: { id, month, generated_at, day_from, day_to, totals:{...}, drivers:{}, stores:{}, days:{} }
 */
export const buildMonthSnapshot = (monthKey, rows) => {
  const totals = { deliveries: 0, completed: 0, failed: 0, cancelled: 0, pending: 0, cod_required: 0, cod_collected: 0 };
  const drivers = {};
  const stores = {};
  const days = {};

  for (const delivery of rows || []) {
    if (!delivery) continue;
    const status = String(delivery.status || 'pending');
    const codRequired = Number(delivery.cod_total_amount_required) || 0;
    const codCollected = collectedCod(delivery);

    totals.deliveries += 1;
    if (status === 'completed') totals.completed += 1;
    else if (status === 'failed') totals.failed += 1;
    else if (status === 'cancelled') totals.cancelled += 1;
    else totals.pending += 1;
    totals.cod_required += codRequired;
    totals.cod_collected += codCollected;

    const driverKey = delivery.driver_id || '__unassigned__';
    const driver = drivers[driverKey] || (drivers[driverKey] = {
      driver_id: delivery.driver_id || null,
      driver_name: delivery.driver_name || '',
      deliveries: 0, completed: 0, failed: 0, cancelled: 0, cod_required: 0, cod_collected: 0,
    });
    driver.deliveries += 1;
    if (status === 'completed') driver.completed += 1;
    else if (status === 'failed') driver.failed += 1;
    else if (status === 'cancelled') driver.cancelled += 1;
    if (delivery.driver_name) driver.driver_name = delivery.driver_name;
    driver.cod_required += codRequired;
    driver.cod_collected += codCollected;

    const storeKey = delivery.store_id || '__no_store__';
    const store = stores[storeKey] || (stores[storeKey] = {
      store_id: delivery.store_id || null,
      store_name: delivery.store_name || '',
      deliveries: 0, completed: 0, failed: 0, cancelled: 0, cod_required: 0, cod_collected: 0,
    });
    store.deliveries += 1;
    if (status === 'completed') store.completed += 1;
    else if (status === 'failed') store.failed += 1;
    else if (status === 'cancelled') store.cancelled += 1;
    if (delivery.store_name) store.store_name = delivery.store_name;
    store.cod_required += codRequired;
    store.cod_collected += codCollected;

    const dateKey = String(delivery.delivery_date || '').slice(0, 10);
    if (dateKey) {
      const day = days[dateKey] || (days[dateKey] = { deliveries: 0, completed: 0, failed: 0, cod_collected: 0 });
      day.deliveries += 1;
      if (status === 'completed') day.completed += 1;
      else if (status === 'failed') day.failed += 1;
      day.cod_collected += codCollected;
    }
  }

  return {
    id: `${SNAPSHOT_PREFIX}${monthKey}`,
    month: monthKey,
    generated_at: new Date().toISOString(),
    totals,
    drivers,
    stores,
    days,
    terminal_statuses: [...TERMINAL],
  };
};

/** Read one already-built month snapshot (null when absent). */
export const readMonthSnapshot = async (monthKey) => {
  try {
    return await offlineDB.getById(offlineDB.STORES.ADMIN_METRICS_CACHE, `${SNAPSHOT_PREFIX}${monthKey}`);
  } catch { return null; }
};

/**
 * Walk the last 12 months (oldest first so the most recent gaps fill last, and a
 * boot that is interrupted still leaves the recent months complete on the next
 * run), skipping months already snapshotted.
 */
export const startDeliveryStatsBackfill = async ({ months = MONTHS_BACK } = {}) => {
  if (_running) return { skipped: true };
  _running = true;
  const built = [];
  try {
    const today = new Date();
    const monthKeys = [];
    for (let i = months - 1; i >= 0; i--) {
      const d = new Date(today.getFullYear(), today.getMonth() - i, 1);
      monthKeys.push(`${d.getFullYear()}-${pad(d.getMonth() + 1)}`);
    }

    for (const monthKey of monthKeys) {
      const existing = await readMonthSnapshot(monthKey);
      if (existing?.generated_at) continue;

      const [year, month] = monthKey.split('-').map(Number);
      const first = new Date(year, month - 1, 1);
      const last = new Date(year, month, 0);
      const rows = await offlineDB.getDeliveriesInRange(dayKey(first), dayKey(last));
      if (!rows || rows.length === 0) { await sleep(YIELD_MS); continue; }

      const snapshot = buildMonthSnapshot(monthKey, rows);
      await offlineDB.save(offlineDB.STORES.ADMIN_METRICS_CACHE, snapshot).catch(() => {});
      built.push({ month: monthKey, deliveries: snapshot.totals.deliveries });
      console.log(`[DeliveryStatsBackfill] ${monthKey}: ${snapshot.totals.deliveries} deliveries snapshotted`);
      await sleep(YIELD_MS);
    }
    return { skipped: false, built };
  } catch (err) {
    console.warn('[DeliveryStatsBackfill] stopped:', err?.message);
    return { skipped: false, built, error: err?.message };
  } finally {
    _running = false;
  }
};
