import { format } from 'date-fns';
import { buildHistoryEntry, appendToHistory } from '@/components/utils/patientHistoryUtils';
import { base44 } from '@/api/base44Client';
import { filterValidStagedDeliveries, splitStagedDeliveriesForBatch, attachTrackingNumbers, getDeliveriesReadyForDB, buildExistingDeliveryBatchUpdate } from './deliveryBatchSaveHelpers';
import { resetBatchSaveDraftState, closeBatchFormThenResumeManagers, restartBatchSmartRefresh, runCreateBatchRefresh } from './deliveryBatchSaveUiHelpers';
import { handlePendingDeleteOnlySave } from './handlePendingDeleteOnlySave';
import { recalculateAndUpdateStopOrders } from '../utils/stopOrderManager';
import { requestDeferredOptimization } from '../utils/optimizationDebouncer';
import { executeOfflineBatchAction } from '../utils/offlineBatchAction';
import { runDoneOptimizationLastStep } from '../utils/deliveryFormActionHelpers';
import { notifyDispatcherAssignedStops } from './dispatcherAssignedStopsNotifier';
import { isInterStoreDelivery } from '../utils/interStoreDisplayName';
import { getAutoCyclingTargets } from '../utils/autoCyclingMode';
import { syncDeliveriesSquareCod } from '../utils/squareCodSync';
import { fabControlEvents } from '../utils/fabControlEvents';

// OWNER REPORT (Nov 12 2026, hourly digest): an Add To Route batch save failed four
// times on the Meadows desktop and RemoteLogEntry only ever showed "{}" — the
// remote logger JSON-stringifies an Error, and message/stack/response are
// non-enumerable, so the cause was invisible. This turns the error into a plain
// string (name, message, status, response body, first stack frame) before logging.
const describeBatchError = (err) => {
  if (!err) return 'unknown error';
  try {
    const status = err?.response?.status || err?.status || '';
    const body = err?.response?.data;
    const detail = typeof body === 'string' ? body : (body ? JSON.stringify(body) : '');
    const stackLine = String(err?.stack || '').split('\n').slice(1).find((l) => l && l.trim().startsWith('at ')) || '';
    return [
      `${err?.name || 'Error'}: ${err?.message || String(err)}`,
      status ? `status=${status}` : '',
      detail ? `body=${detail.slice(0, 300)}` : '',
      stackLine ? `at ${stackLine.trim().replace(/^at\s+/, '')}` : ''
    ].filter(Boolean).join(' | ');
  } catch {
    return String(err);
  }
};

