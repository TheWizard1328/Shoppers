/**
 * Centralized Stop Order Management
 * Handles sequential stop order calculation for deliveries
 *
 * Sort spec:
 *   1. Finished stops (completed/failed/cancelled/returned) first, sorted by
 *      actual_delivery_time ASC. Cycling markers follow the same rule.
 *   2. Incomplete stops sorted by their ETA (delivery_time_eta) ASC, with
 *      existing stop_order (route sequence), never the status.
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
/**
 * Redraw the active legs a renumber invalidated, using the same recorded-first
 * pass the optimizer uses. Patches are merged into the full record before the
 * IDB write so a partial patch can never replace a stored row.
 */
const redrawLegsAfterRenumber = async ({ driverId, deliveryDate, deliveries }) => {
  try {
    // RETRY THE CHUNK ONCE (owner report Dec 24 2026: "leg redraw after renumber
    // failed: Failed to fetch dynamically imported module
    // .../repolylineActiveRoute-BqGxwq9h.js"). A deploy rotates the hashed chunk
    // names, so a device that was already open asks for a file that no longer
    // exists and the legs a renumber just invalidated stay blank until the global
    // stale-chunk handler reloads the whole app mid-route. One short retry lets a
    // transient fetch failure recover in place; the global handler still reloads
    // if the chunk is genuinely gone.
    let repolylineActiveRoute = null;
    for (let attempt = 0; attempt < 2 && !repolylineActiveRoute; attempt++) {
      try {
        ({ repolylineActiveRoute } = await import('./repolylineActiveRoute'));
      } catch (importErr) {
        if (attempt === 0) await new Promise((r) => setTimeout(r, 800));
        else throw importErr;
      }
    }
    let patients = [];
    let stores = [];
    let appUsers = [];
    try { patients = (await offlineDB.getAll(offlineDB.STORES.PATIENTS)) || []; } catch (_) {}
    try { stores = (await offlineDB.getAll(offlineDB.STORES.STORES)) || []; } catch (_) {}
    try { appUsers = (await offlineDB.getAll(offlineDB.STORES.APP_USERS)) || []; } catch (_) {}
    let hereApiKey = null;
    try {
      const keyStore = await import('./hereApiKeyStore');
      hereApiKey = await keyStore.getOrFetchHereApiKey();
    } catch (_) {}
    const out = await repolylineActiveRoute({
      deliveries,
      patients,
      stores,
      appUsers,
      hereApiKey,
      driverId,
      // OWNER RULE (Dec 18 2026): future-dated routes are never poly lined from
      // the driver's live location.
      deliveryDate,
      source: 'stop_order_repair',
    });
    const patches = out?.patches;
    if (!patches || patches.size === 0) return;
    const merged = deliveries.map((d) => (patches.has(d.id) ? { ...d, ...patches.get(d.id) } : d));
    await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, merged);
    try {
      await base44.functions.invoke('bulkUpdateDeliveries', {
        updates: [...patches.entries()].map(([id, data]) => ({ id, data })),
        silent: true,
      });
    } catch (writeErr) {
      console.warn('[StopOrderManager] leg redraw server write failed:', writeErr?.message || writeErr);
    }
    console.warn(`[StopOrderManager] redrew ${patches.size} leg(s) for ${out.stops} active stop(s) | driver=${driverId} | date=${deliveryDate}`);
    try {
      window.dispatchEvent(new CustomEvent('routeReordered', { detail: { driverId, deliveryDate, source: 'stop_order_repair' } }));
    } catch (_) {}
  } catch (e) {
    console.warn('[StopOrderManager] leg redraw after renumber failed:', e?.message || e);
  }
};

