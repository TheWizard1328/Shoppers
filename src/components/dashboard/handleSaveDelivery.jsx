/**
 * Extracted handleSaveDelivery logic from Dashboard.jsx
 * Called as: await handleSaveDelivery(deliveryData, context)
 */
import { format } from 'date-fns';
import { base44 } from '@/api/base44Client';
import { syncCodCardSpendMark } from '@/components/square/codCardSpendMarkSync';
import { determineAMPMFromTime, getPickupStopIdForDelivery } from '@/components/utils/ampmUtils';
import { saveDriverChangedDelivery } from '@/components/utils/saveDriverChangedDelivery';
import { fabControlEvents } from '@/components/utils/fabControlEvents';
import { invalidate } from '@/components/utils/dataManager';
import { updateDeliveryLocal } from '@/components/utils/offlineMutations';
import { pauseOfflineSync, resumeOfflineSync } from '@/components/utils/offlineSync';
import { addMinutesToTime, generateUniqueSID, populateTemporaryStartTimes, acceptStampStart } from '@/components/dashboard/DashboardHelpers';
import {
  crowFliesKm as sharedCrowFliesKm,
  cyclingLoopBounds as sharedCyclingLoopBounds,
  distanceAcceptStamp as sharedDistanceAcceptStamp,
  parseTimeToMinutes as sharedParseTimeToMinutes,
  formatMinutesToTime as sharedFormatMinutesToTime,
} from '../../../base44/functions/rxServerRouteOptimizer/routeRules.js';
import { applyPatientWindowOnPending } from '@/components/utils/patientWindowSync';
import { optimizeRoute } from '@/components/utils/routeOptimizer';
import { filterDeleted } from '@/components/utils/deletedDeliveryRegistry';
import { requestDeferredOptimization, pauseDeferredOptimization } from '@/components/utils/optimizationDebouncer';
import { recalculateAndUpdateStopOrders } from '@/components/utils/stopOrderManager';
import { resolveDeliveryCompanyId, mintDeliveryIdForPayload } from '@/components/utils/deliveryIdentity';
import { isInterStoreDelivery } from '@/components/utils/interStoreDisplayName';

