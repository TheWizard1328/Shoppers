import React, { useMemo, useCallback, useEffect, useRef, useState } from "react";
import { isMobileDevice } from '../utils/deviceUtils';
import { Button } from "@/components/ui/button";
import { CheckCircle, Clock, Loader2, RotateCcw, Undo2 } from "lucide-react";
import { isInterStoreDelivery } from '../utils/interStoreDisplayName';
import StopCardPOD from "./StopCardPOD";
import StopCardFooterMenu from "./StopCardFooterMenu";
import { _cachedSquareAppId as _sharedSquareAppIdCache } from "./StopCard";
import { toast } from "sonner";
import { useAppData } from "../utils/AppDataContext";
import CodCollectBalloon from "./CodCollectBalloon";
import { launchSquarePOS } from "../utils/squarePOSLauncher";
import { recordSquarePosLaunch } from "../utils/squareTenderVerify";
import { remoteLogger } from "../utils/remoteLogger";
import { useSquareLocationCheck } from "../dashboard/useSquareLocationCheck";
import RestartConfirmDialog from "./RestartConfirmDialog";
import StopCardRetryDialog from "./StopCardRetryDialog";
import { shouldUseRegularTiming, computeRetroTiming, useRetroTiming } from '../utils/timeRoundingHelper';
import { performSaveAndCompleteCOD } from './stopCardCodSaveComplete';
import { useArrivalRecheck } from './useArrivalRecheck';
import { retryTrace } from '@/components/utils/retryTrace';
import { hasRetryOrReturnMarker } from './stopCardActionHelpers';

// Generate the Square item name: "MM/DD(StoreAbbr)-PatientName"
const generateSquareItemName = (delivery, patient, store) => {
  const dateStr = delivery?.delivery_date || '';
  const [, month, day] = dateStr.split('-');
  const datePart = month && day ? `${month}/${day}` : dateStr;
  const storeAbbr = store?.abbreviation || store?.name?.substring(0, 2).toUpperCase() || '??';
  const patientName = patient?.full_name || delivery?.patient_name || 'Unknown';
  return `${datePart}(${storeAbbr})-${patientName}`;
};