export async function handleBatchSave({
  batchSaveLockRef,
  isSaving,
  blockPredictions,
  stagedDeliveries,
  hasPendingDeletes,
  allDeletedWerePending = false,
  setStagedDeliveries,
  setProjectedDeliveries,
  setHasPendingDeletes,
  setHasChanges,
  hasLoadedPending,
  unblockPredictions,
  setIsLoadingPredictions,
  handleClearForm,
  onCancel,
  formData,
  allDeliveries,
  stores,
  setIsSaving,
  setError,
  setBatchFormSaving,
  updateDeliveryLocal,
  updatePatientLocal,
  onSave,
  isNewRouteWithZeroStops,
  currentUser,
  patients,
  appUsers,
  addedPickupRoutes = []
}) {
  if (batchSaveLockRef.current || isSaving) return;
  batchSaveLockRef.current = true;
  blockPredictions();

  if (stagedDeliveries.length === 0 && !hasPendingDeletes) {
    hasLoadedPending.current = false;
    // OWNER REPORT (Oct 28 2026): do NOT unblock here. The form is still mounted
    // while the Done last step runs, so unblocking let a full projection rebuild
    // fire mid-save. The hook repopulates lazily when the form reopens.
    setProjectedDeliveries([]);
    setIsLoadingPredictions(false);
    // UNIVERSAL DONE LAST STEP (owner spec Oct 23 2026): Done ALWAYS ends with the
    // route optimizer + polyline generator for every affected route — InterStore
    // (ISP/ISD) queue AND store pickups added this session. Cancel-parity: managers
    // resume first, then optimization runs (the old fire-and-forget flush while the
    // form was closing never visibly optimized — owner report Oct 23 2026).
    runDoneOptimizationLastStep({ addedPickupRoutes }).catch(() => {});
    import('../utils/deliveryFormActionHelpers').then(({ closeDeliveryFormAfterSave }) => closeDeliveryFormAfterSave({ handleClearForm, onCancel })).catch(()=>{handleClearForm();onCancel();});
    return;
  }

  if (await handlePendingDeleteOnlySave({
    stagedDeliveries,
    hasPendingDeletes,
    allDeletedWerePending,
    setStagedDeliveries,
    setProjectedDeliveries,
    setHasPendingDeletes,
    setHasChanges,
    hasLoadedPending,
    unblockPredictions,
    setIsLoadingPredictions,
    handleClearForm,
    onCancel,
    formData
  })) {
    // UNIVERSAL DONE LAST STEP: store pickups / InterStore stops added this
    // session still need their optimization even on a delete-only Done.
    runDoneOptimizationLastStep({ addedPickupRoutes }).catch(() => {});
    return;
  }

  const routeDriverId = formData.driver_id || stagedDeliveries.find((delivery) => delivery?.driver_id)?.driver_id || '';
   const routeDeliveryDate = formData.delivery_date || stagedDeliveries.find((delivery) => delivery?.delivery_date)?.delivery_date || format(new Date(), 'yyyy-MM-dd');
   let routeStructureChanged = false;
   let hasInTransitTransition = false;
   let newPickupsCreated = false;
   // Created patient deliveries (with real IDs) returned by onSave — used by the
   // Stops Created notification so the Acknowledge push button carries valid delivery_ids.
   let createdPatientDeliveries = [];

  console.log('[AddToRoute] handleBatchSave:start', {
    openMode: formData?.openMode,
    routeDriverId,
    routeDeliveryDate,
    stagedCount: stagedDeliveries.length,
    stagedSnapshot: stagedDeliveries.map((delivery) => ({
      id: delivery?.id || null,
      tempId: delivery?._tempId || null,
      patient_id: delivery?.patient_id || null,
      store_id: delivery?.store_id || null,
      driver_id: delivery?.driver_id || null,
      status: delivery?.status || null,
      puid: delivery?.puid || null
    }))
  });

  const { newDeliveries, existingDeliveries } = splitStagedDeliveriesForBatch(filterValidStagedDeliveries(stagedDeliveries, allDeliveries));

  // ── Auto-cycling stamp (owner rule, Oct 13 2026) ─────────────────────────
  // New stops created while their driver has an ACTIVE cycling end marker on
  // the same date, inside the cycling-mode dialog's 50 km range, get
  // transport_mode='cycling' at creation so every downstream optimization
  // (Accept All / Accept Single / Start) buckets them into the bike loop.
  // Patient deliveries only; pickups/InterStore stay driving. No active end
  // marker → getAutoCyclingTargets returns nothing (feature skipped).
  try {
    const autoTargets = getAutoCyclingTargets({ deliveries: allDeliveries, targets: newDeliveries, patients });
    for (const t of autoTargets) {
      t.transport_mode = 'cycling';
      console.log(`[AddToRoute] auto-cycling: stamped ${t.patient_name || t.patient_id} (driver ${t.driver_id}) — within cycling range of active end marker`);
    }
  } catch (_) {}
  // Include Staged-status deliveries (activating to route) AND any existing delivery that was
  // directly edited by the user (status/time fields changed while viewing in the staged list).
  // Pre-TR: Staged deliveries being activated + directly-edited existing deliveries.
  // TR#s are merged in AFTER attachTrackingNumbers runs (below) — without that merge,
  // these items carry their OLD tracking_number and the renumber is lost.
  const deliveriesToUpdatePreTR = existingDeliveries.filter(d => d.status === 'Staged' || d._wasEdited);

  console.log('[AddToRoute] handleBatchSave:split', {
    newCount: newDeliveries.length,
    existingCount: existingDeliveries.length,
    updateCount: deliveriesToUpdatePreTR.length,
    newStatuses: newDeliveries.map((delivery) => delivery?.status || null),
    existingStatuses: existingDeliveries.map((delivery) => delivery?.status || null)
  });

  if (newDeliveries.length === 0 && deliveriesToUpdatePreTR.length === 0) {
    setStagedDeliveries([]);
    setProjectedDeliveries([]);
    hasLoadedPending.current = false;
    // Keep projections blocked through the Done last step (see note above).
    setIsLoadingPredictions(false);
    // UNIVERSAL DONE LAST STEP: even with an empty effective batch, InterStore
    // stops and store pickups added this session still need their optimization.
    runDoneOptimizationLastStep({ addedPickupRoutes }).catch(() => {});
    import('../utils/deliveryFormActionHelpers').then(({ closeDeliveryFormAfterSave }) => closeDeliveryFormAfterSave({ handleClearForm, onCancel })).catch(()=>{handleClearForm();onCancel();});
    return;
  }

  const { deliveriesWithTRs, existingDeliveriesWithTRs, routePendingUpdates } = attachTrackingNumbers({
    newDeliveries,
    existingDeliveries,
    stores,
    allDeliveries,
    deliveryDate: formData.delivery_date,
    patients
  });

  // CRITICAL: Merge renumbered TR#s from existingDeliveriesWithTRs into the update set.
  // deliveriesToUpdatePreTR was derived BEFORE attachTrackingNumbers ran, so its items
  // carry the OLD tracking_number. Without this merge, Staged→Pending activations write
  // stale TR#s to the DB and the renumber silently fails.
  const _renumberedTRById = new Map(
    existingDeliveriesWithTRs
      .filter((d) => d?.id && d?.status === 'Staged')
      .map((d) => [d.id, d.tracking_number])
  );
  const deliveriesToUpdate = deliveriesToUpdatePreTR.map((d) => {
    const newTR = _renumberedTRById.get(d.id);
    return newTR ? { ...d, tracking_number: newTR } : d;
  });

  setIsSaving(true);
  setError(null);
  setBatchFormSaving(true);

  // Pause ALL syncs via the unified helper before any writes
  try {
    const { pauseAllSyncs: _pause } = await import('../utils/offlineBatchAction').then(m => ({
      pauseAllSyncs: async () => {
        try { const { smartRefreshManager } = await import('../utils/smartRefreshManager'); smartRefreshManager.pause(); } catch { /* non-fatal */ }
        try { const { backgroundSyncManager } = await import('../utils/backgroundSyncManager'); backgroundSyncManager.pause(); } catch { /* non-fatal */ }
        try { const { pauseRealtimeSync } = await import('../utils/realtimeSync'); pauseRealtimeSync(); } catch { /* non-fatal */ }
        const { enterBatchSilentMode } = await import('../utils/entityMutations'); enterBatchSilentMode();
      }
    }));
    await _pause();
  } catch (error) {
    console.warn(`⚠️ [AddToRoute] Failed to pause syncs: ${describeBatchError(error)}`);
  }

  try {
    if (deliveriesToUpdate.length > 0) {
      const updatePromises = deliveriesToUpdate.map((updated) => {
        const updateData = buildExistingDeliveryBatchUpdate(updated);
        return updateDeliveryLocal(updated.id, updateData, { isBatchOperation: true, skipSmartRefresh: true }).catch((error) => {
          if (error.message?.includes('not found') || error.response?.status === 404) return null;
          throw new Error(error.message?.replace(updated.id, updated.patient_name || 'Unknown Patient') || error.message);
        });
      });
      await Promise.allSettled(updatePromises);
      ;(async()=>{try{const __now=new Date().toISOString();const __todayLocal=format(new Date(),'yyyy-MM-dd');const patientDeliveries=new Map();for(const d of deliveriesToUpdate){if((d.status==='completed'||d.status==='failed')&&d.patient_id){if(!patientDeliveries.has(d.patient_id))patientDeliveries.set(d.patient_id,[]);patientDeliveries.get(d.patient_id).push(d);}}for(const [pid, delivs] of patientDeliveries){try{const p=await base44.entities.Patient.get(pid);if(!p)continue;let history=Array.isArray(p.delivery_history)?[...p.delivery_history]:[];for(const d of delivs){const entry=buildHistoryEntry(d.id, d.delivery_date||__todayLocal, d.actual_delivery_time||__now, d.status);history=appendToHistory(history, entry);}updatePatientLocal(pid,{delivery_history: history, last_delivery_date: history[0]?.delivery_date || __todayLocal});}catch(_){}}}catch(_){}})();
    }

    const deliveriesReadyForDB = getDeliveriesReadyForDB(newDeliveries, deliveriesWithTRs);
    console.log('[AddToRoute] handleBatchSave:deliveriesReadyForDB', deliveriesReadyForDB.map((delivery) => ({
      patient_id: delivery?.patient_id || null,
      store_id: delivery?.store_id || null,
      driver_id: delivery?.driver_id || null,
      status: delivery?.status || null,
      puid: delivery?.puid || null,
      tracking_number: delivery?.tracking_number || null
    })));
    // FUNCTION-SCOPE (owner test Oct 25 20:15 — ReferenceError crash): this set was
    // declared INSIDE the `if (deliveriesReadyForDB.length > 0)` block below, but the
    // background block's new-route optimization trigger (end of this function) reads it
    // from OUTSIDE that if — ReferenceError killed the whole bg block and the optimizer
    // never ran. Declared here so every stage shares one binding.
    const defaultPickupDriverDateKeys = new Set();
    // OWNER REPORT (Dec 3 2026): added a pending Callingwood stop, the save correctly
    // created an after-hours Callingwood pickup, and then Done never optimized the
    // route. ensurePickupForDelivery creates that pickup on demand for a driver who
    // ALREADY has stops that day, so the route was in neither optimization trigger:
    // defaultPickupDriverDateKeys only covers the driver-had-zero-stops path, and
    // routeStructureChanged only fires on an in_transit transition. Every route whose
    // pickup was CREATED during this save is collected here and handed to the Done
    // last step, so the new active pickup plus the new pending stop get sequenced.
    const createdPickupDriverDateKeys = new Set();
    if (deliveriesReadyForDB.length > 0) {
      const pickupRecordsFromStage = deliveriesReadyForDB
        .filter((delivery) => !delivery?.patient_id)
        .map((delivery) => ({ ...delivery, status: 'en_route' }));
      let creatorFlowEnsuredPickups = [];
      const patientDeliveriesReadyForDB = deliveriesReadyForDB.filter((delivery) => !!delivery?.patient_id);

      let ensuredPickupRecords = pickupRecordsFromStage;
      let stagedDeliveriesWithResolvedIds = patientDeliveriesReadyForDB;
      // Determine when to trigger route optimization on Done:
      // Only trigger optimization when stops are transitioning to in_transit.
      // This covers:
      // - New deliveries explicitly set to in_transit by the user (bypassing Staged->Pending)
      // - New Staged interstore stops that will activate to in_transit via getStagedActivationStatus
      // - Existing deliveries being directly edited to in_transit
      // - Existing Staged interstore stops being activated to in_transit
      // Staged->Pending and Staged->en_route (pickup containers) do NOT trigger optimization.
      hasInTransitTransition = newDeliveries.some((d) =>
        d?.status === 'in_transit' ||
        (d?.status === 'Staged' && isInterStoreDelivery(d?.delivery_id))
      ) || deliveriesToUpdate.some((d) =>
        (d?._wasEdited && d?.status === 'in_transit') ||
        (d?.status === 'Staged' && isInterStoreDelivery(d?.delivery_id))
      );
      routeStructureChanged = hasInTransitTransition;

      // Fire KITT bar immediately — we know optimization will run after save completes
      if (routeStructureChanged && routeDriverId && routeDeliveryDate) {
        window.dispatchEvent(new CustomEvent('routeOptimizationStarted', { detail: { source: 'edit_form_deferred', driverId: routeDriverId, deliveryDate: routeDeliveryDate } }));
        window.dispatchEvent(new CustomEvent('optimizationRunning', { detail: { driverId: routeDriverId, deliveryDate: routeDeliveryDate, active: true } }));
      }

      const patientDeliveriesNeedingPickupEnsure = patientDeliveriesReadyForDB;

      const groupedEnsureKeys = new Map();
      const existingStopCountByDriverDate = new Map();

      patientDeliveriesNeedingPickupEnsure.forEach((delivery) => {
        if (!delivery?.store_id || !delivery?.delivery_date || !delivery?.driver_id) return;

        // DEFAULT-PICKUP BOOKKEEPING (owner report Dec 3 2026) must run for EVERY
        // patient stop in the batch, including one that arrives already in_transit.
        // "The dispatcher created an interstore pickup ... and it did not generate my
        // default pickups for Friday": the stop was saved straight as in_transit, the
        // in_transit rule below returned early, and because that stop was the driver's
        // FIRST stop of the day the zero-stops branch never saw it either, so
        // ensureDefaultPickupsForDriver was never called and none of his four Friday
        // store pickups existed. The in_transit rule is only about not inventing a new
        // pickup container for that stop's own store/slot; it must not suppress the
        // driver's default pickups for the date.
        const driverDateKey = `${delivery.driver_id}__${delivery.delivery_date}`;
        if (!existingStopCountByDriverDate.has(driverDateKey)) {
          const count = (allDeliveries || []).filter((item) => {
            if (!item || item.delivery_date !== delivery.delivery_date || item.status === 'Staged') return false;
            return item.driver_id === delivery.driver_id;
          }).length;
          existingStopCountByDriverDate.set(driverDateKey, count);
        }

        const existingStopCount = existingStopCountByDriverDate.get(driverDateKey) || 0;
        if (existingStopCount === 0) {
          defaultPickupDriverDateKeys.add(driverDateKey);
        }

        // OWNER RULE (permanent, Sep 30 2026): if a staged/pending delivery's status was
        // MANUALLY set to in_transit by the user before Add/Done was clicked, skip pickup
        // creation for it. These deliveries are almost always already pre-attached to an
        // earlier pickup (which may or may not be complete yet). The stagedDeliveriesWithResolvedIds
        // pass below already preserves in_transit deliveries' own puid, so
        // excluding them here only prevents a brand-new pickup container being created
        // on their behalf. Pending/Staged deliveries sharing the same store/driver/slot
        // key still trigger the ensure normally (the key is grouped from them).
        if (delivery?.status === 'in_transit') {
          return;
        }

        const key = `${delivery.store_id}__${delivery.delivery_date}__${delivery.driver_id}__${delivery.ampm_deliveries || 'AM'}`;
        if (!groupedEnsureKeys.has(key)) groupedEnsureKeys.set(key, { delivery });
      });

      console.log('[AddToRoute] Default pickup gating by assigned driver', {
        defaultPickupDriverDateKeys: Array.from(defaultPickupDriverDateKeys),
        existingStopCountByDriverDate: Object.fromEntries(existingStopCountByDriverDate),
        patientDeliveriesReadyForDBCount: patientDeliveriesReadyForDB.length,
        pickupRecordsFromStageCount: pickupRecordsFromStage.length
      });

      // GUARD: Never create default pickups for driver/dates that have any ISP/ISD stop
      // (either already on the route OR in the current batch of staged deliveries).
      for (const driverDateKey of Array.from(defaultPickupDriverDateKeys)) {
        const [driverId, deliveryDate] = driverDateKey.split('__');
        const hasInterStoreDelivery =
          (allDeliveries || []).some((d) =>
            d && d.driver_id === driverId && d.delivery_date === deliveryDate && !d.patient_id &&
            (String(d.delivery_id || '').toUpperCase().startsWith('ISP-') || String(d.delivery_id || '').toUpperCase().startsWith('ISD-') || d._interstore_source_id)
          ) ||
          (newDeliveries || []).some((d) =>
            d && d.driver_id === driverId && d.delivery_date === deliveryDate &&
            (String(d.delivery_id || '').toUpperCase().startsWith('ISP-') || String(d.delivery_id || '').toUpperCase().startsWith('ISD-') || d._interstore_source_id)
          );
        if (hasInterStoreDelivery) {
          defaultPickupDriverDateKeys.delete(driverDateKey);
        }
      }

      const defaultPickupResults = new Map();
      for (const driverDateKey of Array.from(defaultPickupDriverDateKeys)) {
        const [driverId, deliveryDate] = driverDateKey.split('__');
        const result = await base44.functions.invoke('ensureDefaultPickupsForDriver', {
          driverId,
          deliveryDate
        }).catch((error) => {
          console.error(`[AddToRoute] ensureDefaultPickupsForDriver failed | driver=${driverId} | date=${deliveryDate} | ${describeBatchError(error)}`);
          return null;
        });
        defaultPickupResults.set(driverDateKey, result);
      }

      const normalizedDefaultPickups = Array.from(defaultPickupResults.entries()).flatMap(([driverDateKey, response]) => {
        const [driverId, deliveryDate] = driverDateKey.split('__');
        return [...(response?.data?.pickups || []), ...(response?.pickups || [])]
          .filter((pickup) => pickup?.id || pickup?.stop_id)
          .map((pickup) => {
            const pickupStopId = pickup?.stop_id || pickup?.puid || pickup?.id || '';
            return {
              ...pickup,
              patient_id: null,
              store_id: pickup?.store_id || pickup?.pickup_store_id || '',
              driver_id: pickup?.driver_id || driverId,
              delivery_date: pickup?.delivery_date || deliveryDate,
              ampm_deliveries: pickup?.ampm_deliveries || 'AM',
              stop_id: pickupStopId,
              puid: pickupStopId || null
            };
          });
      });

      creatorFlowEnsuredPickups = normalizedDefaultPickups;
      // NOTE: creating pickup containers does NOT by itself force routeStructureChanged —
      // routeStructureChanged only fires when stops transition to in_transit, not when
      // pickup containers (en_route) are created.
      let newPickupsCreated = normalizedDefaultPickups.length > 0;

      // Helper: resolve PUID for ISP/ISD patient deliveries from the route.
      // ISP → look for a future (not completed/cancelled) pickup stop on the To Store on the same date.
      // ISD → look back for any (including completed/en_route) pickup stop on the store on the same date.
      const resolveInterStorePuid = (delivery) => {
        const allRouteStops = [...(allDeliveries || []), ...(pickupRecordsFromStage || []), ...(normalizedDefaultPickups || [])];
        const upperDeliveryId = String(delivery.delivery_id || '').toUpperCase();
        const isISD = upperDeliveryId.startsWith('ISD-');
        const targetStoreId = delivery.store_id || '';
        if (!targetStoreId) return null;

        if (isISD) {
          // ISD: look back — prefer en_route/completed pickup on same store/driver/date
          const match = allRouteStops.find((d) =>
            d && !d.patient_id && d.store_id === targetStoreId &&
            d.driver_id === delivery.driver_id && d.delivery_date === delivery.delivery_date &&
            d.stop_id
          );
          return match?.stop_id || match?.puid || null;
        } else {
          // ISP: look forward — prefer a non-completed pickup on same store/driver/date
          const match = allRouteStops.find((d) =>
            d && !d.patient_id && d.store_id === targetStoreId &&
            d.driver_id === delivery.driver_id && d.delivery_date === delivery.delivery_date &&
            d.stop_id && !['completed', 'cancelled', 'returned'].includes(d.status)
          ) || allRouteStops.find((d) =>
            d && !d.patient_id && d.store_id === targetStoreId &&
            d.driver_id === delivery.driver_id && d.delivery_date === delivery.delivery_date &&
            d.stop_id
          );
          return match?.stop_id || match?.puid || null;
        }
      };

      const ensureResultsByKey = new Map();
        for (const [key, { delivery }] of Array.from(groupedEnsureKeys.entries())) {
          const driverDateKey = `${delivery.driver_id}__${delivery.delivery_date}`;

          // ISP/ISD patient deliveries: derive PUID from route, never call ensurePickupForDelivery
          const isInterStoreDelivery = String(delivery.delivery_id || '').toUpperCase().startsWith('ISP-') ||
            String(delivery.delivery_id || '').toUpperCase().startsWith('ISD-') ||
            !!delivery._interstore_source_id;
          // FIX (Robert, Sep 19 2026): only ISP/ISD-tagged deliveries skip the pickup
          // ensure. Previously ANY driver/date with an ISP/ISD stop skipped it entirely,
          // so a regular patient delivery on an interstore route (e.g. a Bonnie Doon
          // stop created while an ISP transfer was in transit) was saved pending with NO
          // pickup and no puid — orphaned. Regular deliveries must still fall through to
          // the default-pickup lookup / on-demand ensurePickupForDelivery path, which
          // creates an after_hours pickup when the driver isn't the scheduled store driver.
          if (isInterStoreDelivery) {
            const interStorePuid = resolveInterStorePuid(delivery);
            if (interStorePuid) {
              ensureResultsByKey.set(key, { data: { puid: interStorePuid, pickup: null } });
            }
            continue;
          }

          const shouldTryDefaultOnlyFirst = defaultPickupDriverDateKeys.has(driverDateKey);

        if (shouldTryDefaultOnlyFirst) {
          const defaultPickupKey = `${delivery.store_id}__${delivery.delivery_date}__${delivery.driver_id || ''}__${delivery.ampm_deliveries || 'AM'}`;
          const existingDefaultPickup = normalizedDefaultPickups.find((pickup) =>
            `${pickup.store_id}__${pickup.delivery_date}__${pickup.driver_id || ''}__${pickup.ampm_deliveries || 'AM'}` === defaultPickupKey
          );
          if (existingDefaultPickup) {
            ensureResultsByKey.set(key, { data: { pickup: existingDefaultPickup, puid: existingDefaultPickup.stop_id || existingDefaultPickup.puid || '' } });
            continue;
          }
        }

        const result = await base44.functions.invoke('ensurePickupForDelivery', {
          storeId: delivery.store_id,
          deliveryDate: delivery.delivery_date,
          driverId: delivery.driver_id,
          ampmDeliveries: delivery.ampm_deliveries || 'AM',
          allowCreateIfMissing: true
        }).catch((error) => {
          console.error(`[AddToRoute] ensurePickupForDelivery failed | key=${key} | ${describeBatchError(error)}`);
          return null;
        });
        ensureResultsByKey.set(key, result);
      }

      const ensuredPickups = patientDeliveriesNeedingPickupEnsure.map((delivery) => {
        if (!delivery?.store_id || !delivery?.delivery_date || !delivery?.driver_id) return null;
        const key = `${delivery.store_id}__${delivery.delivery_date}__${delivery.driver_id}__${delivery.ampm_deliveries || 'AM'}`;
        return ensureResultsByKey.get(key) || null;
      });

      const ensuredPickupsCreated = ensuredPickups.some((result) => result?.data?.pickup);
      // The backend flags a freshly created container with isNew (existing pickups
      // return isNew: false), so only genuinely new active pickups queue a re-optimize.
      patientDeliveriesNeedingPickupEnsure.forEach((delivery) => {
        if (!delivery?.driver_id || !delivery?.delivery_date) return;
        const ensureKey = `${delivery.store_id}__${delivery.delivery_date}__${delivery.driver_id}__${delivery.ampm_deliveries || 'AM'}`;
        if (ensureResultsByKey.get(ensureKey)?.data?.isNew) {
          createdPickupDriverDateKeys.add(`${delivery.driver_id}__${delivery.delivery_date}`);
        }
      });
      newPickupsCreated = newPickupsCreated || ensuredPickupsCreated;
      
      ensuredPickupRecords = Array.from(new Map(
        [
          ...normalizedDefaultPickups,
          ...ensuredPickups.map((result) => result?.data?.pickup),
          ...pickupRecordsFromStage
        ]
          .filter((pickup) => pickup?.id || pickup?.stop_id)
          .map((pickup) => [pickup.id || pickup.stop_id, pickup])
      ).values());
      
      // CRITICAL FIX: Newly-created/ensured pickup CONTAINERS are always persisted with
      // status 'en_route' by design. Pickup-container creation alone must never force
      // routeStructureChanged. Only stops transitioning to in_transit trigger optimization.
      const ensuredPickupByKey = new Map(
        ensuredPickupRecords
          .filter((pickup) => pickup && !pickup.patient_id)
          .map((pickup) => [`${pickup.store_id}__${pickup.delivery_date}__${pickup.driver_id || ''}__${pickup.ampm_deliveries || 'AM'}`, pickup])
      );

      stagedDeliveriesWithResolvedIds = patientDeliveriesReadyForDB.map((delivery) => {
        if (delivery?.status === 'in_transit') {
          return delivery;
        }
        const key = `${delivery.store_id}__${delivery.delivery_date}__${delivery.driver_id || ''}__${delivery.ampm_deliveries || 'AM'}`;
        const ensuredPickup = ensuredPickupByKey.get(key);
        return {
          ...delivery,
          // Never overwrite an existing puid
          puid: delivery.puid || ensuredPickup?.stop_id || ''
          // puid: ensuredPickup?.stop_id || delivery.puid || ''
        };
      });

      // Capture the created patient deliveries (with real IDs) so the Stops Created
      // push notification's "Acknowledge" action carries valid delivery_ids. Without
      // real IDs the service worker can't call handleNotificationAction and no reply
      // message is created when the driver taps Acknowledge.
      const saveResult = await onSave({ _isBatchSave: true, _stagedDeliveries: stagedDeliveriesWithResolvedIds, _ensuredPickups: ensuredPickupRecords });
      createdPatientDeliveries = (saveResult?.createdDeliveries || []).filter((d) => d?.patient_id);
      if (creatorFlowEnsuredPickups.length > 0) {
        window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
          detail: {
            immediate: true,
            freshDeliveries: creatorFlowEnsuredPickups,
            deliveryDate: routeDeliveryDate,
            driverId: stagedDeliveriesWithResolvedIds[0]?.driver_id || routeDriverId,
            triggeredBy: 'ensureDefaultPickupsForDriver'
          }
        }));
      }
    }

    // ── Stops Created notification ─────────────────────────────────────────────
    // Fire-and-forget: any user clicking Done dispatches the "Stops Created" event.
    // No role pre-filtering here — the Message Rules (Rule Builder) own all
    // role-based conditions and recipient selection. Resolves to the Rule Builder
    // event first, falling back to the legacy NotificationTemplate path.
    try {
      if (routeDriverId) {
        // Existing Staged patient deliveries → activated to 'pending' (per getStagedActivationStatus)
        const stagedToPending = deliveriesToUpdate
          .filter((d) => d?.patient_id && d?.status === 'Staged')
          .map((d) => ({ ...d, status: 'pending' }));
        // Newly-created pending patient deliveries — use the REAL created records (with
        // server-assigned ids) from onSave so the Acknowledge push button carries valid
        // delivery_ids. The pre-save objects only have _tempId, which the SW can't forward
        // to handleNotificationAction, so no acknowledgement reply would be created.
        const newPending = createdPatientDeliveries.filter((d) => d?.status === 'pending');
        const notifyDeliveries = [...stagedToPending, ...newPending];
        if (notifyDeliveries.length > 0) {
          const store = stores?.find((s) => s && s.id === notifyDeliveries[0]?.store_id) || null;
          const resolvedDriver = (appUsers || []).find(
            (u) => (u?.user_id || u?.id) === routeDriverId,
          ) || { user_id: routeDriverId };
          // Resolve the ACTING user's own AppUser record (app_roles, user_id)
          // instead of passing the raw platform `currentUser`, which has no
          // app_roles/user_id fields at all. Without this, "User Role Contains
          // Admin" / "Is Dispatcher" rule conditions can't evaluate correctly
          // against who actually clicked Done, and — critically for the
          // self-assign case — dispatchMessageRules' self-action check
          // (actingUserId === driver_id) always sees actingUserId as the bare
          // platform User.id, which happens to still equal the driver's
          // user_id when they're the same person, but the missing app_roles
          // was silently pushing this event to the legacy notifier (no
          // self-suppression at all) whenever the rule conditions failed to
          // match on the empty role data.
          const resolvedDispatcher = (appUsers || []).find(
            (u) => (u?.user_id || u?.id) === currentUser?.id,
          ) || currentUser;
          notifyDispatcherAssignedStops({
            dispatcher: resolvedDispatcher,
            driver: resolvedDriver,
            store,
            deliveries: notifyDeliveries,
            patients,
            appUsers,
          }).catch((e) => console.warn('[DispatcherAssignedStops] notify failed:', e?.message || e));
        }
      }
    } catch (notifyError) {
      console.warn('[DispatcherAssignedStops] notification setup failed:', notifyError?.message || notifyError);
    }

    // CLOSE THE FORM IMMEDIATELY after data is saved, before background operations
    resetBatchSaveDraftState({
      setStagedDeliveries,
      setProjectedDeliveries,
      setHasPendingDeletes,
      setHasChanges,
      hasLoadedPendingRef: hasLoadedPending,
      unblockPredictions,
      setIsLoadingPredictions
    });
    closeBatchFormThenResumeManagers({ handleClearForm, onCancel });

    Promise.resolve().then(async () => {
      try {
        // ONE Square reconcile for the whole batch save: new in_transit COD deliveries
        // (real ids only — _tempId records were never matchable and caused orphan items)
        // plus every updated delivery with COD/payment changes. The backend derives the
        // desired state per delivery; patches carry the just-written batch values.
        const reconcileRecords = [];
        for (const delivery of deliveriesReadyForDB) {
          if (!delivery?.id) continue;
          if (Number(delivery.cod_total_amount_required || 0) > 0 && delivery.patient_id && delivery.driver_id && delivery.status === 'in_transit') {
            reconcileRecords.push({
              deliveryId: delivery.id,
              patch: { status: 'in_transit', cod_total_amount_required: delivery.cod_total_amount_required, patient_name: delivery.patient_name, delivery_date: delivery.delivery_date, store_id: delivery.store_id }
            });
          }
        }
        for (const updated of deliveriesToUpdate) {
          if (!updated?.id) continue;
          const original = allDeliveries?.find(d => d?.id === updated?.id);
          const amountChanged = (original?.cod_total_amount_required || 0) !== (updated?.cod_total_amount_required || 0);
          const paymentsChanged = JSON.stringify(original?.cod_payments || []) !== JSON.stringify(updated?.cod_payments || []);
          if (amountChanged || paymentsChanged) {
            reconcileRecords.push({
              deliveryId: updated.id,
              patch: { status: updated.status, cod_total_amount_required: updated.cod_total_amount_required, cod_payments: updated.cod_payments, cod_payment_type: updated.cod_payment_type, patient_name: updated.patient_name, delivery_date: updated.delivery_date, store_id: updated.store_id }
            });
          }
        }
        if (reconcileRecords.length > 0) syncDeliveriesSquareCod(reconcileRecords);

        // Resume ALL syncs via the unified helper
        try {
          const { smartRefreshManager } = await import('../utils/smartRefreshManager'); smartRefreshManager.restart();
        } catch { /* non-fatal */ }
        try { const { backgroundSyncManager } = await import('../utils/backgroundSyncManager'); backgroundSyncManager.resume(); } catch { /* non-fatal */ }
        try { const { resumeRealtimeSync } = await import('../utils/realtimeSync'); resumeRealtimeSync(); } catch { /* non-fatal */ }
        try { const { exitBatchSilentMode } = await import('../utils/entityMutations'); exitBatchSilentMode(); } catch { /* non-fatal */ }
        setBatchFormSaving(false);

        // Broadcast finalized delivery IDs so all subscribers get a targeted update
        const finalizedIds = [
          ...(deliveriesReadyForDB || []).map(d => d?.id),
          ...(deliveriesToUpdate || []).map(d => d?.id),
        ].filter(Boolean);
        if (finalizedIds.length > 0) {
          window.dispatchEvent(new CustomEvent('deliveriesAffected', {
            detail: { ids: finalizedIds, action: 'batchSaveDone', driverId: routeDriverId, deliveryDate: routeDeliveryDate }
          }));
        }

        const hasOnlyPendingOrStagedChanges = [...deliveriesReadyForDB, ...existingDeliveriesWithTRs]
          .filter(Boolean)
          .every((delivery) => ['pending', 'Staged'].includes(String(delivery?.status || '')));

        const refreshDriverId = routeDriverId || deliveriesReadyForDB.find((delivery) => delivery?.patient_id)?.driver_id || existingDeliveriesWithTRs[0]?.driver_id || formData.driver_id;
        const refreshDeliveryDate = routeDeliveryDate || deliveriesReadyForDB.find((delivery) => delivery?.patient_id)?.delivery_date || existingDeliveriesWithTRs[0]?.delivery_date || formData.delivery_date;

        if (!hasOnlyPendingOrStagedChanges && !(deliveriesToUpdate.length > 0 && newDeliveries.length === 0)) {
          // Only run the full refresh for non-pending structural changes.
          // Pending-only / Staged→Pending transitions are already dispatched by handleBatchSaveDelivery.
          await runCreateBatchRefresh({ refreshDriverId, refreshDeliveryDate });
        }

        // Persist re-sequenced TR# for existing route pending stops that moved in the
        // new sort (distance/address/unit). These were already on the route — without
        // this, only the newly Staged→Pending stops get re-TR'd and existing pending
        // stops keep their old positions. updateDeliveryLocal writes DB + local state
        // so the UI reflects the re-sort immediately; the backend recalc below confirms.
        if (routePendingUpdates.length > 0) {
          await Promise.allSettled(routePendingUpdates.map((u) =>
            updateDeliveryLocal(u.id, { tracking_number: u.tracking_number }, { isBatchOperation: true, skipSmartRefresh: true }).catch(() => null)
          ));
          window.dispatchEvent(new CustomEvent('deliveriesAffected', {
            detail: { ids: routePendingUpdates.map((u) => u.id), action: 'trResequence', driverId: routeDriverId, deliveryDate: routeDeliveryDate }
          }));
        }

        // RESILIENT TAIL (owner report Oct 25 2026 19:48 run): this block previously
        // ran UNGUARDED — an exception ANYWHERE above (a throwing deliveriesUpdated
        // listener, a failed API call) aborted the whole background block and the
        // route-optimization scheduling at the bottom NEVER ran, leaving brand-new
        // future routes with no polylines while the error shipped to RemoteLogEntry
        // as '{}'. Each section now isolates its own failures.
        if (refreshDriverId && refreshDeliveryDate) {
          try {
            await base44.functions.invoke('recalculateTrackingNumbers', {
              driverId: refreshDriverId,
              deliveryDate: refreshDeliveryDate
            }).catch(() => null);

            // Pull the backend-renumbered TR#s into the UI. recalculateTrackingNumbers
            // writes correct sequential TR#s to the DB, but without this refresh the UI
            // keeps showing the pre-recalc values from the earlier runCreateBatchRefresh.
            try {
              const { invalidate, invalidateDeliveriesForDate } = await import('../utils/dataManager');
              invalidate('Delivery');
              invalidateDeliveriesForDate(refreshDeliveryDate);
              window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
                detail: { deliveryDate: refreshDeliveryDate, driverId: refreshDriverId, triggeredBy: 'trRecalc', immediate: true }
              }));
            } catch { /* non-fatal */ }
          } catch (trErr) {
            console.warn('[AddToRoute] TR recalc section failed (non-fatal):', trErr?.message || trErr);
          }

          // CRITICAL: Only queue optimization for structural route changes.
          // Pure staged→pending transitions (deliveriesToUpdate > 0, newDeliveries === 0)
          // must NEVER trigger optimization or polyline regeneration — they don't change
          // the active route and should never show the orange overlay or hit the HERE API.
          // routeStructureChanged already correctly excludes pure Staged->Pending transitions.
          if (routeStructureChanged) {
            requestDeferredOptimization(refreshDriverId, refreshDeliveryDate, true);
          }
        }

        // UNIVERSAL DONE LAST STEP (owner spec Oct 23 2026): after all writes,
        // TR recalc, and the staged in_transit optimization above, finish with the
        // InterStore (ISP/ISD) deferred queue flush AND store pickups added this
        // session (direct-persisted en_route stops that were never staged).
        // NEW-ROUTE TRIGGER (owner report Oct 25 2026): ensured DEFAULT pickups
        // (ensureDefaultPickupsForDriver — runs when the driver had ZERO stops
        // for the date) must reach the optimizer too. They never enter
        // addedPickupRoutes (manual pickups only), and the staged patient stops
        // set no in_transit transition, so a brand-new future route finished
        // Done with NO optimization queued at all — no stop_order, no ETAs, and
        // no planned polylines until someone clicked the optimize FAB by hand.
        // Fire the same deferred path for the ensured-pickup routes so the
        // whole new route (pickup + pending stops) is planned immediately.
        const optimizationRouteKeys = new Set([...defaultPickupDriverDateKeys, ...createdPickupDriverDateKeys]);
        if (createdPickupDriverDateKeys.size > 0) {
          console.warn(`[AddToRoute] Pickup created during save — queuing optimization: ${Array.from(createdPickupDriverDateKeys).map((k) => k.split('__')[0].slice(-6) + '@' + k.split('__')[1]).join(', ')}`);
        }
        const ensuredPickupRoutes = Array.from(optimizationRouteKeys).map((driverDateKey) => {
          const [ensuredDriverId, ensuredDeliveryDate] = driverDateKey.split('__');
          return { driverId: ensuredDriverId, deliveryDate: ensuredDeliveryDate };
        });
        if (ensuredPickupRoutes.length > 0) {
          console.warn(`[AddToRoute] New-route optimization trigger: ${ensuredPickupRoutes.map((r) => `${r.driverId.slice(-6)}@${r.deliveryDate}`).join(', ')}`);
        }
        try {
          runDoneOptimizationLastStep({
            addedPickupRoutes: [...(addedPickupRoutes || []), ...ensuredPickupRoutes]
          }).catch(() => {});
        } catch (optErr) {
          console.warn('[AddToRoute] Done-last-step optimization scheduling failed:', optErr?.message || optErr);
        }

        // OWNER SPEC (Nov 18 2026): the Add to Route form has closed and every
        // background step above has run (staged→pending writes, TR# recalc, refresh,
        // optimization scheduling). Lock the map-cycle FAB into phase 1 for 500ms so
        // the map refits around the route that just gained stops. Deferred one tick so
        // the fresh deliveries have painted before the refit is measured.
        setTimeout(() => {
          try { fabControlEvents.notifyStagedToPendingCompleted(); } catch { /* non-fatal */ }
        }, 250);

        // Stats refresh already fired by handleBatchSaveDelivery (line 572) — removed duplicate.
      } catch (bgError) {
        // remoteLogger JSON-stringifies Error objects to '{}' (message/stack are
        // non-enumerable) — log the extracted text so RemoteLogEntry shows the cause.
        console.error(`⚠️ [AddToRoute] Background operations failed: ${bgError?.stack || `${bgError?.message || bgError}@${(bgError?.stack || '').split('\n')[1] || ''}`}`);
      }
    });
  } catch (err) {
    console.error(`[AddToRoute] ❌ Batch save error: ${describeBatchError(err)}`);
    setError(`Failed to save: ${err.message || 'Unknown error'}`);
    unblockPredictions();
    setIsLoadingPredictions(false);
    // Resume ALL syncs on error
    try { const { smartRefreshManager } = await import('../utils/smartRefreshManager'); smartRefreshManager.restart(); } catch { /* non-fatal */ }
    try { const { backgroundSyncManager } = await import('../utils/backgroundSyncManager'); backgroundSyncManager.resume(); } catch { /* non-fatal */ }
    try { const { resumeRealtimeSync } = await import('../utils/realtimeSync'); resumeRealtimeSync(); } catch { /* non-fatal */ }
    try { const { exitBatchSilentMode } = await import('../utils/entityMutations'); exitBatchSilentMode(); } catch { /* non-fatal */ }
    setBatchFormSaving(false);
  } finally {
    batchSaveLockRef.current = false;
    setIsSaving(false);
  }
}