export async function handleSaveDelivery(deliveryData, ctx) {
  // OWNER RULE (Nov 25 2026): a stop transferred to ANOTHER DATE keeps its
  // delivery start AND end BLANK — the patient window must not be copied back on
  // by this save. DeliveryForm marks such a save; the marker is captured here and
  // stripped so it is never written to IDB or the server.
  const blankWindowOnTransfer = deliveryData?._blankWindowOnTransfer === true;
  if (blankWindowOnTransfer) delete deliveryData._blankWindowOnTransfer;
  // SELF-HEALING GUARD (Nov 25 2026): after a date transfer, keep watching the
  // moved record for 30s. Some path still refills the blank start from the
  // patient window; this restores blank and logs what it saw so the writer can
  // be found, without Robert having to hunt through writers again.
  const _transferGuardId = blankWindowOnTransfer ? (ctx?.editingDelivery?.id || null) : null;
  if (_transferGuardId) {
    const _gid = _transferGuardId;
    const _today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Edmonton' });
    let _checks = 0;
    const _timer = setInterval(async () => {
      _checks += 1;
      if (_checks > 20) { clearInterval(_timer); return; }
      try {
        const { offlineDB } = await import('@/components/utils/offlineDatabase');
        const rec = await offlineDB.getById(offlineDB.STORES.DELIVERIES, _gid);
        if (!rec) return;
        if (String(rec.delivery_date || '') === _today) { clearInterval(_timer); return; }
        if (rec.delivery_time_start || rec.delivery_time_end) {
          console.warn('[WINDOW-GUARD] refilled on transferred stop', _gid, 'start=', rec.delivery_time_start, 'end=', rec.delivery_time_end);
          await updateDeliveryLocal(_gid, { delivery_time_start: '', delivery_time_end: '' }, { skipSmartRefresh: true });
        }
      } catch (_) { /* guard is best-effort */ }
    }, 1500);
  }
  const {
    editingDelivery, drivers, deliveries, patients, stores, currentUser, selectedDate,
    updateDeliveriesLocally, applyDeliveryChangesLocally, refreshData, setShowDeliveryForm, setEditingDelivery,
    hasAutoSelectedRef, setIsEntityUpdating, smartRefreshManager,
    handleDualDriverOptimization,
  } = ctx;

  setIsEntityUpdating(true);
  pauseOfflineSync();
  smartRefreshManager.pause();
  await new Promise((resolve) => setTimeout(resolve, 100));

  try {
    if (deliveryData._isBatchSave && deliveryData._stagedDeliveries) {
      const { handleBatchSaveDelivery } = await import('@/components/dashboard/handleBatchSaveDelivery');
      // CRITICAL: return the batch-save result. handleBatchSaveDelivery returns
      // { createdDeliveries } (real server IDs of the newly-created patient
      // deliveries). handleBatchSave (Add To Route "Done") uses that result to
      // fire the "Stops Assigned" notification — previously this branch returned
      // undefined, so createdDeliveries came back empty and the notify (Rule
      // Builder "Stops Assigned" AND legacy fallback) silently never fired for
      // newly-created stops.
      return handleBatchSaveDelivery({
        deliveryData, drivers, deliveries, patients, stores, currentUser, selectedDate,
        invalidate, updateDeliveriesLocally, refreshData,
        setShowDeliveryForm, setEditingDelivery, hasAutoSelectedRef,
        invalidateDeliveriesForDate: () => invalidate('Delivery'),
      });
    }

    // PUID REPAIR ON SAVE (owner report Nov 11 2026): three pending Kingsway
    // stops kept PUID qLF while the pickup in view had a different stop_id, so
    // they never rendered under the pickup card and editing them changed
    // nothing (the PUID was never re-derived). A moved stop keeps its PUID and a
    // re-created pickup mints a new one, so every save now re-points a patient
    // delivery at the pickup that really exists for its store / date / slot.
    // This is the "Add To Route Update fixes it" behaviour, applied on purpose.
    if (deliveryData?.patient_id && deliveryData?.store_id && deliveryData?.delivery_date) {
      const pickupExistsForCurrentPuid = (deliveries || []).some(
        (d) => d && !d.patient_id && d.stop_id && (d.stop_id === deliveryData.puid || d.id === deliveryData.puid)
      );
      if (!pickupExistsForCurrentPuid) {
        const resolvedPickup = getPickupStopIdForDelivery(
          deliveryData.store_id,
          deliveryData.delivery_date,
          deliveryData.ampm_deliveries || 'AM',
          deliveries,
          deliveryData.driver_id,
          // Owner rule: a completed pickup is usable only within 90 minutes.
          { completedWithinMinutes: 90 }
        );
        if (resolvedPickup) deliveryData.puid = resolvedPickup;
      }
    }

    const isEditing = !!editingDelivery;
    const deliveryDate = deliveryData.delivery_date;
    const driverId = deliveryData.driver_id;
    const originalDriverId = deliveryData._originalDriverId;
    const driverWasChanged = deliveryData._driverWasChanged;
    const isPickup = !deliveryData.patient_id && !isInterStoreDelivery(deliveryData.delivery_id);

    const driver = drivers.find((d) => d && d.id === driverId);
    if (!driver) throw new Error('Driver not found');

    const isDriverAssignedToSlot = (store, slotPrefix) => {
      if (!store[`${slotPrefix}_enabled`]) return false;
      const idField = `${slotPrefix}_driver_id`;
      const nameField = `${slotPrefix}_driver`;
      if (store[idField] && driver.id) return store[idField] === driver.id;
      if (store[nameField] && driver.user_name)
        return store[nameField].toLowerCase().trim() === driver.user_name.toLowerCase().trim();
      return false;
    };

    if (isEditing && driverWasChanged) {
      await saveDriverChangedDelivery({ base44, deliveries, editingDelivery, deliveryData, deliveryDate, driverId, driver, originalDriverId });
      invalidate('Delivery');
      await handleDualDriverOptimization(originalDriverId, driverId, deliveryDate, editingDelivery?.delivery_date);
      await refreshData();
      setShowDeliveryForm(false); setEditingDelivery(null); hasAutoSelectedRef.current = false;
      fabControlEvents.resetToPhaseOneAfterDone(500);
      return;
    }

    if (isEditing && !driverWasChanged) {
      // ── CHANGE DETECTION ─────────────────────────────────────────────────
      // Fields that, when changed, can alter stop ordering or route topology
      const STRUCTURAL_FIELDS = [
        'status', 'delivery_time_start', 'delivery_time_end',
        'actual_delivery_time', 'delivery_time_eta',
        // Owner report (Oct 13 2026): a delivery_date move is a ROUTE MEMBERSHIP
        // change — the date the stop LEFT must be re-sequenced and its polylines
        // re-anchored (the stop that followed the moved one keeps a leg anchored
        // to a stop no longer on the route). Without this, a date-only edit hit
        // the anyFieldChanged early-return and was never even saved.
        'delivery_date',
      ];

      // BUG FIX: a pure Staged→pending status flip (no other structural field changed)
      // must NEVER trigger stop-order recalculation + optimization. This mirrors the
      // isPureStagedToPendingTransition guard already in handleBatchSave.jsx for the
      // batch/multi-add path — this single-delivery edit path was missing the equivalent
      // check, so converting one staged pickup to pending (e.g. via a status dropdown)
      // was being treated as a full structural route change just because 'status' is in
      // STRUCTURAL_FIELDS, wastefully re-running the HERE optimizer + showing the orange
      // "Optimizing Route" indicator for a transition that never changes the active route.
      const isPureStagedToPendingStatusChange =
        String(editingDelivery?.status || '') === 'Staged' &&
        String(deliveryData?.status || '') === 'pending' &&
        STRUCTURAL_FIELDS.filter((field) => field !== 'status').every(
          (field) => (deliveryData?.[field] ?? '') === (editingDelivery?.[field] ?? '')
        );

      // Check if only time window fields changed on a pending delivery — if so, skip optimization.
      // Updating delivery_time_start/end on a pending stop (e.g. from the patient record) should
      // never trigger route re-optimization; it's just a schedule note, not a route change.
      const isPendingTimeWindowOnlyChange = (() => {
        const isPendingDelivery = editingDelivery?.status === 'pending';
        if (!isPendingDelivery) return false;
        const TIME_WINDOW_FIELDS = ['delivery_time_start', 'delivery_time_end'];
        const nonTimeWindowStructuralFields = STRUCTURAL_FIELDS.filter(f => !TIME_WINDOW_FIELDS.includes(f));
        const hasNonTimeWindowChange = nonTimeWindowStructuralFields.some(
          (field) => (deliveryData?.[field] ?? '') !== (editingDelivery?.[field] ?? '')
        );
        const hasTimeWindowChange = TIME_WINDOW_FIELDS.some(
          (field) => (deliveryData?.[field] ?? '') !== (editingDelivery?.[field] ?? '')
        );
        return hasTimeWindowChange && !hasNonTimeWindowChange;
      })();

      const hasStructuralChange = !isPureStagedToPendingStatusChange && !isPendingTimeWindowOnlyChange && STRUCTURAL_FIELDS.some(
        (field) => (deliveryData?.[field] ?? '') !== (editingDelivery?.[field] ?? '')
      );

      // Check if ANY field at all changed — if nothing changed, skip everything
      const ALL_TRACKED_FIELDS = [
        ...STRUCTURAL_FIELDS,
        'arrival_time', 'actual_delivery_time',
        'delivery_notes', 'delivery_instructions', 'driver_notes', 'unit_number',
        'patient_name', 'patient_phone', 'store_phone',
        'cod_total_amount_required', 'cod_required', 'no_charge',
        'signature_needed', 'fridge_item',
        'oversized', 'mailbox_ok', 'call_upon_arrival', 'ring_bell',
        'dont_ring_bell', 'back_door', 'first_delivery',
        'prescription_number', 'barcode_values', 'receipt_barcode_values',
        'extra_time', 'ampm_deliveries',
        'transport_mode', 'finished_leg_transport_mode',
        'puid', 'store_id', 'paid_km_override',
        'tracking_number', 'after_hours_pickup',
        'delivery_date', 'cod_card_spend_expected',
      ];

      const anyFieldChanged = ALL_TRACKED_FIELDS.some((field) => {
        const oldVal = editingDelivery?.[field];
        const newVal = deliveryData?.[field];
        // Array comparison (barcode_values etc)
        if (Array.isArray(oldVal) || Array.isArray(newVal)) {
          return JSON.stringify(oldVal ?? []) !== JSON.stringify(newVal ?? []);
        }
        return (oldVal ?? '') !== (newVal ?? '');
      });

      if (!anyFieldChanged) {
        // Nothing changed — close the form silently, no DB writes, no optimization
        setShowDeliveryForm(false);
        setEditingDelivery(null);
        fabControlEvents.resetToPhaseOneAfterDone(500);
        return;
      }

      // Step 1: Register delivery ID in smartRefreshManager BEFORE the backend write.
      // This ensures the WS echo from our own write is recognized as self-originated
      // and skipped — preventing the echo from overwriting our optimistic UI state.
      try {
        smartRefreshManager.registerPendingUpdate(editingDelivery.id, driverId, deliveryDate);
      } catch (_) {}

      // Step 2: Optimistically update the UI first (before async write)
      if (applyDeliveryChangesLocally) {
        applyDeliveryChangesLocally({ upserts: [{ ...editingDelivery, ...deliveryData }] });
      } else if (updateDeliveriesLocally) {
        updateDeliveriesLocally([{ ...editingDelivery, ...deliveryData }], false);
      }

      // Step 3: Close the form IMMEDIATELY — the optimistic UI update above already
      // reflects the change. The backend write + IDB sync + stop-order recalc below
      // run in the background so the user isn't blocked behind a network/sync round trip.
      setShowDeliveryForm(false);
      setEditingDelivery(null);
      fabControlEvents.resetToPhaseOneAfterDone(500);

      // Step 4: Backend write + IDB re-read + structural recalc — fire-and-forget.
      // Errors here are non-fatal since the local UI already reflects the user's
      // intent; the next smart-refresh cycle reconciles any discrepancies.
      (async () => {
        try {
          // Save to IDB + backend. skipSmartRefresh=true because we already paused
          // at the top of handleSaveDelivery and will resume at the end.
          await updateDeliveryLocal(editingDelivery.id, deliveryData, { skipSmartRefresh: true });
          // Owner request (Nov 9 2026): Update must resequence TR#s for the same
          // Store + Date + Driver by distance from store.
          try {
            const { resequencePendingTrackingNumbers } = await import('@/components/utils/recalculateTrackingNumbersLocal');
            await resequencePendingTrackingNumbers({
              deliveryDate: deliveryData.delivery_date || editingDelivery.delivery_date,
              driverId: deliveryData.driver_id || editingDelivery.driver_id,
              user: currentUser,
              stores,
              patients,
              updateDeliveriesLocally,
              updateDeliveryLocal,
              fallbackDeliveries: deliveries,
            });
          } catch (_) { /* TR resequence is best-effort */ }

          // Re-read the full merged record from IDB and broadcast to UI for polish
          try {
            const { offlineDB } = await import('@/components/utils/offlineDatabase');
            const savedRecord = await offlineDB.getById(offlineDB.STORES.DELIVERIES, editingDelivery.id);
            if (savedRecord) {
              const localDeliveries = window.__appDeliveries || [];
              const snapshotMap = new Map(localDeliveries.filter(Boolean).map((d) => [d.id, d]));
              snapshotMap.set(savedRecord.id, savedRecord);
              const mergedDeliveries = filterDeleted(Array.from(snapshotMap.values()));
              window.__appDeliveries = mergedDeliveries;
              window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
                detail: {
                  freshDeliveries: mergedDeliveries,
                  deliveries: mergedDeliveries,
                  immediate: true,
                  driverId,
                  deliveryDate,
                  triggeredBy: 'formSaveImmediate',
                  preserveLocalState: true,
                  skipMapPhaseOneRefresh: true,
                  skipDriverLocationRefresh: true,
                }
              }));
            }
          } catch (_) {
            // Non-critical fallback — broadcast without full snapshot
            window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
              detail: { driverId, deliveryDate, triggeredBy: 'formSave', preserveLocalState: true }
            }));
          }

          if (hasStructuralChange) {
            // Re-sort stop orders and check if any actually changed
            const { orderChanged } = await recalculateAndUpdateStopOrders(
              driverId, deliveryDate,
              /*skipPolylineRegeneration=*/ true,
              /*skipPolylineIfNoOrderChange=*/ false
            );
            requestDeferredOptimization(driverId, deliveryDate, orderChanged);
            // Owner report (Oct 13 2026): a DATE move also leaves a hole on the
            // ORIGINAL date's route — request its optimization too. The deferred
            // coordinator's adjacency validation regenerates the stale legs
            // (the leg that ran through the moved stop) on its next pass.
            const originalDate = editingDelivery?.delivery_date;
            if (originalDate && originalDate !== deliveryDate) {
              requestDeferredOptimization(driverId, originalDate, true);
            }
          }
          invalidate('Delivery');
        } catch (err) {
          console.warn('⚠️ [handleSaveDelivery] background sync failed:', err?.message || err);
        }
      })();
      return;
    }

    const allDeliveriesForDate = (deliveries || []).filter((d) => d && d.delivery_date === deliveryDate);
    const driverDeliveriesForDate = allDeliveriesForDate.filter((d) => d && d.driver_id === driverId);
    const dateObj = new Date(deliveryDate + 'T00:00:00');
    const dayOfWeek = dateObj.getDay();
    const isSaturday = dayOfWeek === 6;
    const isSunday = dayOfWeek === 0;
    // ── ZERO-PATIENT STORES NEVER GET A PICKUP (owner report Dec 23 2026) ──────
    // "Also we are still getting default store pickups from stores that have no
    //  patients. ie: Roberts route for tomorrow was created and the My Store for
    //  Wizard Worxx was still created when the rest of his default stores were
    //  created." This first-stop branch is the creator that did it: it asked only
    // whether the driver is the store's assigned driver for the slot, so the Wizard
    // Worxx "My Store" test store (the owner's own home address, zero patients,
    // Robert assigned to it) got a pickup on every first save of the day. The test
    // is patients assigned to the store, never deliveries: a quiet real store keeps
    // its pickup. An unloaded patient list counts as unknown and creates nothing.
    const storeHasPatients = (storeId) => {
      if (!storeId) return false;
      const rows = Array.isArray(patients) ? patients : [];
      if (rows.length === 0) return false;
      return rows.some((p) => p && String(p.store_id || '') === String(storeId));
    };
    const assignedStores = (stores || []).filter((store) => {
      if (!store) return false;
      if (isSaturday) return isDriverAssignedToSlot(store, 'saturday_am') || isDriverAssignedToSlot(store, 'saturday_pm');
      if (isSunday) return isDriverAssignedToSlot(store, 'sunday_am') || isDriverAssignedToSlot(store, 'sunday_pm');
      return isDriverAssignedToSlot(store, 'weekday_am') || isDriverAssignedToSlot(store, 'weekday_pm');
    }).filter((store) => storeHasPatients(store.id));

    const stopsToProcess = [];
    for (const existingDelivery of driverDeliveriesForDate) {
      if (!existingDelivery) continue;
      const enriched = { ...existingDelivery, isNew: false };
      if (existingDelivery.patient_id) {
        const ep = patients.find((p) => p && p.id === existingDelivery.patient_id);
        if (ep?.latitude && ep?.longitude) { enriched.latitude = ep.latitude; enriched.longitude = ep.longitude; }
        enriched.call_upon_arrival = existingDelivery.call_upon_arrival ?? ep?.call_upon_arrival;
        enriched.ring_bell = existingDelivery.ring_bell ?? ep?.ring_bell;
        enriched.dont_ring_bell = existingDelivery.dont_ring_bell ?? ep?.dont_ring_bell;
        enriched.mailbox_ok = existingDelivery.mailbox_ok ?? ep?.mailbox_ok;
      } else {
        const es = stores.find((s) => s && s.id === existingDelivery.store_id);
        if (es?.latitude && es?.longitude) { enriched.latitude = es.latitude; enriched.longitude = es.longitude; }
      }
      stopsToProcess.push(enriched);
    }

    const isFirstStop = driverDeliveriesForDate.length === 0;
    const deliveryStore = stores.find((s) => s.id === deliveryData.store_id);
    // Never auto-create store pickups for InterStore stops or patient ISP/ISD deliveries
    const isInterStore = !!(
      deliveryData._interstore_source_id ||
      String(deliveryData.delivery_id || '').toUpperCase().startsWith('ISP-') ||
      String(deliveryData.delivery_id || '').toUpperCase().startsWith('ISD-')
    );
    const storesToCheck = isInterStore ? [] : isFirstStop ? assignedStores : (deliveryStore ? [deliveryStore] : []);

    for (const store of storesToCheck) {
      const isAM = isSaturday ? isDriverAssignedToSlot(store, 'saturday_am') : isSunday ? isDriverAssignedToSlot(store, 'sunday_am') : isDriverAssignedToSlot(store, 'weekday_am');
      const isPM = isSaturday ? isDriverAssignedToSlot(store, 'saturday_pm') : isSunday ? isDriverAssignedToSlot(store, 'sunday_pm') : isDriverAssignedToSlot(store, 'weekday_pm');
      if (isAM && !stopsToProcess.find((d) => d && d.store_id === store.id && !d.patient_id && d.ampm_deliveries === 'AM')) {
        const t = isSaturday ? store.saturday_am_start : isSunday ? store.sunday_am_start : store.weekday_am_start;
        const te = isSaturday ? store.saturday_am_end : isSunday ? store.sunday_am_end : store.weekday_am_end;
        stopsToProcess.push({ isNew: true, patient_id: null, store_id: store.id, driver_id: driverId, driver_name: driver.user_name || driver.full_name, delivery_date: deliveryDate, delivery_time_start: t || '09:00', delivery_time_end: te || '12:00', ampm_deliveries: 'AM', status: 'en_route', delivery_notes: `Store Pickup for ${store.name}`, latitude: store.latitude, longitude: store.longitude, patient_name: '', patient_phone: '', store_phone: store.phone || '', extra_time: 15 });
      }
      if (isPM && !stopsToProcess.find((d) => d && d.store_id === store.id && !d.patient_id && d.ampm_deliveries === 'PM')) {
        const t = isSaturday ? store.saturday_pm_start : isSunday ? store.sunday_pm_start : store.weekday_pm_start;
        const te = isSaturday ? store.saturday_pm_end : isSunday ? store.sunday_pm_end : store.weekday_pm_end;
        stopsToProcess.push({ isNew: true, patient_id: null, store_id: store.id, driver_id: driverId, driver_name: driver.user_name || driver.full_name, delivery_date: deliveryDate, delivery_time_start: t || '13:00', delivery_time_end: te || '17:00', ampm_deliveries: 'PM', status: 'en_route', delivery_notes: `Store Pickup for ${store.name}`, latitude: store.latitude, longitude: store.longitude, patient_name: '', patient_phone: '', store_phone: store.phone || '', extra_time: 15 });
      }
    }

    if (!isPickup) {
      const patient = patients.find((p) => p.id === deliveryData.patient_id);
      if (!patient) throw new Error('Patient not found');
      if (!deliveryStore) throw new Error('Store not found for patient');
      stopsToProcess.push({ isNew: true, ...deliveryData, status: 'en_route', latitude: patient.latitude, longitude: patient.longitude, extra_time: deliveryData.extra_time || 5 });
    } else {
      const pickupStore = stores.find((s) => s.id === deliveryData.store_id);
      if (!pickupStore) throw new Error('Store not found for pickup');
      stopsToProcess.push({ isNew: true, ...deliveryData, patient_id: null, status: 'en_route', delivery_notes: deliveryData.delivery_notes || `Store Pickup for ${pickupStore.name}`, latitude: pickupStore.latitude, longitude: pickupStore.longitude, extra_time: deliveryData.extra_time || 15 });
    }

    const finishedStatuses = ['completed', 'failed', 'cancelled'];
    // ── DISTANCE-AWARE ACCEPT STAMP (owner directive Dec 24 2026) ───────────
    // "the accept all path would first sort all the accepted stops based on their
    // distance from store then stamp them with these new time stamps ... so that
    // all of these stops get sorted not only into the time windows but within
    // those windows are sorted based on the distance from the store."
    // One clock for the whole batch, then each stop's own distance from its store
    // decides how far after that clock it starts. Sorting by distance first is
    // what the monotone offset already does, so the stamps come out in distance
    // order without disturbing the stop_order sort that runs after this.
    const _acceptBaseMin = sharedParseTimeToMinutes(format(new Date(), 'HH:mm'));
    // A live cycling loop still owns its stops (w688): a stop accepted while the
    // loop is being ridden must not be stamped before the loop closes.
    const _acceptLoopBounds = sharedCyclingLoopBounds(deliveries || [], {
      notesOf: (d) => d?.delivery_notes,
      isMarkerOf: (d) => d?.is_cycling_marker === true,
      statusOf: (d) => d?.status,
      startOf: (d) => d?.delivery_time_start,
      etaOf: (d) => d?.delivery_time_eta,
    });
    const applyTimes = (list) => {
      for (const stop of list) {
        if (!stop || stop.patient_id === null) continue;
        const sp = patients.find((p) => p.id === stop.patient_id);
        // OWNER FIX (Nov 4 2026): a Staged stop has only an auto stamp, never a
        // dispatcher-typed window, so on the Staged -> pending flip the patient's
        // own start/end win outright. Before this they kept the pickup ETA + 5
        // (12:05 instead of the patient's 4:00 p.m.), which is exactly what put
        // Beverly and Londonderry out of order.
        if (sp?.time_window_start && String(editingDelivery?.status || '') === 'Staged' &&
            String(stop.status || '') !== 'Staged' && stop.id === editingDelivery?.id) {
          const next = applyPatientWindowOnPending(stop, sp);
          stop.delivery_time_start = next.delivery_time_start;
          stop.delivery_time_end = next.delivery_time_end;
          stop.time_window_start = next.time_window_start;
          stop.time_window_end = next.time_window_end;
        }
        // OWNER RULE (Nov 25 2026): a stop TRANSFERRED to another date keeps its
        // window BLANK. The fallbacks below were refilling delivery_time_start
        // AND delivery_time_end from the patient window on the very save that
        // moved the stop, which is why Lothar's move to tomorrow came back with
        // the patient's window. `_blankWindowOnTransfer` marks that save.
        if (blankWindowOnTransfer && stop.id === editingDelivery?.id) continue;
        // OWNER RULE (Nov 25 2026): only a stop dated TODAY may inherit the
        // patient window (or the pickup + 5). Any other date keeps its own
        // values, so a transferred stop stays blank.
        const _stopDate = String(stop.delivery_date || deliveryDate || '');
        if (_stopDate && _stopDate !== new Date().toLocaleDateString('en-CA', { timeZone: 'America/Edmonton' })) continue;
        // Window rules (confirmed Sep 4 2026): a patient's OWN window if present.
        // OWNER RULE (Dec 17 2026): accepting stamps every remaining blank window
        // with the ACCEPT TIME + 5 MINUTES — never the pickup's slot start, ETA or
        // end time, whatever that pickup's window says. No hardcoded '10:00'
        // fallback.
        if (!stop.delivery_time_start && sp?.time_window_start) { stop.delivery_time_start = sp.time_window_start; }
        else if (!stop.delivery_time_start) {
          const _stampStore = (stores || []).find((st) => st && st.id === stop.store_id);
          const _stopLat = Number(stop.latitude);
          const _stopLng = Number(stop.longitude);
          const _storeLat = Number(_stampStore?.latitude);
          const _storeLng = Number(_stampStore?.longitude);
          const _km = (Number.isFinite(_stopLat) && Number.isFinite(_stopLng)
            && Number.isFinite(_storeLat) && Number.isFinite(_storeLng))
            ? sharedCrowFliesKm({ lat: _storeLat, lon: _storeLng }, { lat: _stopLat, lon: _stopLng })
            : null;
          const _isCyclingStop = stop.is_cycling_marker !== true
            && String(stop.transport_mode || '').toLowerCase() === 'cycling';
          const _stampMin = sharedDistanceAcceptStamp({
            acceptMinutes: _acceptBaseMin,
            distanceKm: _km,
            isCyclingStop: _isCyclingStop,
            loopStartMinutes: _acceptLoopBounds?.startMinutes ?? null,
            loopEndMinutes: _acceptLoopBounds?.endMinutes ?? null,
          });
          stop.delivery_time_start = _stampMin != null
            ? sharedFormatMinutesToTime(_stampMin)
            : acceptStampStart();
          // Marks this as a synthetic start so a later accept may re-anchor it and
          // a patient's own window is never treated as inferred.
          stop.time_window_inferred = true;
        }
        if (!stop.delivery_time_end && sp?.time_window_end) stop.delivery_time_end = sp.time_window_end;
      }
    };
    applyTimes(stopsToProcess);

    // Sort all stops: finished first (by actual_delivery_time), then incomplete (by stop_order).
    // Cycling markers follow the same rules as regular stops — no special anchor logic.
    const optimizedRoute = [...stopsToProcess].sort((a, b) => {
      if (!a || !b) return 0;
      const af = finishedStatuses.includes(a.status);
      const bf = finishedStatuses.includes(b.status);
      // Finished before incomplete
      if (af && !bf) return -1;
      if (!af && bf) return 1;
      if (af && bf) {
        // Both finished: sort by actual_delivery_time ASC — cycling markers treated equally
        const ta = a.actual_delivery_time ? new Date(a.actual_delivery_time).getTime() : Number.MAX_SAFE_INTEGER;
        const tb = b.actual_delivery_time ? new Date(b.actual_delivery_time).getTime() : Number.MAX_SAFE_INTEGER;
        if (ta !== tb) return ta - tb;
        return (Number(a.stop_order) || 0) - (Number(b.stop_order) || 0);
      }
      // Both incomplete: existing stop_order only (owner report Dec 23 2026 —
      // "there is an issue with the renumbering when 1 or more stops are reset
      // back to Pending"). Pending used to outrank stop_order here, so a stop reset
      // to Pending was saved at the bottom of the route and its number changed.
      // Status never defines the sequence; the optimizer does. Unnumbered stops
      // still land last.
      const ao = Number(a.stop_order), bo = Number(b.stop_order);
      const hao = Number.isFinite(ao) && ao > 0;
      const hbo = Number.isFinite(bo) && bo > 0;
      if (hao && hbo) return ao - bo;
      if (hao) return -1;
      if (hbo) return 1;
      return (a.delivery_time_start || '99:99').localeCompare(b.delivery_time_start || '99:99');
    });
    applyTimes(optimizedRoute);

    // AM/PM: a pickup's own designation wins; a delivery's explicit slot is NEVER
    // overwritten (owner report Nov 9 2026 — the old map took the last pickup per
    // store and rewrote every delivery from it, so an AM choice saved as PM).
    const storeAMPMMap = {};
    for (const stop of optimizedRoute) {
      if (stop && !stop.patient_id && !stop.is_cycling_marker && stop.ampm_deliveries) {
        if (!storeAMPMMap[stop.store_id]) storeAMPMMap[stop.store_id] = stop.ampm_deliveries;
      }
    }
    for (const stop of optimizedRoute) {
      if (!stop || stop.is_cycling_marker) continue;
      if (!stop.ampm_deliveries) {
        stop.ampm_deliveries = storeAMPMMap[stop.store_id] || determineAMPMFromTime(stop.delivery_time_start);
      }
    }

    let pickupTRCounter = 0;
    const storePickupTRMap = {};
    for (const stop of optimizedRoute) {
      if (!stop || stop.patient_id !== null || stop.is_cycling_marker) continue;
      stop.tracking_number = String(pickupTRCounter).padStart(2, '0');
      storePickupTRMap[stop.store_id] = pickupTRCounter;
      pickupTRCounter += 20;
    }
    for (const stop of optimizedRoute) {
      if (!stop || stop.patient_id === null || stop.is_cycling_marker) continue;
      const base = storePickupTRMap[stop.store_id];
      if (base !== undefined) {
        const before = optimizedRoute.filter((s) => s && s.patient_id !== null && s.store_id === stop.store_id && optimizedRoute.indexOf(s) < optimizedRoute.indexOf(stop)).length;
        stop.tracking_number = String(base + before + 1).padStart(2, '0');
      } else { stop.tracking_number = '99'; }
    }

    for (let i = 0; i < optimizedRoute.length; i++) {
      const stop = optimizedRoute[i];
      if (!stop) continue;
      const stopPatient = patients.find((p) => p && p.id === stop.patient_id);
      const stopStore = stores.find((s) => s && s.id === stop.store_id);
      stop.stop_order = i + 1;
      if (!stop.stop_id) stop.stop_id = generateUniqueSID(allDeliveriesForDate);
      // Never mint DID- for an inter-store leg (owner rule Nov 17 2026) — the id
      // prefix is what marks a stop as paid ISD/ISP everywhere downstream.
      const deliveryId = stop.delivery_id || mintDeliveryIdForPayload(stop);
      const payload = {
        delivery_id: deliveryId, company_id: resolveDeliveryCompanyId(currentUser), patient_id: stop.patient_id || null, store_id: stop.store_id,
        driver_id: driverId, driver_name: driver.user_name || driver.full_name, delivery_date: stop.delivery_date,
        delivery_time_start: stop.delivery_time_start, delivery_time_end: stop.delivery_time_end,
        delivery_time_eta: stop.estimated_arrival || stop.delivery_time_start,
        time_window_start: stop.time_window_start || stop.delivery_time_start,
        time_window_end: stop.time_window_end || stop.delivery_time_end,
        status: stop.status, stop_id: stop.stop_id, puid: stop.puid || null, stop_order: stop.stop_order,
        tracking_number: stop.tracking_number, delivery_notes: stop.delivery_notes || '',
        patient_name: stop.patient_id ? stopPatient?.full_name || '' : '',
        patient_phone: stop.patient_id ? stopPatient?.phone || '' : '',
        store_phone: stopStore?.phone || '', cod_payments: stop.cod_payments || null,
        cod_total_amount_required: stop.cod_total_amount_required || 0,
        cod_card_spend_expected: stop.cod_card_spend_expected !== false,
        barcode_values: Array.isArray(stop.barcode_values) ? stop.barcode_values : [],
        receipt_barcode_values: Array.isArray(stop.receipt_barcode_values) ? stop.receipt_barcode_values : [],
        ampm_deliveries: stop.ampm_deliveries, prescription_number: stop.prescription_number || '',
        delivery_instructions: stop.delivery_instructions || '', unit_number: stop.unit_number || '',
        mailbox_ok: stop.mailbox_ok || false, call_upon_arrival: stop.call_upon_arrival || false,
        ring_bell: stop.ring_bell || false, dont_ring_bell: stop.dont_ring_bell || false,
        back_door: stop.back_door || false, signature_needed: stop.signature_needed || false,
        fridge_item: stop.fridge_item || false, oversized: stop.oversized || false,
        extra_time: stop.extra_time || 5, first_delivery: stop.first_delivery || false,
      };
      if (stop.isNew) {
        const createdStop = await base44.entities.Delivery.create(payload);
        // SQUARE BALANCES LINK (owner request Dec 24 2026): the created stop's card
        // badge choice becomes the balances pill, so the page and the form agree.
        syncCodCardSpendMark(
          createdStop?.id,
          Number(payload.cod_total_amount_required || 0) > 0 ? payload.cod_card_spend_expected !== false : null,
          currentUser?.id
        ).catch(() => {});
      } else {
        const upd = { stop_id: payload.stop_id, puid: payload.puid, stop_order: payload.stop_order, delivery_time_start: payload.delivery_time_start, delivery_time_end: payload.delivery_time_end, delivery_time_eta: payload.delivery_time_eta, time_window_start: payload.time_window_start, time_window_end: payload.time_window_end, ampm_deliveries: payload.ampm_deliveries };
        if (!stop.tracking_number || stop.tracking_number === '' || stop.tracking_number === '99') upd.tracking_number = payload.tracking_number;
        await base44.entities.Delivery.update(stop.id, upd);
      }
    }

    invalidate('Delivery');
    await refreshData();
    if (driverId && deliveryDate) window.dispatchEvent(new CustomEvent('routeReordered', { detail: { driverId, deliveryDate, source: 'handleSaveDelivery' } }));
    window.dispatchEvent(new CustomEvent('refreshDeliveryStats'));
    hasAutoSelectedRef.current = false;
    setShowDeliveryForm(false); setEditingDelivery(null); fabControlEvents.resetToPhaseOneAfterDone(500);

  } catch (error) {
    console.error('❌ Error saving delivery:', error);
    alert(`Failed to save delivery: ${error.message}`);
    throw error;
  } finally {
    await new Promise((resolve) => setTimeout(resolve, 150));
    resumeOfflineSync();
    smartRefreshManager.restart(); // restart (not just resume) so the next cycle fetches fresh data
    setIsEntityUpdating(false);
  }
}