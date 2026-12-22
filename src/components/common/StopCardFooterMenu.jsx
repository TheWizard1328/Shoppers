import React, { useEffect, useState } from "react";
import { setImmersiveUiBlocker, clearImmersiveUiBlocker } from "../dashboard/immersiveUiBlockers";
import RestartConfirmDialog from "./RestartConfirmDialog";
import InterStoreCancelDialog from "./InterStoreCancelDialog";
import { interStoreLegLabel } from "./cancelInterStoreStop";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  DropdownMenuSeparator
} from "@/components/ui/dropdown-menu";
import { CheckCircle, Edit, History, Locate, MoreVertical, RotateCcw, Trash2, User, XCircle, ExternalLink } from "lucide-react";
import { isInterStoreDelivery } from '../utils/interStoreDisplayName';
import { canEditPatientRecords } from '../utils/userRoles';
import { shouldUseRegularTiming, useRetroTiming } from '../utils/timeRoundingHelper';
import { activatePatientViewOverlay } from '../patient-portal/PatientViewOverlay';

export default function StopCardFooterMenu(props) {
  const {
    blockCardToggle,
    currentUser,
    isAppOwner,
    userHasRole,
    onEdit,
    isStrippedForDispatcher,
    driverWithinStopRange,
    delivery,
    onEditPatient,
    patient,
    isPickup,
    handleUpdateGPS,
    isNextDelivery,
    isFinishedDelivery,
    onStatusUpdate,
    setPendingFailureStatus,
    setShowFailureReasonDialog,
    onDelete,
    setShowDeleteConfirm,
    routeCompleted,
    isAssignedDriverOrAppOwner,
    canEdit,
    allDeliveries = [],
    onRestart,
    restartCurrentDelivery,
    isRestarting,
    isProcessingBackground,
    isFailing,
    dispatchBleReconnect,
    handleCompleteAction,
    isCompleting,
    isGlobalCompleteLocked,
    isGlobalRestartLocked,
  } = props;

  const canManageStop = !!(!isStrippedForDispatcher && (
    isAppOwner?.(currentUser) ||
    userHasRole?.(currentUser, 'admin') ||
    userHasRole?.(currentUser, 'dispatcher') ||
    (userHasRole?.(currentUser, 'driver') && delivery?.driver_id === currentUser?.id) ||
    canEdit
  ));

  const isDispatcherOnly = !!(userHasRole?.(currentUser, 'dispatcher') && !userHasRole?.(currentUser, 'admin') && !isAppOwner?.(currentUser));
  // Inter-store deliveries are classified as pickups for layout but should show delivery menu options
  const isInterStore = isInterStoreDelivery(delivery?.delivery_id);
  const isPickupForMenu = isPickup && !isInterStore;
  const isActiveStop = !['completed', 'cancelled', 'failed'].includes(delivery?.status);
  const isActiveDelivery = !isPickupForMenu && isActiveStop;
  const isActivePickup = isPickupForMenu && isActiveStop;
  const isFinishedPickup = isPickupForMenu && isFinishedDelivery;
  const isFinishedRegularDelivery = !isPickupForMenu && isFinishedDelivery;

  const isAdminOrOwner = !!(isAppOwner?.(currentUser) || userHasRole?.(currentUser, 'admin'));
  const canShowEdit = !!(canManageStop && (!routeCompleted || isAdminOrOwner) && (isActiveDelivery || isActivePickup || isFinishedPickup || isFinishedRegularDelivery));

  const isDriverOnly = !!(userHasRole?.(currentUser, 'driver') && !userHasRole?.(currentUser, 'admin') && !isAppOwner?.(currentUser));
  // OWNER DIRECTIVE (Dec 15 2026): "only the Dispatchers and App Owner should have
  // access to edit patient records." This replaces the old rule, which showed the
  // item to admins and the owner but hid it from a dispatcher-only viewer (and
  // needed canManageStop, which a stripped dispatcher card never has). Patient
  // editing no longer depends on stop management, so the dispatcher keeps it.
  const canShowEditPatient = !!(canEditPatientRecords(currentUser) && onEditPatient && patient && (isActiveDelivery || isFinishedRegularDelivery) && !isInterStore);

  // OWNER FEATURE (Oct 22 2026): Update GPS now also covers store pickups and
  // InterStore stops — same eligibility rules as deliveries (active/finished
  // stop, driver or owner, can manage) minus the patient requirement, which
  // only applies to regular deliveries. Pickup cards update the Store record's
  // coords; InterStore cards update the InterStoreLocation record.
  const hasGpsTarget = !!(isPickupForMenu || isInterStore ? true : patient);
  // OWNER REQUEST (Oct 30 2026): "the update GPS option in the pop-up menu on
  // the stop cards for pickup locations must be available even if the pickup is
  // not the next delivery." Pickup/en-route stops sit at 'pending' or 'en_route'
  // until the driver starts them, and the old gate (isNextDelivery ||
  // finished || in_transit) hid the option for every other card — exactly when
  // a dispatcher or driver standing at the pharmacy needs to correct its pin.
  // Pickup + InterStore cards now offer Update GPS on ANY unfinished stop;
  // regular patient deliveries keep the previous next/in_transit/finished rule.
  const isPickupLocationMenu = !!(isPickupForMenu || isInterStore);
  const isUnfinishedStopForGps = !['completed', 'cancelled', 'failed'].includes(String(delivery?.status || '').toLowerCase());
  const canShowUpdateGps = !!(!isDispatcherOnly && handleUpdateGPS && canManageStop && hasGpsTarget
    && (isPickupLocationMenu
      ? (isUnfinishedStopForGps || isFinishedDelivery)
      : (isNextDelivery || isFinishedDelivery || delivery?.status === 'in_transit')));

  const canShowViewAsPatient = !!(isAppOwner?.(currentUser) && patient && delivery?.patient_id && !isInterStore);

  const canShowPatientHistory = !!(patient && delivery?.patient_id && !isInterStore && !isPickupForMenu && (
    isAdminOrOwner ||
    isDispatcherOnly ||
    (isDriverOnly && !routeCompleted && (isActiveDelivery || isFinishedRegularDelivery))
  ));

  // Backup Complete menu item — available on the popup menu for any incomplete stop
  // that is NOT the current next-delivery (the inline Complete button on the action row
  // already covers the isNextDelivery card). Applies to regular deliveries, store
  // pickups, and inter-store stops alike.
  // OWNER SPEC (Oct 8 2026, backup rule): on the isNextDelivery (active stop)
  // card the menu Complete APPEARS whenever the inline footer Complete is gated
  // off (no recorded arrival_time, non-retro timing) — visible and ENABLED as
  // the deliberate backup path. It hides again on that card once arrival_time
  // is set or retro timing is active (the inline button covers completion).
  // isRetroTimingLive mirrors StopCardActionButtons: retro = today after 21:00
  // or past-due dates, computed via shouldUseRegularTiming.
  // OWNER DIRECTIVE (Oct 14 2026): live retro flag (30s re-eval tick) — the old
  // render-time value went stale on memoized cards after the 21:00 crossover,
  // so the menu's inline Complete could stay hidden/gated during retro hours.
  const isRetroTimingLive = useRetroTiming(delivery?.delivery_date);
  // Mirrors StopCardActionButtons' arrivalGateActive including the Oct 8 2026
  // proximity BACKUP: within 100m (the Navigate→"Update GPS" swap signal) the
  // gate lifts, so the popup menu's Complete hides again and the footer buttons
  // carry the completion, keeping both surfaces consistent.
  const inlineCompleteGated = isNextDelivery && !delivery?.arrival_time && !isRetroTimingLive && !driverWithinStopRange;
  const canShowComplete = !!(
    !isFinishedDelivery &&
    (!isNextDelivery || inlineCompleteGated) &&
    isActiveStop &&
    handleCompleteAction &&
    canManageStop
  );

  // ── INTERSTORE CANCEL (owner request Dec 22 2026) ────────────────────────
  // An inter-store stop is a DELIVERY, not a store pickup, so the Fail/Cancel
  // item above deliberately excludes it (!isInterStore) and it had no cancel
  // path at all. This one covers it: available while the leg is still open, on
  // either leg, and it cancels the paired leg with it.
  const isOpenInterStoreStop = !!(isInterStore && !['completed', 'failed', 'cancelled'].includes(String(delivery?.status || '')));
  const canShowInterStoreCancel = !!(isOpenInterStoreStop && canManageStop);

  const canShowFailCancel = !!(!isDispatcherOnly && onStatusUpdate && canManageStop && (
    isActivePickup || (isActiveDelivery && (isNextDelivery || canShowComplete))
  ) && !isInterStore);

  const canShowDelete = !!(!isDispatcherOnly && canManageStop && !(isDriverOnly && routeCompleted) && (isActiveDelivery || isActivePickup || isFinishedPickup || isFinishedRegularDelivery));

  const canShowRestart = !!(routeCompleted && !isDriverOnly && onRestart && delivery?.status !== 'failed' && ['completed', 'cancelled'].includes(delivery?.status));

  const dispatcherStoreIds = Array.isArray(currentUser?.store_ids) ? currentUser.store_ids : [];
  const selectedDate = delivery?.delivery_date;
  const dispatcherStoreStops = isDispatcherOnly
    ? (allDeliveries || []).filter((item) => item && dispatcherStoreIds.includes(item.store_id) && item.delivery_date === selectedDate)
    : [];
  const finishedStatuses = ['completed', 'cancelled', 'failed']; //, 'returned'
  const isCurrentDispatcherStopFinished = isDispatcherOnly && finishedStatuses.includes(delivery?.status);
  const areAllDispatcherStoreStopsFinished = isDispatcherOnly && (dispatcherStoreStops.length === 0 || dispatcherStoreStops.every((item) => finishedStatuses.includes(item?.status)));

  // Owner rule (Sep 15, 2026): once the store has 1+ pending deliveries, the
  // menu's Cancel Pickup and Delete options are disabled — cancelling or
  // deleting the pickup/cards while unaccepted (pending) work exists for the
  // store orphans that work. Counts real patient deliveries only (not the
  // pickup header itself, not cycling markers, not the card being acted on),
  // scoped to the same store + same delivery date as this card.
  const pendingStoreDeliveryCount = (allDeliveries || []).filter((item) =>
    item &&
    item.id !== delivery?.id &&
    item.store_id === delivery?.store_id &&
    item.delivery_date === delivery?.delivery_date &&
    item.status === 'pending' &&
    !item.is_cycling_marker &&
    !!item.patient_id
  ).length;
  const hasPendingStoreDeliveries = pendingStoreDeliveryCount > 0;

  const [open, setOpen] = useState(false);
  const [showInterStoreCancelDialog, setShowInterStoreCancelDialog] = useState(false);
  // IMMERSIVE GATE (owner rule Dec 3 2026): an open stop-card menu keeps
  // immersive mode off so the popup cannot be yanked away mid-tap.
  useEffect(() => {
    const key = `stop-card-menu:${delivery?.id || 'unknown'}`;
    setImmersiveUiBlocker(key, open);
    return () => clearImmersiveUiBlocker(key);
  }, [open, delivery?.id]);
  const [showRestartDialog, setShowRestartDialog] = useState(false);
  const closeMenu = () => setOpen(false);

  // Drivers: once the whole route is finished, hide the popup menu button entirely
  // (instead of only hiding Restart/Delete). Admins/owners/dispatchers still get it.
  if (isDriverOnly && routeCompleted) return null;

  if (isCurrentDispatcherStopFinished && areAllDispatcherStoreStopsFinished) return null;

  const handleRestartMenuClick = (e) => {
    closeMenu();
    dispatchBleReconnect?.();
    blockCardToggle(e);
    e.stopPropagation();
    setShowRestartDialog(true);
  };

  const handleRestartConfirm = () => {
    setShowRestartDialog(false);
    restartCurrentDelivery(false);
  };

  return (
    <>
      <InterStoreCancelDialog
        open={showInterStoreCancelDialog}
        onClose={() => setShowInterStoreCancelDialog(false)}
        delivery={delivery}
        currentUser={currentUser}
        appUsers={props.appUsers || []}
        allDeliveries={allDeliveries}
      />
      <RestartConfirmDialog
        open={showRestartDialog}
        onClose={() => setShowRestartDialog(false)}
        onConfirm={handleRestartConfirm}
        delivery={delivery}
        patient={patient}
        store={props.store}
        isRestarting={isRestarting}
      />
      <DropdownMenu modal={false} open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" aria-label="More delivery actions" className="bg-transparent text-sm font-medium rounded-md inline-flex items-center justify-center gap-2 whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0 hover:text-accent-foreground h-10 w-10 border border-slate-300 dark:border-slate-600 hover:bg-slate-100 dark:bg-slate-800 dark:hover:bg-slate-700 relative z-[50] pointer-events-auto" onPointerDown={(e) => e.stopPropagation()} onMouseDown={(e) => e.stopPropagation()} onTouchStart={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}>
            <MoreVertical className="w-5 h-5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" side="top" className="p-1 rounded-md min-w-[12rem] overflow-visible border-2 shadow-md z-[9999] bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 dark:border-slate-600" sideOffset={8} onClick={(e) => e.stopPropagation()} style={{ opacity: 1, visibility: 'visible' }}>
          {canShowEdit && (
            <DropdownMenuItem inset={false} onClick={(e) => { closeMenu(); blockCardToggle(e); e.stopPropagation(); onEdit?.(delivery); }} className="flex cursor-pointer items-center text-base py-2.5 md:py-1.5 text-slate-900 dark:text-slate-100 focus:bg-slate-100 dark:bg-slate-800 dark:focus:bg-slate-700 focus:text-slate-900 dark:focus:text-slate-100">
              <Edit className="w-5 h-5 mr-2" />{isPickupForMenu ? 'Edit Pickup' : isInterStore ? 'Edit InterStore' : 'Edit Delivery'}
            </DropdownMenuItem>
          )}
          {canShowEditPatient && (
            <DropdownMenuItem inset={false} onClick={(e) => { closeMenu(); blockCardToggle(e); e.stopPropagation(); onEditPatient(patient); }} className="flex cursor-pointer items-center text-base py-2.5 md:py-1.5 text-slate-900 dark:text-slate-100 focus:bg-slate-100 dark:bg-slate-800 dark:focus:bg-slate-700 focus:text-slate-900 dark:focus:text-slate-100">
              <User className="w-5 h-5 mr-2" />Edit Patient
            </DropdownMenuItem>
          )}
          {canShowUpdateGps && (
            <DropdownMenuItem inset={false} onClick={(e) => { closeMenu(); dispatchBleReconnect?.(); blockCardToggle(e); handleUpdateGPS(e, { fromMenu: true }); }} className="flex cursor-pointer items-center text-base py-2.5 md:py-1.5 text-slate-900 dark:text-slate-100 focus:bg-slate-100 dark:bg-slate-800 dark:focus:bg-slate-700 focus:text-slate-900 dark:focus:text-slate-100">
              <Locate className="w-5 h-5 mr-2" />Update GPS
            </DropdownMenuItem>
          )}
          {canShowPatientHistory && (
            <DropdownMenuItem inset={false} onClick={(e) => {
              closeMenu(); dispatchBleReconnect?.(); blockCardToggle(e); e.stopPropagation();
              window.dispatchEvent(new CustomEvent('openPatientHistoryPanel', {
                detail: { patientId: delivery.patient_id, patient }
              }));
            }} className="flex cursor-pointer items-center text-base py-2.5 md:py-1.5 text-slate-900 dark:text-slate-100 focus:bg-slate-100 dark:bg-slate-800 dark:focus:bg-slate-700 focus:text-slate-900 dark:focus:text-slate-100">
              <History className="w-5 h-5 mr-2" />Patient History
            </DropdownMenuItem>
          )}
          {canShowViewAsPatient && (
            <DropdownMenuItem inset={false} onClick={(e) => { closeMenu(); dispatchBleReconnect?.(); blockCardToggle(e); e.stopPropagation(); activatePatientViewOverlay(patient); }}
 className="flex cursor-pointer items-center text-base py-2.5 md:py-1.5 text-indigo-600 dark:text-indigo-400 focus:bg-indigo-50 dark:focus:bg-indigo-950 focus:text-indigo-700 dark:focus:text-indigo-300">
              <ExternalLink className="w-5 h-5 mr-2" />View As Patient
            </DropdownMenuItem>
          )}
          {canShowComplete && (
            <>
              <DropdownMenuSeparator className="dark:bg-slate-600" />
              {/* OWNER SPEC (Oct 8 2026): the menu Complete is the deliberate BYPASS
                  and stays ENABLED even when the stop has no recorded arrival time
                  (the inline footer Complete is disabled until arrival is captured,
                  for all stop types). Never gate this item on arrival_time. */}
              <DropdownMenuItem inset={false} onPointerDownCapture={(e) => { closeMenu(); blockCardToggle(e); e.stopPropagation(); handleCompleteAction(e); }} onClick={(e) => { e.preventDefault(); e.stopPropagation(); }} disabled={isCompleting || isProcessingBackground || isFailing || isGlobalCompleteLocked || isGlobalRestartLocked} className="flex cursor-pointer items-center text-emerald-600 dark:text-emerald-400 text-base py-2.5 md:py-1.5 focus:bg-emerald-50 dark:focus:bg-emerald-950 focus:text-emerald-700 dark:focus:text-emerald-300">
                <CheckCircle className="w-5 h-5 mr-2" />Complete
              </DropdownMenuItem>
            </>
          )}
          {canShowInterStoreCancel && (
            <DropdownMenuItem inset={false} onPointerDownCapture={(e) => { closeMenu(); dispatchBleReconnect?.(); blockCardToggle(e); e.stopPropagation(); setShowInterStoreCancelDialog(true); }} onClick={(e) => { e.preventDefault(); e.stopPropagation(); }} className="flex cursor-pointer items-center text-red-500 dark:text-red-400 text-base py-2.5 md:py-1.5 focus:bg-red-50 dark:bg-red-950 dark:focus:bg-red-950 focus:text-red-700 dark:focus:text-red-300">
              <XCircle className="w-5 h-5 mr-2" />Cancel InterStore {interStoreLegLabel(delivery)}
            </DropdownMenuItem>
          )}
          {/* OWNER CORRECTION (Dec 22 2026, second pass): "that cancel pickup option we
              just fixed I was mistaken on one rule that says if there are pending
              deliveries for the pickup that the cancel option should not be available
              whether in the menu or for the tap and hold." So the Sep 19 2026 rule stands:
              Cancel Pickup is HIDDEN while the store still has pending patient deliveries,
              and the tap-and-hold on Complete is blocked by the same count. What stays
              fixed is the proximity part: being away from the store never hides it. */}
          {canShowFailCancel && !(isPickupForMenu && hasPendingStoreDeliveries) && (
            <>
              <DropdownMenuSeparator className="dark:bg-slate-600" />
              <DropdownMenuItem inset={false} onPointerDownCapture={(e) => { closeMenu(); dispatchBleReconnect?.(); blockCardToggle(e); e.stopPropagation(); setPendingFailureStatus(isPickup ? 'cancelled' : 'failed'); setShowFailureReasonDialog(true); }} onClick={(e) => { e.preventDefault(); e.stopPropagation(); }} className="flex cursor-pointer items-center text-red-500 dark:text-red-400 text-base py-2.5 md:py-1.5 focus:bg-red-50 dark:bg-red-950 dark:focus:bg-red-950 focus:text-red-700 dark:focus:text-red-300 data-[disabled]:pointer-events-none data-[disabled]:opacity-40">
                <XCircle className="w-5 h-5 mr-2" />{isPickupForMenu ? 'Cancel Pickup' : 'Mark as Failed'}
              </DropdownMenuItem>
            </>
          )}
          {canShowRestart && (
            <>
              <DropdownMenuSeparator className="dark:bg-slate-600" />
              <DropdownMenuItem inset={false} onClick={handleRestartMenuClick} disabled={isRestarting || isProcessingBackground || isFailing} className="flex cursor-pointer items-center text-blue-600 dark:text-blue-400 text-base py-2.5 md:py-1.5 focus:bg-blue-50 dark:bg-blue-950 dark:focus:bg-blue-950 focus:text-blue-700 dark:focus:text-blue-300">
                <RotateCcw className="w-5 h-5 mr-2" />Restart
              </DropdownMenuItem>
            </>
          )}
          {canShowDelete && (
            <>
              <DropdownMenuSeparator className="dark:bg-slate-600" />
              <DropdownMenuItem inset={false} onClick={(e) => { closeMenu(); dispatchBleReconnect?.(); blockCardToggle(e); e.stopPropagation(); setShowDeleteConfirm(true); }} className="flex cursor-pointer items-center text-red-500 dark:text-red-400 text-base py-2.5 md:py-1.5 focus:bg-red-50 dark:bg-red-950 dark:focus:bg-red-950 focus:text-red-700 dark:focus:text-red-300 data-[disabled]:pointer-events-none data-[disabled]:opacity-40">
                <Trash2 className="w-5 h-5 mr-2" />Delete
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}