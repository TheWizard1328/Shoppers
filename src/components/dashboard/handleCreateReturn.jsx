import { invalidate } from '@/components/utils/dataManager';
import { ensureDeliveryIdentity } from '@/components/utils/deliveryIdentity';
import { updateDeliveryLocal, notifyMutation } from '@/components/utils/offlineMutations';
import { pauseOfflineSync, resumeOfflineSync } from '@/components/utils/offlineSync';
import { smartRefreshManager } from '@/components/utils/smartRefreshManager';
import { offlineDB } from '@/components/utils/offlineDatabase';
import { markHistoryReturned } from '@/components/utils/patientHistoryUtils';
import { performRouteOptimization } from '@/components/utils/routeOptimizationCoordinator';
import { broadcastMutation } from '@/components/utils/realtimeSync';
import { appendDatedNote, getNextTrackingNumberInGroup, stampNoteLabel, returnedStampSuffix, resolvePickupFloorStart } from '@/components/common/stopCardActionHelpers';
import {
  resolveReturnKmOverride,
  buildReturnDeliveryData,
  resolveFailedPatientName,
  findExistingReturnDelivery,
  buildMergedReturnNotes,
  getEdmontonDate,
} from '@/components/utils/returnDeliveryBuilder';
import { resolveRetryPickupStopId } from '@/components/common/stopCardActionHelpers';
import { ensureDefaultPickupsForDay } from '@/components/utils/transferStopPlacement';
import { generateUniqueSID } from '@/components/dashboard/DashboardHelpers';
import { sanitizeDeliveryPayload } from '@/components/utils/deliveryPayloadSanitizer';
import { base44 } from '@/api/base44Client';
import { returnTrace, returnTraceRoute } from '@/components/utils/retryTrace';
import { findSecondaryLocationPatientSync } from '@/components/utils/secondaryLocationPatient';

const getEdmDate = () => getEdmontonDate();

// In-flight dedup — a double-tap on the confirm button (or a retry racing the
// first invocation) used to run the WHOLE pipeline twice: two temp records, two
// backend creates (two real returns on the server!), and — via the coordinator's
// own driverId+date inflight dedup — the second invocation receiving the FIRST
// one's freshDeliveries, whose stale temp entries then got upserted back into
// state by STEP 4b as phantom cards ("two return deliveries, one disappears on
// refresh" — the phantom was a local temp_ record the IDB swap had already
// deleted). Keyed by driver+date: a second call returns the first call's result.
const returnFlowInflight = new Map();

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);
// Extended self-echo suppression window — covers the full local pipeline (flag sweep +
// optimization + commit) so our own server writes' WS echoes never double-apply.
const ECHO_SUPPRESSION_MS = 90 * 1000;

/**
 * Return flow — merge-or-create with an atomic client-first commit.
 *
 * MERGE PATH: if the driver's route already has an incomplete return stop for this
 * store (same driver, today's route date, return patient, non-terminal), the failed
 * patient's name is appended to that stop's notes as "And: <name>" below the "For:"
 * line. No new stop, no re-optimization — the route shape doesn't change.
 *
 * CREATE PATH (atomic client-first): everything happens locally on the driver's phone
 * FIRST, and only after every step has committed locally is anything sent to the
 * server, at which point the affected delivery IDs are broadcast to other devices
 * in stop order. Other devices never see a partial state:
 *   1. Create the return delivery locally (IDB, temp ID, instant UI)
 *   2. Sweep every truthy isNextDelivery flag on the route to false (snapshot kept
 *      for rollback)
 *   3. Run route optimization in "contest mode" (clearNextDeliveryLock) — the return
 *      competes with ALL active stops, including the previous next stop, for
 *      position 1. The best stop gets re-flagged by the engine.
 *   4. On optimizer failure: restore the swept flags, remove the temp return, and
 *      rethrow — nothing was ever sent to the server, so nothing leaked.
 *   5. On success: commit in order — backend create (return arrives fully optimized),
 *      server writes for the re-sequenced stops, then ordered WS broadcasts
 *      (stop_order ascending).
 */
