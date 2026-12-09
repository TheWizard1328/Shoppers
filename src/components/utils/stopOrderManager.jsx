/**
 * Centralized Stop Order Management
 * Handles sequential stop order calculation for deliveries
 *
 * Sort spec:
 *   1. Finished stops (completed/failed/cancelled/returned) first, sorted by
 *      actual_delivery_time ASC. Cycling markers follow the same rule.
 *   2. Incomplete stops sorted by their ETA (delivery_time_eta) ASC, with
 *      pending last. If no ETA, falls back to existing stop_order.
 *   3. ALL stops (finished + incomplete) receive a fresh sequential stop_order 1..N.
 *
 * CRITICAL: This function does a SINGLE-PASS resequencing:
 *   1. Sort in memory
 *   2. Write ALL changed records to IDB in ONE bulkSave
 *   3. Dispatch ONE deliveriesUpdated event (single UI re-render)
 *   4. Write ALL changed records to server in parallel (batch silent mode suppresses per-record broadcasts)
 *   5. Register all affected IDs in smartRefreshManager to suppress WS echo re-renders
 *
 * This prevents the 4-5x re-render cascade that occurred when each stop_order
 * was written individually, each triggering a WS broadcast and a separate UI update.
 */

import { base44 } from '@/api/base44Client';
import { offlineDB } from './offlineDatabase';
import { enterBatchSilentMode, exitBatchSilentMode } from './entityMutations';

const FINISHED_STATUSES = ['completed', 'failed', 'cancelled'];

/**
 * Parse an ETA string "HH:mm" into minutes from midnight for numeric comparison.
 * Falls back to 9999 (sorts last) if unparseable.
 */
const etaToMinutes = (etaStr) => {
  if (!etaStr || typeof etaStr !== 'string') return 9999;
  const parts = etaStr.split(':');
  const h = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return 9999;
  return h * 60 + m;
};

/**
 * Recalculates and updates stop orders for all deliveries for a given driver/date.
 *
 * Finished stops sort by actual_delivery_time; incomplete stops keep their EXISTING
 * stop_order (route sequence — primary key, so polylines stay coherent); ETA only
 * orders unnumbered stops. Pending stops sort last.
 * Cycling markers follow the same rules as regular stops.
 * Updates all stop orders sequentially from 1 to N.
 *
 * SINGLE-PASS: one IDB write, one UI event, one batched server write.
 *
 * @param {string} driverId
 * @param {string} deliveryDate
 * @param {boolean} skipPolylineRegeneration - legacy, unused (polylines handled by optimizationDebouncer)
 * @param {boolean} skipPolylineIfNoOrderChange - legacy, unused
 * @returns {Promise<{sortedDeliveries: Array, orderChanged: boolean}>}
 */
