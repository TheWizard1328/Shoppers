/**
 * stopCardCompletionActions — extracted from useStopCardActions.jsx (Sep 6 2026).
 * Pure code movement, zero behavior change.
 *
 * Owns the terminal + acceptance flows:
 *   - executeAcceptAllStops / handleAcceptAllStops: Accept All batch pipeline
 *     (pauses all sync layers, TR# recalc via performRouteOptimization,
 *     notification-first ordering, dedup first deliveriesUpdated event)
 *   - handleCompleteAction: completion critical path (~37ms — IDB atomic
 *     write, no awaits on non-essential ops) + deferred retro-timing tail
 *   - handleFailureConfirm: fail-with-reason flow
 *   - handleAcceptSingleStop: single-stop accept (lighter TR# recalc path)
 */
import { useCallback } from "react";
import { parseAnyTimestamp } from '../utils/albertaTime';
import { clearPendingBreadcrumbsForDelivery, getPendingBreadcrumbsForDelivery } from './pendingBreadcrumbsStubs';
import { toast } from "sonner";
import { base44 } from "@/api/base44Client";
import { setDriverStatus } from "@/functions/setDriverStatus";
import { smartRefreshManager } from '../utils/smartRefreshManager';
import { syncDeliverySquareCod, syncDeliveriesSquareCod } from '../utils/squareCodSync';
import { updateDeliveryLocal, pauseOfflineMutations, resumeOfflineMutations } from '../utils/offlineMutations';
import { fabControlEvents } from '../utils/fabControlEvents';
import { invalidate } from '../utils/dataManager';
import { invalidateEntityReads, withFreshEntityReads } from '../utils/entityReadCoalescer';
import { generateCompletionTimestamp, calculateRetroactiveStopTiming, computeRetroTimingFallback, shouldUseRegularTiming } from '../utils/timeRoundingHelper';
import { waitForRouteTransitionSettle, getCurrentLocalTimeString } from "./stopCardActionHelpers";
import { appendBoundaryBreadcrumbPoints } from '../utils/breadcrumbBoundaryPoints';
import { runAcceptAllBatchPipeline } from '../utils/acceptAllBatchPipeline';
import { getCyclingMarkerDisplayInfo } from '../utils/deliveryTypeUtils';
import { resolveCyclingLoopAnchor, resolveAcceptedStopStart } from '../utils/cyclingAcceptAnchor';
import { runWithDeliveryActionLock } from '../utils/deliveryActionLock';
import { pauseOfflineSync, resumeOfflineSync } from '../utils/offlineSync';
import { pauseRealtimeSync, resumeRealtimeSync } from '../utils/realtimeSync';
import { backgroundSyncManager } from '../utils/backgroundSyncManager';
import { performRouteOptimization } from '../utils/routeOptimizationCoordinator';
import { getAutoCyclingTargets } from '../utils/autoCyclingMode';
import { recalculateTrackingNumbersLocal, applyTrackingNumberUpdates } from '../utils/recalculateTrackingNumbersLocal';
import { notifyDriverCompleted, notifyDriverFailed } from "../utils/deliveryMessaging";
import { notifyDriverAcceptedStops } from "../deliveries/driverAcceptedStopsNotifier";
import { updatePreferredTravelMode, normalizeTravelMode } from '../dashboard/travelModeHelpers';
import { dispatchStopCardActionCollapse } from '../utils/stopCardCollapseManager';
import { lockDeliveryFields, unlockDeliveryFields } from '../utils/completionLockout';
import { isDriverWithinStoreRange } from './afterHoursProximityCheck';
import { recordStopCompletionGpsFix } from '../utils/stopCompletionGpsFix';
import { promptInterStoreDropoff } from './interStoreDropoffPrompt';
import { promptDmrReturn } from './dmrReturnPrompt';
import { isDmrPickupStop } from '../utils/dmrDelivery';
import {
  queueConsolidateBreadcrumbs,
  shouldRefreshRemainingEtas,
  hasDebitOrCreditCod,
  resolveTravelDistFallback,
} from './stopCardActionStatusHelpers';
import { resolveDeliveryCompanyId } from '@/components/utils/deliveryIdentity';

