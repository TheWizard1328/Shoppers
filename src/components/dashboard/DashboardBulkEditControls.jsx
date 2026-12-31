import React, { useCallback, useMemo, useState } from "react"; // useMemo already imported
import { usePanelBottomPx } from '@/components/dashboard/usePanelBottomPx';
import { useDevice } from '@/components/utils/DeviceContext';
import { restartStatusForDelivery } from '@/components/utils/deliveryTypeUtils';
import { PencilLine, Trash2, X, AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle } from
"@/components/ui/alert-dialog";
import BulkEditStopsPanel from "@/components/deliveries/BulkEditStopsPanel";
import BulkEditErrorBoundary from "@/components/deliveries/BulkEditErrorBoundary";
import { updateDeliveryLocal, deleteDeliveryLocal, updatePatientLocal } from "@/components/utils/offlineMutations";
import { ensureRouteHasNextStop } from "@/components/utils/nextDeliveryGuard";
import { enterBatchSilentMode, exitBatchSilentMode } from "@/components/utils/entityMutations";
import { useAppData } from "@/components/utils/AppDataContext";
import { getDriverNameForStorage } from "@/components/utils/driverUtils";
import { optimizeRoutesForMovePairs, collectRouteMovePairs } from "@/components/utils/routeMoveOptimizer";
import { invalidate } from "@/components/utils/dataManager";
import { base44 } from "@/api/base44Client";
import { smartRefreshManager } from "@/components/utils/smartRefreshManager";
import { lockDeliveryFields } from "@/components/utils/completionLockout";
import { markDeleted } from "@/components/utils/deletedDeliveryRegistry";