export async function handleCreateReturn({ originalDelivery, returnPatient, store, targetDate = null, dmrReturn = false, failedPatientNameOverride = '' }, {
  currentUser, deliveries, patients, appUsers, stores, setIsEntityUpdating, forceRefreshDriverDeliveries, updateDeliveriesLocally, preferredTravelMode
}) {
  // Re-entrancy guard: if this driver+date already has a return flow running,
  // return its promise instead of starting a second one. setIsEntityUpdating /
  // isCreatingReturn are ASYNC state — a double-tap inside the same render passes
  // them both, which is exactly how the duplicate-return bug reproduced.
  const _inflightKey = `${originalDelivery?.driver_id || 'unknown'}:${getEdmontonDate()}`;
  if (returnFlowInflight.has(_inflightKey)) {
    console.log('🔁 [CREATE RETURN] In-flight return for this route — returning existing promise');
    return returnFlowInflight.get(_inflightKey);
  }
  const _flowPromise = (async () => {
  setIsEntityUpdating(true);
  pauseOfflineSync();
  smartRefreshManager.pause();

  await new Promise((resolve) => setTimeout(resolve, 100));

  try {
    // OWNER RULE (Nov 29 2026): the Return confirm dialog can place the return
    // on TOMORROW's route; "Confirm Today" passes today's date.
    const routeDate = targetDate || getEdmDate();

    // ── Shared resolution: parent pickup for store/ampm context ──
    // OWNER RULE (Nov 30 2026): a return placed on ANOTHER date must link to a
    // pickup that exists on THAT date (the failed delivery's pickup belongs to
    // the failed day, which left the return unanchored and parked hours late).
    let puid = originalDelivery.puid;
    // OWNER RULE (Nov 30 2026): a return placed on ANOTHER date must link to a
    // pickup that exists on THAT date, and its start comes from THAT pickup —
    // never from the failed delivery and never from the store default.
    const _routeDayKey = String(routeDate).slice(0, 10);
    if (String(routeDate).slice(0, 10) !== String(originalDelivery.delivery_date || '').slice(0, 10)) {
      // OWNER RULE (Dec 16 2026): "when creating the Return or Retry for Tomorrow
      // and there are no stops we need to make sure that the drivers default
      // pickups for the date are created first." A destination day with no
      // pickups gets the driver's scheduled store+slot pickups created here, and
      // they are merged into the day rows the rest of this flow reads, so the
      // return anchors to a real PUID and its start comes from that pickup.
      try {
        const _defaults = await ensureDefaultPickupsForDay({
          targetDate: routeDate,
          driverId: originalDelivery.driver_id,
          driverName: originalDelivery.driver_name,
          stores,
          allDeliveries: deliveries,
          // OWNER RULE (Dec 18 2026): pickup locations with no patients yet are
          // skipped when the default pickups are generated.
          patients,
        });
        if (_defaults.created.length) {
          const _defById = new Map((deliveries || []).map((d) => [String(d.id), d]));
          for (const _p of _defaults.created) if (_p?.id) _defById.set(String(_p.id), _p);
          deliveries = [..._defById.values()];
        }
      } catch (_dpErr) {
        console.warn('[CREATE RETURN] default pickup creation failed:', _dpErr?.message || _dpErr);
      }
      const _dayPickup = resolveRetryPickupStopId({ delivery: originalDelivery, retryDate: routeDate, allDeliveries: deliveries });
      if (_dayPickup) puid = _dayPickup;
    }
    let finalStoreId = originalDelivery.store_id;
    let finalAmpm = originalDelivery.ampm_deliveries;
    if (puid) {
      const parentPickup = deliveries.find((d) => d && !d.patient_id && d.stop_id === puid);
      if (parentPickup) {
        finalStoreId = parentPickup.store_id || originalDelivery.store_id;
        finalAmpm = parentPickup.ampm_deliveries || originalDelivery.ampm_deliveries;
      }
    }

    // OWNER DIRECTION (Dec 29 2026): a secondary-location drop (hospital ward,
    // alternate site) is filed against a placeholder patient, so the return
    // names the real patient from the delivery's own "For <name>" note line.
    // Resolved from the loaded list here; the caller may pass a name it already
    // resolved from the server.
    const _secondaryName = String(failedPatientNameOverride || '').trim()
      || findSecondaryLocationPatientSync({ delivery: originalDelivery, patients })?.full_name
      || '';
    const failedPatientName = _secondaryName || resolveFailedPatientName({ originalDelivery, patients });

    // ──────────────────────────────────────────────────────────────
    // MERGE PATH: an incomplete return stop for this store already exists
    // on today's route — append the patient to its notes instead of
    // creating a second return stop.
    // ──────────────────────────────────────────────────────────────
    const existingReturn = findExistingReturnDelivery({ allDeliveries: deliveries, originalDelivery, returnPatient, routeDate });
    if (existingReturn) {
      const mergedNotes = buildMergedReturnNotes(existingReturn.delivery_notes, failedPatientName, originalDelivery?.delivery_date);
      // Owner spec Nov 4 2026: when a return already exists on the route, keep
      // the LARGER of its current km override and this failed delivery's value
      // (delivery override, else the failed patient's distance from store), so
      // one return stop still pays the furthest patient merged into it.
      const incomingKm = resolveReturnKmOverride({ originalDelivery, patients });
      const existingKm = Number(existingReturn?.paid_km_override);
      const mergedKm = Number.isFinite(incomingKm) && incomingKm > 0
        ? (Number.isFinite(existingKm) && existingKm > 0 ? Math.max(existingKm, incomingKm) : incomingKm)
        : (Number.isFinite(existingKm) && existingKm > 0 ? existingKm : null);
      const mergePatch = { delivery_notes: mergedNotes };
      if (mergedKm !== null && mergedKm !== (Number.isFinite(existingKm) ? existingKm : null)) {
        mergePatch.paid_km_override = mergedKm;
      }
      // Owner spec Nov 4 2026: fridge / oversized flags also merge — once any
      // failed delivery folded into this return needs either treatment, the
      // return stop keeps it (flags are never cleared by a later merge).
      if (originalDelivery?.fridge_item === true && existingReturn?.fridge_item !== true) mergePatch.fridge_item = true;
      if (originalDelivery?.oversized === true && existingReturn?.oversized !== true) mergePatch.oversized = true;
      const updated = await updateDeliveryLocal(existingReturn.id, mergePatch, { skipSmartRefresh: true });
      // OWNER RULE (Nov 29 2026): the delivery that was marked Return gets a
      // dated note — "Returned: [Nov 29, 26]" — so the failed list knows it is
      // handled and the driver sees it on the card.
      {
        // OWNER RULE (Nov 30 2026): the stamp names the day the RETURN was
        // placed (Today / Tomorrow's date), matching the confirm dialog.
        const _retNote = appendDatedNote(originalDelivery?.delivery_notes, dmrReturn ? '[DMR Return]' : '[Returned]', returnedStampSuffix(originalDelivery?.delivery_date, routeDate));
        // EVERY RETURN LINKS ITS ORIGINAL (owner rule Dec 29 2026): returned_at
        // is written for all deliveries, not only COD ones (cod_returned_at
        // stays the COD audit stamp), so the failed-deliveries list reads a
        // return from data instead of hunting the note text.
        const _retPatch = { returned_at: new Date().toISOString() };
        if (_retNote !== String(originalDelivery?.delivery_notes || '').trim()) _retPatch.delivery_notes = _retNote;
        updateDeliveryLocal(originalDelivery.id, _retPatch, { skipSmartRefresh: true }).catch(() => null);
        base44.entities.Delivery.update(originalDelivery.id, _retPatch).catch(() => null);
      }

      invalidate('Delivery');
      window.dispatchEvent(new CustomEvent('deliveriesUpdated', { detail: { triggeredBy: 'return_merged', driverId: originalDelivery.driver_id, deliveryDate: existingReturn.delivery_date || routeDate } }));
      // Broadcast the single affected record ID to other devices (they already hold
      // the return stop; this forces them to sync the merged notes).
      broadcastMutation('Delivery', 'update', existingReturn.id, updated || existingReturn).catch(() => {});

      return { merged: true, delivery: updated || existingReturn };
    }

    // ──────────────────────────────────────────────────────────────
    // CREATE PATH: atomic client-first create + flag sweep + contest
    // ──────────────────────────────────────────────────────────────
    const driverId = originalDelivery.driver_id;
    // OWNER REPORT (Dec 29 2026): "creating a return from a previous day's failed
    // delivery ... got the number one instead of seven." The `deliveries` prop can
    // still hold the FAILED day's list, so the target date resolved to ZERO rows
    // here. The optimizer was handed the new return alone, found no finished stop
    // to base its numbering on (startOrder = max completed = 0) and numbered it 1
    // with tracking 21. Resolve the target date from the server the same way
    // _dayRows already does, so the return sequences against the real route.
    const routeDateDeliveries = deliveries.filter((d) => d && d.driver_id === driverId && d.delivery_date === routeDate);
    if (!routeDateDeliveries.some((d) => d && ['completed', 'failed', 'cancelled'].includes(String(d.status || '').toLowerCase()))) {
      try {
        const _srvRoute = await base44.entities.Delivery.filter({ driver_id: driverId, delivery_date: routeDate }, '-created_date', 300);
        const _seenRoute = new Set(routeDateDeliveries.map((d) => d?.id));
        let _added = 0;
        for (const r of (_srvRoute || [])) {
          if (r && !_seenRoute.has(r.id)) { routeDateDeliveries.push(r); _seenRoute.add(r.id); _added += 1; }
        }
        if (_added > 0) console.warn(`[CREATE RETURN] target-date rows resolved from server: +${_added} (route now ${routeDateDeliveries.length})`);
      } catch (_routeErr) {
        console.warn('[CREATE RETURN] target-date row resolve failed (non-fatal):', _routeErr?.message || _routeErr);
      }
    }
    const nextTrackingNumber = getNextTrackingNumberInGroup(originalDelivery.tracking_number, deliveries, driverId, routeDate);

    const driverAppUser = appUsers?.find((u) => u?.user_id === driverId || u?.id === driverId);
    const resolvedTravelMode = preferredTravelMode || driverAppUser?.preferred_travel_mode;

    // OWNER RULE (Nov 30 2026): the return's time floor comes from its OWN
    // pickup on the route date (start + 5), never from the failed delivery.
    // The `deliveries` prop can hold the FAILED day's list, so when the route
    // date has no pickup in it, read that date's rows from the server.
    let _dayRows = (deliveries || []).filter((d) => d && d.driver_id === driverId
      && String(d.delivery_date || '').slice(0, 10) === _routeDayKey);
    if (!_dayRows.some((d) => !d.patient_id)) {
      try {
        const _srvRows = await base44.entities.Delivery.filter(
          { driver_id: driverId, delivery_date: routeDate }, '-created_date', 300);
        const _seen = new Set(_dayRows.map((d) => d.id));
        for (const r of (_srvRows || [])) if (r && !_seen.has(r.id)) _dayRows.push(r);
        console.warn(`[CREATE RETURN] route-date rows read from server: ${_dayRows.length}`);
      } catch (_srvErr) {
        console.warn('[CREATE RETURN] route-date read failed:', _srvErr?.message || _srvErr);
      }
    }
    // OWNER FIX (Nov 30 2026): the pickup must belong to THIS store — taking the
    // first live pickup on the day handed the return a 17:00 window from another
    // store and stamped 17:05.
    const _storeKey = String(finalStoreId || originalDelivery.store_id || '');
    const _dayPickupRows = _dayRows.filter((d) => !d.patient_id
      && (!_storeKey || String(d.store_id || '') === _storeKey || !d.store_id));
    const _assignedPickup = _dayPickupRows.find((p) => String(p.stop_id || p.puid || '') === String(puid || ''))
      || _dayPickupRows.find((p) => ['en_route', 'in_transit'].includes(String(p.status || '').toLowerCase()))
      || _dayPickupRows[0] || null;
    if (_assignedPickup) puid = String(_assignedPickup.stop_id || _assignedPickup.puid || puid);
    const _parentPickupForWindow = _assignedPickup;
    const returnDeliveryData = buildReturnDeliveryData({
      originalDelivery, returnPatient, store, routeDate, routeDateDeliveries,
      failedPatientNameOverride: _secondaryName,
      finalStoreId, finalAmpm, currentUser, generateUniqueSID, nextTrackingNumber, patients,
      dmrReturn,
      preferredTravelMode: resolvedTravelMode,
      // OWNER FIX (Nov 30 2026): hand the RESOLVED pickup to the builder — it
      // used to take the failed delivery's puid and ignore this one.
      puid,
      // No store fallback: the store default is what made the return read 11:05.
      // OWNER RULE (Nov 30 2026): Kingsway has ONE weekday pickup window
      // (9-10am), so a return starts at 09:05 — take the earliest store-scoped
      // pickup start on the date, else the store's own weekday window.
      pickupWindowStart: (() => {
        const _floor = resolvePickupFloorStart({
          storeId: finalStoreId || originalDelivery?.store_id,
          dayDeliveries: _dayRows,
          store: store || null,
          padMinutes: 0
        });
        return _floor || _parentPickupForWindow?.delivery_time_start
          || _parentPickupForWindow?.delivery_time_eta || null;
      })()
    });

    returnTrace('1. return payload built', {
      routeDate,
      failedDate: originalDelivery?.delivery_date,
      isNewDate: String(routeDate).slice(0, 10) !== String(originalDelivery?.delivery_date || '').slice(0, 10),
      puid: returnDeliveryData?.puid,
      failedPuid: originalDelivery?.puid,
      store: finalStoreId,
      driver: originalDelivery?.driver_id,
      start: returnDeliveryData?.delivery_time_start,
      eta: returnDeliveryData?.delivery_time_eta,
      stop_id: returnDeliveryData?.stop_id,
      trk: returnDeliveryData?.tracking_number,
      dayRows: _dayRows.length,
      dayPickups: _dayPickupRows.map((d) => ({ sid: d.stop_id, start: d.delivery_time_start, status: d.status })),
      notes: returnDeliveryData?.delivery_notes,
    });

    // STEP 1 — Create the return locally (IDB + UI, temp ID, no server write)
    const tempId = `temp_delivery_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    const sanitizedLocal = await sanitizeDeliveryPayload(returnDeliveryData);
    const localReturn = {
      ...sanitizedLocal,
      isNextDelivery: false,
      // A RETURN STARTS WITH NO DEVIATION HISTORY (owner report Dec 11 2026:
      // "the stop that was the next delivery seemed to have a polyline still
      // from the failed delivery through the return because of waypoints
      // because it didn't repin the origin point after the return was created").
      // The deviation detector keeps writing to whatever stop currently owns the
      // flag, so a point recorded while he was still driving to the stop that
      // then FAILED lands on the brand-new return the moment it is elected next.
      // Its own leg was then chained through that point (measured live: the
      // return's single waypoint at 23:03:38 sat 2 m from its drawn leg and
      // 137 m from the failed stop, so the line bent through a place he had
      // already passed). A point recorded before the stop existed is not that
      // stop's history, and the owner rule is that only the CURRENT stop's
      // deviation points are used, so the return begins clean and its leg is a
      // straight fresh run from the last finished stop.
      deviation_waypoints: [],
      id: tempId,
      created_date: new Date().toISOString(),
      updated_date: new Date().toISOString(),
      _isLocal: true
    };
    // OWNER RULE (Dec 29 2026): a return belongs in the first FREE slot after the
    // last finished stop (the gap between 6 and 8 is slot 7), never at 1. Without a
    // provisional number the row sorts to the END of the sequencer input, and a run
    // that only sees the return numbers it 1. Set it before the optimizer runs.
    try {
      const _orderRows = (routeDateDeliveries || []).filter((d) => d && d.id);
      const _usedOrders = new Set();
      let _finishedFloor = 0;
      let _maxOrder = 0;
      for (const d of _orderRows) {
        const n = Number(d.stop_order);
        if (!Number.isFinite(n) || n <= 0) continue;
        _usedOrders.add(n);
        if (n > _maxOrder) _maxOrder = n;
        if (['completed', 'failed', 'cancelled'].includes(String(d.status || '').toLowerCase()) && n > _finishedFloor) _finishedFloor = n;
      }
      let _slot = _finishedFloor + 1;
      while (_usedOrders.has(_slot) && _slot <= _maxOrder) _slot += 1;
      if (_slot > _maxOrder + 1) _slot = _maxOrder + 1;
      localReturn.stop_order = _slot;
      console.log(`[CREATE RETURN] provisional slot ${_slot} (finished floor ${_finishedFloor}, max ${_maxOrder})`);
    } catch (_slotErr) { /* non-fatal: the sequencer still numbers it */ }

    await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, [localReturn]);
    notifyMutation({ type: 'create', entity: 'Delivery', id: tempId, data: localReturn });

    // Rollback helpers — restore swept flags + drop the temp record; nothing has
    // reached the server yet, so other devices were never affected.
    const sweptFlags = [];
    const rollbackLocalCreate = async () => {
      try {
        if (sweptFlags.length > 0) {
          await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, sweptFlags.map((d) => ({ ...d, isNextDelivery: true })));
          for (const d of sweptFlags) notifyMutation({ type: 'update', entity: 'Delivery', id: d.id, data: { ...d, isNextDelivery: true } });
        }
        const db = await offlineDB.openDatabase();
        const tx = db.transaction([offlineDB.STORES.DELIVERIES], 'readwrite');
        tx.objectStore(offlineDB.STORES.DELIVERIES).delete(tempId).onsuccess = () => {};
        notifyMutation({ type: 'delete', entity: 'Delivery', id: tempId, data: null });
      } catch (rollbackErr) {
        console.warn('⚠️ [CREATE RETURN] Rollback cleanup failed:', rollbackErr?.message || rollbackErr);
      }
    };

    let commitStarted = false;
    try {
      // STEP 2 — Sweep all truthy isNextDelivery flags on the route to false.
      // Clean slate: the optimizer must compare every stop (incl. the previous
      // next stop) on merit, not inherit the old answer.
      for (const d of routeDateDeliveries) {
        if (d?.isNextDelivery === true) sweptFlags.push(d);
      }
      if (sweptFlags.length > 0) {
        await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, sweptFlags.map((d) => ({ ...d, isNextDelivery: false, updated_date: new Date().toISOString() })));
        for (const d of sweptFlags) {
          notifyMutation({ type: 'update', entity: 'Delivery', id: d.id, data: { ...d, isNextDelivery: false, updated_date: new Date().toISOString() } });
          smartRefreshManager.registerPendingUpdate(d.id, driverId, routeDate);
        }
      }

      // Arm extended WS self-echo suppression for every stop the optimizer may touch
      // BEFORE the run, so our own server writes' echoes never double-apply.
      const routeIds = new Set(routeDateDeliveries.map((d) => d?.id).filter(Boolean));
      routeIds.add(tempId);
      if (!window.__localDeliveryWrites) window.__localDeliveryWrites = new Map();
      const echoExpiry = Date.now() + ECHO_SUPPRESSION_MS;
      for (const id of routeIds) {
        window.__localDeliveryWrites.set(id, echoExpiry);
      }

      // STEP 3 — Optimize locally in contest mode (no server writes — deferred).
      // The coordinator fires its own KITT bar events (routeOptimizationStarted /
      // optimizationRunning / routeOptimizationComplete).
      const scopedDeliveries = [
        ...routeDateDeliveries.map((d) => (d?.id && sweptFlags.some((f) => f.id === d.id) ? { ...d, isNextDelivery: false } : d)),
        localReturn
      ];
      const _driverLat = Number(driverAppUser?.current_latitude);
      const _driverLon = Number(driverAppUser?.current_longitude);
      const currentLocation = Number.isFinite(_driverLat) && Number.isFinite(_driverLon) ? { lat: _driverLat, lon: _driverLon } : null;

      // OWNER RULE (Nov 30 2026): the Return run is handed the SAME inputs as the
      // Retry run (route list, patients, stores, appUsers, pending polylines for
      // another day) so both produce the same ETAs and polylines.
      const _returnIsNewDate = String(routeDate).slice(0, 10) !== String(originalDelivery?.delivery_date || '').slice(0, 10);
      returnTrace('2. route list handed to the optimizer', {
        date: routeDate,
        rows: scopedDeliveries.length,
        returnStopId: tempId,
        returnPuid: localReturn?.puid,
        returnStart: localReturn?.delivery_time_start,
        returnEta: localReturn?.delivery_time_eta,
        inHand: scopedDeliveries.filter((d) => d && ['en_route', 'in_transit'].includes(String(d.status || '').toLowerCase())).length,
        pending: scopedDeliveries.filter((d) => d && String(d.status || '') === 'pending').length,
        isNewDate: _returnIsNewDate,
      });
      returnTraceRoute('2b. route BEFORE optimize', scopedDeliveries);
      const coordResult = await performRouteOptimization({
        driverId,
        deliveryDate: routeDate,
        deliveries: scopedDeliveries,
        patients,
        stores: store ? [store] : null,
        appUsers: appUsers || null,
        currentLocation,
        source: 'return',
        bypassDriverStatus: true,
        clearNextDeliveryLock: true,
        // A return moved to another day is a FUTURE route: its pending stops
        // need planned polylines exactly like the retry and the manual FAB.
        includePendingPolylines: _returnIsNewDate,
        // OWNER RULE (Nov 30 2026): the new return is an ACTIVE stop — it
        // sequences with the current active stops only; pending stops have no
        // bearing on its position.
        sequenceActiveOnly: true,
        skipServerWrite: true
      });

      returnTrace('3. optimizer result', {
        success: coordResult?.success,
        skipped: coordResult?.skipped,
        reason: coordResult?.reason,
        error: coordResult?.error,
        freshRows: Array.isArray(coordResult?.freshDeliveries) ? coordResult.freshDeliveries.length : 0,
      });
      if (Array.isArray(coordResult?.freshDeliveries) && coordResult.freshDeliveries.length) {
        returnTraceRoute('3b. route AFTER optimize', coordResult.freshDeliveries);
        const _mine = coordResult.freshDeliveries.find((d) => String(d?.id) === String(tempId));
        returnTrace('3c. THE RETURN STOP after optimize', _mine ? {
          id: _mine.id, trk: _mine.tracking_number, sid: _mine.stop_id, puid: _mine.puid,
          status: _mine.status, stop_order: _mine.stop_order,
          start: _mine.delivery_time_start, eta: _mine.delivery_time_eta,
        } : null);
      }
      if (!coordResult?.success || !Array.isArray(coordResult?.freshDeliveries) || coordResult.freshDeliveries.length === 0) {
        throw new Error(coordResult?.error || 'Route optimization failed');
      }

      const freshDeliveries = coordResult.freshDeliveries;
      const freshReturn = freshDeliveries.find((d) => d?.id === tempId) || localReturn;

      // ── STEP 4 — COMMIT PHASE (everything is final locally; publish in order) ──
      // From here on, server writes may exist — the rollback below must NOT run.
      commitStarted = true;
      let realReturn = null;
      try {
        const createPayload = ensureDeliveryIdentity(await sanitizeDeliveryPayload({ ...freshReturn, id: undefined, _isLocal: undefined }));
        delete createPayload.id;
        // Belt and braces for the same owner report: the deviation detector can
        // attach a point to the temp row between STEP 1 and this create (it
        // writes to whichever stop holds the flag), so a brand-new return must
        // never be persisted carrying history from the drive that failed.
        createPayload.deviation_waypoints = [];
        realReturn = await base44.entities.Delivery.create(createPayload);
      } catch (createErr) {
        console.warn('⚠️ [CREATE RETURN] Backend create failed, queuing for offline sync:', createErr?.message || createErr);
        await offlineDB.addPendingMutation({ operation: 'create', entity: 'Delivery', recordId: tempId, payload: returnDeliveryData });
      }

      // OWNER SPEC (Dec 2 2026): Return on a failed delivery stamps that
      // patient's history entry as 'returned' instead of leaving it 'failed'.
      // Fire-and-forget so the return never waits on a patient round trip.
      try {
        const _failedId = originalDelivery?.id || null;
        const _patientId = originalDelivery?.patient_id || returnPatient?.id || null;
        if (_failedId && _patientId && !dmrReturn) {
          // OWNER SPEC (Dec 2 2026): the failed entry must carry the RETURN
          // run's own identity — its id, its date and its time — because a
          // return can land the same day or the next day, and the return
          // delivery is not linked to the patient except by name in its notes.
          const _retDate = realReturn?.delivery_date || returnDeliveryData?.delivery_date || routeDate || null;
          const _retStart = realReturn?.delivery_time_start || returnDeliveryData?.delivery_time_start
            || realReturn?.delivery_time_eta || returnDeliveryData?.delivery_time_eta || null;
          const _retTime = (() => {
            if (!_retStart) return null;
            const m = String(_retStart).match(/(\d{1,2}):(\d{2})/);
            return m ? `${String(m[1]).padStart(2, '0')}:${m[2]}` : null;
          })();
          const _retInfo = {
            id: realReturn?.id || null,
            delivery_date: _retDate,
            time: _retTime,
            store_id: realReturn?.store_id || returnDeliveryData?.store_id || store?.id || null,
            store_name: realReturn?.store_name || returnDeliveryData?.store_name || store?.name || null
          };
          const _fallback = {
            delivery_date: originalDelivery?.delivery_date || null,
            actual_delivery_time: originalDelivery?.actual_delivery_time || null
          };
          (async () => {
            try {
              const _p = await base44.entities.Patient.get(_patientId);
              if (!_p) return;
              const _next = markHistoryReturned(_p.delivery_history, _failedId, _retInfo, _fallback);
              if (_next) await base44.entities.Patient.update(_patientId, { delivery_history: _next });
            } catch (_e) { console.warn('Patient delivery_history returned stamp failed:', _e); }
          })();
        }
      } catch (_) { /* non-fatal */ }

      let finalDeliveries = freshDeliveries;
      if (realReturn?.id) {
        // Track real ID so the platform's own WS create echo is self-suppressed
        window.__localDeliveryWrites.set(realReturn.id, Date.now() + ECHO_SUPPRESSION_MS);
        // Swap temp → real in IDB + UI
        const db = await offlineDB.openDatabase();
        const tx = db.transaction([offlineDB.STORES.DELIVERIES], 'readwrite');
        await new Promise((resolve, reject) => {
          const req = tx.objectStore(offlineDB.STORES.DELIVERIES).delete(tempId);
          req.onsuccess = resolve;
          req.onerror = () => reject(req.error);
        });
        await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, [realReturn]);
        notifyMutation({ type: 'replace', entity: 'Delivery', oldId: tempId, newId: realReturn.id, data: realReturn });
        finalDeliveries = freshDeliveries.map((d) => (d?.id === tempId ? realReturn : d));
      }
      // Foreign-temp hygiene: the coordinator dedupes by driverId+date, so if any
      // concurrent flow (or a stale in-flight promise) contributed freshDeliveries,
      // records with OTHER temp_ IDs can be present here. IDB no longer holds them
      // (their swap deleted them) — upserting them into state via STEP 4b would
      // render phantom cards that vanish on the next refresh. Drop any temp_ that
      // isn't ours.
      finalDeliveries = finalDeliveries.filter((d) => d?.id === tempId || d?.id === realReturn?.id || !String(d?.id || '').startsWith('temp_'));

      // ── STEP 4a — AUTHORITATIVE server-side flag reconciliation ───────────
      // OWNER BUG (Sep 29 2026, corrected): the STEP 2 sweep reads the CLIENT
      // snapshot — which can be STALE. Scenario: the Failed flow's
      // clearAndSetNextDelivery had just promoted the next in-line stop to
      // true ON THE SERVER, but this device's snapshot didn't reflect it yet,
      // so sweptFlags missed it; the optimizer then crowned the return stop
      // and both stayed true. Snapshot-based patches (like the previous fix)
      // can't see flags the snapshot doesn't know about. Instead, reconcile
      // AUTHORITATIVELY via clearAndSetNextDelivery — the sole authority for
      // this flag (standing rule). It reads every truthy flag for the route
      // service-role from primary (no replica lag, no stale client snapshot),
      // clears ALL of them except the promote target, then promotes the
      // optimizer's winner. Also absorbs any in-flight flag writes (e.g. the
      // Failed flow's) that land after this flow's own commit.
      // OWNER BUG (Dec 10 2026): "I created a return and it optimized the route
      // perfectly and set the return as the next delivery since it is the
      // closest stop, but it did not adjust the next delivery flag — the stop
      // that was next is still marked next but is actually the second stop."
      // CAUSE: the winner was chosen by scanning finalDeliveries in ARRAY order
      // for any surviving truthy flag. A stale server row still flagged true
      // (the sweep's own commit had not landed when the coordinator read) is
      // usually earlier in that array than the freshly created return, so the
      // OLD stop was promoted even though the optimizer had just sequenced the
      // return in front of it. Order of the ROUTE decides, not order of the
      // array: per the owner's rule, the FIRST INCOMPLETE stop in the finished
      // order owns the flag. The authoritative clearAndSetNextDelivery call
      // below still does the actual server write.
      // Collision repair FIRST (owner report Dec 10 2026): the optimizer put the
      // return on the number a pickup already held and nothing moved the pickup,
      // leaving #10 twice and #11 vacant. Repaired before the order is read so
      // the election below sees one unambiguous sequence.
      let _orderRepair = { rows: finalDeliveries, changed: [] };
      try {
        const { repairStopOrderCollisions } = await import('@/components/utils/nextFlagReset');
        _orderRepair = repairStopOrderCollisions(finalDeliveries);
        if (_orderRepair.changed.length) {
          finalDeliveries = _orderRepair.rows;
          try {
            const { offlineDB: _idbRepair } = await import('@/components/utils/offlineDatabase');
            await _idbRepair.bulkSave(_idbRepair.STORES.DELIVERIES,
              _orderRepair.rows.filter((d) => d?.id && !String(d.id).startsWith('temp_')));
          } catch (_repairIdbErr) {
            console.warn('[CREATE RETURN] collision repair local write skipped:', _repairIdbErr?.message || _repairIdbErr);
          }
        }
      } catch (_repairErr) {
        console.warn('[CREATE RETURN] stop-order collision repair skipped:', _repairErr?.message || _repairErr);
      }

      const _orderedForFlag = [...(finalDeliveries || [])]
        .filter((d) => d && d.id)
        .sort((a, b) => (Number(a?.stop_order) || 99999) - (Number(b?.stop_order) || 99999));
      const _electedRow = _orderedForFlag.find((d) => !TERMINAL_STATUSES.has(String(d.status || '').toLowerCase())) || null;
      const _electedRawId = _electedRow?.id || null;
      const promoteId = _electedRawId === tempId
        ? (realReturn?.id || null)
        : _electedRawId;
      // Reflect the election on the rows STEP 4b is about to apply, so the card
      // shows the stop the optimizer actually put first instead of the old flag.
      finalDeliveries = _orderedForFlag.map((d) => {
        const shouldBeNext = !!_electedRow && d.id === _electedRow.id;
        return d.isNextDelivery === shouldBeNext ? d : { ...d, isNextDelivery: shouldBeNext };
      });
      if (_electedRow) {
        console.log(`[CREATE RETURN] flag election by route order: promoting ${promoteId} (${_electedRow.stop_id || _electedRow.id}, order ${_electedRow.stop_order ?? '?'})`);
        try {
          const { offlineDB } = await import('@/components/utils/offlineDatabase');
          await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, finalDeliveries
            .filter((d) => d?.id && !String(d.id).startsWith('temp_'))
            .map((d) => ({ ...d, isNextDelivery: d.id === _electedRow.id })));
        } catch (_flagIdbErr) {
          console.warn('[CREATE RETURN] local flag write skipped:', _flagIdbErr?.message || _flagIdbErr);
        }
        if (promoteId) {
          base44.functions.invoke('clearAndSetNextDelivery', {
            driverId,
            deliveryDate: routeDate,
            promoteId,
          }).catch((e) => {
            console.warn('⚠️ [CREATE RETURN] clearAndSetNextDelivery reconciliation failed:', e?.message || e);
          });
        }
      } else {
        console.warn('[CREATE RETURN] no incomplete stop to elect — leaving flags cleared');
      }

      // Server writes for the re-sequenced stops (return excluded — created above
      // with its final stop_order/polyline already attached)
      const writeBatch = (coordResult?.optimizeData?.writeBatch || []).filter((w) => w && w.id !== tempId && (!realReturn?.id || w.id !== realReturn.id));
      // Carry the collision repair to the server in the same bulk write.
      for (const _c of (_orderRepair?.changed || [])) {
        if (!_c?.id || _c.id === tempId || (realReturn?.id && _c.id === realReturn.id)) continue;
        writeBatch.push({ id: _c.id, data: { stop_order: _c.to } });
      }
      // OWNER REPORT (Dec 10 2026): "I had to hit the refresh spinner to get the
      // final stop order number to update — the initial UI update showed the
      // return is stop 11 and the pickup still 10, but the return had the correct
      // next flag. The stop order numbers did not come in on that first websocket
      // receive." The flag had a local write of its own, but the renumbered rows
      // only ever went to the SERVER (bulkUpdateDeliveries), and our own write's
      // WS echo is suppressed for five minutes, so this device kept the
      // pre-optimize numbers until a manual refresh. Every patch we send must
      // also land locally, including rows the optimizer wrote but did not hand
      // back in freshDeliveries.
      try {
        const _patchById = new Map();
        for (const w of writeBatch) {
          if (w?.id && w.data) _patchById.set(String(w.id), w.data);
        }
        if (_patchById.size) {
          const _patched = new Set();
          finalDeliveries = finalDeliveries.map((d) => {
            const patch = d?.id ? _patchById.get(String(d.id)) : null;
            if (!patch) return d;
            _patched.add(String(d.id));
            return { ...d, ...patch };
          });
          const _missing = [..._patchById.keys()].filter((id) => !_patched.has(id));
          if (_missing.length) {
            const _allRows = await offlineDB.getAll(offlineDB.STORES.DELIVERIES).catch(() => []);
            const _rowById = new Map((_allRows || []).map((r) => [String(r?.id), r]));
            for (const id of _missing) {
              const base = _rowById.get(id);
              if (base) finalDeliveries = [...finalDeliveries, { ...base, ..._patchById.get(id) }];
            }
          }
          if (_missing.length) {
            console.log(`[CREATE RETURN] merged ${_patchById.size} server patch(es) locally (${_missing.length} row(s) freshDeliveries never returned)`);
          }
        }
      } catch (_mergePatchErr) {
        console.warn('[CREATE RETURN] local patch merge skipped:', _mergePatchErr?.message || _mergePatchErr);
      }

      // ── EXACTLY ONE NEXT STOP, ALWAYS ────────────────────────────────────
      // OWNER REPORT (Dec 11 2026): "I just failed a stop and marked it as a
      // return and for some reason the return mechanism and a route optimizer
      // has set not only the return as the next delivery but also the delivery
      // that was the next delivery prior to me hitting the return button — now
      // I've got two stops that are next delivery with the return properly set
      // as my next stop."
      //
      // The election above decides ONE winner, but three later steps could put a
      // second flag back into the very array the UI is about to apply:
      //   1. the optimizer's own writeBatch patch, which carries the flag it
      //      stamped while sequencing;
      //   2. the "_missing" merge below, which appends rows freshDeliveries never
      //      returned straight out of IDB (pre-sweep values included);
      //   3. any row that was not in the optimizer's output at all — a stop the
      //      driver just FAILED is terminal, so the optimizer never returns it,
      //      and its old flag then survives the local apply untouched.
      // The server was already correct (clearAndSetNextDelivery clears the route
      // and sets the winner) while the device showed two, which is the signature
      // of a client-side duplicate. So: strip the flag out of every optimizer
      // patch (clearAndSetNextDelivery is the only writer), re-assert the winner
      // across the whole array, and sweep any other route row that still carries
      // a flag in IDB.
      for (const w of writeBatch) {
        if (w?.data && Object.prototype.hasOwnProperty.call(w.data, 'isNextDelivery')) {
          delete w.data.isNextDelivery;
        }
      }
      {
        const keepId = promoteId ? String(promoteId) : null;
        let cleared = 0;
        finalDeliveries = (finalDeliveries || []).map((d) => {
          const shouldBeNext = !!keepId && String(d?.id) === keepId;
          if (!!d?.isNextDelivery === shouldBeNext) return d;
          if (!shouldBeNext) cleared += 1;
          return { ...d, isNextDelivery: shouldBeNext };
        });
        // Rows the optimizer never handed back (terminal stops, untouched rows)
        // are not in finalDeliveries at all, so sweep the whole route in IDB.
        try {
          const _sweepIds = new Set(finalDeliveries.map((d) => String(d?.id || '')).filter(Boolean));
          const _stale = (routeDateDeliveries || []).filter(
            (d) => d?.id && !_sweepIds.has(String(d.id)) && d.isNextDelivery === true
          );
          if (_stale.length) {
            const nowIso = new Date().toISOString();
            const _staleFalse = _stale.map((d) => ({ ...d, isNextDelivery: false, updated_date: nowIso }));
            await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, _staleFalse);
            for (const d of _staleFalse) {
              notifyMutation({ type: 'update', entity: 'Delivery', id: d.id, data: d });
              smartRefreshManager.registerPendingUpdate(d.id, driverId, routeDate);
            }
            cleared += _staleFalse.length;
          }
        } catch (_sweepErr) {
          console.warn('[CREATE RETURN] stale flag sweep skipped:', _sweepErr?.message || _sweepErr);
        }
        if (cleared > 0) {
          console.log(`[CREATE RETURN] enforced a single next flag: kept ${keepId || 'none'}, cleared ${cleared}`);
        }
      }

      // OWNER RULE (Dec 11 2026): "the stop that was next should have its
      // deviation points if any transferred to whichever stop becomes next
      // after the route optimization is done when a return, retry or restart is
      // created." The points on the stop that used to own the flag are the
      // detours the driver actually drove on the way to it; the return now owns
      // the current leg, so they move to the return (or to whatever the
      // optimizer elected) instead of being stranded on the failed stop. This
      // runs AFTER the single-flag enforcement so the target is unambiguous, and
      // it is non-blocking: creating a return must never fail on this.
      {
        const _prevNextStop = (Array.isArray(sweptFlags) && sweptFlags.length) ? sweptFlags[0] : null;
        if (_prevNextStop && promoteId && String(promoteId) !== String(_prevNextStop.id)) {
          try {
            const { transferDeviationsToNext } = await import('@/components/utils/deviationTransferOnDelete');
            const _xfer = await transferDeviationsToNext({
              fromStop: _prevNextStop,
              driverId,
              deliveryDate: routeDate,
              freshDeliveries: finalDeliveries,
              deliveries: finalDeliveries,
              currentLocation,
              patients,
              stores: store ? [store] : null,
              appUsers,
              source: 'return',
              clearSource: true,
            });
            if (_xfer?.transferred) {
              console.log(`[CREATE RETURN] moved ${_xfer.transferred} deviation point(s) from ${_prevNextStop.id} to ${_xfer.targetId}`);
            }
          } catch (_xferErr) {
            console.warn('[CREATE RETURN] deviation transfer skipped:', _xferErr?.message || _xferErr);
          }
        }
      }

      if (writeBatch.length > 0) {
        base44.functions.invoke('bulkUpdateDeliveries', { updates: writeBatch }).catch((e) => {
          console.warn('⚠️ [CREATE RETURN] bulkUpdateDeliveries failed:', e?.message || e);
          const CHUNK = 20;
          for (let i = 0; i < writeBatch.length; i += CHUNK) {
            Promise.allSettled(writeBatch.slice(i, i + CHUNK).map(({ id, data }) => base44.entities.Delivery.update(id, data).catch(() => {})));
          }
        });
      }

      // OWNER RULE (Nov 29 2026): the delivery that was marked Return carries a
      // dated note — "Returned: [Nov 29, 26]" — so the failed-delivery list
      // knows it is handled and the driver sees it on the card.
      {
        // OWNER RULE (Nov 30 2026): the stamp names the day the RETURN was
        // placed (Today / Tomorrow's date), matching the confirm dialog.
        // OWNER RULE (Dec 2 2026): name the day the RETURN is placed, not today —
        // a return moved to tomorrow must read that day's date.
        const _retNote = appendDatedNote(originalDelivery?.delivery_notes, dmrReturn ? '[DMR Return]' : '[Returned]', returnedStampSuffix(originalDelivery?.delivery_date, routeDate));
        if (_retNote !== String(originalDelivery?.delivery_notes || '').trim()) {
          updateDeliveryLocal(originalDelivery.id, { delivery_notes: _retNote }, { skipSmartRefresh: true }).catch(() => null);
          base44.entities.Delivery.update(originalDelivery.id, { delivery_notes: _retNote }).catch(() => null);
        }
      }

      // Ordered WS broadcast — affected IDs sent lowest → highest stop_order so
      // receivers process them in route sequence. This is the single moment other
      // devices learn anything changed.
      const broadcastList = finalDeliveries
        .filter((d) => d && !TERMINAL_STATUSES.has(String(d.status || '')))
        .filter((d) => (realReturn?.id ? true : d.id !== tempId))
        .sort((a, b) => (Number(a?.stop_order) || 99999) - (Number(b?.stop_order) || 99999));
      Promise.all(broadcastList.map((item) => {
        const action = realReturn && item.id === realReturn.id ? 'create' : 'update';
        return broadcastMutation('Delivery', action, item.id, item).catch(() => {});
      })).catch(() => {});

      // ── STEP 4b — Apply the optimized route to in-memory state ──
      // The coordinator only wrote IDB + server; the UI still holds the swept
      // "no next stop" state from STEP 2, and the 5-min echo suppression on our
      // own server writes means no WS echo will ever deliver the new flags to
      // this device. Apply the coordinator's final records (correct stop_order,
      // polylines, and the new isNextDelivery winner) to in-memory state directly —
      // same pattern as handleStartDelivery / handleReoptimizeRoute.
      try {
        if (typeof updateDeliveriesLocally === 'function' && Array.isArray(finalDeliveries)) {
          updateDeliveriesLocally(finalDeliveries.filter((d) => d && d.id), false);
        } else if (typeof forceRefreshDriverDeliveries === 'function') {
          await forceRefreshDriverDeliveries(driverId, routeDate);
        }
      } catch (uiErr) {
        console.warn('⚠️ [CREATE RETURN] In-memory apply failed, falling back to IDB refresh:', uiErr?.message || uiErr);
        if (typeof forceRefreshDriverDeliveries === 'function') {
          await forceRefreshDriverDeliveries(driverId, routeDate).catch(() => {});
        }
      }

      // Single UI refresh with the coordinator's final data (no server re-fetch)
      window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
        detail: {
          triggeredBy: 'return_optimized',
          driverId,
          deliveryDate: routeDate,
          alreadyOptimized: true,
          preserveLocalState: true,
          fullReplacement: false,
          freshDeliveries: finalDeliveries
        }
      }));
      window.dispatchEvent(new CustomEvent('refreshDeliveryStats'));
      window.dispatchEvent(new CustomEvent('routeOptimizationComplete', { detail: { source: 'return', driverId, deliveryDate: routeDate, optimizedCount: broadcastList.length } }));
      window.dispatchEvent(new CustomEvent('polylineUpdated', { detail: { driverId, deliveryDate: routeDate, source: 'return' } }));

      invalidate('Delivery');

      return { merged: false, delivery: realReturn || freshReturn };
    } catch (pipelineError) {
      if (!commitStarted) await rollbackLocalCreate();
      else console.warn('⚠️ [CREATE RETURN] Error after commit started — local state preserved, server reconcile via smart refresh:', pipelineError?.message || pipelineError);
      throw pipelineError;
    }
  } catch (error) {
    console.error('❌ [CREATE RETURN] Error:', error);
    throw error;
  } finally {
    resumeOfflineSync();
    smartRefreshManager.restart();
    setIsEntityUpdating(false);
  }
  })();
  returnFlowInflight.set(_inflightKey, _flowPromise);
  try {
    return await _flowPromise;
  } finally {
    returnFlowInflight.delete(_inflightKey);
  }
}