export function useStopCardCompletionActions({
  // ── Route / context ──
  allDeliveries,
  pendingPickups,
  appUsers,
  currentUser,
  currentDriverAppUser,
  safeDriver,
  currentPreferredTravelMode,
  delivery,
  displayName,
  drivers,
  patient,
  patients,
  store,
  stores,
  isPickup,
  isExpanded,
  userHasRole,
  params,
  // ── COD state ──
  codPayments,
  setCodPayments,
  hasCODRequired,
  codTotalRequired,
  onCODUpdate,
  // ── Config / helpers ──
  FINISHED_STATUSES,
  localDeviceTodayStr,
  localNowParts,
  updateDeliveriesLocally,
  forceRefreshDriverDeliveries,
  onDriverStatusChange,
  onClick,
  // ── Shared hook handlers ──
  blockCardToggle,
  collapseDriverStopCards,
  ensureDriverOnline,
  executeTerminalAction,
  resetActionLocks,
  triggerCoolerLogIfNeeded,
  // ── Locks / flags ──
  completeTapLockRef,
  isCompleting,
  setIsCompleting,
  isFailing,
  setIsFailing,
  isGlobalCompleteLocked,
  isGlobalRestartLocked,
  isProcessingBackground,
  setIsProcessingBackground,
  setIsAcceptingAll,
  setIsEntityUpdating,
  // ── Failure dialog state ──
  pendingFailureStatus,
  setPendingFailureStatus,
  setShowFailureReasonDialog,
  setShowInterStoreDialog,
  setInterStoreMatch,
  setShowDmrDialog,
}) {
  // Single-broadcast helper for the Accept All silent commit (Oct 13 2026).
  // Writes the route_commit marker user-scoped so exactly ONE WS event reaches
  // other devices; receivers fetch the driver's finished route on sight.
  const _fireRouteCommitMarker = (committedCount = 0) => {
    (async () => {
      try {
        const markerData = {
          route_commit_at: new Date().toISOString(),
          route_commit_count: committedCount
        };
        // Pre-write the marker fields to IDB so the content-aware self-echo
        // check (echoGuard) sees matching content and suppresses our own echo.
        try {
          const { offlineDB } = await import('../utils/offlineDatabase');
          const [existing] = await offlineDB.getByIds(offlineDB.STORES.DELIVERIES, [delivery.id]).catch(() => []);
          if (existing) await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, [{ ...existing, ...markerData }]).catch(() => {});
        } catch (_) {}
        if (!window.__localDeliveryWrites) window.__localDeliveryWrites = new Map();
        window.__localDeliveryWrites.set(delivery.id, Date.now() + 30 * 1000); // suppress own echo
        await base44.entities.Delivery.update(delivery.id, markerData);
        console.log(`[AcceptAll] route-commit marker broadcast (${committedCount} records committed silently)`);
      } catch (mErr) {
        console.warn('[AcceptAll] route-commit marker write failed:', mErr?.message || mErr);
      }
    })();
  };

  // OWNER SPEC (Oct 23 2026): the Assign All path must reactivate inactive
  // patients whose stops are being transitioned. Flip status 'inactive' -> 'active'
  // ONLY if the patient is STILL inactive at write time — fresh IDB re-read right
  // before the write, so a newer status set on another device is never stomped.
  const reactivateInactivePatientsForTransitions = useCallback(async (transitionedDeliveries) => {
    const patientIds = [...new Set((transitionedDeliveries || []).map((d) => d?.patient_id).filter(Boolean))];
    for (const patientId of patientIds) {
      try {
        const { offlineDB } = await import('../utils/offlineDatabase');
        const existingPatient = await offlineDB.getById(offlineDB.STORES.PATIENTS, patientId).catch(() => null);
        if (!existingPatient || existingPatient.status !== 'inactive') continue;
        const { updatePatientLocal } = await import('../utils/offlineMutations');
        await updatePatientLocal(patientId, { status: 'active' });
        console.warn(`[AssignAll] reactivated inactive patient: ${existingPatient.full_name || patientId}`);
      } catch (err) {
        console.warn('[AssignAll] patient reactivation failed (non-fatal):', err?.message || err);
      }
    }
  }, []);

  const executeAcceptAllStops = useCallback(async () => {
    setIsAcceptingAll(true);
    const { driverLocationPoller } = await import('../utils/driverLocationPoller');
    driverLocationPoller.pause();
    smartRefreshManager.pause();
    backgroundSyncManager.pause();
    pauseRealtimeSync();
    let pickupNoteData = null;
    try {
      setIsEntityUpdating(true);
      // STAGE TIMINGS (owner question Nov 5 2026: 'I have had no issues accepting even 15 stops
      // in under 5 seconds before'). No more guessing: every accept run records elapsed ms at
      // each stage so the next slow run names the stage instead of blaming the whole pass.
      const _accT0 = Date.now();
      const _accMarks = [];
      const _accMark = (label) => { _accMarks.push(`${label} ${Date.now() - _accT0}ms`); };

      // ── Pre-flight: scope to pending stops for this store/driver/date ────────
      const scopedPendingDeliveries = (allDeliveries || []).filter(
        (item) => item &&
          item.driver_id === delivery.driver_id &&
          item.delivery_date === delivery.delivery_date &&
          item.status === 'pending' &&
          item.store_id === delivery.store_id
      );
      if (scopedPendingDeliveries.length === 0) {
        toast.error('No pending stops for this store.');
        return;
      }

      // OWNER SPEC (Oct 23 2026): fire-and-forget — patients whose stops are
      // being transitioned by Assign All come off 'inactive' (guarded re-read
      // inside; never blocks the accept path).
      reactivateInactivePatientsForTransitions(scopedPendingDeliveries);

      const isDriverAction = userHasRole(currentUser, 'driver') && delivery.driver_id === currentUser.id;

      // Map/FAB setup (non-blocking)
      const currentMapPhase = window.__currentMapViewPhase || 1;
      if (currentMapPhase !== 1) {
        fabControlEvents.notifyAcceptAllClicked();
        const storeLat = Number(store?.latitude);
        const storeLon = Number(store?.longitude);
        if (Number.isFinite(storeLat) && Number.isFinite(storeLon)) {
          fabControlEvents.notifyPhaseTwoTempUnlock();
          window.dispatchEvent(new CustomEvent('centerMapOnStore', { detail: { lat: storeLat, lng: storeLon, radiusKm: 3 } }));
        }
      }

      // NOTE: routeOptimizationStarted is fired by the coordinator itself — do NOT fire it here
      // or the KITT bar gets two "start" events and never clears on the single "complete".
      window.dispatchEvent(new CustomEvent('pendingStopsProcessingStarted', { detail: { source: 'accept_all', driverId: delivery.driver_id, deliveryDate: delivery.delivery_date } }));

      // ── STEP 0: Cycling mode dialog (driver-only, blocks until user confirms/cancels) ──
      // Opens FIRST so the driver can select cycling stops before any pending → in_transit
      // transition. The dialog sets transport_mode='cycling' on selected stops and
      // transport_mode='driving' on the rest, then suppresses its own optimization.
      // Accept All's Step 4 optimizer handles the full route after the transition.
      const driverAppUser = appUsers.find(u => u?.user_id === delivery.driver_id);
      const isCyclingMode = String(driverAppUser?.preferred_travel_mode || '').toLowerCase() === 'cycling';
      const cyclingDialogRan = !!(isDriverAction && isCyclingMode);
      if (cyclingDialogRan) {
        await new Promise(resolve => {
          // LEAK FIX (Oct 22 2026, owner-approved perf fix 1): the waiter only
          // unregistered from the dialog-done event. If the cycling dialog never
          // opened (unmounted hook, guard) the listener stayed on window forever
          // and Accept All hung. 120s safety releases both.
          let safety = null;
          const onDone = () => {
            window.removeEventListener('cyclingModeDialogDone', onDone);
            if (safety) clearTimeout(safety);
            resolve();
          };
          window.addEventListener('cyclingModeDialogDone', onDone);
          safety = setTimeout(() => {
            console.warn('[CyclingMode] dialog never signalled done within 120s — releasing waiter');
            window.removeEventListener('cyclingModeDialogDone', onDone);
            resolve();
          }, 120 * 1000);
          window.dispatchEvent(new CustomEvent('openCyclingModeDialog', {
            detail: { deliveryDate: delivery.delivery_date, fromAcceptAll: true }
          }));
        });
      }

      // ── STEP 1: Transition pending → in_transit ───────────────────────────────
      const now = new Date();
      const startMins = now.getHours() * 60 + now.getMinutes() + 5;
      const deliveryTimeStart = `${String(Math.floor(startMins / 60) % 24).padStart(2, '0')}:${String(startMins % 60).padStart(2, '0')}`;
      const currentLocalTime = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

      const { stagedChangedDeliveries, finalOfflineUpdates, codBatch } = await runAcceptAllBatchPipeline({
        triggerDelivery: delivery,
        allDeliveries,
        stores,
        patients,
        currentLocalTime,
        deliveryTimeStart,
        updateDeliveriesLocally,
        localDeviceTodayStr,
      });
      _accMark('pipeline');

      // ── STEP 2: Confirm transition complete — update UI optimistically ─────────
      const transitionedIds = new Set([
        ...(stagedChangedDeliveries || []).map(d => d?.id),
        ...(finalOfflineUpdates || []).map(d => d?.id),
      ].filter(Boolean));

      // Suppress WebSocket echoes for all transitioned deliveries
      const ECHO_EXPIRY = Date.now() + 120 * 1000;  // 120s — covers full 90s coordinator timeout + WS round-trip
      if (!window.__localDeliveryWrites) window.__localDeliveryWrites = new Map();
      for (const id of transitionedIds) window.__localDeliveryWrites.set(id, ECHO_EXPIRY);

      // CRITICAL: Lock transitioned fields against WS reversion. During Accept All,
      // the pending→in_transit transition + stop_order + tracking_number are all
      // written locally before the server confirms them. Stale WS echoes carrying
      // status='pending' or old stop_order would revert the optimistic UI state,
      // causing pending stops to reappear in the pickup card or duplicate
      // isNextDelivery flags. The 90s TTL covers the full coordinator timeout.
      for (const id of transitionedIds) {
        lockDeliveryFields(id, ['status', 'isNextDelivery', 'stop_order', 'tracking_number', 'delivery_time_start'], 90000, {
        status: 'in_transit', isNextDelivery: false,
      });
      }

      // Merge transitioned deliveries into allDeliveries for optimizer
      const transitionedMap = new Map();
      for (const d of [...(stagedChangedDeliveries || []), ...(finalOfflineUpdates || [])]) {
        if (d?.id) transitionedMap.set(d.id, d);
      }

      // ── STEP 1b: Auto-cycling sweep (owner rule, Oct 13 2026) ────────────────
      // If this driver+date has an ACTIVE cycling end marker, every transitioning
      // patient delivery inside the cycling range (the same 50 km window the
      // cycling dialog uses) flips to transport_mode='cycling' BEFORE the Step 4
      // optimizer runs, so the engine's bicycle sequencing includes it. The
      // coordinator writes transport_mode in its bulk commit, so this lands in
      // IDB + server atomically with stop_order/ETA/polylines.
      // SKIPPED when the cycling dialog ran above — an explicit driver selection
      // (or deselection) always beats auto-assignment.
      if (!cyclingDialogRan) {
        try {
          const autoTargets = getAutoCyclingTargets({
            deliveries: scopedAllDeliveries,
            targets: [...transitionedMap.values()],
            patients
          });
          for (const t of autoTargets) {
            t.transport_mode = 'cycling';
            console.log(`[AcceptAll] auto-cycling: ${t.patient_name || t.patient_id} within range of active cycling end marker`);
          }
        } catch (_) {}
      }

      // CRITICAL: Scope to this driver+date ONLY. Passing all-drivers allDeliveries
      // to the engine causes O(n²) array ops (Maps/finds over 200+ records) that
      // block the main thread long enough to trigger "Page Unresponsive".
      // The coordinator already has global collision-detection for TR# via recalcTrackingNumbers.
      const scopedAllDeliveries = (allDeliveries || []).filter(
        d => d && d.driver_id === delivery.driver_id && d.delivery_date === delivery.delivery_date
      );
      const scopedIds = new Set(scopedAllDeliveries.map(d => d?.id).filter(Boolean));
      const fullDeliveriesForOptimizer = [
        ...scopedAllDeliveries.map(d => transitionedMap.get(d?.id) || d),
        ...[...(stagedChangedDeliveries || []), ...(finalOfflineUpdates || [])].filter(
          d => d?.id && !scopedIds.has(d.id)
        ),
      ];

      window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
        detail: {
          triggeredBy: 'acceptAll',
          driverId: delivery.driver_id,
          deliveryDate: delivery.delivery_date,
          preserveLocalState: true,
          freshDeliveries: [...transitionedMap.values()],
          alreadyOptimized: false,
          trustIsNextDelivery: false,
        }
      }));
      window.dispatchEvent(new CustomEvent('pendingToInTransit', { detail: { driverId: delivery.driver_id, deliveryDate: delivery.delivery_date } }));
      invalidate('Delivery');

      // ── STEP 2b: Prepare the accepted-stops notification (SEND IS DEFERRED) ───
      // OWNER SPEC (Nov 8 2026): the in-app message + push must list the stops in
      // the NEW route order, so they are sent AFTER optimization (STEP 5.7) with
      // the optimized stop_order. Sending here listed the pre-optimization order,
      // which put same-address stops apart from each other.
      const _acceptedNotifyDeliveries = stagedChangedDeliveries.filter(d => transitionedIds.has(d?.id));

      // ── STEP 3b: Square COD reconcile (fire-and-forget, does not block optimizer) ──
      // One backend call: the reconciler reads the authoritative DB records (already
      // committed server-side above) and creates/updates all missing items in a SINGLE
      // Square batch-upsert — no per-item catalog scans, no client-supplied amounts.
      if (codBatch.length > 0) {
        // PATCH REQUIRED (Sep 14 2026): STEP 3b fires BEFORE the coordinator's
        // bulkUpdateDeliveries commits status='in_transit' server-side — the DB
        // records are still 'pending' at this moment. The reconciler reads those
        // records authoritatively, and its business rule is pending + COD > 0 =
        // 'remove' — so bare IDs made it queue a REMOVAL instead of creating the
        // catalog items. Send the just-written cod fields as a patch (the designed
        // mechanism for records whose DB write hasn't propagated) so the desired
        // state resolves to 'want' regardless of commit timing.
        syncDeliveriesSquareCod(codBatch.map((c) => ({
          deliveryId: c.deliveryId,
          patch: {
            status: 'in_transit',
            cod_total_amount_required: c.codAmount,
            patient_name: c.patientName,
            delivery_date: c.deliveryDate,
            store_id: c.storeId
          }
        })));
      }

      // Write pickup route summary note — DEFERRED to after optimization (Step 7).
      // CRITICAL: This was previously fired BEFORE the coordinator (Step 3b), which meant
      // the server write triggered a WS echo carrying a server record with NO stop_order/TR#
      // (optimization hadn't run yet). If the coordinator took >30s, the echo suppression
      // expired and the stale echo overwrote the optimized IDB data. Moving it here ensures
      // the server record already has stop_order/TR# when the notes write fires, so even
      // an unsuppressed echo carries the correct optimized data.
      pickupNoteData = (() => {
        try {
          const totalCount = scopedPendingDeliveries.length;
          const ispCount = scopedPendingDeliveries.filter(d => String(d?.delivery_id || '').toUpperCase().startsWith('ISP') || String(d?.delivery_notes || '').toLowerCase().includes('(ips)')).length;
          const isdCount = scopedPendingDeliveries.filter(d => String(d?.delivery_id || '').toUpperCase().startsWith('ISD') || String(d?.delivery_notes || '').toLowerCase().includes('(isd)')).length;
          const codItems = scopedPendingDeliveries.filter(d => Number(d?.cod_total_amount_required || 0) > 0);
          const codTotal = codItems.reduce((s, d) => s + Number(d.cod_total_amount_required || 0), 0);
          const oversizedCount = scopedPendingDeliveries.filter(d => d?.oversized === true).length;
          const fridgeCount = scopedPendingDeliveries.filter(d => d?.fridge_item === true).length;
          const noteLines = [`Deliveries: ${totalCount}`];
          if (ispCount > 0 || isdCount > 0) noteLines.push(`ISP: ${ispCount} ISD: ${isdCount}`);
          if (codItems.length > 0) noteLines.push(`COD's: ${codItems.length} - $${codTotal.toFixed(2)}`);
          if (oversizedCount > 0) noteLines.push(`Oversized: ${oversizedCount}`);
          if (fridgeCount > 0) noteLines.push(`Fridge: ${fridgeCount}`);
          const summaryNote = noteLines.join('\n');
          const existingNotes = delivery.delivery_notes && delivery.delivery_notes !== 'No driver notes' ? delivery.delivery_notes : '';
          const updatedNotes = existingNotes ? `${existingNotes}\n${summaryNote}` : summaryNote;
          return updatedNotes;
        } catch (_) { return null; }
      })();

      // ── STEP 3c: TRANSITION BEFORE OPTIMIZATION (owner directive Nov 5 2026) ──
      // "I want to make sure that these stops have transitioned before any
      // optimization happens."
      //
      // OWNER DIRECTIVE (Dec 14 2026): "prior to transitioning the stops we need to
      // first count how many stops need to be transitioned and make sure that prior
      // to Route optimization and poly lining that all the stops have transitioned
      // even if we have to retry any that have failed so that all end up
      // transitioning before optimization."
      //
      // So the order is: count → write → verify → retry only the stragglers →
      // verify again, and give up only on a stop CONFIRMED still pending. Two
      // traps this closes:
      //  (1) the old single verification read aborted the ENTIRE accept when one
      //      stop read back pending. On Dec 14 2026 that left Sharuk's Kingsway
      //      route with no optimization and no polyline at all even though 8 of 9
      //      stops had transitioned fine;
      //  (2) a batch read can come back partial (one row for a 31-row day, logged
      //      13 times in 23h on that same device), so a stop MISSING from the read
      //      is never counted as pending — it is re-read on its own by id.
      if (transitionedIds.size > 0) {
        const transitionIds = [...transitionedIds];
        const expectedCount = transitionIds.length;
        const TRANSITION_ATTEMPTS = 3;
        const statusOf = (row) => String(row?.status || '').toLowerCase();

        const writeTransitions = async (ids) => {
          try {
            const res = await base44.functions.invoke('bulkUpdateDeliveries', {
              updates: ids.map((id) => ({ id, data: { status: 'in_transit' } })),
              silent: true,
            });
            const payload = res?.data || res || {};
            const failed = Array.isArray(payload?.failedIds) ? payload.failedIds : [];
            if (failed.length > 0) {
              console.error(`[AcceptAll] transition rejected for ${failed.length}/${ids.length} stop(s): ${failed.join(', ')}`);
            }
            return failed;
          } catch (err) {
            console.error('[AcceptAll] transition commit failed:', err?.message || err);
            return ids;
          }
        };

        // One batch read, then an individual re-read for anything the batch did not
        // return, so a partial read can never masquerade as a failed transition.
        const readTransitionStates = async (ids) => {
          const byId = new Map();
          // OWNER REPORT Dec 14 2026 (nine Callingwood stops aborted as "still
          // pending" 4s after the server had them in_transit): the write above
          // goes through a backend function, which the entity read cache does
          // not see, so this verification reused a pre-write entry and every
          // retry re-read it inside the 4s TTL. Clear the read cache first so
          // each attempt asks the server for the real status.
          invalidateEntityReads();
          try {
            const rows = await base44.entities.Delivery.filter({ id: { $in: ids } });
            for (const row of (Array.isArray(rows) ? rows : [])) {
              if (row?.id) byId.set(row.id, row);
            }
          } catch (err) {
            console.warn('[AcceptAll] transition verification read failed:', err?.message || err);
          }
          for (const id of ids) {
            if (byId.has(id)) continue;
            try {
              const one = await base44.entities.Delivery.filter({ id });
              const row = Array.isArray(one) ? one[0] : one;
              if (row?.id) byId.set(row.id, row);
            } catch (_) { /* stays unreadable for this attempt */ }
          }
          return byId;
        };

        let stillPending = [];
        let unreadable = [];
        for (let attempt = 1; attempt <= TRANSITION_ATTEMPTS; attempt++) {
          const retryIds = [...stillPending, ...unreadable];
          if (attempt > 1 && retryIds.length > 0) {
            console.warn(`[AcceptAll] retrying ${retryIds.length} stop(s) that did not confirm: ${retryIds.join(', ')}`);
            await writeTransitions(retryIds);
          }
          const byId = await withFreshEntityReads(() => readTransitionStates(transitionIds));
          stillPending = [];
          unreadable = [];
          for (const id of transitionIds) {
            const row = byId.get(id);
            if (!row) { unreadable.push(id); continue; }
            if (statusOf(row) === 'pending') stillPending.push(id);
          }
          console.log(`[AcceptAll] transition attempt ${attempt}/${TRANSITION_ATTEMPTS} — ${expectedCount} to move, ${stillPending.length} still pending, ${unreadable.length} unreadable`);
          if (stillPending.length === 0 && unreadable.length === 0) break;
          if (attempt < TRANSITION_ATTEMPTS) {
            await new Promise((resolve) => setTimeout(resolve, attempt === 1 ? 700 : 1500));
          }
        }

        if (stillPending.length > 0) {
          console.error(`[AcceptAll] ${stillPending.length}/${expectedCount} stop(s) still pending after ${TRANSITION_ATTEMPTS} attempts — aborting before optimization: ${stillPending.join(', ')}`);
          toast.error(`Stops did not all transition to Accepted (${stillPending.length} of ${expectedCount}). Nothing was optimized — try Accept All again.`);
          return;
        }
        if (unreadable.length > 0) {
          // Every readable stop is in_transit and the writes were retried; an
          // unreadable record must not cost the driver his route the way the old
          // single read did, so optimization proceeds and the read is logged.
          console.warn(`[AcceptAll] ${unreadable.length} stop(s) could not be re-read after ${TRANSITION_ATTEMPTS} attempts — optimizing because every readable stop is in_transit: ${unreadable.join(', ')}`);
        } else {
          console.log(`[AcceptAll] all ${expectedCount} stop(s) confirmed in_transit — optimizing next`);
        }
      }

      // ── STEP 3d: THE PICKUP IS NEXT WHEN THE FLAG GOT CLEARED (owner Dec 14 2026) ──
      // "if the next delivery flag somehow got cleared the rule should be that
      // through the accept all path it's the pickup that's getting its deliveries
      // accepted that needs to be the next delivery." An accept that used to abort
      // left the route with no next stop at all, so the current leg had no target
      // and the polyline had nothing to draw to (Sharuk's Kingsway route, Dec 14).
      // Before optimizing, if nothing incomplete carries the flag, the trigger
      // pickup takes it; if the pickup itself is already finished, the first
      // incomplete stop does, so a route is never left without a next stop.
      try {
        const TERMINAL_SET = new Set(['completed', 'failed', 'cancelled']);
        const isTerminalRow = (d) => TERMINAL_SET.has(String(d?.status || '').toLowerCase());
        const routeRows = (fullDeliveriesForOptimizer || []).filter((d) => d && d.id);
        const flaggedLive = routeRows.filter((d) => d.isNextDelivery === true && !isTerminalRow(d));
        if (flaggedLive.length === 0) {
          const orderOf = (d) => (Number.isFinite(Number(d?.stop_order)) ? Number(d.stop_order) : Infinity);
          const pickupRow = routeRows.find((d) => String(d.id) === String(delivery?.id)) || null;
          const firstIncomplete = routeRows
            .filter((d) => !isTerminalRow(d))
            .sort((a, b) => orderOf(a) - orderOf(b))[0] || null;
          const elected = (pickupRow && !isTerminalRow(pickupRow)) ? pickupRow : firstIncomplete;
          if (elected) {
            const losers = routeRows.filter((d) => d.isNextDelivery === true && d.id !== elected.id);
            for (const d of routeRows) d.isNextDelivery = d.id === elected.id;
            console.log(`[AcceptAll] route had no next stop — elected ${elected.id === pickupRow?.id ? 'the pickup' : 'the first incomplete stop'} ${elected.id} (order ${elected.stop_order ?? '?'})`);
            try {
              const { offlineDB } = await import('../utils/offlineDatabase');
              await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, [
                { ...elected, isNextDelivery: true },
                ...losers.map((d) => ({ ...d, isNextDelivery: false, next_flag_owner: null })),
              ]).catch(() => {});
            } catch (_) { /* best-effort local write */ }
            try {
              // Written straight through bulkUpdateDeliveries: the transition locks
              // pin isNextDelivery=false for 90s, so the silent-commit helper would
              // drop this claim as a "stale stomp".
              const { buildFlagOwnerStamp } = await import('../utils/nextFlagOwnership');
              const stamp = buildFlagOwnerStamp();
              await base44.functions.invoke('bulkUpdateDeliveries', {
                updates: [
                  { id: elected.id, data: { isNextDelivery: true, next_flag_owner: stamp } },
                  ...losers.map((d) => ({ id: d.id, data: { isNextDelivery: false, next_flag_owner: null } })),
                ],
                silent: true,
              });
            } catch (err) {
              console.warn('[AcceptAll] next-stop claim write failed (optimizer commit will still order the route):', err?.message || err);
            }
          }
        }
      } catch (err) {
        console.warn('[AcceptAll] next-stop election skipped:', err?.message || err);
      }

      // ── STEP 4: Route optimization + polyline generation ─────────────────────
      // Uses same client-side engine as the manual FAB — should be ~same speed.
      const driverLat = Number(driverAppUser?.current_latitude);
      const driverLon = Number(driverAppUser?.current_longitude);
      const currentLocation = Number.isFinite(driverLat) && Number.isFinite(driverLon) ? { lat: driverLat, lon: driverLon } : null;

      // The 90 s watchdog must be CANCELLED when the optimizer wins: it used to
      // stay armed, so every Accept All logged a false "timed out after 90s"
      // error 90 s later even with the optimizer finishing in ~3 s.
      let _accTimeoutHandle = null;
      const coordResult = await Promise.race([
        performRouteOptimization({
          driverId: delivery.driver_id,
          deliveryDate: delivery.delivery_date,
          currentLocation,
          deliveries: fullDeliveriesForOptimizer,
          patients,
          stores,
          appUsers,
          source: 'accept_all',
          // OWNER RULE (Nov 30 2026): Accept All is the ONLY path allowed to
          // write delivery start times onto pending stops.
          allowPendingStartWrite: true,
          bypassDriverStatus: true,
          recalcTrackingNumbers: true,   // TR# computed inside coordinator, merged atomically with stop_order
          recalcTrackingStoreId: delivery.store_id,  // Only WRITE TR#s for this store — see all for collision detection
          skipServerWrite: true, // The caller commits ONE merged update set (Step 5.5) — single broadcast
        }).catch(err => { console.error('❌ [AcceptAll] optimizer threw:', err?.message || err); return null; }),
        new Promise(resolve => {
          _accTimeoutHandle = setTimeout(() => {
            console.error(`⏱️ [AcceptAll] optimizer timed out after 90s — stages: ${_accMarks.join(' | ')}`);
            resolve(null);
          }, 90000);
        }),
      ]).finally(() => {
        if (_accTimeoutHandle) { clearTimeout(_accTimeoutHandle); _accTimeoutHandle = null; }
      });

      _accMark('optimizer');
      console.warn(`[AcceptAll][timing] ${_accMarks.join(' | ')}`);
      if (coordResult && coordResult.success === false) {
        toast.error(`Route optimization failed: ${coordResult.error || 'unknown'}. Stop order may not be optimized.`);
      } else if (!coordResult) {
        toast.error('Route optimization encountered an error. Stop order may not be optimized.');
      }

      // ── STEP 5: TR#s already handled by coordinator (recalcTrackingNumbers: true) ──
      // The coordinator merged TR#s into the same bulkUpdateDeliveries write as stop_order —
      // atomic, no race, no separate server round-trip. freshDeliveries already has correct TR#s.
      const optimizedDeliveries = Array.isArray(coordResult?.freshDeliveries) ? coordResult.freshDeliveries : [];
      const finalDeliveries = optimizedDeliveries.length > 0
        ? (() => {
            const optMap = new Map(optimizedDeliveries.map(d => [d.id, d]));
            return (fullDeliveriesForOptimizer || []).map(d => optMap.get(d?.id) || d);
          })()
        : fullDeliveriesForOptimizer;

      // ── STEP 5.7: Accepted-stops notification, in the NEW route order ────────
      // A same-address pair must read together, so the list is sorted by the
      // optimized stop_order (the value the coordinator just produced), never by
      // the pre-optimization order. Falls back to the original record when the
      // optimizer returned nothing.
      try {
        if (_acceptedNotifyDeliveries.length > 0) {
          const _optOrder = new Map((optimizedDeliveries || []).map(d => [String(d?.id), d]));
          const _orderOf = (d) => {
            const o = _optOrder.get(String(d?.id)) || d || {};
            const n = Number(o?.stop_order);
            return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
          };
          const notifyDeliveries = [..._acceptedNotifyDeliveries].sort((a, b) => {
            const d = _orderOf(a) - _orderOf(b);
            if (d !== 0) return d;
            return String(a?.id || '').localeCompare(String(b?.id || ''));
          });
          // Credit the ASSIGNED driver in the notification — when an admin accepts
          // on behalf of a driver, the message must say the DRIVER accepted the
          // stops, not the admin who clicked the button.
          const assignedDriverUser = appUsers.find(u => u?.user_id === delivery.driver_id) || driverAppUser || currentUser;
          // Route through the Rule Builder (MessageRule "+Stops Accepted+",
          // event driver_accepted) with legacy fallback. The actor's role keys
          // rule conditions; the credited driver is the ASSIGNED driver.
          notifyDriverAcceptedStops({
            actor: currentUser,
            driver: assignedDriverUser,
            store,
            appUsers,
            deliveries: notifyDeliveries,
            pendingCount: notifyDeliveries.length,
          }).catch(() => {});
        }
      } catch (_) {}

      // ── STEP 5.5: SINGLE merged server commit (owner rule, Oct 5 2026) ──────
      // The coordinator deferred its server write (skipServerWrite). Merge its
      // writeBatch (stop_order, TR#s, ETAs, polylines, statuses, isNextDelivery)
      // with the staged Accept-All transitions (status + delivery_time_start/end
      // resolved by the pipeline — INCLUDING the Oct 2 rule: a delivery whose own
      // start is EARLIER than its patient's window start gets RAISED to the
      // patient's start). ONE user-scoped bulkUpdateDeliveries = the single
      // WebSocket broadcast other devices receive.
      //
      // This closes a real gap: the engine's writeBatch only carries
      // delivery_time_start for PENDING stops, so the raised start landed in IDB
      // but never on the server — other devices and any refresh kept the old
      // earlier start.
      const _acceptAllWriteBatch = Array.isArray(coordResult?.optimizeData?.writeBatch) ? coordResult.optimizeData.writeBatch : [];
      const _mergedAcceptAllMap = new Map();
      for (const w of _acceptAllWriteBatch) {
        if (w?.id && w.data) _mergedAcceptAllMap.set(w.id, { ...w.data });
      }
      for (const d of (stagedChangedDeliveries || [])) {
        if (!d?.id) continue;
        const existing = _mergedAcceptAllMap.get(d.id) || {};
        _mergedAcceptAllMap.set(d.id, {
          ...existing,
          status: existing.status || 'in_transit',
          delivery_time_start: d.delivery_time_start,
          ...(d.delivery_time_end ? { delivery_time_end: d.delivery_time_end } : {}),
          ...(existing.delivery_time_eta ? {} : { delivery_time_eta: d.delivery_time_eta }),
        });
      }
      // Fold the pickup summary notes into the SAME commit — the separate notes
      // server write (Step 7b) was an extra WS wave after the route commit.
      if (pickupNoteData) {
        const _noteBase = _mergedAcceptAllMap.get(delivery.id) || {};
        _mergedAcceptAllMap.set(delivery.id, { ..._noteBase, delivery_notes: pickupNoteData });
      }
      const mergedServerUpdates = Array.from(_mergedAcceptAllMap.entries()).map(([id, data]) => ({ id, data }));
      // SILENT commit (owner rule Oct 13 2026): silent service-role writes emit
      // NO WebSocket events, so other devices never watch the route build one
      // stop at a time. One route_commit marker write (Step 5.6) is the single
      // broadcast; receivers fetch the finished route once.
      const serverCommitPromise = mergedServerUpdates.length > 0
        ? base44.functions.invoke('bulkUpdateDeliveries', { updates: mergedServerUpdates, silent: true })
            .then(() => {
              console.log(`[AcceptAll] Step 5.5 — silent merged commit: ${mergedServerUpdates.length} update(s) (no WS events)`);
              return true;
            })
            .catch(async (e) => {
              console.warn('[AcceptAll] Step 5.5 silent commit failed, retrying in silent chunks:', e?.message || e);
              // Chunked re-invokes stay silent — direct user-scoped Delivery.update
              // calls would re-create the per-stop WS broadcast storm.
              const CHUNK = 20; let okCount = 0;
              for (let i = 0; i < mergedServerUpdates.length; i += CHUNK) {
                const chunk = mergedServerUpdates.slice(i, i + CHUNK);
                try {
                  const r = await base44.functions.invoke('bulkUpdateDeliveries', { updates: chunk, silent: true });
                  okCount += typeof r?.updatedCount === 'number' ? r.updatedCount : chunk.length;
                } catch (_) {}
              }
              console.warn(`[AcceptAll] Step 5.5 fallback commit: ${okCount}/${mergedServerUpdates.length} landed`);
              return okCount === mergedServerUpdates.length;
            })
        : Promise.resolve(true);

      // ── RELEASE THE LOCAL LOCKS AFTER THE COMMIT (owner report Nov 5 2026) ──
      // "after the route optimization and polyline generation what my phone was
      // showing is not what my tablet was showing ... I had to hit the manual
      // refresh spinner". The accepting device pins status / stop_order /
      // tracking_number / isNextDelivery for 90s (echo + reversion protection).
      // Those locks also REJECT the authoritative post-commit pull, so the
      // initiator kept its own optimistic view while every other device took the
      // server's real one. Once the merged commit resolves, the server is the
      // source of truth, so release the pins and clear the echo suppression for
      // exactly the stops this run committed — the deferred refresh can then
      // land, and nothing is reverted mid-flight any more.
      try {
        serverCommitPromise.then((committed) => {
          if (!committed) return;
          for (const id of transitionedIds) {
            try { unlockDeliveryFields(id); } catch (_) {}
            try { window.__localDeliveryWrites?.delete(id); } catch (_) {}
          }
        });
      } catch (_) {}

      // ── STEP 6: In-app message + push notification with updated TR#s ─────────
      // NOTE: Notifications were already sent in STEP 2b (before optimizer) using
      // stagedChangedDeliveries, so they always fire regardless of optimizer outcome.

      // ── STEP 7: IDB write (authoritative) ────────────────────────────────────
      // NOTE: The coordinator's bulkUpdateDeliveries (Step 4) already wrote status='in_transit'
      // to the server for all transitioning deliveries — the engine now includes status in
      // every writeBatch entry. This Step just commits the fully-merged finalDeliveries to
      // IDB and dispatches the UI update.
      // SAFETY NET: If any delivery was NOT in the coordinator writeBatch (e.g. optimizer
      // returned 0 stops or failed entirely), write its status to the server here.
      if (finalDeliveries.length > 0) {
        const { offlineDB } = await import('../utils/offlineDatabase');
        await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, finalDeliveries).catch(() => {});
        updateDeliveriesLocally?.(finalDeliveries, false);

        // Await the Step 5.5 single commit so the safety-net below only fires
        // for updates that genuinely didn't land.
        const serverCommitOk = await serverCommitPromise;

        // Safety net: find any transitioned deliveries whose status was NOT written
        // by the merged commit (nothing landed — total failure/offline).
        // Fire-and-forget — does not block UI.
        const writtenByCoord = serverCommitOk
          ? new Set(mergedServerUpdates.map(u => u.id))
          : new Set();
        const missedUpdates = (stagedChangedDeliveries || [])
          .filter(d => d?.id && !writtenByCoord.has(d.id))
          .map(d => ({
            id: d.id,
            data: { status: 'in_transit', delivery_time_start: d.delivery_time_start, delivery_time_eta: d.delivery_time_eta }
          }));

        if (missedUpdates.length > 0) {
          console.log(`[AcceptAll] Safety-net status write for ${missedUpdates.length} deliveries missed by coordinator`);
          base44.functions.invoke('bulkUpdateDeliveries', { updates: missedUpdates, silent: true }).then((r) => {
            if (r && typeof r.updatedCount === 'number' && r.updatedCount > 0) _fireRouteCommitMarker(r.updatedCount);
          }).catch(e =>
            console.warn('[AcceptAll] Safety-net status write failed:', e?.message)
          );
        }

        // Clear echo suppression — server + IDB are now in sync
        for (const id of transitionedIds) window.__localDeliveryWrites?.delete(id);

        // ── STEP 5.6: ONE route-commit broadcast ────────────────────────────
        // The silent commit emitted zero WS events. This single user-scoped
        // marker write on the pickup record is THE broadcast other devices
        // receive; their realtimeSync sees route_commit_at in changedFields and
        // fetches the finished route from the server — one fetch, one render.
        if (serverCommitOk) _fireRouteCommitMarker(mergedServerUpdates.length);
      }

      // ── STEP 7b: Write pickup summary notes (deferred from Step 3b) ──────────
      // Write notes to IDB + state immediately so UI shows them now.
      // Server write is fire-and-forget — the final server sync (finally block, +2s)
      // will pull back the server record which by then has the notes. We store
      // pickupNoteData in a ref so the finally-block sync can include it in the merge.
      if (pickupNoteData) {
        // IDB + state immediately (so UI shows now)
        updateDeliveriesLocally?.([{ ...delivery, delivery_notes: pickupNoteData }], false);
        // Server write NO LONGER fires here — the notes ride the Step 5.5 silent
        // commit (folded into mergedServerUpdates). Only if that commit failed
        // entirely do we fall back to a direct write so notes are never lost.
        if (pickupNoteData && !(await serverCommitPromise)) {
          updateDeliveryLocal(delivery.id, { delivery_notes: pickupNoteData }, { skipSmartRefresh: true }).catch(() => {});
        }
      }

      // ── STEP 8: Final UI update ────────────────────────────────────────────────
      if (finalDeliveries.length > 0) {
        window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
          detail: {
            triggeredBy: 'acceptAllOptimized',
            driverId: delivery.driver_id,
            deliveryDate: delivery.delivery_date,
            alreadyOptimized: true,
            preserveLocalState: true,
            fullReplacement: false,
            freshDeliveries: finalDeliveries,
            trustIsNextDelivery: true,
          }
        }));
      } else {
        window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
          detail: {
            triggeredBy: 'acceptAllOptimized',
            driverId: delivery.driver_id,
            deliveryDate: delivery.delivery_date,
            alreadyOptimized: true,
            preserveLocalState: false,
            fullReplacement: true,
          }
        }));
      }

      window.dispatchEvent(new CustomEvent('polylineUpdated', { detail: { driverId: delivery.driver_id, deliveryDate: delivery.delivery_date, source: 'accept_all_button' } }));

      return finalDeliveries;
    } catch (error) {
      console.error('❌ [Accept All] Error:', error);
      toast.error(`Failed to accept all: ${error.message}`);
      return null;
    } finally {
      setIsEntityUpdating(false);
      setIsAcceptingAll(false);
      try { driverLocationPoller.resume(); } catch (e) { console.warn('[AcceptAll] driverLocationPoller.resume failed:', e?.message); }
      try { smartRefreshManager.restart(); } catch (e) { console.warn('[AcceptAll] smartRefreshManager.restart failed:', e?.message); }
      try { backgroundSyncManager.resume(); } catch (e) { console.warn('[AcceptAll] backgroundSyncManager.resume failed:', e?.message); }
      try { resumeRealtimeSync(); } catch (e) { console.warn('[AcceptAll] resumeRealtimeSync failed:', e?.message); }

      // CRITICAL: Pull authoritative server state for this driver/date so the local
      // device UI reflects what all other devices already see. Runs fire-and-forget
      // so it doesn't block spinner removal or card collapse. Uses a short delay to
      // let the server's bulkUpdateDeliveries commit propagate before fetching.
      // forceRefreshDriverDeliveries fetches from server, writes to IDB, and dispatches
      // deliveriesUpdated — syncing sync managers and UI in one shot.
      // Capture closure values for the final sync (closures are evaluated lazily)
      const _finalPickupId = delivery.id;
      const _finalPickupNotes = pickupNoteData;
      const _finalDriverId = delivery.driver_id;
      const _finalDate = delivery.delivery_date;

      setTimeout(() => {
        forceRefreshDriverDeliveries?.(_finalDriverId, _finalDate)
          .then(fresh => {
            if (Array.isArray(fresh) && fresh.length > 0) {
              // CRITICAL: If the pickup's delivery_notes server write hasn't propagated yet,
              // the fresh array will have stale (empty) notes for the pickup card.
              // Preserve the just-written notes by merging pickupNoteData into the result.
              const mergedFresh = _finalPickupNotes
                ? fresh.map(d => d?.id === _finalPickupId && !d?.delivery_notes
                    ? { ...d, delivery_notes: _finalPickupNotes }
                    : d)
                : fresh;
              updateDeliveriesLocally?.(mergedFresh, false);
              window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
                detail: {
                  triggeredBy: 'acceptAllFinalSync',
                  driverId: _finalDriverId,
                  deliveryDate: _finalDate,
                  preserveLocalState: false,
                  fullReplacement: false,
                  freshDeliveries: mergedFresh,
                  alreadyOptimized: true,
                  trustIsNextDelivery: true,
                }
              }));
              console.log(`✅ [AcceptAll] Final server sync: ${fresh.length} deliveries pulled`);
            }
          })
          .catch(e => console.warn('[AcceptAll] Final server sync failed:', e?.message));
      }, 2500); // 2.5s — gives bulkUpdateDeliveries + notes write time to propagate

      window.dispatchEvent(new CustomEvent('routeOptimizationComplete', { detail: { source: 'accept_all', driverId: delivery.driver_id, deliveryDate: delivery.delivery_date } }));
      try { dispatchStopCardActionCollapse(); } catch (e) { console.warn('[AcceptAll] dispatchStopCardActionCollapse failed:', e?.message); }
      try { onClick?.(null); } catch (e) { console.warn('[AcceptAll] onClick failed:', e?.message); }

      // ── Auto-trigger priority pull-to-sync 1s after Accept All fully completes ──
      // All managers are resumed above and the final server sync is queued (2.5s).
      // 1s later, fire a priority-only refresh (deliveries + patients for the
      // selected date/city) so the Dashboard re-syncs without waiting for the next
      // smart-refresh cycle. priorityOnly skips the secondary AppUsers/Cities/Companies
      // sync so it stays scoped and fast.
      setTimeout(() => {
        try {
          window.dispatchEvent(new CustomEvent('triggerPullToSync', {
            detail: { silent: true, requestedAt: Date.now(), priorityOnly: true }
          }));
        } catch (e) { console.warn('[AcceptAll] auto pull-to-sync trigger failed:', e?.message); }
      }, 1000);
    }
  }, [allDeliveries, appUsers, currentUser, delivery, drivers, onClick, patients, setIsAcceptingAll, setIsEntityUpdating, store, stores, updateDeliveriesLocally, userHasRole, reactivateInactivePatientsForTransitions]);

  const handleAcceptAllStops = useCallback(async () => {
    const lockResult = await runWithDeliveryActionLock('accept_all_delivery', async () => {
      await executeAcceptAllStops();
    });
    if (lockResult?.skipped) return;
  }, [executeAcceptAllStops]);

  const handleCompleteAction = useCallback(async (e) => {
    blockCardToggle(e);
    if (completeTapLockRef.current || isCompleting || isProcessingBackground || isFailing || isGlobalCompleteLocked || isGlobalRestartLocked) return;
    completeTapLockRef.current = true;
    const lockResult = await runWithDeliveryActionLock('complete_delivery', async () => {
      pauseOfflineSync('delivery_actions');
      fabControlEvents.deactivateFAB();
      fabControlEvents.notifyPhaseTwoTempUnlock();
      setIsCompleting(true);
      setIsProcessingBackground(true);
      const { driverLocationPoller } = await import('../utils/driverLocationPoller');
      driverLocationPoller.pause();
      smartRefreshManager.pause();
      backgroundSyncManager.pause();
      pauseRealtimeSync();
      smartRefreshManager.registerPendingUpdate(delivery.id, delivery.driver_id, delivery.delivery_date);
      try {
        // Use IDB instead of API call — the record is already in local storage
        const { offlineDB } = await import('../utils/offlineDatabase');
        const localDelivery = await offlineDB.getById(offlineDB.STORES.DELIVERIES, delivery.id).catch(() => null);
        if (!localDelivery) {
          toast.error('This delivery has been deleted. Please refresh the page.');
          return;
        }
        // Always call ensureDriverOnline — it has its own internal guard that checks
        // the LIVE appUsers array (not stale currentUser React state). The outer
        // guard used currentUser?.driver_status which can be stale, causing a
        // redundant setDriverStatus('on_duty') call that closes and reopens the
        // DriverDailyActivity segment even when the driver was never off duty.
        // NOTE: Accept is route prep, NOT driving — no admin→driver toggle here.
        // Only the driver accepting their own stop toggles themselves (as before).
        ensureDriverOnline().catch(() => {});

        // Fresh GPS fix + timestamp on every stop completion (owner directive
        // Sep 24 2026): the PWA may not have had enough foreground time to
        // re-acquire GPS after backgrounding — force a fix so AppUser location
        // and breadcrumbs don't lag a stop behind. Fire-and-forget, ~8s max.
        if (userHasRole(currentUser, 'driver') && currentUser.id === delivery.driver_id) {
          recordStopCompletionGpsFix({ currentUser, deliveryDate: delivery.delivery_date }).catch(() => {});
        }

        const autoCODPayment = !isPickup && hasCODRequired && codPayments.length === 0 && onCODUpdate
          ? [{ type: 'Cash', amount: codTotalRequired }] : null;
        if (autoCODPayment) setCodPayments(autoCODPayment);

        // Breadcrumbs — get pending string for the completion payload (IDB read is fast)
        let pendingBreadcrumbsString = null;
        try {
          pendingBreadcrumbsString = await getPendingBreadcrumbsForDelivery({ driverUserId: delivery.driver_id, deliveryId: delivery.id, stopOrder: delivery.stop_order, appUsers });
          // Fire-and-forget: boundary points are seed data for the next stop, not blocking
          if (pendingBreadcrumbsString) {
            appendBoundaryBreadcrumbPoints({ driverId: delivery.driver_id, delivery, allDeliveries, patients, stores, appUsers, terminalStatus: 'completed', completedAt: delivery.actual_delivery_time || delivery.arrival_time || new Date().toISOString() }).catch(() => {});
          }
        } catch {}

        // Pickup transition
        const hasPendingPickupTransitions = isPickup && pendingPickups && pendingPickups.some((p) => p.status === 'pending');
        let acceptAllFreshDeliveries = null;
        if (isPickup && hasPendingPickupTransitions) {
          // executeAcceptAllStops transitions pending → in_transit, runs the optimizer,
          // and returns the fully-optimized deliveries. We MUST pass these to
          // executeTerminalAction below — without them, executeTerminalAction uses the
          // stale allDeliveries closure (where the deliveries are still 'pending'),
          // filters them out of incompleteDeliveries, and either sets isNextDelivery on
          // the wrong stop or triggers a false routeIsFinished → EOD dialog.
          acceptAllFreshDeliveries = await executeAcceptAllStops();
          // CRITICAL: executeAcceptAllStops's finally block resumes ALL managers.
          // When called from the Complete handler, we must RE-PAUSE them so the
          // completion logic (executeTerminalAction, server writes) doesn't get
          // interrupted by WebSocket echoes or background sync cycles.
          pauseOfflineSync('delivery_actions');
          pauseRealtimeSync();
          backgroundSyncManager.pause();
          try { (await import('../utils/driverLocationPoller')).driverLocationPoller?.pause?.(); } catch (_) {}
          smartRefreshManager.pause();
          await waitForRouteTransitionSettle(pendingPickups?.length || 0);

          // If executeAcceptAllStops didn't return deliveries (error/timeout), fall back
          // to reading the latest state from IDB so executeTerminalAction has fresh data.
          if (!acceptAllFreshDeliveries || acceptAllFreshDeliveries.length === 0) {
            try {
              const { offlineDB } = await import('../utils/offlineDatabase');
              const allIdbDeliveries = await offlineDB.getByCompoundIndex(offlineDB.STORES.DELIVERIES, 'date_driver', [delivery.delivery_date, delivery.driver_id]);
              acceptAllFreshDeliveries = allIdbDeliveries.filter(
                d => d && d.driver_id === delivery.driver_id && d.delivery_date === delivery.delivery_date
              );
            } catch (_) { /* fall through with null — executeTerminalAction uses allDeliveries */ }
          }
        }

        // Timing
        const localTimeString = generateCompletionTimestamp(delivery, allDeliveries, FINISHED_STATUSES);
        // OWNER BUG (Oct 2 2026): localNowParts.time and localDeviceTodayStr are
        // StopCard MOUNT-time values (useMemo with [] deps) — a card mounted
        // before 21:00 still reads a pre-9pm clock long after the retro cutoff,
        // so Complete kept the real 9pm+ time instead of backdating (the retro
        // START button looked right because StopCardActionButtons computes
        // `new Date()` live at every render). Compute LIVE values here, same
        // pattern as the Sep 30 COD-swap midnight fix.
        const _liveNow = new Date();
        const _liveTodayStr = `${_liveNow.getFullYear()}-${String(_liveNow.getMonth() + 1).padStart(2, '0')}-${String(_liveNow.getDate()).padStart(2, '0')}`;
        const _liveTimeStr = getCurrentLocalTimeString(_liveNow);
        const useRetroactiveTiming = !shouldUseRegularTiming({ deliveryDate: delivery?.delivery_date, todayDateString: _liveTodayStr, currentTimeString: _liveTimeStr });
        const sameRouteDeliveries = allDeliveries.filter((d) => d && d.driver_id === delivery.driver_id && d.delivery_date === delivery.delivery_date);
        const completionCodPayments = autoCODPayment || codPayments;
        const patientSavedSignatureUrl = patient?.signature_image_url || patient?.saved_signature_image_url || null;
        const fallbackSignatureUrl = patientSavedSignatureUrl || null;

        // CRITICAL: Await retro timing BEFORE building criticalUpdate so a single
        // write goes to IDB + backend with the correct times. Fire-and-forget caused
        // a race where smartRefreshManager.restart() re-fetched stale backend data
        // (with localTimeString) before the retro backend write committed.
        let completionActualTime = localTimeString;
        let completionArrivalTime = !delivery.arrival_time ? localTimeString : null;
        let retroTravelDist = null;
        if (useRetroactiveTiming) {
          try {
            const retroactiveTiming = await calculateRetroactiveStopTiming({ delivery, allDeliveries, patients, stores, todayDateString: _liveTodayStr, allowSameDay: true });
            if (retroactiveTiming) {
              completionActualTime = retroactiveTiming.actual_delivery_time;
              if (retroactiveTiming.arrival_time) completionArrivalTime = retroactiveTiming.arrival_time;
              if (typeof retroactiveTiming.travel_dist === 'number') retroTravelDist = retroactiveTiming.travel_dist;
            } else {
              // NEVER keep the real clock on a retro route (owner directive Oct 15):
              // a calculator null previously stamped REAL times on the record.
              const fb = computeRetroTimingFallback({ delivery, allDeliveries });
              if (fb) {
                console.warn('[Retro] calculator returned null — pure fallback applied', { deliveryId: delivery.id });
                completionActualTime = fb.actual_delivery_time;
                completionArrivalTime = fb.arrival_time;
              } else {
                console.warn('[Retro] calculator null AND fallback null — keeping real clock', { deliveryId: delivery.id });
              }
            }
          } catch (err) {
            const fb = computeRetroTimingFallback({ delivery, allDeliveries });
            if (fb) {
              console.warn('[Retro] calculator threw — pure fallback applied:', err?.message || err);
              completionActualTime = fb.actual_delivery_time;
              completionArrivalTime = fb.arrival_time;
            } else {
              console.warn('[Retro] calculator threw and fallback null — keeping real clock:', err?.message || err);
            }
          }
        }

        const fallbackTravelDist = retroTravelDist ?? resolveTravelDistFallback(delivery, null, sameRouteDeliveries);

        const completionUpdate = {
          status: 'completed',
          actual_delivery_time: completionActualTime,
          finished_leg_transport_mode: normalizeTravelMode(delivery.transport_mode || currentPreferredTravelMode),
          isNextDelivery: false,
          finished_leg_encoded_polyline: null,
          PolylineUpdated: true,
          ...(pendingBreadcrumbsString ? { delivery_route_breadcrumbs: pendingBreadcrumbsString } : {}),
          ...(completionCodPayments.length > 0 ? { cod_payments: completionCodPayments } : {}),
          ...(fallbackSignatureUrl ? { signature_image_url: fallbackSignatureUrl } : {}),
          ...(completionArrivalTime ? { arrival_time: completionArrivalTime } : {}),
          ...(typeof fallbackTravelDist === 'number' ? { travel_dist: fallbackTravelDist } : {}),
        };

        const shouldDeleteSquareCodBeforeComplete = !isPickup && Number(delivery?.cod_total_amount_required || 0) > 0 && hasDebitOrCreditCod(delivery, completionCodPayments);
        // OWNER DIRECTIVE (Oct 15 2026, v2): the RETRO finishing flow (same-day
        // after 21:00 AND past-due) ALWAYS updates the remaining stops' ETAs
        // via the ETA calculator, anchored to the BACKDATED completion time —
        // the retro presentation keeps the whole route timeline backdated and
        // consistent, so ETAs follow the same backdated chain (previously the
        // same-day retro path fell back to the REGULAR staleness rule, which
        // skipped the update for fresh ETAs — wrong for the retro flow). Regular
        // timing keeps the staleness rule with the REAL clock.
        const _remainingCount = sameRouteDeliveries.filter(d => !['completed','failed','cancelled'].includes(d.status) && d.id !== delivery.id).length;
        const shouldRecalculateCompletionEtas = useRetroactiveTiming
          ? _remainingCount > 0
          : (delivery?.delivery_date === localDeviceTodayStr && shouldRefreshRemainingEtas(delivery?.delivery_time_eta || delivery?.delivery_time_start, localTimeString));

        // Fire-and-forget: only needed if the completion timestamp differs from the initial boundary call
        if (completionUpdate.actual_delivery_time && completionUpdate.actual_delivery_time !== (delivery.actual_delivery_time || delivery.arrival_time)) {
          appendBoundaryBreadcrumbPoints({ driverId: delivery.driver_id, delivery, allDeliveries, patients, stores, appUsers, terminalStatus: 'completed', completedAt: completionUpdate.actual_delivery_time }).catch(() => {});
        }
        // Fire-and-forget: reconciler deletes the item for card/cheque collections.
        // Patch carries the just-written cod_payments so the reconciler sees the card
        // payment even before the DB write propagates. Cash is left untouched server-side.
        if (shouldDeleteSquareCodBeforeComplete) syncDeliverySquareCod(delivery.id, { status: 'completed', cod_payments: completionCodPayments });

        // Fire-and-forget: patient side-effects are background work
        if (patient?.id) {
          import('../utils/offlineMutations').then(({ updatePatientLocal }) => {
            updatePatientLocal(patient.id, {
              ...(fallbackSignatureUrl ? { signature_image_url: fallbackSignatureUrl } : {}),
              ...(patient?.status === 'inactive' ? { status: 'active' } : {}),
            }).catch(() => {});
          }).catch(() => {});
        }

        // ── ISP pre-prompt (BEFORE isNextDelivery is reassigned) ──────────────
        // When the completed pickup's delivery_id carries the ISP prefix, prompt
        // the driver BEFORE running the terminal action. Keeping the ISP pickup as
        // isNextDelivery=true through the optimizer run below lets the route engine
        // use it as the origin / pickup for the new interstore drop-off leg.
        let ispFreshDeliveriesOverride = acceptAllFreshDeliveries;
        // OWNER REPORT (Dec 4 2026): the drop-off this dialog just minted must
        // keep the route open even if the optimizer gives us nothing back and the
        // dashboard array is still one refresh behind it. Without this the pickup
        // completed, the route looked empty and the driver was set off duty with
        // the drop-off still to deliver.
        let ispCreatedDropoffId = null;
        // OWNER REPORT (Dec 4 2026): "I am currently at a Rexall pharmacy to do
        // an ISP for interstore pickup and I would expect to see a pop-up dialogue
        // asking me if I want to return this interstore back to its originating
        // Pharmacy... we've already got this built in, it's just not been working
        // correctly lately." The gate required isPickup, but isPickup is now only a
        // STORE_PICKUP (an ISP/ISD is a delivery, not a pickup), so it could never
        // be true for the very stop this prompt exists for and the dialog stopped
        // appearing. Ask the record what it is: the ISP prefix, the transfer flow's
        // own "InterStore PickUp" label, or the explicit pickup stop type. A
        // drop-off label and a patient delivery's incidental notes never match.
        const _ispIdUpper = String(delivery?.delivery_id || '').toUpperCase();
        // OWNER RULE (Dec 15 2026): "this stop contains interstore pickup in the
        // patient notes which should qualify under that interstore rule. Should be
        // patient or driver notes that interstore pickup exists or in the patient
        // name contains (ISP)". The gate above read delivery_notes only and needed
        // it to START with "interstore", so a real Rexall pickup whose identity
        // lives in the instructions line and on the patient row completed with no
        // prompt: DID-1797344986770-o94qodbjk carries delivery_instructions
        // "InterStore PickUp\nFor: Sugg,Ray", no delivery_notes at all, and its
        // patient is "Rexal U Of A(ISP)" with those same notes. The backend matcher
        // (findInterStoreDropoff) already recognised that patient by its (ISP) name,
        // so the client gate was the only thing standing in the way.
        // Read the patient row from IDB only when the delivery itself does not
        // already settle it, so the common path stays free of extra reads.
        let _ispPatient = null;
        try {
          if (delivery?.patient_id) {
            const { offlineDB } = await import('../utils/offlineDatabase');
            _ispPatient = await offlineDB.getById(offlineDB.STORES.PATIENTS, delivery.patient_id).catch(() => null);
          }
        } catch (_) {}
        // Every field an interstore label can hide in: driver/delivery notes, the
        // instructions line, and the patient's own notes.
        const _ispNoteText = [
          delivery?.delivery_notes,
          delivery?.delivery_instructions,
          delivery?.notes,
          _ispPatient?.notes,
        ].filter(Boolean).join('\n');
        // Every field a (ISP)/(ISD) tag can hide in.
        const _ispNameText = [
          delivery?.patient_name,
          _ispPatient?.full_name,
          _ispPatient?.patient_name,
          _ispPatient?.name,
        ].filter(Boolean).join('\n');
        const _ispSaysPickup = /interstore\s*pick\s*-?\s*up/i.test(_ispNoteText)
          || (/interstore/i.test(_ispNoteText) && /pick/i.test(_ispNoteText) && !/drop\s*-?\s*off/i.test(_ispNoteText));
        const _ispSaysDropoff = /interstore\s*drop\s*-?\s*off/i.test(_ispNoteText)
          || /\(\s*ISD\s*\)/i.test(_ispNameText);
        const pickupDeliveryIsISP = !_ispIdUpper.startsWith('ISD') && !_ispSaysDropoff && (
          _ispIdUpper.startsWith('ISP')
          || _ispSaysPickup
          || /\(\s*ISP\s*\)/i.test(_ispNameText)
          || String(delivery?._interstore_stop_type || '').toLowerCase() === 'pickup'
          || !!delivery?._interstore_source_id
        );
        // OWNER RULE (Dec 22 2026): a cancelled interstore pickup never prompts for
        // a drop off — there is nothing to hand over. Guarded here as well as in
        // promptInterStoreDropoff so no completion path can reach the dialog.
        const _ispIsCancelled = String(delivery?.status || '') === 'cancelled';
        if (pickupDeliveryIsISP && _ispIsCancelled) {
          console.log('[ISP] drop-off prompt skipped: this inter-store pickup is cancelled');
        }
        if (pickupDeliveryIsISP && !_ispIsCancelled) {
          console.warn(`[ISP] completion prompt armed for ${String(delivery?.delivery_id || delivery?.id)} (id=${_ispIdUpper.startsWith('ISP') ? 'ISP' : 'no'} notes=${_ispSaysPickup ? 'yes' : 'no'} nameTag=${/\(\s*ISP\s*\)/i.test(_ispNameText) ? 'yes' : 'no'} patient=${_ispPatient?.full_name || 'none'})`);
        }
        if (pickupDeliveryIsISP && !_ispIsCancelled) {
          const ispPromptOutcome = await promptInterStoreDropoff({
            delivery,
            setInterStoreMatch,
            setShowInterStoreDialog,
            base44,
          });
          if (ispPromptOutcome?.confirmed) {
            // OWNER SPEC (Dec 15 2026): the driver can send the bags back today or
            // tomorrow. Only a SAME-DAY drop-off belongs to today's route, so only
            // then does it keep the route open (outstandingStopIds) and justify the
            // immediate re-optimize. A tomorrow drop-off is created on tomorrow's
            // route and today's route finishes normally.
            const _dropoffIsSameDay = ispPromptOutcome.sameDay !== false;
            // OWNER RULE (Dec 15 2026): "once the interstore drop off has been
            // created there needs to be a road optimization done on the today's
            // route or on the tomorrow's route." So the re-optimize ALWAYS runs,
            // on the route the drop-off landed on: today's when Today was chosen,
            // tomorrow's when Tomorrow was chosen. Only a same-day drop-off keeps
            // today's route open (outstandingStopIds), and only a same-day run may
            // hand its freshDeliveries to the terminal action below — those are
            // today's stops and must never be replaced by tomorrow's route.
            ispCreatedDropoffId = _dropoffIsSameDay ? (ispPromptOutcome.createdDeliveryId || null) : null;
            const _dropoffOptimizeDate = String(ispPromptOutcome.dropoffDayKey || delivery.delivery_date || '').slice(0, 10)
              || delivery.delivery_date;
            // The dialog's onConfirm has just created the new in_transit drop-off.
            // On a same-day drop-off the ISP pickup still has isNextDelivery=true, so
            // it becomes the optimizer's route origin. freshDeliveries from that run
            // include the drop-off, so the terminal action below sees it.
            // OWNER REPORT (Dec 16 2026): "nor does it look like the route was
            // optimized afterwards." It ran, but with NO local rows: the coordinator
            // logged 'isp_dropoff_confirm — no local deliveries provided, fetching from
            // backend (may race)' and read the route BEFORE the just-created drop-off
            // had reached the server, so it sequenced a route without it. Hand over the
            // device's own rows for that route, which already include the drop-off
            // createDeliveryLocal wrote moments ago.
            let _ispLocalRows = null;
            try {
              const { offlineDB } = await import('../utils/offlineDatabase');
              const _rows = await offlineDB.getByCompoundIndex('deliveries', 'date_driver', [_dropoffOptimizeDate, delivery.driver_id]);
              if (Array.isArray(_rows) && _rows.length > 0) _ispLocalRows = _rows;
              // The new drop-off must be IN the input or the run is pointless: if the
              // compound read has not picked it up yet, append it by id.
              if (_ispLocalRows && ispCreatedDropoffId && !_ispLocalRows.some((r) => r && r.id === ispCreatedDropoffId)) {
                const _newRow = await offlineDB.getById('deliveries', ispCreatedDropoffId).catch(() => null);
                if (_newRow) _ispLocalRows = [..._ispLocalRows, _newRow];
              }
              if (_ispLocalRows) {
                const _hasNewDropoff = !ispCreatedDropoffId || _ispLocalRows.some((r) => r && r.id === ispCreatedDropoffId);
                console.log(`[ISP] optimizer input: ${_ispLocalRows.length} local stop(s) for ${_dropoffOptimizeDate}, new drop-off present=${_hasNewDropoff}`);
              }
            } catch (_) {}
            try {
              const ispOpt = await performRouteOptimization({
                driverId: delivery.driver_id,
                deliveryDate: _dropoffOptimizeDate,
                source: 'isp_dropoff_confirm',
                bypassDriverStatus: true,
                ...(_ispLocalRows ? { deliveries: _ispLocalRows } : {}),
              }).catch((optErr) => {
                console.warn('[ISP] optimizer failed:', optErr?.message || optErr);
                return null;
              });
              if (_dropoffIsSameDay && Array.isArray(ispOpt?.freshDeliveries) && ispOpt.freshDeliveries.length > 0) {
                ispFreshDeliveriesOverride = ispOpt.freshDeliveries;
              }
              if (!ispOpt?.success) {
                console.warn(`[ISP] drop-off optimization for ${_dropoffOptimizeDate} did not succeed: ${ispOpt?.error || 'unknown'}`);
              }
            } catch (optErr) {
              console.warn('[ISP] optimizer error:', optErr?.message || optErr);
            }
          }
        }

        // ── DMR pickup pre-prompt (owner request Dec 23 2026) ──────────────────
        // A stop with 'DMR Pickup' ticked collected unwanted prescriptions from the
        // patient. Before the terminal action runs, ask whether to create a DMR
        // return so they travel back to the store. Same shape as the InterStore
        // drop-off prompt above: the dialog opens first, the stop's own completion
        // never depends on the answer, and No / a timeout just completes the stop.
        // A DMR return is a new stop on the route, so when it lands on TODAY the
        // route stays open for it, the same as a same-day InterStore drop-off.
        let dmrCreatedReturnId = null;
        if (isDmrPickupStop(delivery) && !isPickup) {
          try {
            const dmrOutcome = await promptDmrReturn({ delivery, setShowDmrDialog });
            if (dmrOutcome?.confirmed) {
              const _dmrDay = String(dmrOutcome.targetDate || '').slice(0, 10);
              const _todayKey = String(localDeviceTodayStr?.() || '').slice(0, 10);
              // Only a TODAY return keeps today's route open.
              if (!_dmrDay || !_todayKey || _dmrDay === _todayKey) {
                dmrCreatedReturnId = dmrOutcome.returnDeliveryId || null;
              }
            }
          } catch (dmrErr) {
            console.warn('[DmrReturn] prompt failed, completing the stop without a DMR return:', dmrErr?.message || dmrErr);
          }
        }

        // ── Terminal engine ──────────────────────────────────────────────────
        // OWNER RULE (Oct 15 2026): completing the isNextDelivery stop (in-order,
        // retro OR regular timing) must produce ZERO stop_order changes. Every
        // out-of-order mechanism (queue resequencing, STEP 10 optimizer chain,
        // stale-flag protections) keys off THIS value, so it must come from the
        // authoritative IDB record, not the possibly-stale `delivery` prop
        // (a stale isNextDelivery=false here misfires the whole out-of-order
        // chain: resequencing + optimizer + polyline regen on an in-order tap).
        let actedOnNextDelivery = delivery?.isNextDelivery === true;
        try {
          const { offlineDB } = await import('../utils/offlineDatabase');
          const _freshActed = await offlineDB.getById(offlineDB.STORES.DELIVERIES, delivery.id).catch(() => null);
          if (_freshActed?.id && typeof _freshActed.isNextDelivery !== 'undefined') {
            actedOnNextDelivery = _freshActed.isNextDelivery === true;
          }
        } catch (_) { /* keep prop value */ }
        const terminalResult = await executeTerminalAction({
          status: 'completed',
          criticalUpdate: completionUpdate,
          pendingBreadcrumbsString,
          actedOnNextDelivery,
          shouldRecalculateEtas: shouldRecalculateCompletionEtas,
          skipCollapseCard: false,
          // ETA anchor: backdated completion time for ALL retro (same-day
          // after 21:00 AND past-due); real clock for regular timing.
          etaBaseTime: useRetroactiveTiming ? completionActualTime : localTimeString,
          etaSkipWindowFloor: useRetroactiveTiming === true,
          freshDeliveriesOverride: ispFreshDeliveriesOverride,
          outstandingStopIds: [ispCreatedDropoffId, dmrCreatedReturnId].filter(Boolean),
        });
        // ────────────────────────────────────────────────────────────────────

        // CLUSTERED STOPS (owner request Dec 17 2026): "If the driver completes a
        // stop on the cluster that is not marked as next delivery then we need to
        // swap the encoded polyline and deviation points data." A stop's leg lives
        // on the stop it leads to, so on a co-located cluster the driven leg sat on
        // the stop the driver did NOT complete while the open next stop kept the
        // short hop between the two. The swap hands the driven geometry (and its
        // recorded detour points) to the stop still to be delivered. It re-reads the
        // route from IndexedDB so it sees the flag this completion just elected, and
        // it never runs when the driver completed the flagged next stop.
        if (!actedOnNextDelivery) {
          import('../utils/clusterLegSwap')
            .then(({ swapClusterLegData }) => swapClusterLegData({
              completedDelivery: { ...delivery, ...completionUpdate, isNextDelivery: false },
              patients,
              stores,
            }))
            .catch(() => {});
        }

        // DEFERRED from executeTerminalAction step 7: now that completionActualTime is resolved,
        // fire setDriverStatus with anchorTime so the segment end_time = this delivery's actual
        // completion time. executeTerminalAction fires showRouteSummary/notifyDone immediately,
        // but setDriverStatus needs anchorTime which is only known here.
        const _routeIsFinished = terminalResult?.routeIsFinished ?? false;
        const _driverAppUserForEOD = _routeIsFinished ? (appUsers || []).find((au) => au?.user_id === delivery.driver_id) : null;
        const _driverStatusForEOD = _driverAppUserForEOD?.driver_status ?? currentUser?.driver_status;
        if (_routeIsFinished && _driverStatusForEOD === 'on_duty') {
          // CRITICAL: completionActualTime is a NAIVE Edmonton wall timestamp string (parsed via pure Alberta math, not device-local — machines with premature tz data would misanchor by 1hr). Legacy note:
          // (e.g. "2026-08-06T13:40:00", no timezone suffix) built from local
          // Date components on this device. The backend setDriverStatus function
          // runs on a UTC server — new Date() there treats a naive/no-offset
          // string as UTC, not Edmonton local time, silently shifting the segment
          // end_time by the Edmonton UTC offset (6h MDT / 7h MST) into the past.
          // Convert to a real UTC instant HERE (on the client, where naive
          // date-time strings ARE correctly interpreted as this device's local
          // time) before sending — the backend then parses an unambiguous
          // 'Z'-suffixed ISO string.
          const anchorTimeUTC = parseAnyTimestamp(completionActualTime).toISOString();
          setDriverStatus({
            newStatus: 'off_duty',
            selectedDate: delivery?.delivery_date,
            targetUserId: delivery?.driver_id,
            anchorTime: anchorTimeUTC,
            source: 'route_finished',
            reason: 'completing the last stop ended the route',
          }).catch((e) => console.warn('⚠️ Route-complete off_duty failed:', e?.message));
          if (_driverAppUserForEOD?.id) {
            window.dispatchEvent(new CustomEvent('driverLocationsUpdated', {
              detail: { appUsers: [{ ..._driverAppUserForEOD, driver_status: 'off_duty', location_tracking_enabled: false }], singleUpdate: true }
            }));
          }
        }

        fabControlEvents.notifyPhaseTwoCompleteRecenter();
        fabControlEvents.reactivateFAB(true, { suppressIfPhase1: true, reason: 'stop_status_change' });
        if (_routeIsFinished) {
          // Route is finished — all stops are terminal. Switch the FAB to Phase 1
          // (overview) so the driver sees the full route overview instead of being
          // zoomed into a completed stop. Phase 1 is unlocked auto-follow mode.
          setTimeout(() => {
            window.dispatchEvent(new CustomEvent('routeFinishedResetToPhase1', {
              detail: { driverId: delivery.driver_id, deliveryDate: delivery.delivery_date }
            }));
          }, 300);
        } else {
          // CRITICAL: Dispatch completionFabRelock to re-engage the FAB in phase 2/3.
          // reactivateFAB alone can be blocked by the user interaction guard
          // (isUserControllingMap / isUserSwipingStopCards) since the driver just
          // tapped a button. It also doesn't clear mapUserUnlockedRef, so if the
          // driver had previously panned the map, the FAB wouldn't actually follow
          // the new next stop. completionFabRelock bypasses both issues — it always
          // re-locks and clears the free-pan flag. 300ms delay lets the optimistic
          // UI settle before the map repositions.
          const _phaseAfterComplete = window.__currentMapViewPhase || 1;
          if (_phaseAfterComplete === 2 || _phaseAfterComplete === 3) {
            setTimeout(() => {
              window.dispatchEvent(new CustomEvent('completionFabRelock', {
                detail: { phase: _phaseAfterComplete, driverId: delivery.driver_id, deliveryDate: delivery.delivery_date }
              }));
            }, 300);
          }
        }
        // Prompt cooler temp if:
        // 1. Direct fridge delivery (fridge_item flag), OR
        // 2. Pickup whose notes contain a "Fridge: N" summary (from Accept All)
        const pickupHasFridgeItems = isPickup && (() => {
          const notes = String(delivery?.delivery_notes || '');
          const match = notes.match(/Fridge:\s*(\d+)/i);
          return match && Number(match[1]) > 0;
        })();
        if ((delivery?.fridge_item || pickupHasFridgeItems) && !delivery?.arrival_time) triggerCoolerLogIfNeeded('Completed');

        // Fire-and-forget: patient last-delivery-date sync and driver notification are background
        if (!isPickup && patient?.id && Number(delivery?.cod_total_amount_required || 0) > 0) {
          base44.functions.invoke('syncPatientLastDeliveryDate', {
            data: { ...delivery, ...completionUpdate, patient_id: patient.id },
            old_data: { status: delivery.status },
            event: { type: 'update', entity_name: 'Delivery' },
          }).catch(() => null);
        }
        if (userHasRole(currentUser, 'driver')) {
          notifyDriverCompleted({ driver: currentUser, patientName: isPickup ? `${store?.name || 'Store'} Pickup` : displayName, delivery, store, appUsers }).catch(() => {});
        }

        dispatchStopCardActionCollapse();
        onClick?.(null);
        // Fire-and-forget: breadcrumb consolidation is background work, not blocking
        queueConsolidateBreadcrumbs({ driverId: delivery.driver_id, deliveryDate: delivery.delivery_date, deliveryId: delivery.id }).catch(() => {});

        // ── Cycling end marker completed: reset driver travel mode back to driving ──
        // When the driver taps Complete on the Cycling Route End marker we know the
        // cycling segment is fully finished. Reset preferred_travel_mode to 'driving'
        // so all subsequent stops default to driving mode.
        if (delivery?.is_cycling_marker && String(delivery?.delivery_notes || '').toLowerCase().includes('end')) {
          updatePreferredTravelMode(appUsers, delivery.driver_id, 'driving').catch((modeErr) => {
            console.warn('[CyclingEnd] Failed to reset travel mode to driving:', modeErr?.message || modeErr);
          });
        }

        toast.success(`${isPickup ? 'Pickup' : 'Delivery'} completed!`);
      } catch (error) {
        toast.error(`Failed to complete: ${error.message}`);
        throw error;
      } finally {
        // CRITICAL: Wrap each resume in individual try/catch — same pattern as
        // executeAcceptAllStops. Without this, if any single resume throws, the
        // remaining managers stay permanently paused and buttons stay disabled.
        try { resumeOfflineSync('delivery_actions'); } catch (e) { console.warn('[Complete] resumeOfflineSync failed:', e?.message); }
        try { driverLocationPoller?.resume?.(); } catch (e) { console.warn('[Complete] driverLocationPoller.resume failed:', e?.message); }
        try { smartRefreshManager.restart(); } catch (e) { console.warn('[Complete] smartRefreshManager.restart failed:', e?.message); }
        try { backgroundSyncManager.resume(); } catch (e) { console.warn('[Complete] backgroundSyncManager.resume failed:', e?.message); }
        try { resumeRealtimeSync(); } catch (e) { console.warn('[Complete] resumeRealtimeSync failed:', e?.message); }
        try { resetActionLocks(true); } catch (e) { console.warn('[Complete] resetActionLocks failed:', e?.message); }
        // ── F: Signal breadcrumb resume after completion ──────────────────────
        window.dispatchEvent(new CustomEvent('breadcrumbResumeAfterAction'));
      }
    });
    if (lockResult?.skipped) return;
  }, [FINISHED_STATUSES, allDeliveries, appUsers, blockCardToggle, codPayments, codTotalRequired,
    collapseDriverStopCards, currentDriverAppUser?.id, currentUser, delivery, displayName,
    ensureDriverOnline, executeAcceptAllStops, executeTerminalAction, forceRefreshDriverDeliveries,
    hasCODRequired, isCompleting, isExpanded, isFailing, isGlobalCompleteLocked, isGlobalRestartLocked,
    isPickup, isProcessingBackground, localDeviceTodayStr, localNowParts.time, onCODUpdate,
    onDriverStatusChange, params, patient, pendingPickups, resetActionLocks, safeDriver,
    setCodPayments, setIsCompleting, setIsProcessingBackground, store, updateDeliveriesLocally,
    userHasRole]);

  const handleFailureConfirm = useCallback(async (reason, statusOverride) => {
    // OWNER REQUEST (Dec 22 2026): tap-and-hold on Complete is a ONE-STEP action,
    // so the caller passes the status and reason directly instead of staging
    // pendingFailureStatus and opening the dialog. React state is async, which is
    // exactly why the hold path must not read it.
    const status = statusOverride || pendingFailureStatus;
    const lockResult = await runWithDeliveryActionLock('failure_delivery', async () => {
      pauseOfflineSync('delivery_actions');
      const { driverLocationPoller } = await import('../utils/driverLocationPoller');
      driverLocationPoller.pause();
      smartRefreshManager.pause();
      backgroundSyncManager.pause();
      pauseRealtimeSync();
      try {
        setShowFailureReasonDialog(false);
        setPendingFailureStatus(null);
        setIsFailing(true);
        // Fresh GPS fix on fail-with-reason too (same directive as completion).
        if (userHasRole(currentUser, 'driver') && currentUser.id === delivery.driver_id) {
          recordStopCompletionGpsFix({ currentUser, deliveryDate: delivery.delivery_date }).catch(() => {});
        }
        fabControlEvents.deactivateFAB();
        fabControlEvents.notifyPhaseTwoTempUnlock();
        smartRefreshManager.registerPendingUpdate(delivery.id, delivery.driver_id, delivery.delivery_date);

        // Use IDB instead of API call — the record is already in local storage
        const { offlineDB } = await import('../utils/offlineDatabase');
        const localDeliveryExists = await offlineDB.getById(offlineDB.STORES.DELIVERIES, delivery.id).catch(() => null);
        if (!localDeliveryExists) {
          toast.error('This delivery has been deleted. Please refresh the page.');
          return;
        }
        // Breadcrumbs — get pending string for the completion payload (IDB read is fast)
        let pendingBreadcrumbsString = null;
        try {
          pendingBreadcrumbsString = await getPendingBreadcrumbsForDelivery({ driverUserId: delivery.driver_id, deliveryId: delivery.id, stopOrder: delivery.stop_order, appUsers });
          // Fire-and-forget: boundary points are seed data for the next stop, not blocking
          if (pendingBreadcrumbsString) {
            appendBoundaryBreadcrumbPoints({ driverId: delivery.driver_id, delivery, allDeliveries, patients, stores, appUsers, terminalStatus: status, completedAt: delivery.actual_delivery_time || delivery.arrival_time || new Date().toISOString() }).catch(() => {});
          }
        } catch {}

        // Timing
        const existingNotes = delivery.delivery_notes || '';
        const updatedNotes = existingNotes ? `${existingNotes}\n[${status.toUpperCase()}] ${reason}` : `[${status.toUpperCase()}] ${reason}`;
        const localTimeString = generateCompletionTimestamp(delivery, allDeliveries, FINISHED_STATUSES);
        // OWNER BUG (Oct 2 2026): localNowParts.time and localDeviceTodayStr are
        // StopCard MOUNT-time values (useMemo with [] deps) — a card mounted
        // before 21:00 still reads a pre-9pm clock long after the retro cutoff,
        // so Complete kept the real 9pm+ time instead of backdating (the retro
        // START button looked right because StopCardActionButtons computes
        // `new Date()` live at every render). Compute LIVE values here, same
        // pattern as the Sep 30 COD-swap midnight fix.
        const _liveNow = new Date();
        const _liveTodayStr = `${_liveNow.getFullYear()}-${String(_liveNow.getMonth() + 1).padStart(2, '0')}-${String(_liveNow.getDate()).padStart(2, '0')}`;
        const _liveTimeStr = getCurrentLocalTimeString(_liveNow);
        const useRetroactiveTiming = !shouldUseRegularTiming({ deliveryDate: delivery?.delivery_date, todayDateString: _liveTodayStr, currentTimeString: _liveTimeStr });
        const allRouteDeliveries = allDeliveries.filter((d) => d && d.driver_id === delivery.driver_id && d.delivery_date === delivery.delivery_date);

        // Await retro timing before building criticalUpdate — same race-condition fix as Complete.
        let failActualTime = localTimeString;
        let failArrivalTime = !delivery.arrival_time ? localTimeString : null;
        let failTravelDist = null;
        if (useRetroactiveTiming) {
          try {
            const retroactiveTiming = await calculateRetroactiveStopTiming({ delivery, allDeliveries, patients, stores, todayDateString: _liveTodayStr, allowSameDay: true });
            if (retroactiveTiming) {
              failActualTime = retroactiveTiming.actual_delivery_time;
              if (retroactiveTiming.arrival_time) failArrivalTime = retroactiveTiming.arrival_time;
              if (typeof retroactiveTiming.travel_dist === 'number') failTravelDist = retroactiveTiming.travel_dist;
            } else {
              const fb = computeRetroTimingFallback({ delivery, allDeliveries });
              if (fb) {
                console.warn('[Retro][Fail] calculator returned null — pure fallback applied', { deliveryId: delivery.id });
                failActualTime = fb.actual_delivery_time;
                failArrivalTime = fb.arrival_time;
              } else {
                console.warn('[Retro][Fail] calculator null AND fallback null — keeping real clock', { deliveryId: delivery.id });
              }
            }
          } catch (err) {
            const fb = computeRetroTimingFallback({ delivery, allDeliveries });
            if (fb) {
              console.warn('[Retro][Fail] calculator threw — pure fallback applied:', err?.message || err);
              failActualTime = fb.actual_delivery_time;
              failArrivalTime = fb.arrival_time;
            } else {
              console.warn('[Retro][Fail] calculator threw and fallback null — keeping real clock:', err?.message || err);
            }
          }
        }

        const fallbackTravelDist = failTravelDist ?? resolveTravelDistFallback(delivery, null, allRouteDeliveries);

        const criticalUpdate = {
          status,
          delivery_notes: updatedNotes,
          actual_delivery_time: failActualTime,
          finished_leg_transport_mode: normalizeTravelMode(delivery.transport_mode || currentPreferredTravelMode),
          isNextDelivery: false,
          PolylineUpdated: true,
          ...(pendingBreadcrumbsString ? { delivery_route_breadcrumbs: pendingBreadcrumbsString } : {}),
          ...(failArrivalTime ? { arrival_time: failArrivalTime } : {}),
          ...(typeof fallbackTravelDist === 'number' ? { travel_dist: fallbackTravelDist } : {}),
        };

        // FAILING A COD ALSO ASKS FOR THE REFUND (owner request Dec 19 2026): "if
        // a driver fails a delivery with a COD, we need it to also mark the
        // collection type to Refund Requested as well." A failed stop that still
        // carries a COD is money the store has to get back, so the fail writes the
        // same Refund Requested state the stop card's Refund collection type does:
        // a Refund payment row for the COD amount, the cod_refund_requested flag
        // (the red dispatcher badge and the sidebar exclusion both read it), and
        // the 'Refund Requested.' line appended to the driver notes (deduped, and
        // the driver's own text is always kept). A card/cash collection already
        // recorded on the stop is left alone — only the flag and the note are
        // added — so a swipe that really happened still stands until the COD is
        // marked Refunded on Square Balances.
        const failCodCents = Math.round(Number(delivery?.cod_total_amount_required || 0) * 100);
        if (status === 'failed' && failCodCents > 0) {
          const failPays = Array.isArray(delivery?.cod_payments) ? delivery.cod_payments : [];
          const failHasTender = failPays.some((pm) => String(pm?.type || '').trim().length > 0);
          if (!failHasTender) {
            criticalUpdate.cod_payments = [{ type: 'Refund', amount: failCodCents / 100 }];
          }
          criticalUpdate.cod_refund_requested = true;
          criticalUpdate.cod_refund_requested_at = new Date().toISOString();
          criticalUpdate.cod_refund_requested_by_name =
            currentUser?.full_name || currentUser?.user_name || currentUser?.email || null;
          const failNotes = String(criticalUpdate.delivery_notes || '');
          if (!failNotes.toLowerCase().includes('refund requested.')) {
            criticalUpdate.delivery_notes = failNotes.trim() ?
              `${failNotes.replace(/\s+$/, '')}\nRefund Requested.` :
              'Refund Requested.';
          }
        }


        // ── After-Hours flag: when a DRIVER cancels a PICKUP while physically at ──
        // the store (within geofence range), mark the pickup as after_hours so the
        // store's "no deliveries" cancellation is reported on After Hours reports.
        // Dispatchers use a separate delete+notify flow and are intentionally skipped.
        const isDriverCancellingPickup = isPickup && status === 'cancelled' &&
          userHasRole(currentUser, 'driver') && currentUser?.id === delivery.driver_id;
        // Diagnostic: every cancel of a pickup logs the full gate breakdown so
        // missed After-Hours flags can be root-caused from device logs.
        console.warn('[AfterHoursGate]', isDriverCancellingPickup ? 'GATE PASS' : 'GATE FAIL', {
          deliveryId: delivery.id,
          isPickup,
          status,
          isDriverRole: userHasRole(currentUser, 'driver'),
          currentUserAppRoles: currentUser?.app_roles || null,
          currentUserId: currentUser?.id,
          pickupDriverId: delivery.driver_id,
          idMatch: currentUser?.id === delivery.driver_id,
        });
        // Only run (and log) the proximity check when the identity/role gate passed —
        // avoids noisy distance logs on regular delivery fails/cancels.
        const withinStoreRange = isDriverCancellingPickup
          ? await isDriverWithinStoreRange({ currentUser, appUsers, store, stores, delivery })
          : false;
        if (isDriverCancellingPickup && withinStoreRange) {
          criticalUpdate.after_hours_pickup = true;
          console.warn('[AfterHoursGate] after_hours_pickup=true SET on cancel', { deliveryId: delivery.id });
        }

        const shouldDeleteSquareCodBeforeFailure = Number(delivery?.cod_total_amount_required || 0) > 0;
        const _failRemainingCount = allRouteDeliveries.filter(d => !['completed','failed','cancelled'].includes(d.status) && d.id !== delivery.id).length;
        // OWNER DIRECTIVE (Oct 14 2026): retro ETA recalculation is PAST-DUE ONLY
        // (same rule as the Complete path) — same-day retro failures follow the
        // regular staleness rule with the REAL clock.
        // OWNER DIRECTIVE (Oct 15 2026, v2): retro failures recascade remaining
        // ETAs via the calculator from the BACKDATED fail time (same rule as the
        // Complete path); regular keeps the staleness rule with the real clock.
        const shouldRecalculateFailureEtas = useRetroactiveTiming
          ? _failRemainingCount > 0
          : (delivery?.delivery_date === localDeviceTodayStr && shouldRefreshRemainingEtas(delivery?.delivery_time_eta || delivery?.delivery_time_start, localTimeString));

        // Fire-and-forget: only needed if the completion timestamp differs from the initial boundary call
        if (criticalUpdate.actual_delivery_time && criticalUpdate.actual_delivery_time !== (delivery.actual_delivery_time || delivery.arrival_time)) {
          appendBoundaryBreadcrumbPoints({ driverId: delivery.driver_id, delivery, allDeliveries, patients, stores, appUsers, terminalStatus: status, completedAt: criticalUpdate.actual_delivery_time }).catch(() => {});
        }
        if (shouldDeleteSquareCodBeforeFailure) syncDeliverySquareCod(delivery.id, { status });

        // ── Terminal engine ──────────────────────────────────────────────────
        const actedOnNextDelivery = delivery?.isNextDelivery === true;
        const _failTerminalResult = await executeTerminalAction({
          status,
          criticalUpdate,
          pendingBreadcrumbsString,
          actedOnNextDelivery,
          shouldRecalculateEtas: shouldRecalculateFailureEtas,
          skipCollapseCard: false,
          etaBaseTime: useRetroactiveTiming ? failActualTime : localTimeString,
          etaSkipWindowFloor: useRetroactiveTiming === true,
        });
        // ────────────────────────────────────────────────────────────────────

        // A FAILURE DROPS THE SHARED REFUND READER (owner report Dec 30 2026: the
        // retry/return badge did not appear until the app was restarted). The reader
        // holds its answer for five minutes, so the refund banner and anything else
        // reading it kept the pre-failure list. Dropping it here means the very next
        // read sees the new failed delivery; the badge forces its own read as well.
        if (String(status || '').toLowerCase() === 'failed') {
          try {
            const { invalidateRefundBannerReads } = await import('../utils/refundBannerReads');
            invalidateRefundBannerReads?.();
          } catch { /* the badge forces its own read anyway */ }
        }
        const _failRouteIsFinished = _failTerminalResult?.routeIsFinished ?? false;
        fabControlEvents.notifyPhaseTwoCompleteRecenter();
        fabControlEvents.reactivateFAB(true, { suppressIfPhase1: true, reason: 'stop_status_change' });
        if (_failRouteIsFinished) {
          // Route is finished — switch to Phase 1 (overview) so the driver sees
          // the full route instead of being zoomed into the last failed stop.
          setTimeout(() => {
            window.dispatchEvent(new CustomEvent('routeFinishedResetToPhase1', {
              detail: { driverId: delivery.driver_id, deliveryDate: delivery.delivery_date }
            }));
          }, 300);
        } else {
          // CRITICAL: Same completionFabRelock dispatch as the Complete handler.
          // Fail/Cancel also needs the FAB to re-engage in phase 2/3 after the
          // terminal action completes. Without this, the FAB stays deactivated
          // (from the deactivateFAB call at the start of the handler) and the
          // map doesn't follow the new next stop.
          const _phaseAfterFail = window.__currentMapViewPhase || 1;
          if (_phaseAfterFail === 2 || _phaseAfterFail === 3) {
            setTimeout(() => {
              window.dispatchEvent(new CustomEvent('completionFabRelock', {
                detail: { phase: _phaseAfterFail, driverId: delivery.driver_id, deliveryDate: delivery.delivery_date }
              }));
            }, 300);
          }
        }
        // Only prompt if no arrival_time reading was already taken for this fridge stop
        if (delivery?.fridge_item && !delivery?.arrival_time) triggerCoolerLogIfNeeded(status === 'failed' ? 'Failed' : 'Cancelled');
        dispatchStopCardActionCollapse();
        onClick?.(null);
        // OWNER RULE (Nov 20 2026): a delivery failed for "Incorrect Address"
        // means the address on file is wrong, so the patient is taken out of
        // the rotation — status flips to inactive. Fire-and-forget so the fail
        // action keeps its fast critical path; re-reads the patient right
        // before writing so a newer status set elsewhere is never stomped.
        if (status === 'failed' && /^incorrect address/i.test(String(reason || '').trim()) && delivery?.patient_id) {
          (async () => {
            try {
              const { offlineDB } = await import('../utils/offlineDatabase');
              const existingPatient = await offlineDB.getById(offlineDB.STORES.PATIENTS, delivery.patient_id).catch(() => null);
              if (!existingPatient || existingPatient.status === 'inactive') return;
              const { updatePatientLocal } = await import('../utils/offlineMutations');
              await updatePatientLocal(delivery.patient_id, { status: 'inactive' });
              toast.info(`${existingPatient.full_name || 'Patient'} set to inactive (incorrect address)`);
            } catch (err) {
              console.warn('[Fail] patient deactivation failed (non-fatal):', err?.message || err);
            }
          })();
        }
        // Fire-and-forget: breadcrumb consolidation and notifications are background work
        queueConsolidateBreadcrumbs({ driverId: delivery.driver_id, deliveryDate: delivery.delivery_date, deliveryId: delivery.id }).catch(() => {});
        if (userHasRole(currentUser, 'driver')) {
          notifyDriverFailed({ driver: currentUser, patientName: isPickup ? `${store?.name || 'Store'} Pickup` : displayName, delivery: { ...delivery, delivery_notes: updatedNotes }, store, appUsers, failureReason: reason }).catch(() => {});
        }
        toast.success(`${isPickup ? 'Pickup' : 'Delivery'} marked as ${status}`, { description: `Dispatch has been notified. Reason: ${reason}` });
      } catch (error) {
        toast.error(`Failed to mark as ${status}: ${error.message}`);
      } finally {
        resumeOfflineSync('delivery_actions');
        driverLocationPoller?.resume?.();
        smartRefreshManager.resume();
        backgroundSyncManager.resume();
        resumeRealtimeSync();
        resetActionLocks(true);
        // ── F: Signal breadcrumb resume after fail/cancel ────────────────────
        window.dispatchEvent(new CustomEvent('breadcrumbResumeAfterAction'));
      }
    });
    if (lockResult?.skipped) return;
  }, [FINISHED_STATUSES, allDeliveries, appUsers, collapseDriverStopCards, currentUser, delivery,
    displayName, executeTerminalAction, forceRefreshDriverDeliveries, isPickup, localDeviceTodayStr,
    localNowParts.time, onClick, onDriverStatusChange, params, patient, pendingFailureStatus,
    resetActionLocks, safeDriver, setIsFailing, setPendingFailureStatus, setShowFailureReasonDialog,
    store, updateDeliveriesLocally, userHasRole]);

  const handleAcceptSingleStop = useCallback(async (projectedDelivery) => {
    if (!projectedDelivery?.id) {
      toast.error('Cannot accept this delivery — missing delivery ID.');
      return;
    }

    const lockResult = await runWithDeliveryActionLock('accept_single_delivery', async () => {
      pauseOfflineSync('delivery_actions');
      pauseOfflineMutations();
      pauseRealtimeSync();
      backgroundSyncManager.pause();
      setIsAcceptingAll(true);

      const { driverLocationPoller } = await import('../utils/driverLocationPoller');
      try {
        driverLocationPoller.pause();
        smartRefreshManager.pause();
        setIsEntityUpdating(true);

        const targetDeliveryId = projectedDelivery.id;
        const driverId = projectedDelivery.driver_id || delivery.driver_id;
        const deliveryDate = projectedDelivery.delivery_date || delivery.delivery_date;
        const storeId = projectedDelivery.store_id || delivery.store_id;
        const ampmDeliveries = projectedDelivery.ampm_deliveries || delivery.ampm_deliveries || 'AM';

        // Get all driver deliveries for this date from local state (client-side)
        const driverDeliveries = (allDeliveries || []).filter(
          (d) => d && d.driver_id === driverId && d.delivery_date === deliveryDate
        );

        const resolvedStore = store || stores?.find((s) => s?.id === storeId);
        const driverAppUser = appUsers.find((u) => u?.user_id === driverId || u?.id === driverId);
        const driverName = driverAppUser?.user_name || driverAppUser?.full_name || '';

        // ── Helper: generate a short unique PUID (3-char alphanumeric) ──
        function generateShortStopId() {
          const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
          let result = '';
          const existingPuids = new Set(driverDeliveries.map((d) => d.stop_id).filter(Boolean));
          for (let i = 0; i < 50; i++) {
            result = '';
            for (let j = 0; j < 3; j++) {
              result += chars.charAt(Math.floor(Math.random() * chars.length));
            }
            if (!existingPuids.has(result)) return result;
          }
          return `P${Date.now().toString(36).slice(-4)}`;
        }

        // ── Helper: get next pickup TR# (multiples of 20) ──
        function getNextPickupTrackingNumber(pickups) {
          const used = [...new Set(
            pickups
              .map((p) => {
                const m = String(p?.tracking_number || '').match(/\d+/);
                const n = m ? parseInt(m[0], 10) : null;
                return (n !== null && n >= 0 && n % 20 === 0) ? n : null;
              })
              .filter((v) => v !== null)
          )].sort((a, b) => a - b);
          let expected = 0;
          for (const t of used) {
            if (t > expected) break;
            if (t === expected) expected += 20;
          }
          return String(expected).padStart(2, '0');
        }

        // ── Helper: get next stop_order ──
        const maxStopOrder = driverDeliveries.reduce((max, d) => {
          const s = Number(d?.stop_order);
          return Number.isFinite(s) && s > max ? s : max;
        }, 0);

        // ── Helper: local time string ──
        const now = new Date();
        const pad2 = (n) => String(n).padStart(2, '0');
        const nowLocal = `${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
        const nowPlus5 = new Date(now.getTime() + 5 * 60000);
        const nowPlus5Str = `${pad2(nowPlus5.getHours())}:${pad2(nowPlus5.getMinutes())}`;

        // ════════════════════════════════════════════════════════════════════
        // STEP 1: Create the new pickup (client-side)
        // ════════════════════════════════════════════════════════════════════
        const existingPickups = driverDeliveries.filter(
          (d) => d && !d.patient_id && !d._interstore_source_id && !d._interstore_dest_id
        );
        const newPuid = generateShortStopId();
        const newPickupTR = getNextPickupTrackingNumber(existingPickups);
        const newPickupStopOrder = maxStopOrder + 1;

        // Get store time windows for the pickup
        const dow = new Date(deliveryDate.replace(/-/g, '/')).getDay();
        const isWeekday = dow >= 1 && dow <= 5;
        const slotStartField = isWeekday
          ? (ampmDeliveries === 'PM' ? 'weekday_pm_start' : 'weekday_am_start')
          : dow === 6
            ? (ampmDeliveries === 'PM' ? 'saturday_pm_start' : 'saturday_am_start')
            : (ampmDeliveries === 'PM' ? 'sunday_pm_start' : 'sunday_am_start');
        const slotEndField = isWeekday
          ? (ampmDeliveries === 'PM' ? 'weekday_pm_end' : 'weekday_am_end')
          : dow === 6
            ? (ampmDeliveries === 'PM' ? 'saturday_pm_end' : 'saturday_am_end')
            : (ampmDeliveries === 'PM' ? 'sunday_pm_end' : 'sunday_am_end');

        const newPickup = {
          stop_id: newPuid,
          puid: newPuid,
          store_id: storeId,
          delivery_id: `DID-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
          company_id: resolveDeliveryCompanyId(currentUser),
          delivery_date: deliveryDate,
          driver_id: driverId,
          driver_name: driverName,
          dispatcher_id: currentUser?.id || null,
          created_by_app_user_id: currentUser?.id || null,
          ampm_deliveries: ampmDeliveries,
          status: 'en_route',
          // Pickup gets NOW as its time window start
          delivery_time_start: nowLocal,
          delivery_time_end: resolvedStore?.[slotEndField] || '',
          delivery_time_eta: nowLocal,
          tracking_number: newPickupTR,
          stop_order: newPickupStopOrder,
          after_hours_pickup: true,
          isNextDelivery: true,
        };

        console.log(`[AcceptSingle] STEP 1 — New pickup created: id=pending, puid=${newPuid}, TR=${newPickupTR}, stop_order=${newPickupStopOrder}`);

        // Register pending updates so WebSocket echoes from our backend writes
        // don't trigger a full refresh that overwrites local state
        smartRefreshManager.registerPendingUpdate(targetDeliveryId, driverId, deliveryDate);

        // Write pickup to offline DB immediately
        try {
          const { offlineDB } = await import('../utils/offlineDatabase');
          await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, [newPickup]);
        } catch (e) {
          console.warn('[AcceptSingle] offlineDB save for pickup failed:', e?.message || e);
        }

        // Create pickup on the backend (fire-and-forget — we already have local data)
        let createdPickup = null;
        try {
          createdPickup = await base44.entities.Delivery.create({
            stop_id: newPuid,
            puid: newPuid,
            store_id: storeId,
            delivery_id: newPickup.delivery_id,
            delivery_date: deliveryDate,
            driver_id: driverId,
            driver_name: driverName,
            dispatcher_id: currentUser?.id || null,
            created_by_app_user_id: currentUser?.id || null,
            ampm_deliveries: ampmDeliveries,
            status: 'en_route',
            delivery_time_start: nowLocal,
            delivery_time_end: newPickup.delivery_time_end,
            delivery_time_eta: nowLocal,
            tracking_number: newPickupTR,
            stop_order: newPickupStopOrder,
            after_hours_pickup: true,
            isNextDelivery: true,
          });
          // Update local pickup with the real ID from the server
          if (createdPickup?.id) {
            newPickup.id = createdPickup.id;
            try {
              const { offlineDB } = await import('../utils/offlineDatabase');
              await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, [newPickup]);
            } catch (_) {}
          }
          console.log(`[AcceptSingle] Pickup created on server: id=${createdPickup?.id}`);
          if (createdPickup?.id) {
            smartRefreshManager.registerPendingUpdate(createdPickup.id, driverId, deliveryDate);
          }
        } catch (e) {
          console.warn('[AcceptSingle] Backend pickup create failed (proceeding with local):', e?.message || e);
        }

        // ════════════════════════════════════════════════════════════════════
        // STEP 2: Set isNextDelivery=true on new pickup, clear all others
        // ════════════════════════════════════════════════════════════════════
        const allDriverDeliveries = [...driverDeliveries];
        const updatedDeliveries = [];

        for (const d of allDriverDeliveries) {
          if (d?.isNextDelivery === true) {
            updatedDeliveries.push({ ...d, isNextDelivery: false });
          }
        }

        // Write isNextDelivery=false to all previous holders (local + backend)
        for (const d of updatedDeliveries) {
          updateDeliveryLocal(d.id, { isNextDelivery: false }, { skipSmartRefresh: true }).catch(() => {});
          base44.entities.Delivery.update(d.id, { isNextDelivery: false }).catch(() => {});
        }

        console.log(`[AcceptSingle] STEP 2 — isNextDelivery set on new pickup, cleared ${updatedDeliveries.length} others`);

        // ════════════════════════════════════════════════════════════════════
        // STEP 3: Reassign selected delivery to new PUID, resequence its TR#
        // ════════════════════════════════════════════════════════════════════
        const pickupBaseTR = parseInt(newPickupTR, 10);
        const newDeliveryTR = String(pickupBaseTR + 1).padStart(2, '0');

        // CYCLING LOOP (owner directive + correction Dec 14 2026): a cycling
        // marker takes the accept moment + 5, a CYCLING stop queues behind the
        // loop's START marker + 5, and a DRIVING stop accepted while the loop is
        // still active queues behind the loop's END marker + 5. Outside a loop the
        // existing rule stands: keep a projected start, else now + 5.
        const _markerInfoSingle = getCyclingMarkerDisplayInfo(projectedDelivery);
        const _loopAnchorSingle = resolveCyclingLoopAnchor({
          deliveries: driverDeliveries,
          driverId: projectedDelivery?.driver_id,
          deliveryDate: projectedDelivery?.delivery_date,
          acceptAnchor: nowPlus5Str,
        });
        const _singleRes = (_markerInfoSingle.isCyclingMarker || _loopAnchorSingle)
          ? resolveAcceptedStopStart({
              delivery: projectedDelivery,
              patientWindowStart: null,
              isCyclingMarker: _markerInfoSingle.isCyclingMarker,
              loopAnchor: _loopAnchorSingle,
              acceptAnchor: nowPlus5Str,
            })
          : null;
        const singleAcceptStart = _singleRes
          ? _singleRes.start
          : (projectedDelivery.delivery_time_start || nowPlus5Str);
        // ── WHO SET THIS START (owner rule Dec 30 2026) ───────────────────────
        // "So stops are getting stamped at accept time only because it helps to
        // order them after the pickup ... I also get stamped with the cycling
        // route and marker plus 5 minutes ... in order to force them outside the
        // loop. That's all these timestamps are used for when accepting stops,
        // they're not an absolute because eventually these delivery start times
        // are going to become past times. They're just generic start times."
        // Accept Single stamped a start and never recorded that the APP chose it,
        // so the stop read as a patient promise and gated the sequencer. Only a
        // genuine promise (the delivery's own future start, or the patient's
        // window) is NOT inferred.
        const singleStartInferred = _singleRes
          ? (_singleRes.source !== 'own_promise' && _singleRes.source !== 'patient_promise')
          : !projectedDelivery.delivery_time_start;

        const updatedDelivery = {
          ...projectedDelivery,
          puid: newPuid,
          tracking_number: newDeliveryTR,
          // STEP 3b: accept-time start (now + 5), or the cycling loop anchor
          delivery_time_start: singleAcceptStart,
          time_window_inferred: singleStartInferred,
          delivery_time_eta: singleAcceptStart,
          // STEP 4: Status → in_transit
          status: 'in_transit',
          isNextDelivery: false,
        };

        console.log(`[AcceptSingle] STEP 3-4 — Delivery reassigned: puid=${newPuid}, TR=${newDeliveryTR}, status=in_transit, time_start=${singleAcceptStart}${_loopAnchorSingle ? ` (loop anchors: entry ${_loopAnchorSingle.cyclingStr || '-'}, exit ${_loopAnchorSingle.exitStr || '-'})` : ''}`);

        // Write to offline DB
        try {
          const { offlineDB } = await import('../utils/offlineDatabase');
          await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, [updatedDelivery]);
        } catch (e) {
          console.warn('[AcceptSingle] offlineDB save for delivery failed:', e?.message || e);
        }

        // Backend write — use BOTH updateDeliveryLocal (local sync) AND direct entity update (persist)
        // The direct entity update ensures the change persists even if updateDeliveryLocal's queue is delayed
        updateDeliveryLocal(targetDeliveryId, {
          status: 'in_transit',
          puid: newPuid,
          tracking_number: newDeliveryTR,
          delivery_time_start: updatedDelivery.delivery_time_start,
          delivery_time_eta: updatedDelivery.delivery_time_eta,
          isNextDelivery: false,
        }, { skipSmartRefresh: true }).catch((e) => {
          console.warn('[AcceptSingle] updateDeliveryLocal failed:', e?.message || e);
        });
        // Direct backend persist (fire-and-forget but more reliable path)
        base44.entities.Delivery.update(targetDeliveryId, {
          status: 'in_transit',
          puid: newPuid,
          tracking_number: newDeliveryTR,
          delivery_time_start: updatedDelivery.delivery_time_start,
          delivery_time_eta: updatedDelivery.delivery_time_eta,
          isNextDelivery: false,
        }).catch((e) => {
          console.warn('[AcceptSingle] Backend delivery update failed:', e?.message || e);
        });

        // Broadcast the isNextDelivery=false updates + new pickup + updated delivery to UI
        // Freeze card order first — the optimizer's freshDeliveries release the lock.
        window.dispatchEvent(new CustomEvent('routeDisplayOrderLock', { detail: { driverId, deliveryDate } }));
        const allLocalUpdates = [...updatedDeliveries, newPickup, updatedDelivery];
        updateDeliveriesLocally?.(allLocalUpdates, false);

        window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
          detail: {
            triggeredBy: 'acceptSingle',
            driverId,
            deliveryDate,
            preserveLocalState: true,
            freshDeliveries: allLocalUpdates,
            alreadyOptimized: false
          }
        }));
        window.dispatchEvent(new CustomEvent('pendingToInTransit', { detail: { driverId, deliveryDate } }));
        invalidate('Delivery');

        // ════════════════════════════════════════════════════════════════════
        // STEP 5: Check message rules and send Accept notification
        // ════════════════════════════════════════════════════════════════════
        // Accept Single is driver-only now — the dispatcher/admin "Assign on
        // behalf of driver" path has been removed (button hidden, code path retired).
        notifyDriverAcceptedStops({
          actor: currentUser,
          driver: currentUser,
          store: resolvedStore,
          appUsers,
          deliveries: [projectedDelivery],
          pendingCount: 1,
          patientName: projectedDelivery.patient_name || '',
        }).catch((e) => console.warn('[AcceptSingle] notifyDriverAcceptedStops failed:', e?.message || e));

        console.log(`[AcceptSingle] STEP 5 — Notifications sent`);

        // ════════════════════════════════════════════════════════════════════
        // STEP 6: Route optimization and polylines (client-side)
        // ════════════════════════════════════════════════════════════════════
        window.dispatchEvent(new CustomEvent('routeOptimizationStarted', {
          detail: { source: 'accept_single', driverId, deliveryDate }
        }));

        // Merge all updates into allDeliveries for the optimizer
        const _changedMap = new Map();
        for (const d of allLocalUpdates) {
          if (d?.id) _changedMap.set(d.id, d);
        }
        const _fullDeliveries = [
          ...(allDeliveries || []).map((d) => _changedMap.get(d?.id) || d),
          ...allLocalUpdates.filter((d) => d?.id && !(allDeliveries || []).find((a) => a?.id === d.id)),
        ];

        // Resolve driver location for optimizer
        const driverLat = Number(driverAppUser?.current_latitude);
        const driverLon = Number(driverAppUser?.current_longitude);
        const currentLocation = Number.isFinite(driverLat) && Number.isFinite(driverLon)
          ? { lat: driverLat, lon: driverLon }
          : null;

        try {
          const coordResult = await performRouteOptimization({
            driverId,
            deliveryDate,
            currentLocation,
            deliveries: _fullDeliveries,
            patients,
            stores,
            appUsers,
            source: 'accept_single',
            bypassDriverStatus: true,
          }).catch((err) => {
            console.error('[AcceptSingle] Optimization error:', err?.message || err);
            return null;
          });

          // ACCEPT-ORDER DIAGNOSTIC (Nov 9 2026): owner report — the accept run
          // sequenced the remaining stops differently from an immediate manual
          // FAB (Beverly pulled ahead of Catherine, causing backtracking). Log the
          // pre/post order plus each active stop's window so the next accept shows
          // whether the engine received different window data or decided differently.
          try {
            const _act = (_fullDeliveries || []).filter((d) => d && String(d.driver_id) === String(driverId)
              && d.delivery_date === deliveryDate
              && !['completed', 'failed', 'cancelled'].includes(String(d.status || '')))
              .sort((a, b) => (Number(a.stop_order) || 9999) - (Number(b.stop_order) || 9999));
            const _before = _act.map((d) => `${d.stop_order}:${d.stop_id || d.id}`);
            const _wins = _act.map((d) => `${d.stop_id || d.id}[${d.delivery_time_start || '-'}~${d.delivery_time_end || '-'}]`);
            const _after = (Array.isArray(coordResult?.optimizeData?.writeBatch) ? coordResult.optimizeData.writeBatch : [])
              .filter((u) => u?.data && u.data.stop_order !== undefined)
              .sort((a, b) => (Number(a.data.stop_order) || 9999) - (Number(b.data.stop_order) || 9999))
              .map((u) => `${u.data.stop_order}:${u.id}`);
            console.warn(`[AcceptOrder] degraded=${!!coordResult?.isDegraded} sequenced=${_after.length} before=${_before.join(',')} after=${_after.join(',')} windows=${_wins.join(',')}`);
          } catch (_) { /* diagnostic only */ }

          // CRITICAL: Use the optimizer's freshDeliveries (local data merged with writeBatch).
          // DO NOT call forceRefreshDriverDeliveries — that fetches from the DB where
          // the fire-and-forget writes haven't committed yet, causing stale data to
          // overwrite our local changes.
          let freshDeliveries = coordResult?.freshDeliveries || [];

          // If optimizer didn't return fresh data, use our local merged deliveries
          if (!Array.isArray(freshDeliveries) || freshDeliveries.length === 0) {
            freshDeliveries = _fullDeliveries;
            console.warn('[AcceptSingle] No freshDeliveries from optimizer, using local data');
          }

          // Patch isNextDelivery on the local data (optimizer doesn't touch this field)
          for (const d of freshDeliveries) {
            if (d?.id === newPickup.id || d?.stop_id === newPuid) {
              d.isNextDelivery = true;
            } else if (d?.isNextDelivery === true) {
              d.isNextDelivery = false;
            }
          }

          // Ensure the new pickup is present in freshDeliveries (in case the optimizer
          // didn't include it because it wasn't in the resolvedDeliveries)
          const hasNewPickup = freshDeliveries.some(
            (d) => d?.id === newPickup.id || d?.stop_id === newPuid
          );
          if (!hasNewPickup && newPickup.id) {
            freshDeliveries = [...freshDeliveries, newPickup];
          }

          // Ensure the updated delivery has the correct status/puid in freshDeliveries
          for (const d of freshDeliveries) {
            if (d?.id === targetDeliveryId) {
              d.status = 'in_transit';
              d.puid = newPuid;
              d.tracking_number = newDeliveryTR;
              d.delivery_time_start = updatedDelivery.delivery_time_start;
              d.delivery_time_eta = updatedDelivery.delivery_time_eta;
              d.isNextDelivery = false;
            }
          }

          // Write to offline DB and update UI — all from local data, no DB fetch
          const { offlineDB } = await import('../utils/offlineDatabase');
          await Promise.all(freshDeliveries.map((d) => offlineDB.save(offlineDB.STORES.DELIVERIES, d).catch(() => {})));
          updateDeliveriesLocally?.(freshDeliveries, false);

          // Re-assert isNextDelivery on the pickup in the DB (fire-and-forget)
          if (newPickup.id) {
            base44.entities.Delivery.update(newPickup.id, { isNextDelivery: true }).catch(() => {});
          }
          // Clear isNextDelivery on all other stops in the DB (fire-and-forget)
          for (const d of freshDeliveries) {
            if (d?.id !== newPickup.id && d?.isNextDelivery === false) {
              base44.entities.Delivery.update(d.id, { isNextDelivery: false }).catch(() => {});
            }
          }

          window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
            detail: {
              triggeredBy: 'acceptSingleOptimized',
              driverId,
              deliveryDate,
              alreadyOptimized: true,
              preserveLocalState: true,
              freshDeliveries: freshDeliveries,
            }
          }));
          window.dispatchEvent(new CustomEvent('polylineUpdated', { detail: { driverId, deliveryDate, source: 'accept_single_button' } }));

          console.log(`[AcceptSingle] STEP 6 — Optimization complete: ${freshDeliveries.length} deliveries, optimizer=${coordResult?.success ? 'OK' : 'FALLBACK'}`);

          // TR# recalculation (LOCAL — no server round-trip, no stale data, no timeout)
          try {
            const _singleTRUpdates = recalculateTrackingNumbersLocal({ deliveries: freshDeliveries, stores, patients });
            if (_singleTRUpdates.length > 0) {
              console.log(`[AcceptSingle] Recalculated ${_singleTRUpdates.length} tracking numbers locally`);
              await applyTrackingNumberUpdates({ updates: _singleTRUpdates, allDeliveries: freshDeliveries, updateDeliveriesLocally, updateDeliveryLocal });
              window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
                detail: { triggeredBy: 'acceptSingleTRRecalc', driverId, deliveryDate, alreadyOptimized: true, preserveLocalState: true, freshDeliveries }
              }));
            }
          } catch (e) { console.warn('[AcceptSingle] Local TR recalc failed:', e?.message || e); }

        } catch (optErr) {
          console.error('[AcceptSingle] Optimization failed:', optErr);
          // Non-fatal — the delivery is already in_transit locally
        }

        // COD reconcile if needed — patch carries the just-written local projection
        if (projectedDelivery.cod_total_amount_required && Number(projectedDelivery.cod_total_amount_required) > 0) {
          syncDeliverySquareCod(targetDeliveryId, {
            status: 'in_transit',
            cod_total_amount_required: projectedDelivery.cod_total_amount_required,
            patient_name: projectedDelivery.patient_name || '',
            delivery_date: projectedDelivery.delivery_date || delivery.delivery_date,
            store_id: storeId,
          });
        }

        toast.success(`Accepted delivery for ${projectedDelivery.patient_name || 'patient'}`);

      } catch (error) {
        console.error('[AcceptSingle] Error:', error);
        toast.error(`Failed to accept delivery: ${error.message}`);
        throw error;
      } finally {
        window.dispatchEvent(new CustomEvent('routeOptimizationComplete', {
          detail: { source: 'accept_single', driverId: projectedDelivery.driver_id || delivery.driver_id, deliveryDate: projectedDelivery.delivery_date || delivery.delivery_date }
        }));
        // Resume all managers — each wrapped in try/catch so one failure
        // doesn't prevent the others from resuming
        try { resumeRealtimeSync(); } catch (e) { console.warn('[AcceptSingle] resumeRealtimeSync failed:', e?.message); }
        try { resumeOfflineSync('delivery_actions'); } catch (e) { console.warn('[AcceptSingle] resumeOfflineSync failed:', e?.message); }
        try { resumeOfflineMutations(); } catch (e) { console.warn('[AcceptSingle] resumeOfflineMutations failed:', e?.message); }
        try { backgroundSyncManager.resume(); } catch (e) { console.warn('[AcceptSingle] backgroundSyncManager.resume failed:', e?.message); }
        try { driverLocationPoller.resume(); } catch (e) { console.warn('[AcceptSingle] driverLocationPoller.resume failed:', e?.message); }
        try { smartRefreshManager.restart(); } catch (e) { console.warn('[AcceptSingle] smartRefreshManager.restart failed:', e?.message); }
        setIsEntityUpdating(false);
        setIsAcceptingAll(false);
        dispatchStopCardActionCollapse();
        onClick?.(null);
      }
    });
    if (lockResult?.skipped) return;
  }, [allDeliveries, appUsers, currentUser, delivery, onClick, patients, setIsAcceptingAll, setIsEntityUpdating, store, stores, updateDeliveriesLocally, userHasRole]);

  return {
    executeAcceptAllStops,
    handleAcceptAllStops,
    handleCompleteAction,
    handleFailureConfirm,
    handleAcceptSingleStop,
  };
}