export default function DashboardBulkEditControls({
  deliveriesWithStopOrder = [],
  drivers = [],
  stores = [],
  allDeliveries = [],
  patients = [],
  currentUser,
  stopCardsBaseHeight = 0,
  immersiveHidden = false,
  refreshData,
  selectedDeliveryIds = {},
  onSelectionChange,
  onBulkDeleteComplete,
  onBulkApplyComplete
}) {
  const { isMobile } = useDevice();
  // Same convention as FABControls.tempBadgeBottom / LiveTempBadge — reads the live
  // CSS var so the pill tracks native bottom-nav height changes without a re-render.
  const bottomNavHeightForBulkEdit = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--bottom-nav-height') || '0', 10) || 0;
  // OWNER REQUEST (Nov 26 2026): anchor to the stop card panel's live top edge.
  const fallbackPanelBottomForBulkEdit = (stopCardsBaseHeight || 0) + bottomNavHeightForBulkEdit + 10;
  const panelBottomForBulkEdit = usePanelBottomPx(fallbackPanelBottomForBulkEdit, 5, stopCardsBaseHeight || 0);
  const { appUsers, applyDeliveryChangesLocally } = useAppData();
  const effectiveDrivers = useMemo(() => {
    if (drivers && drivers.length > 0) return drivers;
    if (!appUsers) return [];
    return appUsers.filter((au) => au && au.app_roles?.includes('driver') && au.status !== 'inactive' && au.user_name);
  }, [drivers, appUsers]);
  const [showBulkEditPanel, setShowBulkEditPanel] = useState(false);

  const openBulkEditPanel = useCallback(() => {
    smartRefreshManager.pause();
    window.dispatchEvent(new CustomEvent('bulkEditPanelStateChange', { detail: { open: true } }));
    setShowBulkEditPanel(true);
  }, []);

  const closeBulkEditPanel = useCallback((open) => {
    if (!open) smartRefreshManager.resume();
    window.dispatchEvent(new CustomEvent('bulkEditPanelStateChange', { detail: { open } }));
    setShowBulkEditPanel(open);
  }, []);
  const [isSaving, setIsSaving] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);

  const selectedDeliveries = useMemo(() => {
    const ids = Object.keys(selectedDeliveryIds).filter((id) => selectedDeliveryIds[id]);
    if (ids.length === 0) return [];
    const idSet = new Set(ids);
    return deliveriesWithStopOrder.filter((delivery) => delivery?.id && idSet.has(delivery.id));
  }, [deliveriesWithStopOrder, selectedDeliveryIds]);

  const selectedCount = selectedDeliveries.length;

  const hasCyclingMarkerSelected = useMemo(() => selectedDeliveries.some((d) => d?.is_cycling_marker), [selectedDeliveries]);
  const pickupCount = useMemo(() => selectedDeliveries.filter((d) => !d?.patient_id && !d?.is_cycling_marker).length, [selectedDeliveries]);
  const deliveryCount = useMemo(() => selectedDeliveries.filter((d) => !!d?.patient_id).length, [selectedDeliveries]);

  // Pending deliveries directly selected
  const pendingDeliveryCount = useMemo(() => selectedDeliveries.filter((d) => d?.patient_id && d?.status === "pending").length, [selectedDeliveries]);

  // Pending deliveries in the full route that are linked to one of the pickups being deleted (but not themselves selected)
  const linkedPendingCount = useMemo(() => {
    const deletedPickupStopIds = new Set(
      selectedDeliveries.filter((d) => !d?.patient_id && d?.stop_id).map((d) => d.stop_id)
    );
    if (deletedPickupStopIds.size === 0) return 0;
    return allDeliveries.filter((d) =>
    d?.patient_id &&
    d?.status === "pending" &&
    d?.puid && deletedPickupStopIds.has(d.puid) &&
    !selectedDeliveryIds[d.id]
    ).length;
  }, [selectedDeliveries, allDeliveries, selectedDeliveryIds]);

  const clearSelection = useCallback(() => {
    Object.keys(selectedDeliveryIds).forEach((deliveryId) => {
      onSelectionChange?.(deliveryId, false);
    });
    setShowBulkEditPanel(false);
  }, [onSelectionChange, selectedDeliveryIds]);

  // initialValues is passed from BulkEditStopsPanel via onApply so we can diff against it
  const handleApply = useCallback(async (values, initialValues, patientWindowEdits = {}) => {
    if (selectedDeliveries.length === 0) return;
    setIsSaving(true);

    try {
      // Build shared updates — only include fields that actually changed
      const sharedUpdates = {};

      // Delivery date
      if (values.delivery_date && values.delivery_date !== initialValues.delivery_date) {
        sharedUpdates.delivery_date = values.delivery_date;
      }

      // Time windows (allow clearing to null)
      if (values.delivery_time_start !== initialValues.delivery_time_start) {
        sharedUpdates.delivery_time_start = values.delivery_time_start || null;
      }
      if (values.delivery_time_end !== initialValues.delivery_time_end) {
        sharedUpdates.delivery_time_end = values.delivery_time_end || null;
      }

      // Driver
      if (values.driverChoice !== initialValues.driverChoice) {
        if (values.driverChoice === "unassigned") {
          sharedUpdates.driver_id = null;
          sharedUpdates.driver_name = "";
        } else if (values.driverChoice !== "unchanged") {
          const selectedDriver = effectiveDrivers.find((d) => d.id === values.driverChoice);
          if (selectedDriver) {
            sharedUpdates.driver_id = selectedDriver.id;
            sharedUpdates.driver_name = getDriverNameForStorage(selectedDriver);
          }
        }
      }

      // Travel mode — apply whenever the user has explicitly selected a mode (not mixed)
      // Only include transport_mode (not finished_leg_transport_mode — not an entity field)
      if (values.travelModeChoice && values.travelModeChoice !== "mixed") {
        sharedUpdates.transport_mode = values.travelModeChoice;
      }

      // AM/PM (only if changed and not "unchanged")
      if (values.ampmChoice !== initialValues.ampmChoice && values.ampmChoice !== "unchanged") {
        sharedUpdates.ampm_deliveries = values.ampmChoice;
      }

      // Store/slot (parse storeId and slot from "storeId::slot" format)
      if (values.storeChoice !== "unchanged") {
        const [storeId, slot] = String(values.storeChoice).split("::");
        if (storeId) {
          sharedUpdates.store_id = storeId;
          if (slot) sharedUpdates.ampm_deliveries = slot;
        }
      }

      // BULK NEXT-STOP CLAIM (owner Nov 22 2026): carrying the flag forward only
      // helps when something in the batch already had it. On a route that had NO
      // next stop, a bulk In Transit / En Route flip carried nothing, so
      // nextDeliveryGuard restored a flag over and over (16+ restores in one
      // hour across devices). The edit now claims the flag on the first affected
      // stop (lowest stop_order) in the SAME write, so the guard has nothing to
      // repair.
      // OWNER REPORT (Nov 25 2026): changing only the time windows on a batch of
      // already-In Transit stops made one of them jump to "next". The status
      // select opens on the batch's CURRENT status (in_transit/en_route normalise
      // to in_transit_or_en_route), so it looked like a status edit and the claim
      // below fired. A claim now requires the user to actually CHANGE the status.
      const statusChoiceIsActive = values.statusChoice === "in_transit_or_en_route"
        || values.statusChoice === "in_transit"
        || values.statusChoice === "en_route";
      const statusActuallyChanged = values.statusChoice !== "unchanged"
        && values.statusChoice !== initialValues?.statusChoice;
      const bulkSetsActiveStatus = statusChoiceIsActive && statusActuallyChanged;
      const batchHasNextStop = selectedDeliveries.some((d) => d?.isNextDelivery === true);
      let claimedNextId = null;
      if (bulkSetsActiveStatus && !batchHasNextStop) {
        const orderedForClaim = [...selectedDeliveries].sort(
          (a, b) => (Number(a?.stop_order) || 9999) - (Number(b?.stop_order) || 9999)
        );
        claimedNextId = orderedForClaim[0]?.id || null;
      }
      // HOLDER OUTSIDE THE SELECTION (owner Nov 23 2026): w275 only touched stops
      // inside the batch. A stop that already held isNextDelivery but was not
      // selected kept the flag, so two stops read as "next" and the guard fought
      // over them. That stale holder is released in this same write.
      const selectedIdSet = new Set(selectedDeliveries.map((d) => String(d?.id || '')));
      const routeDriverIds = new Set(selectedDeliveries.map((d) => String(d?.driver_id || '')));
      const staleHolderIds = bulkSetsActiveStatus
        ? (allDeliveries || [])
            .filter((d) => d?.id
              && !selectedIdSet.has(String(d.id))
              && d.isNextDelivery === true
              && !['completed', 'failed', 'cancelled'].includes(String(d.status || ''))
              && (!routeDriverIds.size || routeDriverIds.has(String(d.driver_id || ''))))
            .map((d) => d.id)
        : [];

      // STEP 1: Build per-delivery payloads
      const perDeliveryPayloads = selectedDeliveries.map((delivery) => {
        const payload = { ...sharedUpdates };

        // Status is per-delivery (pickup vs delivery determines en_route vs in_transit)
        if (values.statusChoice !== "unchanged") {
          // SHARED RULE (restartStatusForDelivery): only a genuine store pickup
          // becomes en_route. An inter-store stop has no patient_id but must be
          // in_transit (owner bug Nov 20 2026 — restarting an ISD wrote en_route).
          // OWNER REPORT (Nov 25 2026): a time-window-only edit must not rewrite
          // status either, so an unchanged status is skipped entirely (that write
          // could also flip an in_transit pickup to en_route for no reason).
          const nextStatus = values.statusChoice === "in_transit_or_en_route" ?
          restartStatusForDelivery(delivery) :
          values.statusChoice;
          if (nextStatus && nextStatus !== delivery?.status) {
            payload.status = nextStatus;
          }
        }

        // PUID: only apply if admin changed it (and storeChoice is not overriding)
        if (values.puid !== initialValues.puid && values.storeChoice === "unchanged") {
          payload.puid = values.puid || null;
        }

        // After hours — applies to BOTH pickups and deliveries (a delivery's
        // after_hours_pickup doubles its base pay). Only write when changed.
        if (values.after_hours_pickup !== undefined && values.after_hours_pickup !== initialValues.after_hours_pickup) {
          payload.after_hours_pickup = values.after_hours_pickup;
        }

        // ── NEXT-STOP FLAG MUST RIDE ALONG (owner report Nov 12 2026) ────────
        // A bulk status flip used to write this batch with NO isNextDelivery,
        // so every downstream writer that merged the batch (stale prop upsert,
        // optimizer pass triggered by the status change, another device's echo)
        // had nothing to preserve and the route ended up with ZERO next stops.
        // nextDeliveryGuard then restored the flag over and over - 20 restores
        // in one hour. Carrying the current value on the batch itself means the
        // flag survives the write instead of being repaired afterwards.
        if (delivery?.isNextDelivery === true) {
          payload.isNextDelivery = true;
        }

        // No stop in the batch carried the flag — claim it here (see above).
        if (claimedNextId && delivery?.id === claimedNextId && payload.isNextDelivery !== true) {
          payload.isNextDelivery = true;
        }

        // ── A RESET STOP HANDS THE FLAG ON (owner report Dec 23 2026) ────────
        // "it should also reset the next delivery to the next active stop if one
        // of the reset stops was the next delivery."
        //
        // Carrying the flag forward is right for an ACTIVE flip, but on a reset to
        // Pending (or Staged) it left the flag sitting on a stop the driver no
        // longer has. nextDeliveryGuard returns early the moment it sees a flag, so
        // the route looked healthy and no next active stop was ever elected — the
        // driver's "next" card pointed at a pending stop. The reset stop releases
        // the flag in this same write; STEP 9 then elects the next ACTIVE stop
        // (pickNextStopCandidate never flags a pending stop), and with no accepted
        // stop left the route correctly has none.
        const _resettingToInactive = payload.status === 'pending' || payload.status === 'staged';
        if (_resettingToInactive) {
          if (delivery?.isNextDelivery === true || delivery?.next_flag_owner) {
            payload.isNextDelivery = false;
            payload.next_flag_owner = null;
          }
          return { delivery, payload };
        }

        return { delivery, payload };
      }).filter(({ payload }) => Object.keys(payload).length > 0);

      // STEP 2: Optimistically update React state immediately (before any async writes)
      // This ensures the UI reflects the change right away without waiting for refreshData()
      if (perDeliveryPayloads.length > 0) {
        applyDeliveryChangesLocally({
          upserts: perDeliveryPayloads.map(({ delivery, payload }) => ({
            ...delivery,
            ...payload
          }))
        });
      }

      // STEP 3: Register all affected delivery IDs in smartRefreshManager BEFORE
      // any backend writes. This ensures that WebSocket echoes from our own
      // backend writes are recognized as self-originated and skipped (not
      // triggering full UI re-renders that would overwrite our optimistic state).
      const affectedIds = perDeliveryPayloads.map(({ delivery }) => delivery.id);
      const driverId = perDeliveryPayloads[0]?.delivery?.driver_id;
      const deliveryDate = perDeliveryPayloads[0]?.delivery?.delivery_date;
      try {
        for (const id of affectedIds) {
          smartRefreshManager.registerPendingUpdate(id, driverId, deliveryDate);
        }
      } catch (_) {}

      // STEP 4: Enter batch silent mode — suppresses ALL per-record notifyMutation
      // and broadcastMutation calls during the writes below. Without this, each
      // updateDeliveryLocal call would fire a separate notifyMutation →
      // deliveriesUpdated event → UI re-render + downstream optimization triggers.
      enterBatchSilentMode();

      try {
        // STEP 5: Write ALL deliveries to IDB + backend in parallel.
        // isBatchOperation: true → IDB write still happens, backend write still
        // happens, but per-record notifyMutation is suppressed by batch silent mode.
        // We do NOT use isBatchOperation: true because that would QUEUE the backend
        // write to pending mutations instead of writing immediately. We want
        // immediate backend writes with suppressed UI notifications.
        const _t0 = Date.now();
        const _results = await Promise.all(perDeliveryPayloads.map(async ({ delivery, payload }) => {
          console.warn(`🔍 [BulkEdit] Applying to ${delivery.id} (status=${delivery.status || '?'} patient=${!!delivery.patient_id}): payload=${JSON.stringify(payload)}`);
          try {
            const result = await updateDeliveryLocal(delivery.id, payload, { skipSmartRefresh: true, isBatchOperation: false });
            console.warn(`🔍 [BulkEdit] updateDeliveryLocal result for ${delivery.id}: ${result === null ? 'NULL (blocked)' : result === undefined ? 'undefined' : 'ok, status now=' + (result?.status || '?')}`);
            return result;
          } catch (err) {
            console.warn(`🔍 [BulkEdit] updateDeliveryLocal THREW for ${delivery.id}: ${err?.message}`);
            throw err;
          }
        }));
        console.warn(`🔍 [BulkEdit] Dashboard bulk apply complete: ${_results.length} records, ${Date.now() - _t0}ms`);

        // STEP 5b: Arm a SHORT SYMMETRIC status lock per changed delivery. The
        // optimistic status (e.g. a reset in_transit→pending) must survive the
        // stale-pull race: a background fetch that returns pre-commit server data
        // (old status) would otherwise write the OLD status back to IDB, and the
        // subsequent identical echo would then be ratchet-blocked — leaving the
        // device reverted until a full refresh. The symmetric lock makes the
        // expected status authoritative in BOTH directions for 30s, which
        // covers the fire-and-forget server write commit window.
        for (const { delivery, payload } of perDeliveryPayloads) {
          if (delivery?.id && payload?.status !== undefined) {
            lockDeliveryFields(delivery.id, ['status'], 30000, { status: payload.status }, { symmetric: true });
          }
        }

        // STEP 6: Save patient time window edits (updates Patient entity directly).
        const patientUpdates = Object.entries(patientWindowEdits || {}).map(([patientId, edits]) => {
          return updatePatientLocal(patientId, {
            time_window_start: edits.time_window_start || null,
            time_window_end: edits.time_window_end || null
          });
        });
        if (patientUpdates.length > 0) {
          await Promise.all(patientUpdates);
          invalidate("Patient");
        }

        invalidate("Delivery");
        // Release any stale holder outside the selection while batch silent mode
        // is still on, so the batch can never leave two stops flagged.
        for (const staleId of staleHolderIds) {
          try {
            await updateDeliveryLocal(staleId, { isNextDelivery: false, next_flag_owner: null }, { skipSmartRefresh: true, isBatchOperation: false });
          } catch (err) {
            console.warn(`[BulkEdit] could not release stale next-stop flag on ${staleId}: ${err?.message}`);
          }
        }
      } finally {
        // Exit batch silent mode — restores per-record notifications for any
        // future writes outside this batch
        exitBatchSilentMode();
      }

      // STEP 7: Single deliveriesUpdated event with all fresh data → one re-render.
      // This replaces the N per-record events that used to fire during the writes.
      if (affectedIds.length > 0) {
        const freshDeliveries = perDeliveryPayloads.map(({ delivery, payload }) => ({
          ...delivery,
          ...payload
        }));
        window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
          detail: {
            driverId,
            deliveryDate,
            triggeredBy: 'bulkEdit',
            freshDeliveries,
            preserveLocalState: true
          }
        }));
      }

      // STEP 8 (owner report, Oct 13 2026): a bulk move (driver / date / store /
      // travel mode) changes route MEMBERSHIP or geometry, but this panel never
      // ran any optimization — the SOURCE route kept polylines chained through
      // the moved stop and the TARGET route never re-sequenced. Optimize every
      // affected route pair (fire-and-forget; the KITT bar shows progress and
      // the engine's adjacency validation regenerates exactly the stale legs).
      const movePairs = collectRouteMovePairs(perDeliveryPayloads);
      if (movePairs.length > 0) {
        optimizeRoutesForMovePairs({ pairs: movePairs, source: 'bulk_edit_move' }).catch(() => {});
      }

      // STEP 8b (owner request, Oct 23 2026): a delivery_time_start/end edit
      // changes window banding for the whole route — the bulk panel must run
      // the SAME route optimizer the single-delivery edit form runs after
      // saving. Runs once per affected route (driver + effective date), after
      // all writes above completed; the panel closes right after via
      // clearSelection and the optimizer's KITT bar tracks progress. Skipped
      // when EVERY edited stop is pending (pending-only time-window edits are
      // schedule notes, same skip rule as handleSaveDelivery).
      const _twChanged =
        sharedUpdates.delivery_time_start !== undefined ||
        sharedUpdates.delivery_time_end !== undefined;
      if (_twChanged) {
        const _seenRoutes = new Set(movePairs.map((mp) => `${mp.driverId}|${mp.deliveryDate}`));
        const _twPairs = [];
        for (const { delivery } of perDeliveryPayloads) {
          if (!delivery) continue;
          if (String(delivery?.status || '') === 'pending') continue;
          const _drv = sharedUpdates.driver_id !== undefined ? sharedUpdates.driver_id : delivery.driver_id;
          const _date = sharedUpdates.delivery_date || delivery.delivery_date;
          if (!_drv || !_date) continue;
          const _key = `${_drv}|${_date}`;
          if (_seenRoutes.has(_key)) continue;
          _seenRoutes.add(_key);
          _twPairs.push({ driverId: _drv, deliveryDate: _date });
        }
        if (_twPairs.length > 0) {
          optimizeRoutesForMovePairs({ pairs: _twPairs, source: 'bulk_edit_time_window' }).catch(() => {});
        }
      }

      // STEP 8c (owner rule, Robert Dec 8 2026): moving a stop, or a whole group of
      // stops, to another date or another driver takes them OFF the source route.
      // When that was the source driver's last work he must be flipped off duty —
      // on duty by closing the activity segment, on break by a status-only flip
      // (the break already ended the segment). This panel never ran that check, so
      // a bulk move left the old driver on duty or on break with an empty route.
      // Runs after the writes above, so the device store already reflects the move
      // and the compound-index read of the source route excludes the moved stops.
      const sourceMovePairs = [];
      {
        const _seenSource = new Set();
        for (const { delivery, payload } of perDeliveryPayloads) {
          if (!delivery || !payload) continue;
          const _driverMoved =
            payload.driver_id !== undefined &&
            (payload.driver_id ?? null) !== (delivery.driver_id ?? null);
          const _dateMoved =
            payload.delivery_date !== undefined &&
            payload.delivery_date !== delivery.delivery_date;
          if (!_driverMoved && !_dateMoved) continue;
          const _srcDrv = delivery.driver_id;
          const _srcDate = delivery.delivery_date;
          if (!_srcDrv || !_srcDate) continue;
          const _key = `${_srcDrv}|${_srcDate}`;
          if (_seenSource.has(_key)) continue;
          _seenSource.add(_key);
          sourceMovePairs.push({ driverId: _srcDrv, deliveryDate: _srcDate });
        }
      }
      if (sourceMovePairs.length > 0) {
        try {
          const { checkAndToggleOffDutyAfterDelete } = await import('@/components/utils/postDeleteDutyCheck');
          const { offlineDB } = await import('@/components/utils/offlineDatabase');
          for (const pair of sourceMovePairs) {
            try {
              const routeRows = await offlineDB.getByCompoundIndex(
                offlineDB.STORES.DELIVERIES, 'date_driver', [pair.deliveryDate, pair.driverId]
              ).catch(() => null);
              const remainingForSource = (routeRows || []).filter(
                (d) => d && d.driver_id === pair.driverId && d.delivery_date === pair.deliveryDate
              );
              await checkAndToggleOffDutyAfterDelete({
                driverId: pair.driverId,
                deliveryDate: pair.deliveryDate,
                remainingDeliveries: remainingForSource,
                base44,
              });
            } catch (dutyErr) {
              console.warn(`⚠️ [BulkEdit] Post-move duty check failed for ${pair.driverId} @ ${pair.deliveryDate}:`, dutyErr?.message || dutyErr);
            }
          }
        } catch (dutyImportErr) {
          console.warn('⚠️ [BulkEdit] Post-move duty check unavailable:', dutyImportErr?.message || dutyImportErr);
        }
      }

      // STEP 8d (owner report Dec 23 2026): a status reset must leave the route
      // NUMBERED SEQUENTIALLY.
      //
      // "i just reset 7 in transit stops to Pending and none of the remaining
      // stops renumbered to become sequential again." This panel wrote the new
      // statuses and stopped there. Nothing compacted the route afterwards, so the
      // numbers stayed exactly as the last optimizer, delete or half-finished pass
      // left them — including duplicated and missing numbers — and the driver was
      // looking at a route that was not numbered 1..N any more.
      //
      // Renumbering runs BEFORE the next-stop guard below, so the flag election
      // works off the final numbers. Status is NOT a sort key in that pass: a stop
      // keeps its route position when it is reset to Pending, only the numbers
      // around it close up (owner rule: stop_order is the sequence, status is where
      // the driver is with it).
      if (perDeliveryPayloads.some(({ payload }) => payload && payload.status !== undefined)) {
        const _renumberRoutes = new Map();
        for (const { delivery, payload } of perDeliveryPayloads) {
          if (!delivery) continue;
          const _drv = payload?.driver_id !== undefined ? payload.driver_id : delivery.driver_id;
          const _dt = payload?.delivery_date || delivery.delivery_date;
          if (!_drv || !_dt) continue;
          _renumberRoutes.set(`${_drv}|${_dt}`, { driverId: _drv, deliveryDate: _dt });
        }
        for (const { driverId: _rdrv, deliveryDate: _rdt } of _renumberRoutes.values()) {
          try {
            const { recalculateAndUpdateStopOrders } = await import('@/components/utils/stopOrderManager');
            await recalculateAndUpdateStopOrders(_rdrv, _rdt);
          } catch (_renumErr) {
            console.warn('[BulkEdit] renumber after status change failed:', _renumErr?.message || _renumErr);
          }
        }
      }

      // STEP 9 (owner report Nov 12 2026): guarantee exactly one next stop on
      // every route this batch touched. Runs AFTER batch silent mode exits so
      // the guard's own local write, server write and deliveriesUpdated event
      // all land. Cheap: it returns immediately when a flag already exists.
      try {
        const _routeKeys = new Map();
        for (const { delivery, payload } of perDeliveryPayloads) {
          const drv = payload?.driver_id !== undefined ? payload.driver_id : delivery?.driver_id;
          const dt = payload?.delivery_date || delivery?.delivery_date;
          if (drv && dt) _routeKeys.set(`${drv}|${dt}`, { drv, dt });
        }
        for (const { drv, dt } of _routeKeys.values()) {
          await ensureRouteHasNextStop({ driverId: drv, deliveryDate: dt, source: 'bulk_edit' });
        }
      } catch (_) { /* the periodic guard pass still covers this */ }

      clearSelection();
      onBulkApplyComplete?.();
    } finally {
      setIsSaving(false);
      smartRefreshManager.resume();
    }
  }, [selectedDeliveries, drivers, refreshData, clearSelection]);

  const totalDeleteCount = selectedCount + linkedPendingCount;

  const handleDeleteConfirmed = useCallback(async () => {
    setShowDeleteDialog(false);
    setIsDeleting(true);
    try {
      // Collect all IDs to delete: selected + linked pending deliveries from deleted pickups
      const deletedPickupStopIds = new Set(
        selectedDeliveries.filter((d) => !d?.patient_id && d?.stop_id).map((d) => d.stop_id)
      );
      const linkedPendingDeliveries = deletedPickupStopIds.size > 0 ?
      allDeliveries.filter((d) =>
      d?.patient_id &&
      d?.status === "pending" &&
      d?.puid && deletedPickupStopIds.has(d.puid) &&
      !selectedDeliveryIds[d.id]
      ) :
      [];
      const allToDelete = [...selectedDeliveries, ...linkedPendingDeliveries];
      const allDeletedIds = allToDelete.map((d) => d.id);

      // 1. Immediately remove from local UI on this device
      window.dispatchEvent(new CustomEvent("offlineDeliveriesDeleted", {
        detail: { deletedIds: allDeletedIds }
      }));

      // 1.5. Register ALL deletions in the deleted-delivery registry BEFORE
      // async backend deletes. This prevents WS echoes or mutation replays
      // from resurrecting any of these deliveries during the delete cycle.
      allToDelete.forEach((delivery) => markDeleted(delivery.id, delivery));

      // 2. Delete from offline DB + backend for each record
      await Promise.all(allToDelete.map((delivery) => deleteDeliveryLocal(delivery.id)));

      // OWNER REQUEST (Dec 30 2026): any RETURN stop in a bulk delete hands its
      // failed deliveries back to the failed-deliveries list (Retry/Return live
      // again, red count recounts).
      {
        const { reopenFailedOriginalsForReturn } = await import("@/components/utils/returnReopenOnDelete");
        for (const delivery of allToDelete) {
          await reopenFailedOriginalsForReturn(delivery).catch(() => null);
        }
      }

      // 3. Broadcast batch_delete so other devices' realtime sync removes them too
      window.dispatchEvent(new CustomEvent("deliveriesUpdated", {
        detail: {
          triggeredBy: "bulkDelete",
          deletedIds: allDeletedIds,
          freshDeliveries: [],
          preserveLocalState: false
        }
      }));

      // 4. Force all devices to reconcile by invalidating server-side cache
      invalidate("Delivery");
      try {
        await base44.functions.invoke("forceDriverSyncRefresh", {
          deletedDeliveryIds: allDeletedIds
        });
      } catch (_) {/* non-critical */}

      // OWNER RULE (Nov 30 2026): deleting stops must re-optimize the route and
      // redraw its polylines, exactly like the manual optimize FAB. This path
      // never called the optimizer, so the remaining stops kept their old order
      // and stale legs after a bulk delete.
      try {
        const _optDriverId = allToDelete[0]?.driver_id;
        const _optDate = allToDelete[0]?.delivery_date;
        if (_optDriverId && _optDate) {
          const { performRouteOptimization } = await import('@/components/utils/routeOptimizationCoordinator');
          const _bulkOptResult = await performRouteOptimization({
            driverId: _optDriverId,
            deliveryDate: _optDate,
            source: 'bulk_delete',
            bypassDriverStatus: true,
            preserveExistingOrder: false,
            awaitServerWrite: true,
            forceRegenerate: true,
            includePendingPolylines: true
          });
          // OWNER REPORT (Dec 9 2026): when the batch takes out the stop that
          // held the isNextDelivery flag, its deviation points must ride onto
          // whichever stop the re-optimized route flags as next — the engine
          // can only move points it can still see, and these records are gone.
          const _deletedNextStop = allToDelete.find(
            (d) => d && d.isNextDelivery === true
              && !['completed', 'failed', 'cancelled'].includes(String(d.status || ''))
          ) || null;
          if (_deletedNextStop) {
            const { transferDeviationsAfterDelete } = await import('@/components/utils/deviationTransferOnDelete');
            await transferDeviationsAfterDelete({
              deletedStop: _deletedNextStop,
              driverId: _optDriverId,
              deliveryDate: _optDate,
              freshDeliveries: _bulkOptResult?.freshDeliveries || null,
              deliveries: allDeliveries.filter((d) => d && !allDeletedIds.includes(d.id)),
              source: 'bulk_delete',
            });
          }
        }
      } catch (_optErr) {
        console.warn('⚠️ [BulkDelete] Re-optimization failed:', _optErr?.message || _optErr);
      }

      await refreshData?.();

      // After batch delete, check if the affected driver has zero active/pending stops.
      // If so, toggle them off duty and close the open DriverDailyActivity segment.
      try {
        const { checkAndToggleOffDutyAfterDelete } = await import('@/components/utils/postDeleteDutyCheck');
        const batchDriverId = allToDelete[0]?.driver_id;
        const batchDeliveryDate = allToDelete[0]?.delivery_date;
        if (batchDriverId && batchDeliveryDate) {
          const remainingForDriver = allDeliveries.filter(
            (d) => d && d.driver_id === batchDriverId && d.delivery_date === batchDeliveryDate && !allDeletedIds.includes(d.id)
          );
          await checkAndToggleOffDutyAfterDelete({
            driverId: batchDriverId,
            deliveryDate: batchDeliveryDate,
            remainingDeliveries: remainingForDriver,
            appUsers,
            base44,
          });
        }
      } catch (dutyErr) {
        console.warn('⚠️ [BulkDelete] Post-delete duty check failed:', dutyErr?.message || dutyErr);
      }

      clearSelection();
      onBulkDeleteComplete?.();
    } finally {
      setIsDeleting(false);
    }
  }, [selectedDeliveries, allDeliveries, selectedDeliveryIds, refreshData, clearSelection, onBulkDeleteComplete, appUsers]);

  if (immersiveHidden && selectedCount === 0) {
    return null;
  }

  return (
    <>
      {!immersiveHidden && selectedCount > 0 &&
      <div
        className="absolute left-1/2 z-[240] flex -translate-x-1/2 items-center rounded-full border border-border shadow-xl px-1.5 py-0.5 gap-1 transition-colors duration-200 h-10"
        style={{
          // Match the established "just above stop cards" baseline used by FABControls'
          // tempBadgeBottom / LiveTempBadge (stopCardsBaseHeight + bottomNavHeight + 10),
          // instead of the old ad-hoc +16 offset that drifted from the rest of the row.
          // OWNER REQUEST (Nov 26 2026): same live panel anchor as the checkbox
          // row, so this pill sits 5px above the panel instead of on a drifted
          // remembered height.
          bottom: `${panelBottomForBulkEdit}px`,
          // Fully opaque at all times — this pill previously sat at opacity-50, letting
          // the API usage counter/checkbox row bleed through behind it.
          background: 'var(--bg-white)'
        }}>

          <span className="text-xs font-medium text-foreground px-1 whitespace-nowrap shrink-0">{totalDeleteCount} Stops</span>
          {/* OWNER REPORT Nov 12 2026: the default variant flips to a bright
              white button in dark mode (--primary is near-white there), which
              read as a broken/unstyled pill next to the ghost Delete and Clear
              buttons. Explicit action blue is the app's own button language
              (MapViewCycleFAB, driver popups) and is legible in both themes. */}
          <Button size="sm" onClick={openBulkEditPanel} className="gap-1 h-8 min-h-0 px-2 bg-blue-600 text-white hover:bg-blue-700 dark:bg-blue-600 dark:text-white dark:hover:bg-blue-500" disabled={isSaving || isDeleting || hasCyclingMarkerSelected}>
            <PencilLine className="h-4 w-4" />
            Edit
          </Button>
          <Button
          size="sm"
          variant="ghost"
          onClick={() => setShowDeleteDialog(true)}
          disabled={isDeleting}
          className="text-destructive hover:text-destructive hover:bg-destructive/10 gap-1 h-8 min-h-0 px-2">

            <Trash2 className="h-4 w-4" />
            {totalDeleteCount}
          </Button>
          <Button aria-label="Clear selection" size="icon" variant="ghost" onClick={clearSelection} disabled={isDeleting} className="h-8 w-8 min-h-0 min-w-0">
            <X className="h-4 w-4" />
          </Button>
        </div>
      }

      {/* Delete Confirmation Dialog */}
      <AlertDialog open={showDeleteDialog} onOpenChange={setShowDeleteDialog}>
        <AlertDialogContent className="z-[99999] py-4 px-4" style={{ zIndex: 99999 }}>
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2 text-destructive">
              <AlertTriangle className="h-5 w-5" />
              Delete {totalDeleteCount} Stop{totalDeleteCount !== 1 ? "s" : ""}?
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-sm text-muted-foreground">
                <p>This will permanently delete the following from both local and server records. This cannot be undone.</p>
                <ul className="list-disc pl-4 space-y-1">
                  {pickupCount > 0 &&
                  <li>
                      <strong>{pickupCount} pickup{pickupCount !== 1 ? "s" : ""}</strong>
                    </li>
                  }
                  {deliveryCount > 0 &&
                  <li><strong>{deliveryCount} deliver{deliveryCount !== 1 ? "ies" : "y"}</strong></li>
                  }
                </ul>
                {(pendingDeliveryCount > 0 || linkedPendingCount > 0) &&
                <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-amber-800 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-300 space-y-1">
                    <p><strong>⚠ Warning:</strong></p>
                    {pendingDeliveryCount > 0 &&
                  <p>{pendingDeliveryCount} selected deliver{pendingDeliveryCount !== 1 ? "ies are" : "y is"} still pending and will be deleted.</p>
                  }
                    {linkedPendingCount > 0 &&
                  <p>{linkedPendingCount} pending deliver{linkedPendingCount !== 1 ? "ies are" : "y is"} linked to the pickup{pickupCount !== 1 ? "s" : ""} being deleted and will be deleted as well.</p>
                  }
                  </div>
                }
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="pb-4">
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleDeleteConfirmed}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90">
              
              Delete {totalDeleteCount} Stop{totalDeleteCount !== 1 ? "s" : ""}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <div className="hidden">{selectedDeliveries.length}</div>

      {/* OWNER FIX (Nov 24 2026): a render error inside this panel used to reach the
          app-wide boundary and blank the whole Dashboard (Erin's iPhone). Contained here. */}
      <BulkEditErrorBoundary resetKey={`${showBulkEditPanel ? 'open' : 'closed'}:${selectedCount}`}>
      <BulkEditStopsPanel
        open={showBulkEditPanel}
        onOpenChange={closeBulkEditPanel}
        isMobile={isMobile}
        selectedCount={selectedCount}
        selectedDeliveries={selectedDeliveries}
        drivers={effectiveDrivers}
        stores={stores}
        allDeliveries={allDeliveries}
        patients={patients}
        currentUser={currentUser}
        onApply={handleApply}
        isSaving={isSaving} />
      </BulkEditErrorBoundary>
      
    </>);

}