export const recalculateAndUpdateStopOrders = async (driverId, deliveryDate, skipPolylineRegeneration = false, skipPolylineIfNoOrderChange = false, providedDeliveries = null) => {
  // ── STEP 1: Read all route deliveries (caller's live list first, then IDB) ───
  // OWNER REPORT (Dec 9 2026): the route kept holes (17, 20) and a duplicated
  // number (Cycling Route End and the stop after it both read 18). This pass is
  // the only thing that compacts the numbering, and it used to read the route
  // from IDB with a compound index — when that read came back empty (purged or
  // never written on that device) it returned early and silently, so nothing
  // ever renumbered. Callers now hand in the list they already hold.
  const _provided = Array.isArray(providedDeliveries)
    ? providedDeliveries.filter(d => d?.id && d?.driver_id === driverId && d?.delivery_date === deliveryDate)
    : [];
  let driverDeliveries = _provided;
  if (!driverDeliveries.length) {
    try {
      const all = await offlineDB.getByCompoundIndex(offlineDB.STORES.DELIVERIES, 'date_driver', [deliveryDate, driverId]);
      driverDeliveries = (all || []).filter(d => d?.driver_id === driverId && d?.delivery_date === deliveryDate);
    } catch (err) {
      console.warn('[StopOrderManager] Offline DB read failed:', err?.message || err);
      driverDeliveries = [];
    }
  }

  if (!driverDeliveries.length) {
    console.warn(`[StopOrderManager] no route rows to renumber | driver=${driverId} | date=${deliveryDate}`);
    return { sortedDeliveries: [], orderChanged: false };
  }

  // ── STEP 2: Sort in memory ──────────────────────────────────────────────────

  const getCompletionTime = (d) => {
    if (!d) return Number.MAX_SAFE_INTEGER;
    if (d.actual_delivery_time) {
      const t = new Date(d.actual_delivery_time).getTime();
      if (Number.isFinite(t)) return t;
    }
    const fallback = d.arrival_time || d.updated_date || d.created_date;
    if (fallback) {
      const t = new Date(fallback).getTime();
      if (Number.isFinite(t)) return t;
    }
    return Number.MAX_SAFE_INTEGER;
  };

  // Creation time — final tie-break for unnumbered stops (stable, insertion order).
  const getCreationTime = (d) => {
    if (!d) return Number.MAX_SAFE_INTEGER;
    const t = new Date(d.created_date).getTime();
    return Number.isFinite(t) ? t : Number.MAX_SAFE_INTEGER;
  };

  const getExistingOrder = (d) => {
    const n = Number(d?.stop_order);
    return Number.isFinite(n) && n > 0 ? n : Number.MAX_SAFE_INTEGER;
  };

  // Partition
  const finishedDeliveries   = driverDeliveries.filter(d => FINISHED_STATUSES.includes(d?.status));
  const incompleteDeliveries = driverDeliveries.filter(d => !FINISHED_STATUSES.includes(d?.status));

  // Sort finished by actual_delivery_time (cycling markers treated equally)
  const sortedFinished = [...finishedDeliveries].sort((a, b) => getCompletionTime(a) - getCompletionTime(b));

  // Sort incomplete: existing stop_order (route sequence), pending last.
  // OWNER DIRECTION (Dec 9 2026): "the entire route numbered for the stop order
  // numbers in the current order it's in." The cards order incomplete stops by
  // stop_order only, so this pass must use the SAME key — it used to float the
  // isNextDelivery stop to the front, which renumbered the route into an order
  // the cards were not showing (the flag marks where the driver is, it does not
  // define the sequence; the optimizer does).
  const sortedIncomplete = [...incompleteDeliveries].sort((a, b) => {
    // Pending last (but cycling markers are never pending in practice)
    const aPending = a?.status === 'pending' && !a?.is_cycling_marker;
    const bPending = b?.status === 'pending' && !b?.is_cycling_marker;
    if (aPending && !bPending) return 1;
    if (!aPending && bPending) return -1;

    // CRITICAL FIX (Sep 16, 2026): EXISTING stop_order is the PRIMARY key.
    //
    // The leg polylines (encoded_polyline) are generated for the optimizer's
    // route sequence and stored per-delivery. Repair previously re-sorted
    // incomplete stops by ETA/time-window FIRST (stop_order only as a
    // tie-break), so any repair pass after a completion/edit renumbered the
    // stops to TIME order while the polylines stayed attached to the ROUTE
    // order — scrambling the leg chain. Symptoms: current-leg (blue) polyline
    // rendered from a wrong origin (e.g. a Sherwood Park stop instead of the
    // last completed stop), future legs starting from completed or
    // out-of-sequence stops.
    //
    // Repair is a GAP-COMPACTION pass: it must preserve the route sequence
    // (existing stop_order), never re-derive it. ETA is now only a tie-break
    // for stops that have no valid stop_order yet (e.g. freshly inserted
    // deliveries that haven't been optimized/numbered — they sort after all
    // numbered stops, ordered among themselves by ETA).
    const aOrder = getExistingOrder(a);
    const bOrder = getExistingOrder(b);
    if (aOrder !== bOrder) return aOrder - bOrder;
    if (aOrder === Number.MAX_SAFE_INTEGER) {
      // Both unnumbered: order by ETA/time-window, then creation time.
      const aEta = etaToMinutes(a?.delivery_time_eta || a?.delivery_time_start);
      const bEta = etaToMinutes(b?.delivery_time_eta || b?.delivery_time_start);
      if (aEta !== bEta) return aEta - bEta;
    }
    return getCreationTime(a) - getCreationTime(b);
  });

  // Merge: finished first, then incomplete
  const ordered = [...sortedFinished, ...sortedIncomplete];

  // ── STEP 3: Assign sequential stop_order 1..N, collect only changed records ──
  const changedRecords = [];
  const changedIds = [];

  for (let i = 0; i < ordered.length; i++) {
    const delivery = ordered[i];
    if (!delivery?.id) continue;
    const newStopOrder = i + 1;
    const currentStopOrder = Number(delivery.stop_order);
    if (currentStopOrder !== newStopOrder) {
      changedRecords.push({ ...delivery, stop_order: newStopOrder });
      changedIds.push(delivery.id);
    }
  }

  const changedById = new Map(changedRecords.map((record) => [record.id, record]));
  const repairedOrder = ordered.map((delivery) => changedById.get(delivery.id) || delivery);

  if (changedRecords.length === 0) {
    // Nothing changed — still dispatch routeReordered for consumers that need it
    try {
      window.dispatchEvent(new CustomEvent('routeReordered', {
        detail: { driverId, deliveryDate, suppressFabIfPhase1: true }
      }));
    } catch (_) {}
    return { sortedDeliveries: ordered, orderChanged: false };
  }

  // console.warn, not console.log: the remote logger only captures warn/error,
  // so a console.log here left zero trace of whether this pass ever ran.
  console.warn(`[StopOrderManager] renumbered ${changedRecords.length}/${ordered.length} stop(s) to 1..${ordered.length} | driver=${driverId} | date=${deliveryDate} | ${changedRecords.slice(0, 8).map(r => `${String(r.id).slice(-6)}->${r.stop_order}`).join(' ')}`);

  // ── STEP 4: Write ALL changed records to IDB in ONE bulkSave ─────────────────
  await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, changedRecords);

  // ── STEP 5: Register all affected IDs in smartRefreshManager to suppress WS echo ──
  // This prevents incoming WebSocket broadcasts (from our own server writes) from
  // triggering per-record UI re-renders. The local state is already authoritative.
  try {
    const { smartRefreshManager } = await import('./smartRefreshManager');
    for (const id of changedIds) {
      smartRefreshManager.registerPendingUpdate(id, driverId, deliveryDate);
    }
  } catch (_) {}

  // ── STEP 6: Dispatch ONE deliveriesUpdated event with all fresh data (single UI re-render) ──
  // Send ALL ordered records (not just changedRecords) so consumers can immediately re-sort
  // without waiting for React state propagation through Layout → AppDataContext → Dashboard.
  try {
    window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
      detail: {
        triggeredBy: 'stopOrderRecalc',
        driverId,
        deliveryDate,
        freshDeliveries: repairedOrder, // full repaired list, not stale pre-repair numbers
        preserveLocalState: true
      }
    }));
  } catch (_) {}

  // ── STEP 7: Dispatch ONE routeReordered event ──────────────────────────────
  try {
    window.dispatchEvent(new CustomEvent('routeReordered', {
      detail: { driverId, deliveryDate, suppressFabIfPhase1: true }
    }));
  } catch (_) {}

  // ── STEP 8: Write ALL changed records to the server in ONE silent bulk ──
  // (owner report Oct 20 2026 — 'final wave is the stop order numbers'): the
  // old path wrote one USER-SCOPED update per record — each broadcast a WS
  // event to every subscribed device (echo suppressed only on THIS device),
  // so remote dispatchers watched a wave of N stop_order updates land one
  // after another. Single-broadcast pattern instead: ONE service-role silent
  // bulk (zero WS events) + ONE user-scoped route_commit marker so remotes
  // fetch the repaired route once. The per-record chunked write stays ONLY as
  // the failure fallback.
  enterBatchSilentMode();
  try {
    let _bulkOk = false;
    try {
      await base44.functions.invoke('bulkUpdateDeliveries', {
        updates: changedRecords.map((rec) => ({ id: rec.id, data: { stop_order: rec.stop_order } })),
        silent: true,
      });
      _bulkOk = true;
      try {
        const { fireRouteCommitMarker } = await import('./routeCommitMarker');
        const _firstActive = repairedOrder.find((d) => d?.id && !FINISHED_STATUSES.includes(d?.status));
        if (_firstActive?.id) await fireRouteCommitMarker(_firstActive.id, changedRecords.length);
      } catch (_) {}
      console.log(`[StopOrderManager] Step 8: ${changedRecords.length} stop_order update(s) committed as ONE silent bulk + marker`);
    } catch (bulkErr) {
      console.warn('[StopOrderManager] Silent bulk failed, falling back to per-record writes:', bulkErr?.message || bulkErr);
    }
    if (!_bulkOk) {
      await Promise.allSettled(
        changedRecords.map((rec) =>
          base44.entities.Delivery.update(rec.id, { stop_order: rec.stop_order }).catch((err) => {
            console.warn(`[StopOrderManager] Server write failed for ${rec.id}:`, err?.message || err);
          })
        )
      );
    }
  } finally {
    exitBatchSilentMode();
  }

  return { sortedDeliveries: repairedOrder, orderChanged: true };
};

/**
 * Updates isNextDelivery flags for a driver/date.
 * Sets the first non-completed, non-pending delivery as the next delivery.
 *
 * NOTE: This is the legacy client-side path. The backend `setNextDeliveryFlag`
 * function is the authoritative source. This function is kept for backward
 * compatibility but should rarely be called directly.
 */
export const updateNextDeliveryFlags = async (driverId, deliveryDate) => {
  const allDeliveries = await base44.entities.Delivery.filter({
    driver_id: driverId,
    delivery_date: deliveryDate
  }, 'stop_order');

  // Reset all flags
  const resetPromises = allDeliveries
    .filter((d) => d.isNextDelivery)
    .map((d) => base44.entities.Delivery.update(d.id, { isNextDelivery: false }));
  if (resetPromises.length > 0) {
    await Promise.all(resetPromises);
  }

  // Find first incomplete (SKIP PENDING)
  const firstIncomplete = allDeliveries
    .filter((d) => !FINISHED_STATUSES.includes(d.status) && d.status !== 'pending')
    .sort((a, b) => (a.stop_order || 0) - (b.stop_order || 0))[0];

  if (firstIncomplete) {
    await base44.entities.Delivery.update(firstIncomplete.id, { isNextDelivery: true });
  }
};