export const recalculateAndUpdateStopOrders = async (driverId, deliveryDate, skipPolylineRegeneration = false, skipPolylineIfNoOrderChange = false, providedDeliveries = null, preserveOrder = false) => {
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

  // Sort incomplete: existing stop_order (route sequence). Status is NOT a key.
  // OWNER DIRECTION (Dec 9 2026): "the entire route numbered for the stop order
  // numbers in the current order it's in." The cards order incomplete stops by
  // stop_order only, so this pass must use the SAME key — it used to float the
  // isNextDelivery stop to the front, which renumbered the route into an order
  // the cards were not showing (the flag marks where the driver is, it does not
  // define the sequence; the optimizer does).
  const sortedIncomplete = [...incompleteDeliveries].sort((a, b) => {
    // PENDING IS NOT A SORT KEY (owner report Dec 23 2026).
    //
    // "there is an issue with the renumbering when 1 or more stops are reset
    // back to Pending." This pass used to float every pending stop behind every
    // accepted one BEFORE it looked at stop_order, so resetting a stop to
    // Pending (bulk edit, Restart, a failed accept) threw it to the end of the
    // route and shifted the numbers of everything around it. Two consecutive
    // passes on the same route produced two different numberings purely because
    // the statuses changed in between, and every shifted stop had its leg stamp
    // invalidated, which is also what forced the extra provider redraws
    // ("ApiBudget ... OVER BUDGET" on a status-only edit).
    //
    // A stop's route position is its stop_order. Status says where the driver is
    // with it, never where it sits in the sequence — that is the same rule the
    // isNextDelivery fix below records, and the owner's Dec 9 direction ("the
    // entire route numbered for the stop order numbers in the current order it's
    // in"). Stops with no real number yet still land last: getExistingOrder
    // returns MAX_SAFE_INTEGER for them, so the pending rule was never doing
    // that job anyway.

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
  // ── STEP 2b: PICKUP-BEFORE-PENDING IS RE-ASSERTED HERE (owner report Dec 23 2026)
  // "I just transitions all of the Hamptons stops back to pending and the remaining
  // active stops never resequenced their stop order numbers again."
  //
  // A bulk reset to Pending leaves the route in whatever order the last optimizer
  // produced. On his route that order was itself the broken one: the seven Hamptons
  // patients sat at 1..6 with their own pickup at 7, so resetting them to Pending
  // changed nothing — the numbers were already 1..33 and this pass had nothing to
  // compact. The ORDER was the problem, not the numbering: a PENDING patient stop
  // may never sit ahead of the pickup that hands it the meds (the app's own rule,
  // routeRules.enforcePickupBeforePendingDeliveries, which until now only ran inside
  // the optimizer). Re-asserting it here means every renumber — delete, restart,
  // save, optimize and a bulk status change — leaves the pickup in front of its own
  // pending deliveries, so the pickup takes #1 and the active stops resequence.
  let repairedIncomplete = sortedIncomplete;
  // OWNER REPORT (Dec 28 2026): a manual drag-reorder in Quick Route Adjustments came
  // back in the old order. preserveOrder makes this pass pure gap-compaction by the
  // stop_order the admin just set: no pickup-before-pending re-assertion (2b) and no
  // active-first/store-rank regrouping (2c).
  try {
    if (preserveOrder) throw new Error('preserveOrder');
    const { enforcePickupBeforePendingDeliveries } = await import('../../../base44/functions/rxServerRouteOptimizer/routeRules.js');
    repairedIncomplete = enforcePickupBeforePendingDeliveries(sortedIncomplete, {
      idOf: (s) => s?.id,
      patientOf: (s) => s?.patient_id,
      puidOf: (s) => s?.puid,
      statusOf: (s) => s?.status,
      // Delivery records carry no isPickup flag: a pickup is the stop with no patient.
      isPickupOf: (s) => !s?.patient_id,
      pickupKeyOf: (s) => s?.stop_id,
    });
  } catch (_repairErr) {
    repairedIncomplete = sortedIncomplete;
  }

  // ── STEP 2c: ACTIVE FIRST, THEN PENDING BY STORE (owner rule Dec 23 2026) ────
  // "so the active stops are supposed to be numbered first and the pending stops
  // not numbered but sorted via store order and distance from store."
  //
  // The driver's numbered route is the stops he is actually working. Pending stops
  // are not his work yet (he has not collected them), so they never take a low
  // number: every en route / in transit stop is numbered 1..M first, and the
  // pending ones follow, grouped by their own store and nearest to that store
  // first, so a store's uncollected deliveries read in a sensible order behind it.
  // This is the rule the bulk reset was missing: resetting a pickup's stops to
  // Pending used to leave them holding 1..6 with the pickup at 7, because status
  // was not a key at all.
  //
  // Cycling markers stay with the active group: they are full route stops that
  // happen to sit pending, and floating them to the tail would break the loop.
  const _ACTIVE_STATUSES = new Set(['en_route', 'in_transit']);
  const _isMarker = (d) => d?.is_cycling_marker === true
    || /cycling route (start|end)/i.test(String(d?.delivery_notes || ''));
  const _isActiveStop = (d) => _ACTIVE_STATUSES.has(String(d?.status || '').toLowerCase()) || _isMarker(d);
  const _activeIncomplete = repairedIncomplete
    .filter(_isActiveStop)
    // The pinned next stop holds position #1 (owner rule), then route order.
    .sort((a, b) => {
      const ap = a?.isNextDelivery === true ? 0 : 1;
      const bp = b?.isNextDelivery === true ? 0 : 1;
      if (ap !== bp) return ap - bp;
      return getExistingOrder(a) - getExistingOrder(b);
    });
  const _pendingIncomplete = repairedIncomplete.filter((d) => !_isActiveStop(d));
  let _orderedIncomplete = preserveOrder ? [...sortedIncomplete] : [..._activeIncomplete, ..._pendingIncomplete];
  if (!preserveOrder && _pendingIncomplete.length) {
    try {
      const [_patientRows, _storeRows] = await Promise.all([
        offlineDB.getAll(offlineDB.STORES.PATIENTS).catch(() => []),
        offlineDB.getAll(offlineDB.STORES.STORES).catch(() => []),
      ]);
      const _patientMap = new Map((_patientRows || []).map((p) => [String(p?.id), p]));
      const _storeMap = new Map((_storeRows || []).map((s) => [String(s?.id), s]));
      // STORE ORDER = where that store's pickup sits on the driver's route. A
      // pickup's stop_id is its patients' puid, so the pending deliveries follow
      // their own pickup instead of being shuffled across stores.
      const _storeRank = new Map();
      _activeIncomplete.forEach((d, i) => {
        if (d?.patient_id) return;
        const key = String(d?.puid || d?.stop_id || '');
        if (key && !_storeRank.has(key)) _storeRank.set(key, i);
      });
      const _km = (aLat, aLng, bLat, bLng) => {
        const R = 6371, toRad = (x) => (x * Math.PI) / 180;
        const dLat = toRad(bLat - aLat), dLng = toRad(bLng - aLng);
        const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) ** 2;
        return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
      };
      const _distanceFromStoreKm = (d) => {
        const patient = d?.patient_id ? _patientMap.get(String(d.patient_id)) : null;
        const store = d?.store_id ? _storeMap.get(String(d.store_id)) : null;
        const pLat = Number(patient?.latitude), pLng = Number(patient?.longitude);
        const sLat = Number(store?.latitude), sLng = Number(store?.longitude);
        if (![pLat, pLng, sLat, sLng].every((n) => Number.isFinite(n))) return null;
        return _km(sLat, sLng, pLat, pLng);
      };
      const _storeKeyOf = (d) => String(d?.puid || d?.store_id || '');
      const _rankOf = (d) => (_storeRank.has(_storeKeyOf(d)) ? _storeRank.get(_storeKeyOf(d)) : Number.MAX_SAFE_INTEGER);
      _pendingIncomplete.sort((a, b) => {
        const ra = _rankOf(a), rb = _rankOf(b);
        if (ra !== rb) return ra - rb;
        const da = _distanceFromStoreKm(a), db = _distanceFromStoreKm(b);
        if (da !== null && db !== null && Math.abs(da - db) > 0.01) return da - db;
        if (da !== null && db === null) return -1;
        if (da === null && db !== null) return 1;
        return getExistingOrder(a) - getExistingOrder(b);
      });
      _orderedIncomplete = [..._activeIncomplete, ..._pendingIncomplete];
    } catch (_pendingSortErr) {
      console.warn('[StopOrderManager] pending store/distance sort skipped:', _pendingSortErr?.message || _pendingSortErr);
      _orderedIncomplete = [..._activeIncomplete, ..._pendingIncomplete];
    }
  }

  const ordered = [...sortedFinished, ..._orderedIncomplete];

  // ── STEP 3: Assign sequential stop_order 1..N, collect only changed records ──
  // ── LEGS MUST FOLLOW THE NUMBERS (owner report Dec 16 2026 13:47) ──────────
  // "my route seems to have gotten re-optimized but the polylines didn't get
  // updated with that optimization. the stops from Beverly onward are polyline
  // in the wrong order compared to the stop order numbers."
  // This pass renumbers the route but used to write ONLY stop_order, so every
  // stop whose number moved kept a leg drawn for its OLD position. His live route
  // proves it: active stops 17..22 carry legs stamped 26,27,30,31,32,33 (their
  // numbers in earlier sequences), so the map draws each leg from the wrong
  // predecessor while the cards read 17..22. A stored leg is only valid when it
  // was drawn for the number the stop now holds (polyline_from_order), so a
  // renumbered ACTIVE stop whose stamp no longer matches has its leg cleared in
  // the same write and is then redrawn below. Finished stops keep their history.
  const changedRecords = [];
  const changedIds = [];
  const legsInvalidated = [];
  // Legs whose stamp no longer matches their new number. They are NOT cleared
  // yet: geometry decides (see the block below), because a number shift alone
  // does not move a leg off its predecessor.
  const _stampCandidates = new Map();
  const TERMINAL_ORDER = new Set(['completed', 'failed', 'cancelled']);

  for (let i = 0; i < ordered.length; i++) {
    const delivery = ordered[i];
    if (!delivery?.id) continue;
    const newStopOrder = i + 1;
    const currentStopOrder = Number(delivery.stop_order);
    if (currentStopOrder !== newStopOrder) {
      const rec = { ...delivery, stop_order: newStopOrder };
      const st = String(delivery.status || '').toLowerCase();
      const stamp = delivery.polyline_from_order == null ? null : Number(delivery.polyline_from_order);
      const hasLeg = !!delivery.encoded_polyline || Number.isFinite(stamp);
      if (!TERMINAL_ORDER.has(st) && hasLeg && Number.isFinite(stamp) && stamp !== newStopOrder) {
        _stampCandidates.set(rec.id, newStopOrder);
      }
      changedRecords.push(rec);
      changedIds.push(delivery.id);
    }
  }

  const changedById = new Map(changedRecords.map((record) => [record.id, record]));
  const repairedOrder = ordered.map((delivery) => changedById.get(delivery.id) || delivery);

  // ── GEOMETRY OVER STAMPS (owner report Dec 17 2026 16:42) ──────────────────
  // "After the optimizer ran they are now at Google 272 & Here 64 ... the 6 calls
  // for the Google API is suspect. It too should have only been 2 calls."
  // This pass used to CLEAR every leg whose stamp no longer matched its new
  // number and then redraw the whole chain, even when the sequence itself never
  // changed and only the numbers shifted (a gap compaction). A leg that still
  // STARTS at its real predecessor is geometrically correct, so it keeps its
  // geometry and only the stamp is refreshed — zero provider calls. Only a leg
  // anchored at a stop that is no longer the predecessor is cleared and redrawn.
  if (_stampCandidates.size > 0) {
    let _orphanIds = null;
    try {
      const { restampLegsForNewOrder } = await import('./polylineLegAudit');
      let _patients = [];
      let _stores = [];
      try { _patients = (await offlineDB.getAll(offlineDB.STORES.PATIENTS)) || []; } catch (_) {}
      try { _stores = (await offlineDB.getAll(offlineDB.STORES.STORES)) || []; } catch (_) {}
      const _orderById = new Map(ordered.map((d, i) => [d.id, i + 1]));
      const _check = await restampLegsForNewOrder({
        deliveries: repairedOrder,
        orderById: _orderById,
        patients: _patients,
        stores: _stores,
      });
      _orphanIds = new Set(_check.orphans.map((o) => o.id));
    } catch (_geomErr) {
      _orphanIds = null; // cannot verify → fall back to clearing (safe)
    }
    for (const [id, newOrder] of _stampCandidates) {
      const rec = changedById.get(id);
      if (!rec) continue;
      const _keepGeometry = _orphanIds ? !_orphanIds.has(id) : false;
      if (_keepGeometry) {
        rec.polyline_from_order = newOrder;
      } else {
        rec.encoded_polyline = null;
        rec.polyline_from_order = null;
        rec.estimated_distance_km = null;
        rec.estimated_duration_minutes = null;
        legsInvalidated.push(id);
      }
    }
    if (legsInvalidated.length < _stampCandidates.size) {
      console.warn(`[StopOrderManager] re-stamped ${_stampCandidates.size - legsInvalidated.length} leg(s) to their new stop numbers — geometry unchanged, no provider call`);
    }
  }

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
    // Hoisted out of the inner try (latent crash found Dec 18 2026 by a no-undef
    // sweep): the per-record FAILURE FALLBACK below also reads _legCleared, and it
    // lived inside the try that had already thrown, so a failed silent bulk turned
    // into `ReferenceError: _legCleared is not defined` and the repaired stop_order
    // numbers were dropped instead of being written record by record.
    const _legCleared = new Set(legsInvalidated);
    try {
      await base44.functions.invoke('bulkUpdateDeliveries', {
        updates: changedRecords.map((rec) => ({
          id: rec.id,
          data: {
            stop_order: rec.stop_order,
            // A leg drawn for the stop's old number is cleared in the SAME write,
            // never left behind to be drawn from the wrong predecessor. A leg the
            // geometry check kept only needs its refreshed stamp written.
            ...(_legCleared.has(rec.id) ? {
              encoded_polyline: null,
              polyline_from_order: null,
              estimated_distance_km: null,
              estimated_duration_minutes: null,
            } : (_stampCandidates.has(rec.id) ? { polyline_from_order: rec.stop_order } : {})),
          },
        })),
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
      // DEMO MODE (Dec 22 2026): the silent bulk above resolves its own target
      // server-side; this per-record fallback writes from the client, so it has to
      // resolve DemoRoute itself or a demo renumber silently 404s.
      let _deliveryEntity = base44.entities.Delivery;
      try {
        const { getEntityFor } = await import('./dataManagerEntities');
        _deliveryEntity = (await getEntityFor('Delivery')) || _deliveryEntity;
      } catch (_) { /* keep the real entity */ }
      await Promise.allSettled(
        changedRecords.map((rec) =>
          _deliveryEntity.update(rec.id, {
            stop_order: rec.stop_order,
            ...(_legCleared.has(rec.id) ? {
              encoded_polyline: null,
              polyline_from_order: null,
              estimated_distance_km: null,
              estimated_duration_minutes: null,
            } : (_stampCandidates.has(rec.id) ? { polyline_from_order: rec.stop_order } : {})),
          }).catch((err) => {
            console.warn(`[StopOrderManager] Server write failed for ${rec.id}:`, err?.message || err);
          })
        )
      );
    }
  } finally {
    exitBatchSilentMode();
  }

  // ── STEP 9: redraw the legs this renumber orphaned ────────────────────────
  // Clearing alone would leave the map blank from the first moved stop onward.
  // repolylineActiveRoute is recorded-first (w243), so a renumber normally costs
  // ONE provider call for the remaining chain and nothing for finished legs.
  // Fire-and-forget: callers get their numbers back immediately, the geometry
  // lands a moment later and the map repaints on routeReordered.
  if (legsInvalidated.length > 0) {
    console.warn(`[StopOrderManager] cleared ${legsInvalidated.length} leg(s) drawn for an old position — redrawing them for the new order`);
    redrawLegsAfterRenumber({ driverId, deliveryDate, deliveries: repairedOrder }).catch(() => {});
  }

  return { sortedDeliveries: repairedOrder, orderChanged: true, legsInvalidated: legsInvalidated.length };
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
  // DEMO MODE (Dec 22 2026): same target resolution as the renumber fallback.
  let _deliveryEntity = base44.entities.Delivery;
  try {
    const { getEntityFor } = await import('./dataManagerEntities');
    _deliveryEntity = (await getEntityFor('Delivery')) || _deliveryEntity;
  } catch (_) { /* keep the real entity */ }
  const allDeliveries = await _deliveryEntity.filter({
    driver_id: driverId,
    delivery_date: deliveryDate
  }, 'stop_order');

  // Reset all flags
  const resetPromises = allDeliveries
    .filter((d) => d.isNextDelivery)
    .map((d) => _deliveryEntity.update(d.id, { isNextDelivery: false }));
  if (resetPromises.length > 0) {
    await Promise.all(resetPromises);
  }

  // Find first incomplete (SKIP PENDING)
  const firstIncomplete = allDeliveries
    .filter((d) => !FINISHED_STATUSES.includes(d.status) && d.status !== 'pending')
    .sort((a, b) => (a.stop_order || 0) - (b.stop_order || 0))[0];

  if (firstIncomplete) {
    await _deliveryEntity.update(firstIncomplete.id, { isNextDelivery: true });
  }
};