export default function StopCardActionButtons(props) {
  const {
    delivery,
    isPickup,
    onStatusUpdate,
    handleRetryDelivery,
    blockCardToggle,
    isRetrying,
    isProcessingBackground,
    canRetry,
    hasFutureRetry,
    hasCompletedDelivery,
    isFailing,
    handleReturnClick,
    isPreparingReturn,
    isCreatingReturn,
    hasFutureReturn,
    hasBlockingReturn,
    onRestart,
    routeCompleted,
    isPastDeliveryDate,
    restartCurrentDelivery,
    isRestarting,
    patient,
    driver,
    displayName,
    isNextDelivery,
    isFinishedDelivery,
    viewingImageUrl,
    setViewingImageUrl,
    showSignatureCapture,
    setShowSignatureCapture,
    showPhotoCapture,
    setShowPhotoCapture,
    forceRefreshDriverDeliveries,
    currentUser,
    handleCompleteAction,
    isCompleting,
    isGlobalCompleteLocked,
    isGlobalRestartLocked,
    driverWithinStopRange,
    handleStartAction,
    isCurrentCardStartLocked,
    onStartDelivery,
    hasCODRequired,
    isCODComplete,
    squareAppId,
    store,
    allDeliveries,
    stores,
    onExpandCard,
    setShowCODCollection,
    setCodPayments,
    codPayments,
    codTotalRequired,
    codTotalCollected,
    showCODCollection,
    onCODUpdate,
    setIsCompleting,
    setPendingFailureStatus,
    setShowFailureReasonDialog,
    onCompleteHoldQuick,
    FINISHED_STATUSES,
    onSelectionChange,
    onClick,
    codFooterSwapActive,
  } = props;

  // OWNER RULE (Dec 17 2026): a failed stop that already carries a [Returned] or
  // [Retried] note has been handled — Retry and Return lock so the same stop can
  // never be retried or returned twice.
  const hasRetryReturnMarker = hasRetryOrReturnMarker(delivery);
  // OWNER RULE (Nov 29 2026): Retry opens a confirm dialog (today / tomorrow).
  const [showRetryConfirm, setShowRetryConfirm] = useState(false);

  const [showRestartDialog, setShowRestartDialog] = useState(false);

  // ── Hold-to-fail on the Complete button ─────────────────────────────────
  // OWNER REQUEST (Nov 18 2026): tap and hold Complete and the Mark as Failed
  // path opens — the same FailureReasonDialog the footer menu uses. A normal tap
  // still completes exactly as before.
  // OWNER REQUEST (Nov 19 2026): "reduce it down to one and a half seconds for
  // the hold and somehow prevent the word complete from being highlighted while
  // the tap and hold is in progress ... it highlights and selects all the word
  // complete and then restarts the timer again." 2s -> 1.5s, and the button is
  // now a no-select surface (see completeNoSelectStyle) so the browser's
  // long-press text selection never starts — that selection is what cancelled
  // the pointer and let a second pointerdown restart the count.
  const COMPLETE_HOLD_FAIL_MS = 1500;
  const completeHoldTimerRef = useRef(null);
  const completeHoldFiredRef = useRef(false);
  const [isHoldingComplete, setIsHoldingComplete] = useState(false);

  // Long-press on a phone must never start text selection / the callout menu:
  // the selection UI cancels the pointer, and the re-press restarts the hold.
  // Applied to the Complete button (and its label) only.
  const completeNoSelectStyle = {
    WebkitUserSelect: 'none',
    userSelect: 'none',
    WebkitTouchCallout: 'none',
    WebkitTapHighlightColor: 'transparent',
    touchAction: 'manipulation',
  };

  const clearCompleteHold = useCallback(() => {
    if (completeHoldTimerRef.current) {
      clearTimeout(completeHoldTimerRef.current);
      completeHoldTimerRef.current = null;
    }
    setIsHoldingComplete(false);
  }, []);

  const handleCompletePointerDown = useCallback((e) => {
    blockCardToggle?.(e);
    e.stopPropagation();
    completeHoldFiredRef.current = false;
    setIsHoldingComplete(true);
    try { navigator.vibrate?.(10); } catch { /* noop */ }
    completeHoldTimerRef.current = setTimeout(() => {
      completeHoldTimerRef.current = null;
      completeHoldFiredRef.current = true;
      setIsHoldingComplete(false);
      try { navigator.vibrate?.([40, 60, 40]); } catch { /* noop */ }
      // OWNER REQUEST (Dec 22 2026): "the tap and hold on the active complete
      // button for a delivery should one step mark as failed ... with the failure
      // option of patient unavailable" and the same one-touch cancel for pickups
      // and InterStore pickups. The caller supplies that action; the dialog is
      // only the fallback for a surface that has not wired one.
      if (onCompleteHoldQuick) { onCompleteHoldQuick(); return; }
      setPendingFailureStatus?.(isPickup ? 'cancelled' : 'failed');
      setShowFailureReasonDialog?.(true);
    }, COMPLETE_HOLD_FAIL_MS);
  }, [blockCardToggle, isPickup, setPendingFailureStatus, setShowFailureReasonDialog, onCompleteHoldQuick]);

  const handleCompletePointerUp = useCallback((e) => {
    e.stopPropagation();
    const holdFired = completeHoldFiredRef.current;
    clearCompleteHold();
    if (holdFired) { completeHoldFiredRef.current = false; return; }
    handleCompleteAction?.(e);
  }, [clearCompleteHold, handleCompleteAction]);

  // Only a MOUSE dragging off the button cancels the hold. A finger that drifts
  // a few pixels during a long press must not silently cancel it.
  const handleCompletePointerAbort = useCallback((e) => {
    if (e?.pointerType && e.pointerType !== 'mouse') return;
    clearCompleteHold();
  }, [clearCompleteHold]);

  useEffect(() => () => clearCompleteHold(), [clearCompleteHold]);

  // ── Retro timing indicator ──────────────────────────────────────────────
  // When the time crosses 21:00 (9 PM) for a TODAY delivery, the app switches
  // from "regular" stop-timing to "retroactive" backdated timing. Visually flag
  // that mode on the Start/Complete buttons so the driver knows times will be
  // rounded/backdated if they complete now.
  // Retro (purple) timing only applies to today (after 21:00) and past-due dates.
  // Future delivery dates always use the regular button colors.
  // OWNER DIRECTIVE (Oct 14 2026): this flag now comes from useRetroTiming — a
  // LIVE flag that re-evaluates on a 30s tick — because the old render-time
  // `new Date()` computation went stale on memoized cards (rendered before
  // 21:00, never re-rendered after), leaving the Complete button gated dead
  // during retro hours. The arrival gate's retro bypass (BYPASS 2) now always
  // sees the fresh value, so Complete is ACTIVE during retro times.
  const isRetroTiming = useRetroTiming(delivery?.delivery_date);
  const { isFutureDate } = computeRetroTiming(delivery?.delivery_date);

  // Arrival gate is active on the current stop (blank arrival_time, non-retro).
  // useArrivalRecheck is the SECONDARY path: it re-records the missing arrival_time
  // (cumulative 35s in-radius, jitter-tolerant) so the Complete buttons re-enable
  // even when the primary 30s-stationary flow missed the arrival (app reload while
  // parked, failed write, or a stale sync wiping arrival_time).
  // BACKUP RULE (owner spec Oct 8 2026, preview-APK report: driver parked at the
  // destination but Complete never activated): the arrival gate ALSO lifts when
  // the driver is within 100m of the stop per the SAME live GPS proximity check
  // that swaps the Navigate button into the "Update GPS" button on the active
  // stop card (isWithinActiveStopRange in StopCard, <=100m haversine on the live
  // driver location). If the button swapped, the driver is at the destination —
  // the footer Complete must be usable even if the 30s-stationary snap and the
  // recheck both missed. Completing still stamps a missing arrival_time with
  // the completion time (stopCardCompletionActions).
  const arrivalGateActive = isNextDelivery && !delivery?.arrival_time && !isRetroTiming && !driverWithinStopRange;
  useArrivalRecheck({
    enabled: arrivalGateActive,
    delivery,
    patient,
    store,
    driverId: currentUser?.id,
  });

  const handleRestartClick = useCallback((e) => {
    e.stopPropagation();
    if (isRestarting || isProcessingBackground || isFailing) return;
    setShowRestartDialog(true);
  }, [isRestarting, isProcessingBackground, isFailing]);

  const handleRestartConfirm = useCallback(async () => {
    setShowRestartDialog(false);
    await restartCurrentDelivery(false);
  }, [restartCurrentDelivery]);

  // COD COLLECT BALLOON (owner request Dec 4 2026): when the driver ARRIVES at a
  // COD stop, the Square button pops an info balloon with the amount owing and
  // how that patient usually pays. Arrival is the same signal the Complete gate
  // uses: a stamped arrival_time, or live GPS inside the stop's range (<=100m),
  // so the prompt still fires if the 30s-stationary stamp was missed. It only
  // ever fires on the active stop, never on a pickup, and stops once the COD is
  // fully collected. One pop per stop per session (see CodCollectBalloon).
  const codButtonAnchorRef = useRef(null);
  // arrival_time persists in IDB across restarts, so a stamp from a previous day
  // must not pop the balloon on a fresh stop. A stamp inside the last 24h counts
  // (the driver did arrive today); live proximity always counts.
  const codArrivalFresh = useMemo(() => {
    const stampMs = Date.parse(delivery?.arrival_time || '');
    if (!Number.isFinite(stampMs)) return false;
    return Date.now() - stampMs < 24 * 60 * 60 * 1000;
  }, [delivery?.arrival_time]);
  const codArrivedAtStop = codArrivalFresh || !!driverWithinStopRange;
  const codBalloonActive = Boolean(
    isNextDelivery && hasCODRequired && !isCODComplete && codArrivedAtStop && !isPickup
  );
  const codAmountOwing = Math.max(0, Number(codTotalRequired || 0) - Number(codTotalCollected || 0));

  // Reactive Square location configs — from AppDataContext (avoids stale window cache)
  const appData = useAppData();
  const reactiveSquareLocationConfigs = useMemo(() => {
    // Prefer AppDataContext value (reactive), fall back to window cache for SSR/test compatibility
    const ctxConfigs = appData?.squareLocationConfigs;
    if (Array.isArray(ctxConfigs) && ctxConfigs.length > 0) return ctxConfigs;
    return window.__squareLocationConfigCache || [];
  }, [appData?.squareLocationConfigs]);

  // Square POS launcher — builds intent URL synchronously and fires it.
  // CRITICAL: Must remain synchronous so the anchor .click() stays within the user gesture
  // context on both mouse and touch (async functions lose gesture trust on Android WebView).
  // CRITICAL: Never call alert() inside touch handlers on Android — it crashes the WebView.
  // Build the Square POS intent URL at render time so the <a href> is a real,
  // browser-native link. When the user taps it, the browser handles navigation
  // directly — no programmatic JS navigation, no location.href, no window.open.
  // Chrome Android only allows intent:// to reach the Activity Manager from a
  // genuine user-gesture anchor click; this is the most reliable way to do that.

  // Human-readable Square location name for the confirmation modal
  const squareLocationName = useMemo(() => {
    const configs = reactiveSquareLocationConfigs;
    const storeConfigId = store?.square_location_config_id || null;
    if (!storeConfigId) return store?.name || null;
    const matched = configs.find((c) => c?.id === storeConfigId);
    return matched?.store_name || matched?.name || store?.name || null;
  }, [store, reactiveSquareLocationConfigs]);

  // Only enable Square button if the delivery's store has a square_location_config_id
  // that maps to a SquareLocationConfig record with a valid square_location_id.
  const hasValidSquareLocation = useMemo(() => {
    const storeConfigId = store?.square_location_config_id || null;
    if (!storeConfigId) return false;
    const configs = reactiveSquareLocationConfigs;
    if (configs.length === 0) return false; // not loaded yet — keep disabled
    const matched = configs.find((c) => c?.id === storeConfigId);
    return !!(matched?.square_location_id);
  }, [store, reactiveSquareLocationConfigs]);

  // Current delivery's Square location_id (the one the driver needs to be on)
  const currentSquareLocationId = useMemo(() => {
    const storeConfigId = store?.square_location_config_id || null;
    if (!storeConfigId) return null;
    const matched = reactiveSquareLocationConfigs.find((c) => c?.id === storeConfigId);
    return matched?.square_location_id || null;
  }, [store, reactiveSquareLocationConfigs]);

  // Live Square location check — queries the Square API for the most recent transaction
  // on the expected location to verify the driver's reader is active there.
  // Resolve driver name for Square team member matching — use the AppUser record's
  // user_name (the name set inside the app, matching what Square team members use),
  // NOT the platform full_name which may be an email or platform display name.
  const driverNameForPeek = useMemo(() => {
    const appUsers = appData?.appUsers || [];
    const myAppUser = appUsers.find((u) => u?.user_id === currentUser?.id);
    return myAppUser?.user_name || null;
  }, [appData?.appUsers, currentUser?.id]);

  const squareLocationStatus = useSquareLocationCheck({
    isNextDelivery,
    hasCODRequired,
    isCODComplete,
    expectedLocationId: currentSquareLocationId,
    driverName: driverNameForPeek,
  });

  // True if this is the first COD delivery the driver has attempted today.
  // "Attempted" = a prior COD stop for the same driver/date already has cod_payments recorded.
  // If no prior COD payments exist, the reader hasn't been used yet today → launch bare.
  const isFirstCodOfDay = useMemo(() => {
    if (!delivery?.driver_id || !delivery?.delivery_date) return true;
    const priorWithPayment = (allDeliveries || []).some(
      (d) =>
        d &&
        d.id !== delivery.id &&
        d.driver_id === delivery.driver_id &&
        d.delivery_date === delivery.delivery_date &&
        d.cod_total_amount_required > 0 &&
        Array.isArray(d.cod_payments) && d.cod_payments.length > 0
    );
    return !priorWithPayment;
  }, [allDeliveries, delivery]);

  // Driver duty status — the inline Complete button on the isNextDelivery card is only
  // visible when the assigned driver is On Duty or On Break (Off Duty / Online-only
  // drivers cannot complete stops).
  const assignedDriverAppUser = useMemo(() => {
    const appUsers = appData?.appUsers || [];
    return appUsers.find((u) => u?.user_id === delivery?.driver_id) || null;
  }, [appData?.appUsers, delivery?.driver_id]);
  const driverOnDutyOrBreak =
    assignedDriverAppUser?.driver_status === 'on_duty' ||
    assignedDriverAppUser?.driver_status === 'on_break';

  // Direct synchronous Square POS launch — no modal, no state change before dispatch.
  // CRITICAL: Must stay synchronous within the gesture handler to preserve gesture trust
  // on Android WebView. Any React state update before launchSquarePOS breaks the chain.
  const handleSquareButtonTap = useCallback((e) => {
    e.stopPropagation();
    // Expand the card and open COD collection panel before launching Square POS
    onExpandCard && onExpandCard();
    // Mirror the "Collect" button behaviour: show the panel and auto-seed a
    // Debit entry for the full remaining amount if no payments have been entered yet.
    if (setShowCODCollection) {
      setShowCODCollection(true);
      const currentPayments = codPayments || [];
      if (currentPayments.length === 0 && setCodPayments) {
        const remaining = Math.max(0, (codTotalRequired || 0) - (codTotalCollected || 0));
        setCodPayments([{ type: 'Debit', amount: remaining }]);
      }
    }
    const effectiveAppId = squareAppId || _sharedSquareAppIdCache;
    const codAmount = delivery?.cod_total_amount_required;
    remoteLogger.info('[Square] Button tapped (direct launch)', JSON.stringify({
      hasAppId: !!effectiveAppId, codAmount, deliveryId: delivery?.id, storeId: store?.id,
      squareLocationStatus, isFirstCodOfDay,
    }));
    if (!effectiveAppId) {
      toast.error('Square not ready yet — App ID missing.');
      return;
    }

    // Bare launch (no amount) when the peek hasn't confirmed the driver's Square
    // location matches this delivery's store. The peek (useSquareLocationCheck) is the
    // SOLE authority — isFirstCodOfDay is redundant because if it's truly the first COD
    // of the day, the peek returns 'no_data' (no transactions found). Using isFirstCodOfDay
    // alongside caused a bare launch even when the peek verified the location (e.g. driver
    // processed payment in Square POS but hadn't recorded cod_payments in RxDeliver yet).
    // 'verified' = peek found a matching transaction on the expected location → CHARGE.
    // Anything else ('mismatch', 'no_data', 'idle', 'loading') → bare launch (safe default).
    const launchBare = squareLocationStatus !== 'verified';
    if (launchBare) {
      launchSquarePOS({ squareAppId: effectiveAppId });
      return;
    }

    const amountCents = Math.round(Number(codAmount || 0) * 100);
    if (amountCents <= 0) {
      toast.error('No COD amount set for this delivery.');
      return;
    }
    // AUTO-TENDER (owner spec Oct 9 2026): remember this launch so the COD
    // panel can ask Square for the swipe's real card type when the app
    // regains focus (INTERAC → Debit, any credit brand → Credit).
    recordSquarePosLaunch({
      deliveryId: delivery?.id,
      amountCents,
      locationId: currentSquareLocationId,
      driverName: driverNameForPeek,
    });
    const notes = generateSquareItemName(delivery, patient, store);
    launchSquarePOS({ squareAppId: effectiveAppId, amountCents, currencyCode: 'CAD', notes, locationId: currentSquareLocationId });
  }, [delivery, patient, store, squareAppId, currentSquareLocationId, squareLocationStatus, isFirstCodOfDay, driverNameForPeek]);

  // OWNER REQUEST (Nov 5 2026): the clustered-address dialog shows its own
  // Square COD button. It cannot re-implement the launch (Android gesture trust
  // must stay inside the original tap), so the dialog fires a synchronous
  // window event naming the delivery and THIS card performs the same launch it
  // does for its own Square button. Synchronous DOM dispatch keeps the gesture
  // chain intact.
  useEffect(() => {
    const onRequest = (ev) => {
      const requestedId = ev?.detail?.deliveryId;
      if (!requestedId || String(requestedId) !== String(delivery?.id)) return;
      if (!hasCODRequired || isCODComplete) return;
      onExpandCard && onExpandCard();
      handleSquareButtonTap({ stopPropagation() {} });
    };
    window.addEventListener('rxCollectCod', onRequest);
    return () => window.removeEventListener('rxCollectCod', onRequest);
  }, [delivery?.id, hasCODRequired, isCODComplete, onExpandCard, handleSquareButtonTap]);





  if (delivery.status === 'failed' && !isPickup) {
    return (
      <>
        <RestartConfirmDialog
          open={showRestartDialog}
          onClose={() => setShowRestartDialog(false)}
          onConfirm={handleRestartConfirm}
          delivery={delivery}
          patient={patient}
          store={store}
          isRestarting={isRestarting}
        />
        {/* OWNER RULE (Nov 29 2026): Retry confirms the day first. */}
        <StopCardRetryDialog
          showRetryConfirm={showRetryConfirm}
          delivery={delivery}
          patient={patient}
          driver={driver}
          store={store}
          isRetrying={isRetrying}
          allDeliveries={allDeliveries}
          handleCancelRetry={() => setShowRetryConfirm(false)}
          handleConfirmRetry={(targetDate) => {
            retryTrace('DIALOG CONFIRMED', {
              targetDate,
              failedId: delivery?.id,
              failedDate: delivery?.delivery_date,
              patient: delivery?.patient_name || delivery?.patient_id,
              canRetry,
              hasCompletedDelivery,
              isFailing,
              isRetrying,
              isProcessingBackground,
            });
            setShowRetryConfirm(false);
            handleRetryDelivery(null, { targetDate });
          }}
        />
        <div className="flex items-center gap-2 w-full relative z-20">
          {onStatusUpdate &&
          <Button data-stopcard-action="retry" type="button" onPointerDownCapture={(e) => {
            e.preventDefault?.();
            e.stopPropagation?.();
            if (hasRetryReturnMarker) return;
            retryTrace('RETRY BUTTON pressed', {
              failedId: delivery?.id,
              failedDate: delivery?.delivery_date,
              failedStatus: delivery?.status,
              patient: delivery?.patient_name || delivery?.patient_id,
              disabled: isRetrying || isProcessingBackground || !canRetry || hasCompletedDelivery || isFailing || hasRetryReturnMarker,
              canRetry,
              hasCompletedDelivery,
              isFailing,
            });
            setShowRetryConfirm(true);
          }} onMouseDown={blockCardToggle} onTouchStart={blockCardToggle} onClick={blockCardToggle} size="sm" className="bg-blue-600 hover:bg-blue-700 h-10 !text-white text-sm flex-1 relative z-30 pointer-events-auto" disabled={isRetrying || isProcessingBackground || !canRetry || hasCompletedDelivery || isFailing || hasRetryReturnMarker} title={hasRetryReturnMarker ? 'This stop already has a [Retried] or [Returned] note' : undefined}>
              {isRetrying || isProcessingBackground ? <Loader2 className="w-4 h-4 md:w-3 md:h-3 mr-1 !text-white animate-spin" /> : <RotateCcw className="w-4 h-4 md:w-3 md:h-3 mr-1 !text-white" />}
              <span className="text-white">Retry</span>
            </Button>
          }
          <Button data-stopcard-action="return" type="button" onPointerDownCapture={(e) => {
            // OWNER FIX (Nov 30 2026): a gated Return used to be a dead button
            // with no explanation. Say why instead of doing nothing.
            if (hasRetryReturnMarker) {
              e?.preventDefault?.();
              e?.stopPropagation?.();
              return;
            }
            if (hasBlockingReturn) {
              e?.preventDefault?.();
              e?.stopPropagation?.();
              toast.info('A return stop for this store is already scheduled on another day');
              return;
            }
            handleReturnClick(e);
          }} onMouseDown={blockCardToggle} onTouchStart={blockCardToggle} onClick={blockCardToggle} size="sm" className="inline-flex items-center justify-center gap-2 whitespace-nowrap font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0 shadow rounded-md px-4 text-sm bg-orange-600 hover:bg-orange-700 !text-white h-10 flex-1 relative z-30 pointer-events-auto" disabled={isPreparingReturn || isCreatingReturn || hasCompletedDelivery || isFailing || hasRetryReturnMarker} title={hasRetryReturnMarker ? 'This stop already has a [Retried] or [Returned] note' : undefined}>
            {isPreparingReturn ? <Loader2 className="w-4 h-4 md:w-3 md:h-3 mr-1 !text-white animate-spin" /> : <Undo2 className="w-4 h-4 md:w-3 md:h-3 mr-1 !text-white" />}
            Return
          </Button>
          <div className="flex items-center ml-auto">
            {onRestart && ['completed', 'failed', 'cancelled'].includes(delivery.status) && !routeCompleted && !isPastDeliveryDate &&
            <Button onClick={handleRestartClick} size="sm" className="bg-[#ff0000] text-primary-foreground px-3 text-sm font-medium rounded-r-none inline-flex min-h-11 min-w-11 items-center justify-center gap-2 whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0 shadow hover:bg-blue-700 h-10 border-r border-blue-500 !text-white" disabled={isRestarting || isProcessingBackground || isFailing}>
                {isRestarting || isProcessingBackground ? <Loader2 className="w-4 h-4 md:w-3 md:h-3 mr-1 !text-white animate-spin" /> : <RotateCcw className="w-4 h-4 md:w-3 md:h-3 mr-1 !text-white" />}
                <span className="text-white">Restart</span>
              </Button>
            }
            <div className="relative z-[60] pointer-events-auto">
              <StopCardFooterMenu
                blockCardToggle={blockCardToggle} currentUser={currentUser} isAppOwner={props.isAppOwner} userHasRole={props.userHasRole} onEdit={props.onEdit} isStrippedForDispatcher={props.isStrippedForDispatcher} delivery={delivery} onEditPatient={props.onEditPatient} patient={patient} isPickup={isPickup} handleUpdateGPS={props.handleUpdateGPS} isNextDelivery={isNextDelivery} isFinishedDelivery={isFinishedDelivery} onStatusUpdate={onStatusUpdate} setPendingFailureStatus={props.setPendingFailureStatus} setShowFailureReasonDialog={props.setShowFailureReasonDialog} onDelete={props.onDelete} setShowDeleteConfirm={props.setShowDeleteConfirm} routeCompleted={routeCompleted} isAssignedDriverOrAppOwner={props.isAssignedDriverOrAppOwner} canEdit={props.canEdit} allDeliveries={allDeliveries} onRestart={onRestart} restartCurrentDelivery={restartCurrentDelivery} isRestarting={isRestarting} isProcessingBackground={isProcessingBackground} isFailing={isFailing} dispatchBleReconnect={props.dispatchBleReconnect} handleCompleteAction={handleCompleteAction} isCompleting={isCompleting} isGlobalCompleteLocked={isGlobalCompleteLocked} isGlobalRestartLocked={isGlobalRestartLocked} driverWithinStopRange={driverWithinStopRange} store={store}
              />
            </div>
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      <RestartConfirmDialog
        open={showRestartDialog}
        onClose={() => setShowRestartDialog(false)}
        onConfirm={handleRestartConfirm}
        delivery={delivery}
        patient={patient}
        store={store}
        isRestarting={isRestarting}
      />
      <StopCardPOD
        delivery={delivery}
        patient={patient}
        displayName={displayName}
        isNextDelivery={isNextDelivery}
        isFinishedDelivery={isFinishedDelivery}
        isPickup={isPickup}
        viewingImageUrl={viewingImageUrl}
        setViewingImageUrl={setViewingImageUrl}
        showSignatureCapture={showSignatureCapture}
        setShowSignatureCapture={setShowSignatureCapture}
        showPhotoCapture={showPhotoCapture}
        setShowPhotoCapture={setShowPhotoCapture}
        forceRefreshDriverDeliveries={forceRefreshDriverDeliveries}
        currentUser={currentUser} />
      
      <div className="flex items-center ml-auto">
        {!isPickup &&
         hasCODRequired &&
         !isCODComplete &&
         Array.isArray(currentUser?.app_roles) && currentUser.app_roles.includes('driver') &&
         isMobileDevice() &&
        <>

          <div ref={codButtonAnchorRef} className="relative mr-2 flex-shrink-0">
            <button
              type="button"
              disabled={!hasValidSquareLocation}
              onPointerDown={(e) => { e.stopPropagation(); }}
              onTouchStart={(e) => { e.stopPropagation(); }}
              onClick={(e) => { e.stopPropagation(); if (!hasValidSquareLocation) return; handleSquareButtonTap(e); }}
              style={{ WebkitTapHighlightColor: 'transparent', touchAction: 'manipulation' }}
              className={`inline-flex items-center justify-center rounded-md border transition-colors flex-shrink-0 relative z-30 min-h-11 min-w-11 h-10 md:h-8 w-10 md:w-8 pointer-events-auto ${hasValidSquareLocation ? 'border-slate-400 bg-slate-100 hover:bg-slate-200' : 'border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-800 opacity-40 cursor-not-allowed'}`}
              title={hasValidSquareLocation ? 'Collect COD with Square POS' : 'No Square location configured for this store'}
              aria-label={hasValidSquareLocation ? 'Collect COD with Square POS' : 'No Square location configured for this store'}>
              <img
                src="https://media.base44.com/images/public/68570f3cd01bfa2d2408a9d6/cc4cb3e37_Screenshot_20260605_155930_OneUIHome.png"
                alt="Square POS"
                className="w-6 h-6 md:w-5 md:h-5 rounded-md object-cover" />
            </button>
            {squareLocationStatus === 'loading' ? (
              <span className="absolute -top-1.5 -left-1.5 flex items-center justify-center w-4 h-4 rounded-full bg-slate-400 z-40 pointer-events-none">
                <Loader2 className="w-2.5 h-2.5 text-white animate-spin" />
              </span>
            ) : squareLocationStatus === 'mismatch' ? (
              <span className="absolute -top-1.5 -left-1.5 flex items-center justify-center w-4 h-4 rounded-full bg-amber-500 text-white text-[9px] font-bold leading-none z-40 pointer-events-none">
                ⚠
              </span>
            ) : squareLocationStatus === 'verified' ? (
              <span className="absolute -top-1.5 -left-1.5 flex items-center justify-center w-4 h-4 rounded-full bg-emerald-500 text-white text-[9px] font-bold leading-none z-40 pointer-events-none">
                ✓
              </span>
            ) : null}
          </div>
          <CodCollectBalloon
            active={codBalloonActive}
            anchorRef={codButtonAnchorRef}
            deliveryId={delivery?.id}
            deliveryDate={delivery?.delivery_date}
            patientId={delivery?.patient_id}
            amountOwing={codAmountOwing}
            patientName={patient?.full_name || delivery?.patient_name || ''}
            patientPhone={patient?.phone || ''} />
        </>
        }
        {/* Start is shown for non-next stops. On the next-delivery card, Start replaces
            Complete when the assigned driver is not On Duty/On Break (Off Duty or Online),
            so the driver can still start the stop once they switch to a working status. */}
        {(!isNextDelivery || !driverOnDutyOrBreak) &&
         delivery.status !== 'completed' &&
         delivery.status !== 'cancelled' &&
         delivery.status !== 'failed' &&
         onStartDelivery &&
        <Button data-stopcard-action="start" type="button" onPointerDownCapture={handleStartAction} onClickCapture={blockCardToggle} onPointerDown={(e) => {e.preventDefault();e.stopPropagation();}} onMouseDown={(e) => {e.preventDefault();e.stopPropagation();}} onTouchStart={(e) => {e.preventDefault();e.stopPropagation();}} onClick={(e) => {e.preventDefault();e.stopPropagation();}} size="sm" disabled={isCurrentCardStartLocked || isProcessingBackground || isCompleting || isFailing || isRetrying || isRestarting} className={`${isRetroTiming ? 'bg-sky-300 hover:bg-sky-400 border-sky-200' : 'bg-blue-600 hover:bg-blue-700 border-blue-500'} px-4 text-sm font-medium rounded-r-none inline-flex items-center justify-center gap-2 whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0 shadow h-10 border-r !text-white`} title="Start this delivery">
              {isCurrentCardStartLocked ? <Loader2 className="w-4 h-4 md:w-3 md:h-3 mr-1 !text-white animate-spin" /> : <Clock className="w-4 h-4 md:w-3 md:h-3 mr-1 !text-white" />}
              <span className="text-white">Start</span>
            </Button>
        }
        {/* Visible Complete button — only on the current next-delivery card, and only for
            today/past deliveries. Future-dated stops keep Start only (the recent rule that
            removed Complete everywhere was only ever meant to apply to future dates). */}
        {/* On the isNextDelivery card the stop is already started — show Complete regardless
            of stop type (patient delivery, store pickup, or inter-store). Only future dates,
            already-finished stops, and terminal statuses are excluded. */}
        {(() => {
          // OWNER SPEC (Oct 8 2026): the footer Complete stays DISABLED while the
          // stop has no recorded arrival time (the 30s-stationary GPS snap), on
          // every stop type. The popup menu's Complete item is the deliberate
          // bypass and stays ENABLED — do not gate it on arrival_time.
          // RETRO TIMING BYPASS (Oct 8 2026): when isRetroTiming is active (today
          // after 21:00, or past-due dates) the completion flow backdates the
          // arrival time itself (retroactive timing), so the gate does NOT apply.
          const missingArrivalTime = arrivalGateActive;
          const isCompleteEligible =
            isNextDelivery &&
            !isFutureDate &&
            !isFinishedDelivery &&
            driverOnDutyOrBreak &&
            delivery.status !== 'completed' &&
            delivery.status !== 'cancelled' &&
            delivery.status !== 'failed' &&
            !!handleCompleteAction;

          // OWNER DIRECTIVE (Sep 29 2026): once the driver opens COD collection —
          // via the "Collect" link or by tapping the Square POS button (both set
          // showCODCollection true) — swap this exact footer slot from Complete
          // to Save & Complete, so the COD amount gets saved in the same tap that
          // finishes the stop. Complete is hidden while the panel is open; it
          // reappears if the driver collapses the COD panel without saving.
          // codFooterSwapActive is computed ONCE in StopCard.jsx and shared with
          // the in-panel button (so exactly one Save & Complete shows at a time);
          // it already implies isCompleteEligible + panel open + COD uncollected.
          const isCodSwapActive = isCompleteEligible && (codFooterSwapActive === true || (codFooterSwapActive === undefined && hasCODRequired && !isCODComplete && !!showCODCollection));

          if (isCodSwapActive) {
            return (
              <Button data-stopcard-action="save-and-complete-cod" type="button"
                // TOUCH FIX (Sep 30 2026): the action fires on POINTERDOWN, exactly like
                // the regular Complete button. It previously fired in onClick, but this
                // button's onTouchStart preventDefault() suppresses the synthetic click
                // event on Android touch devices (the driver APK) — so tapping it did
                // nothing on phones while working fine on desktop. Pointerdown fires
                // on both mouse and touch, and the (suppressed) click handler below is a
                // pure no-op so the action can never double-fire.
                onPointerDownCapture={(e) => { blockCardToggle(e); e.stopPropagation();
                  performSaveAndCompleteCOD({
                    delivery,
                    codPayments,
                    allDeliveries,
                    FINISHED_STATUSES,
                    onCODUpdate,
                    setShowCODCollection,
                    setIsCompleting,
                    onSelectionChange,
                    onClick,
                    patients: appData?.patients,
                    stores,
                    appUsers: appData?.appUsers,
                    currentUser,
                    updateDeliveriesLocally: appData?.updateDeliveriesLocally,
                  });
                }} onClickCapture={blockCardToggle} onPointerDown={(e) => {e.preventDefault();e.stopPropagation();}} onMouseDown={(e) => {e.preventDefault();e.stopPropagation();}} onTouchStart={(e) => {e.preventDefault();e.stopPropagation();}} onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
              }} size="sm" disabled={missingArrivalTime || (codPayments?.length || 0) === 0 || isCompleting || isProcessingBackground || isFailing || isGlobalCompleteLocked || isGlobalRestartLocked} className={`${isRetroTiming ? 'bg-sky-300 hover:bg-sky-400 border-sky-200' : 'bg-emerald-600 hover:bg-emerald-700 border-emerald-500'} px-4 text-sm font-medium rounded-r-none inline-flex items-center justify-center gap-2 whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0 shadow h-10 border-r !text-white dark:bg-emerald-600 dark:hover:bg-emerald-700 dark:border-emerald-500`} title={missingArrivalTime ? "Arrival time not recorded yet — unlocks once arrival is captured (menu Complete still works)" : "Save COD payment and complete this delivery"}>
                {isCompleting ? <Loader2 className="w-4 h-4 md:w-3 md:h-3 mr-1 !text-white animate-spin" /> : <CheckCircle className="w-4 h-4 md:w-3 md:h-3 mr-1 !text-white" />}
                <span className="text-white">Save & Complete</span>
              </Button>
            );
          }

          if (!isCompleteEligible) return null;

          return (
            <Button data-stopcard-action="complete" type="button"
              onPointerDownCapture={handleCompletePointerDown}
              onPointerUpCapture={handleCompletePointerUp}
              onPointerCancelCapture={clearCompleteHold}
              onPointerLeave={handleCompletePointerAbort}
              style={completeNoSelectStyle}
              onContextMenu={(e) => e.preventDefault()}
              onClickCapture={blockCardToggle} onPointerDown={(e) => {e.preventDefault();e.stopPropagation();}} onMouseDown={(e) => {e.preventDefault();e.stopPropagation();}} onTouchStart={(e) => {e.preventDefault();e.stopPropagation();}} onClick={(e) => {e.preventDefault();e.stopPropagation();}} size="sm" disabled={missingArrivalTime || isCompleting || isProcessingBackground || isFailing || isGlobalCompleteLocked || isGlobalRestartLocked} className={`${isRetroTiming ? 'bg-sky-300 hover:bg-sky-400 border-sky-200' : 'bg-emerald-600 hover:bg-emerald-700 border-emerald-500'} relative overflow-hidden select-none px-4 text-sm font-medium rounded-r-none inline-flex items-center justify-center gap-2 whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0 shadow h-10 border-r !text-white dark:bg-emerald-600 dark:hover:bg-emerald-700 dark:border-emerald-500`} title={missingArrivalTime ? "Arrival time not recorded yet — unlocks once arrival is captured (menu Complete still works)" : "Complete this delivery (hold 2s to mark it failed)"}>
              {isHoldingComplete && (
                <span
                  aria-hidden
                  className="pointer-events-none absolute inset-x-0 bottom-0 h-1 bg-white/80 origin-left"
                  style={{ animation: 'rxCompleteHoldFill 1500ms linear forwards' }}
                />
              )}
              <style>{'@keyframes rxCompleteHoldFill{from{transform:scaleX(0)}to{transform:scaleX(1)}}'}</style>
              {isCompleting ? <Loader2 className="w-4 h-4 md:w-3 md:h-3 mr-1 !text-white animate-spin" /> : <CheckCircle className="w-4 h-4 md:w-3 md:h-3 mr-1 !text-white" />}
              <span className="text-white select-none" style={completeNoSelectStyle}>Complete</span>
            </Button>
          );
        })()}
        {delivery.status !== 'failed' && ['completed', 'cancelled'].includes(delivery.status) && onRestart && !routeCompleted &&
        <Button data-stopcard-action="restart" type="button" onPointerDownCapture={handleRestartClick} onPointerDown={blockCardToggle} onMouseDown={blockCardToggle} onTouchStart={blockCardToggle} onClick={blockCardToggle} size="sm" className="bg-[#ff0000] text-primary-foreground px-3 text-sm font-medium rounded-r-none inline-flex min-h-11 min-w-11 items-center justify-center gap-2 whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0 shadow hover:bg-blue-700 h-10 border-r border-blue-500 !text-white" disabled={isRestarting || isProcessingBackground || isFailing}>
            {isRestarting || isProcessingBackground || isFailing ? <Loader2 className="w-4 h-4 md:w-3 md:h-3 mr-1 !text-white animate-spin" /> : <RotateCcw className="w-4 h-4 md:w-3 md:h-3 mr-1 !text-white" />}
            <span className="text-white">Restart</span>
          </Button>
        }
        <div className="relative z-[60] pointer-events-auto">
          <StopCardFooterMenu
            blockCardToggle={blockCardToggle} currentUser={currentUser} isAppOwner={props.isAppOwner} userHasRole={props.userHasRole} onEdit={props.onEdit} isStrippedForDispatcher={props.isStrippedForDispatcher} delivery={delivery} onEditPatient={props.onEditPatient} patient={patient} isPickup={isPickup} handleUpdateGPS={props.handleUpdateGPS} isNextDelivery={isNextDelivery} isFinishedDelivery={isFinishedDelivery} onStatusUpdate={onStatusUpdate} setPendingFailureStatus={props.setPendingFailureStatus} setShowFailureReasonDialog={props.setShowFailureReasonDialog} onDelete={props.onDelete} setShowDeleteConfirm={props.setShowDeleteConfirm} routeCompleted={routeCompleted} isAssignedDriverOrAppOwner={props.isAssignedDriverOrAppOwner} canEdit={props.canEdit} allDeliveries={allDeliveries} onRestart={onRestart} restartCurrentDelivery={restartCurrentDelivery} isRestarting={isRestarting} isProcessingBackground={isProcessingBackground} isFailing={isFailing} dispatchBleReconnect={props.dispatchBleReconnect} handleCompleteAction={handleCompleteAction} isCompleting={isCompleting} isGlobalCompleteLocked={isGlobalCompleteLocked} isGlobalRestartLocked={isGlobalRestartLocked} driverWithinStopRange={driverWithinStopRange} store={store}
          />
        </div>
      </div>
    </>);

}