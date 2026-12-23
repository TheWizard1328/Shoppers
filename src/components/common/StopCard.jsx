import { openNavigationTo } from '../utils/mapHelpers';
import { isRouteCompleted } from '@/components/utils/routeCompletionChecker';
import { useOptimizationEngineMode } from '@/components/utils/serverOptimizationMode';
import { getAppSettingRows } from '@/components/utils/appSettingsCache';
import { toEdmontonWall } from '../utils/albertaTime';
import { dropoffDayKey, resolveDropoffStartTime, buildPickupScheduledNote, buildDropoffPickedUpNote, appendNoteLine } from '../utils/interStoreDropoffScheduling';
import { resolveDropoffPatient, buildDropoffPairLine, findExistingDropoffStop, mergeDropoffNotes, pickupDropoffKm, mergeDropoffKm } from '../utils/interStoreDropoffMerge';
import { haversineKm } from '@/components/utils/geoUtils';
import { setImmersiveUiBlocker, clearImmersiveUiBlocker } from '../dashboard/immersiveUiBlockers';
import { sendPatientArrivalNotice } from '@/components/utils/patientDeliveryPushes';
import { handleQuickTravelModeChange } from '../dashboard/handleQuickTravelModeChange';
import { pauseDeferredReoptimization, resumeDeferredReoptimization } from '../utils/deferredRouteReoptimization';
import { scheduleCompletionSideEffects } from '../utils/completeRequestQueue';
import React, { useState, useRef, useEffect, useMemo, useCallback } from "react";
import useStopCardActions from "./useStopCardActions";
import { Card, CardContent } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import { GripVertical, Loader2, Navigation, LocateFixed } from "lucide-react";
import CallButtonWithText from "./CallButtonWithText";
import { getStoreColor, getContrastColor } from "../utils/colorGenerator";
import { format } from "date-fns";
import { userHasRole, shouldShowStoreBadges, isAppOwner, isDispatcherLike } from '../utils/userRoles';
import { isMobileDevice } from '../utils/deviceUtils';
import { getCurrentDevice } from '../utils/deviceManager';
import { formatAddressWithUnit } from '../utils/addressCleaner';
import { base44 } from "@/api/base44Client";
import { setDriverStatus } from "@/functions/setDriverStatus";
import { locationTracker } from "../utils/locationTracker";
import { useAppData } from "../utils/AppDataContext";
import { calculateHaversineDistance } from "../utils/distanceCalculator";
import StopCardHeader from "./StopCardHeader";
import StopCardBody from "./StopCardBody";
import { notifyDispatcherAssignedAll, notifyDriverStarted, notifyDriverCompleted, notifyDriverFailed, notifyDriverRetry, notifyDriverReturn } from "../utils/deliveryMessaging";
import { toast } from "sonner";
import { smartRefreshManager } from "../utils/smartRefreshManager";
import FailureReasonDialog from "../deliveries/FailureReasonDialog";
import { cancelInterStoreStop } from "./cancelInterStoreStop";
import { createDeliveryLocal, updateDeliveryLocal } from '../utils/offlineMutations';
import { queueDeliveryUpdate, flushQueuedDeliveryUpdates } from '../utils/updateBatcher';
import { fabControlEvents } from '../utils/fabControlEvents';
import { invalidate } from '../utils/dataManager';
import { generateCompletionTimestamp, calculateRetroactiveStopTiming, parseLocalTimestamp, shouldUseRegularTiming } from '../utils/timeRoundingHelper';
import { generateUniqueSID } from '../dashboard/DashboardHelpers';
import StopCardConfirmDialogs from './StopCardConfirmDialogs';
import CoolerTempReader from './CoolerTempReader';
import { TEMP_MONITORING_DISABLED } from '@/components/utils/tempFeatureFlag';
import StopCardReturnDialog from './StopCardReturnDialog';
import InterStoreDropoffDialog from './InterStoreDropoffDialog';
import DmrReturnDialog from './DmrReturnDialog';
import { findStoreDmrPatient, resolveStoreDmrPatient } from '../utils/dmrDelivery';
import { findExistingReturnDelivery } from '../utils/returnDeliveryBuilder';
import MultiDeliveryArrivalDialog from './MultiDeliveryArrivalDialog';
import AccessCodeDialog from './AccessCodeDialog';
import { parseAllAccessCodes } from '../utils/accessCodeParser';
import StopCardPOD from './StopCardPOD';
import StopCardFooter from './StopCardFooter';
import { useDeliveryDisplayInfo } from './StopCardRedaction';
import { useInterStoreLocation, parseInterStoreDeliveryId } from '../utils/interStoreDisplayName';
import { getDeliveryTypeFlags, resolveStopLocation } from '../utils/deliveryTypeUtils';
import { updatePatientGPS, updateStoreGPS, updateInterStoreGPS } from "../utils/patientGPSUpdater";
import { buildRetryDelivery, collapseExpandedStopCardsForDriver, getCurrentLocalTimeString, getDriverRouteDeliveries, getFinishedLegEncodedPolyline, getNextActiveDelivery, getNextTrackingNumberInGroup, incrementTrackingNumber, optimizeRouteAndApplyNextDelivery, reorderActiveRouteLocally, setAndCenterNextDelivery, syncDriverLocationToStop, waitForRouteTransitionSettle, withPausedDriverLocationPoller } from "./stopCardActionHelpers";
// pendingBreadcrumbsManager removed — breadcrumbs now managed via locationBreadcrumbService / offlineDB directly
import { runTerminalDeliverySideEffects } from '../utils/directDeliverySideEffects';
import { getActiveDeliveryAction, runWithDeliveryActionLock, subscribeDeliveryActionLock } from '../utils/deliveryActionLock';
import { pauseOfflineSync, resumeOfflineSync } from '../utils/offlineSync';
import { getEdmontonDate } from '@/components/utils/returnDeliveryBuilder';
import { dispatchStopCardActionCollapse } from '../utils/stopCardCollapseManager';
import GpsMoveConfirmDialog from './GpsMoveConfirmDialog';
// CSS transition replacement for Framer Motion on StopCard mount/unmount
// Avoids per-card rAF animation loops (Framer Motion runs JS rAF per animated element)
let _stopCardStyleInjected = false;
function _injectStopCardStyle() {
  if (_stopCardStyleInjected) return;
  _stopCardStyleInjected = true;
  const style = document.createElement('style');
  style.textContent = `
    @keyframes stopCardEnter {
      from { opacity: 0; transform: translateY(20px); }
      to { opacity: 1; transform: translateY(0); }
    }
    .stop-card-enter {
      animation: stopCardEnter 0.3s ease-out forwards;
    }
  `;
  document.head.appendChild(style);
}
if (typeof document !== 'undefined') _injectStopCardStyle();



const START_ACTION_NAME = 'start_delivery';
const FINISHED_STATUSES = ['completed', 'failed', 'cancelled'];
const ETA_REFRESH_THRESHOLD_MINUTES = 5;

const parseTimeToMinutes = (timeString) => {
  if (!timeString || typeof timeString !== 'string') return null;
  const [hours, minutes] = timeString.split(':').map(Number);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return null;
  return hours * 60 + minutes;
};

const shouldRefreshRemainingEtas = (etaString, actualTimestamp) => {
  const etaMinutes = parseTimeToMinutes(etaString);
  const actualDate = parseLocalTimestamp(actualTimestamp);
  if (etaMinutes === null || !actualDate) return false;
  const actualMinutes = actualDate.getHours() * 60 + actualDate.getMinutes();
  return Math.abs(actualMinutes - etaMinutes) > ETA_REFRESH_THRESHOLD_MINUTES;
};

const hasDebitOrCreditCod = (deliveryRecord, paymentList = null) => {
  const payments = Array.isArray(paymentList) ? paymentList : deliveryRecord?.cod_payments;
  // Cheque is a direct collection — same as Debit/Credit
  return Array.isArray(payments) && payments.some((payment) => ['Debit', 'Credit', 'Cheque', 'Check'].includes(payment?.type) && Number(payment?.amount || 0) > 0);
};

const formatCoordinateValue = (value) => {
  const numericValue = typeof value === 'number' ? value : Number(String(value ?? '').trim());
  return Number.isFinite(numericValue) ? String(numericValue) : null;
};

const buildGoogleMapsCoordinateUrl = (latitude, longitude) => {
  const lat = formatCoordinateValue(latitude);
  const lon = formatCoordinateValue(longitude);
  if (!lat || !lon) return null;
  return `https://www.google.com/maps/search/?api=1&query=${lat},${lon}`;
};

// Module-level cache — shared across all StopCard instances
// Exported so StopCardActionButtons can read the same value without a separate fetch
export let _cachedSquareAppId = null;
let _squareAppIdFetching = false;

// Cluster deduplication — tracks which cluster keys already have the dialog open
// so only the first arriving StopCard in the cluster shows it (not every card).
const _openClusterKeys = new Set();
// Access-code dialog cooldown: last-shown timestamp per driver:date:patient key.
// Prevents double-pops from the arrival_time stamp arriving seconds after the
// 100m proximity pop (same physical visit), while still letting a genuine
// RE-arrival (driver restarted the stop and came back later) show the code again.
const _accessCodeShownAt = new Map();
const ACCESS_CODE_REPOP_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes

function getClusterKey(driverId, deliveryDate, sortedDeliveryIds) {
  return `${driverId}:${deliveryDate}:${sortedDeliveryIds.join(',')}`;
}

export default function StopCard({ delivery, store, driver, patients = [], currentUser, showDriverName = false, onStatusUpdate, onNotesUpdate, onEdit, onDelete, onRestart, allDeliveries = [], selectedDate, onEditPatient, drivers = [], onDriverChange, canEdit = false, getDriverColor, onClick, isSelected, pendingPickups = [], onSelectionChange, selectedDeliveryIds = {}, onCODUpdate, stores = [], onCreateReturn, onStartDelivery, onDriverStatusChange, appUsers = [], showDragHandle = false, dragHandleProps, compact = false, isRailCentered = true, bulkSelectionEnabled = false, cardWidthOverride }) {
  const optimizationEngineMode = useOptimizationEngineMode(currentUser);
  const isNextDelivery = delivery?.isNextDelivery || false;
  const [squareAppId, setSquareAppId] = useState(_cachedSquareAppId);
  const [, setRangeRefreshTick] = useState(0);
  const liveDriverLocationRef = useRef(null);
  const [notesInput, setNotesInput] = useState(delivery?.delivery_notes || "No driver notes");
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);

  // Owner spec (Sep 24 2026): PAUSE the deferred 5s window-edit reoptimization
  // countdown while this stop's delete confirmation is open (the delete itself
  // runs its own optimization). The countdown restarts from the full 5s when
  // the confirmation closes.
  useEffect(() => {
    if (!showDeleteConfirm) return;
    const token = pauseDeferredReoptimization('stop_delete_confirm');
    return () => resumeDeferredReoptimization(token);
  }, [showDeleteConfirm]);
  const [codPayments, setCodPayments] = useState(delivery?.cod_payments || []);
  const [showCODCollection, setShowCODCollection] = useState(false);
  const [showReturnConfirm, setShowReturnConfirm] = useState(false);
  const [isCreatingReturn, setIsCreatingReturn] = useState(false);
  const [returnPatient, setReturnPatient] = useState(null);
  // Existing incomplete return stop for this store on today's route (merge target).
  // When set, the return dialog switches to "add to existing return" mode.
  const [existingReturn, setExistingReturn] = useState(null);
  const [isStarting, setIsStarting] = useState(false);
  const [isCompleting, setIsCompleting] = useState(false);
  const [isRetrying, setIsRetrying] = useState(false);
  const [isPreparingReturn, setIsPreparingReturn] = useState(false);
  const [isProcessingBackground, setIsProcessingBackground] = useState(false);
  const [isAcceptingAll, setIsAcceptingAll] = useState(false);
  const { setIsEntityUpdating, forceRefreshDriverDeliveries, updateDeliveriesLocally, appUsers: liveAppUsers } = useAppData();
  const [showSignatureCapture, setShowSignatureCapture] = useState(false);
  const [showPhotoCapture, setShowPhotoCapture] = useState(false);
  const [viewingImageUrl, setViewingImageUrl] = useState(null);
  const [selectedTransferPickupId, setSelectedTransferPickupId] = useState('');
  const [isHovered, setIsHovered] = useState(false);
  // OWNER FIX (Dec 2 2026): long Update GPS moves are held here until the driver
  // confirms. { details, args } — details is what the shared updater returned,
  // args is the exact call to replay with confirmed: true.
  const [gpsMoveConfirm, setGpsMoveConfirm] = useState(null);
  const [gpsMoveBusy, setGpsMoveBusy] = useState(false);
  const [showFailureReasonDialog, setShowFailureReasonDialog] = useState(false);
  const [pendingFailureStatus, setPendingFailureStatus] = useState(null);
  const [isFailing, setIsFailing] = useState(false);
  const [showInterStoreDialog, setShowInterStoreDialog] = useState(false);
  const [interStoreMatch, setInterStoreMatch] = useState(null);
  // DMR Pickup completion prompt (owner request Dec 23 2026).
  const [showDmrDialog, setShowDmrDialog] = useState(false);
  const [isCreatingDmrReturn, setIsCreatingDmrReturn] = useState(false);
  const [showMultiArrivalDialog, setShowMultiArrivalDialog] = useState(false);
  const [showAccessCodeDialog, setShowAccessCodeDialog] = useState(false);
  const [isRestarting, setIsRestarting] = useState(false);
  const [isPrimaryDevice, setIsPrimaryDevice] = useState(true);
  const [activeDeliveryAction, setActiveDeliveryAction] = useState(() => getActiveDeliveryAction());
  const startTapLockRef = useRef(false);
  const completeTapLockRef = useRef(false);
  const actionTapLockRef = useRef(false);
  // OWNER BUG FIX (Oct 28 2026): "hitting Start also expands the card".
  // The Start button fires on POINTERDOWN and the delivery flips to en_route
  // right away, so the button UNMOUNTS before the click event is dispatched.
  // The browser then retargets that click at the nearest surviving ancestor —
  // the card itself — whose onClick toggles/expands it. Remember where the
  // press STARTED (capture phase, before anything unmounts) and refuse a
  // toggle for a press that began on a stop-card action control.
  const pointerDownOnActionRef = useRef(false);
  const ACTION_CONTROL_SELECTOR = '[data-stopcard-action="start"], [data-stopcard-action="complete"], [data-stopcard-action="restart"], [data-stopcard-action="retry"], [data-stopcard-action="return"], [data-stopcard-checkbox="true"]';
  const codAmountInputRefs = useRef([]);

  const isStrippedForDriver = useMemo(() => {
    if (!currentUser || !delivery) return false;
    if (userHasRole(currentUser, 'admin')) return false;
    if (userHasRole(currentUser, 'driver')) return delivery._isStripped === true;
    return false;
  }, [delivery?._isStripped, currentUser]);

  const isStrippedForDispatcher = useMemo(() => {
    if (!currentUser || !delivery) return false;
    if (!isDispatcherLike(currentUser)) return false;
    if (userHasRole(currentUser, 'admin')) return false;
    const dispatcherStoreIds = currentUser.store_ids || [];
    return !dispatcherStoreIds.includes(delivery.store_id);
  }, [delivery?.store_id, currentUser]);

  const isStrippedDelivery = isStrippedForDriver || isStrippedForDispatcher;

  // NOTE: The old dead-code local ensureDriverOnline copy was removed (2026-09-03).
  // The live implementation lives in useStopCardActions (passed in via the hook)
  // and supports both the self-toggle and the admin→driver targetUserId toggle.

  const isFinishedDelivery = FINISHED_STATUSES.includes(delivery?.status);
  const isExpanded = isStrippedForDispatcher ? false : compact ? false : isSelected;
  // IMMERSIVE GATE (owner rule Dec 3 2026): an expanded stop card keeps
  // immersive mode off until it collapses (plus the 5 s re-arm delay).
  useEffect(() => {
    const key = `stop-card:${delivery?.id || 'unknown'}`;
    setImmersiveUiBlocker(key, isExpanded === true);
    return () => clearImmersiveUiBlocker(key);
  }, [isExpanded, delivery?.id]);

  // ── Delivery type classification — declared here so all useEffects below can reference them ──
  const { isPickup, isInterStore: isISPorISD, isISP, isISD, isStorePickup } = useMemo(
    () => getDeliveryTypeFlags(delivery),
    [delivery?.patient_id, delivery?.delivery_id]
  );
  // Pass the record as well: a DID-prefixed inter-store stop has no phone segment
  // in its id, so the prefix lookup alone leaves interStoreLocation null and the
  // card's Update GPS then refuses to run (owner report Nov 20 2026).
  const interStoreLocation = useInterStoreLocation(delivery?.delivery_id, delivery);

  useEffect(() => {
    // If already cached, sync to state immediately
    if (_cachedSquareAppId) { setSquareAppId(_cachedSquareAppId); return; }
    // Only one fetch in flight at a time
    if (_squareAppIdFetching) return;
    _squareAppIdFetching = true;
    getAppSettingRows('refresh_intervals').then((settings) => {
      const appId = settings?.[0]?.setting_value?.square_app_id || null;
      _cachedSquareAppId = appId;
      _squareAppIdFetching = false;
      setSquareAppId(appId);
    }).catch(() => { _squareAppIdFetching = false; });
  }, []);

  useEffect(() => {if (!showCODCollection) setCodPayments(delivery?.cod_payments || []);}, [delivery?.cod_payments, showCODCollection]);

  useEffect(() => {
    if (!currentUser?.id) return;
    let isMounted = true;
    getCurrentDevice(currentUser.id).then((device) => {
      if (!isMounted) return;
      setIsPrimaryDevice(device === null || device?.status !== 'inactive' && device?.is_primary_tracker !== false);
    }).catch(() => {
      if (isMounted) setIsPrimaryDevice(true);
    });
    return () => {isMounted = false;};
  }, [currentUser?.id]);

  useEffect(() => subscribeDeliveryActionLock(setActiveDeliveryAction), []);



  useEffect(() => {
    if (!delivery) return;
    const isActiveStartStatus = delivery.status === 'in_transit' || delivery.status === 'en_route';
    if (!isActiveStartStatus) {
      startTapLockRef.current = false;
      setIsStarting(false);
    }
  }, [delivery?.status, delivery?.id]);

  // PERF: Only the isNextDelivery card (and the selected/expanded card) subscribes
  // to GPS/location events. Previously EVERY card subscribed, causing 20+ simultaneous
  // setRangeRefreshTick re-renders on every GPS tick. Non-active cards don't need
  // live distance — the route is already optimized and the order is set.
  useEffect(() => {
    if (!isNextDelivery && !isSelected) return;
    const refreshRangeCheck = (e) => {
      // On driverLocationsUpdated, capture the freshest coordinates for the current user
      if (e?.type === 'driverLocationsUpdated') {
        const updated = e?.detail?.singleUpdate || null;
        const updatedList = e?.detail?.appUsers || null;
        const myId = currentUser?.id;
        if (myId) {
          const myRecord = updated?.user_id === myId
            ? updated
            : (updatedList || []).find((u) => u?.user_id === myId);
          if (myRecord?.current_latitude && myRecord?.current_longitude) {
            liveDriverLocationRef.current = {
              lat: Number(myRecord.current_latitude),
              lon: Number(myRecord.current_longitude)
            };
          }
        }
      }
      setRangeRefreshTick((prev) => prev + 1);
    };
    window.addEventListener('deliveryRangeCheckRefresh', refreshRangeCheck);
    window.addEventListener('driverLocationFocusRefresh', refreshRangeCheck);
    window.addEventListener('driverLocationsUpdated', refreshRangeCheck);
    return () => {
      window.removeEventListener('deliveryRangeCheckRefresh', refreshRangeCheck);
      window.removeEventListener('driverLocationFocusRefresh', refreshRangeCheck);
      window.removeEventListener('driverLocationsUpdated', refreshRangeCheck);
    };
  }, [currentUser?.id, isNextDelivery, isSelected]);

  const patient = useMemo(() => {
    if (!delivery?.patient_id || !patients || patients.length === 0) return null;
    return patients.find((p) => p && (p.id === delivery.patient_id || p.patient_id === delivery.patient_id));
  }, [delivery?.patient_id, patients]);

  const ispSourceStore = useMemo(() => {
    if (!isISPorISD) return null;
    const parsed = parseInterStoreDeliveryId(delivery?.delivery_id);
    // "To" store = assignedStorePhone (parts[3]) for both ISP and ISD
    const toPhone = parsed?.assignedStorePhone;
    if (toPhone) {
      const byPhone = (stores || []).find((s) => s?.phone && String(s.phone).replace(/\D/g, '') === toPhone);
      if (byPhone) return byPhone;
    }
    // Fallback to delivery's own store_id
    if (delivery?.store_id) {
      return (stores || []).find((s) => s && s.id === delivery.store_id) || null;
    }
    return null;
  }, [isISPorISD, delivery?.delivery_id, delivery?.store_id, stores]);

  useEffect(() => {
    setNotesInput(delivery?.delivery_notes || "No driver notes");
  }, [delivery?.delivery_notes]);

  const availableTransferPickups = useMemo(() => {
    if (!delivery || !isPickup) return [];
    return allDeliveries?.filter((d) => d && !d.patient_id && d.store_id === delivery.store_id && d.delivery_date === delivery.delivery_date && d.driver_id === delivery.driver_id && d.id !== delivery.id && d.status !== 'completed' && d.status !== 'cancelled') || [];
  }, [delivery, allDeliveries, isPickup]);

  useEffect(() => {
    if (showDeleteConfirm && isPickup && pendingPickups?.length > 0) {
      if (availableTransferPickups.length === 0) setSelectedTransferPickupId('delete_all');else
      if (availableTransferPickups.length >= 1) setSelectedTransferPickupId(availableTransferPickups[0].id);
    }
  }, [showDeleteConfirm, isPickup, pendingPickups, availableTransferPickups]);

  // isInterStorePickup is now derived from delivery_id prefix via getDeliveryTypeFlags
  const isInterStorePickup = isISP || isISD;

  const currentDriverAppUser = useMemo(() => {
    if (!Array.isArray(appUsers)) return null;
    // Prefer the SELECTED driver (delivery.driver_id) — not the logged-in user.
    // When a driver uses the app themselves, delivery.driver_id === currentUser.id so this is equivalent.
    // When an admin/dispatcher is viewing a driver's route, this correctly resolves to the driver's AppUser.
    const driverId = delivery?.driver_id || currentUser?.id;
    return appUsers.find((appUser) => appUser?.user_id === driverId) || null;
  }, [appUsers, currentUser?.id, delivery?.driver_id]);

  // Per-stop travel mode toggle — writes delivery.transport_mode (the leg's
  // actual mode, which the route engine preserves across re-optimizations)
  // then re-optimizes the leg's polyline/ETA in place. Does NOT touch the
  // driver's app-wide preferred_travel_mode.
  const handleStopTravelModeToggle = useCallback(async (nextMode) => {
    if (!delivery?.id) return;
    try {
      await handleQuickTravelModeChange(delivery, nextMode, currentUser);
    } catch (err) {
      console.warn('⚠️ [StopCard] travel mode toggle failed:', err?.message || err);
      toast.error('Could not change travel mode');
    }
  }, [delivery?.id, delivery?.driver_id, delivery?.delivery_date, delivery?.transport_mode, currentUser]);

  const safeDriver = useMemo(() => {
    const assignedDriver = (drivers || []).find((item) => item?.id === delivery?.driver_id || item?.user_id === delivery?.driver_id);
    if (assignedDriver && typeof assignedDriver === 'object') return assignedDriver;
    return driver && typeof driver === 'object' ? driver : null;
  }, [drivers, delivery?.driver_id, driver]);
  const driverBadgeColor = useMemo(() => getDriverColor && safeDriver ? getDriverColor(safeDriver) : '#64748b', [getDriverColor, safeDriver]);
  const driverBadgeTextColor = useMemo(() => getContrastColor(driverBadgeColor), [driverBadgeColor]);
  const codTotalCollected = useMemo(() => codPayments.reduce((sum, payment) => sum + (parseFloat(payment.amount) || 0), 0), [codPayments]);
  const codTotalRequired = useMemo(() => delivery?.cod_total_amount_required || 0, [delivery?.cod_total_amount_required]);
  const hasCODRequired = useMemo(() => codTotalRequired > 0, [codTotalRequired]);
  const isCODComplete = useMemo(() => codTotalCollected >= codTotalRequired, [codTotalCollected, codTotalRequired]);
  const isCompleted = useMemo(() => delivery ? FINISHED_STATUSES.includes(delivery.status) : false, [delivery?.status]);
  // For ISP deliveries use the source store's color so badges reflect the originating store
  const storeColor = useMemo(() => {
    const effectiveStore = (isISPorISD && ispSourceStore) ? ispSourceStore : store;
    return effectiveStore ? getStoreColor(effectiveStore) : "#71717A";
  }, [isISPorISD, ispSourceStore, store]);
  const routeCompleted = useMemo(() => isRouteCompleted(delivery, allDeliveries), [delivery, allDeliveries]);
  const routeCompletedForLayout = useMemo(() => {
    if (!delivery || !Array.isArray(allDeliveries)) return false;
    if (!FINISHED_STATUSES.includes(delivery.status)) return false;
    const driverDeliveriesForDate = allDeliveries.filter((d) => d && d.delivery_date === delivery.delivery_date && d.driver_id === delivery.driver_id);
    if (driverDeliveriesForDate.length === 0) return false;
    return driverDeliveriesForDate.every((d) => FINISHED_STATUSES.includes(d.status));
  }, [delivery, allDeliveries]);

  const localNowParts = useMemo(() => {
    const now = new Date();
    return {
      date: `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`,
      time: `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
    };
  }, []);

  const selectedRouteDateStr = selectedDate ? format(new Date(selectedDate), 'yyyy-MM-dd') : localNowParts.date;
  const localDeviceTodayStr = localNowParts.date;
  const selectedDateSourceStr = selectedDate ? typeof selectedDate === 'string' ? selectedDate.slice(0, 10) : format(new Date(selectedDate), 'yyyy-MM-dd') : null;
  const comparisonRouteDateStr = delivery?.delivery_date || selectedDateSourceStr || selectedRouteDateStr;
  const isPastDeliveryDate = useMemo(() => !!comparisonRouteDateStr && comparisonRouteDateStr < localDeviceTodayStr, [comparisonRouteDateStr, localDeviceTodayStr]);
  const shouldUseRegularStopTiming = useMemo(() => shouldUseRegularTiming({ deliveryDate: comparisonRouteDateStr, todayDateString: localDeviceTodayStr, currentTimeString: localNowParts.time }), [comparisonRouteDateStr, localDeviceTodayStr, localNowParts.time]);
  const shouldPreserveWindowTimesOnStart = useMemo(() => !!delivery?.delivery_date && !shouldUseRegularStopTiming, [delivery?.delivery_date, shouldUseRegularStopTiming]);
  const shouldCondenseCompletedRouteForDriver = userHasRole(currentUser, 'driver') && !userHasRole(currentUser, 'admin') && isFinishedDelivery && routeCompletedForLayout && !isExpanded;
  const showCompletedRouteCenteredCondensed = shouldCondenseCompletedRouteForDriver;
  const showIncompleteRouteSideCondensed = !routeCompletedForLayout && !isExpanded && !isRailCentered;
  const showCenteredIncompleteCollapsed = !routeCompletedForLayout && !isExpanded && isRailCentered;
  // ── COD footer-swap flag (owner directive, Sep 29 2026) ──────────────────────
  // True when the driver opened COD collection (Collect link or Square POS tap)
  // on the current next-delivery card whose Complete button would show. While
  // true: the footer swaps Complete → Save & Complete, and the in-panel Save &
  // Complete button hides (no duplicate). Single source of truth here — the
  // footer (StopCardActionButtons) and the panel (StopCardCODCollection) both
  // consume this flag instead of recomputing eligibility themselves.
  // NOTE (bug fix, Sep 29 2026): must NOT gate on !isCODComplete. isCODComplete
  // flips true as soon as the DRAFT codPayments total matches codTotalRequired —
  // before the driver has hit Save. Gating on it made the swap disappear the
  // instant the typed amount matched, which is exactly when it needs to show.
  // The real "already done" gate is delivery.status/isFinishedDelivery below.
  // LIVE today string, recomputed every render (see note above localNowParts).
  const _liveNow = new Date();
  const liveTodayStr = `${_liveNow.getFullYear()}-${String(_liveNow.getMonth() + 1).padStart(2, '0')}-${String(_liveNow.getDate()).padStart(2, '0')}`;
  // Driver-status source for the swap MUST match the footer's own check exactly
  // (StopCardActionButtons.jsx computes driverOnDutyOrBreak from useAppData()'s
  // LIVE appUsers, read directly via context inside that component — not from
  // the appUsers PROP threaded down through Dashboard -> DashboardView ->
  // StopCardsSection -> StopCard). That prop can lag a beat behind the live
  // context value, so codFooterSwapActive's own driver_status read (via the
  // prop-sourced currentDriverAppUser) could evaluate on_duty=false for an
  // instant where the footer's live context read already says on_duty=true —
  // Complete stays eligible in the footer while the swap fails to activate
  // (root cause of the Sep 30 2026 report: panel open, totals matched, footer
  // still showing Complete). Recompute driver status here from the SAME live
  // context array the footer uses, keyed identically (delivery.driver_id only,
  // no currentUser fallback) so the two checks can never disagree.
  const liveAssignedDriverAppUser = useMemo(() => {
    if (!Array.isArray(liveAppUsers)) return null;
    return liveAppUsers.find((u) => u?.user_id === delivery?.driver_id) || null;
  }, [liveAppUsers, delivery?.driver_id]);
  const codFooterSwapActive = !!(
    hasCODRequired &&
    showCODCollection &&
    isNextDelivery &&
    !isFinishedDelivery &&
    !FINISHED_STATUSES.includes(delivery?.status) &&
    comparisonRouteDateStr <= liveTodayStr &&
    (liveAssignedDriverAppUser?.driver_status === 'on_duty' || liveAssignedDriverAppUser?.driver_status === 'on_break')
  );
  const isDispatcherCenteredCard = isDispatcherLike(currentUser) && isRailCentered;
  const hideBodyForDispatcherCenteredCard = isDispatcherCenteredCard && !isStrippedForDispatcher && !isExpanded;
  const forceCompactCollapsed = compact && !isExpanded;
  const showMiddleSection = !forceCompactCollapsed && !isStrippedForDriver && !isStrippedForDispatcher && !showIncompleteRouteSideCondensed && (!isFinishedDelivery || isExpanded || isRailCentered) && !showCompletedRouteCenteredCondensed;
  const showBodySection = !forceCompactCollapsed && !showCompletedRouteCenteredCondensed && !showIncompleteRouteSideCondensed && !hideBodyForDispatcherCenteredCard;
  const isGlobalCompleteLocked = !!activeDeliveryAction && activeDeliveryAction.actionName === 'complete_delivery';
  const isGlobalRestartLocked = !!activeDeliveryAction && activeDeliveryAction.actionName === 'restart_delivery';
  const isGlobalStartLocked = !!activeDeliveryAction && activeDeliveryAction.actionName === START_ACTION_NAME;
  const isCurrentCardStartLocked = isStarting && (isGlobalStartLocked || startTapLockRef.current);

  const { displayName, displayAddress, finalDisplayName, finalDisplayAddress, finalDisplayPhone, shouldRedact } = useDeliveryDisplayInfo({
    delivery,
    patient,
    store,
    currentUser,
    isStrippedDelivery,
    isStrippedForDispatcher
  });

  const { hasFutureRetry, hasFutureReturn, hasBlockingReturn, hasCompletedDelivery } = useMemo(() => {
    if (delivery.status !== 'failed' || isPickup || !patient) return { hasFutureRetry: false, hasFutureReturn: false, hasBlockingReturn: false, hasCompletedDelivery: false };

    const failedDate = String(delivery.delivery_date || '');
    const failedDateValue = Number(failedDate.replace(/-/g, ''));
    const toDateValue = failedDateValue + 7;
    // Today's Edmonton date as a numeric YYYYMMDD — same-day returns are MERGE
    // targets now (add-to-existing-return), so they must NOT disable the button.
    const todayValue = Number(getEdmontonDate().replace(/-/g, ''));
    const returnPatientName = `${String(store?.name || '').replace(/-/g, ' ')} Return`;
    const returnPatientRecord = patients.find((p) => p && p.full_name === returnPatientName && p.store_id === delivery.store_id);

    let futureRetryExists = false;
    let futureReturnExists = false;
    // Blocks the Return button ONLY for non-today returns on THIS driver's route
    // (future-dated or stale incomplete returns we can't merge into). Today's
    // returns stay clickable → the dialog offers "Add To Existing Return".
    let blockingReturnExists = false;
    let completedDeliveryExists = false;

    for (const d of allDeliveries) {
      if (!d || d.id === delivery.id || !d.delivery_date) continue;

      const dDateValue = Number(String(d.delivery_date).replace(/-/g, ''));
      if (dDateValue >= failedDateValue && dDateValue < toDateValue) {
        if (d.patient_id === delivery.patient_id && d.stop_id === delivery.stop_id && d.status !== 'failed') futureRetryExists = true;
        if (
          returnPatientRecord &&
          d.store_id === delivery.store_id &&
          d.patient_id === returnPatientRecord.id &&
          !FINISHED_STATUSES.includes(d.status)
        ) {
          // Retry gate: any unfinished return in the window still blocks Retry.
          futureReturnExists = true;
          // Return-button gate: only non-today returns on this driver's route block.
          // OWNER FIX (Nov 30 2026): only a FUTURE return blocks the button — a
          // stale return left on a past day must not lock Return out after midnight.
          if (d.driver_id === delivery.driver_id && dDateValue > todayValue) blockingReturnExists = true;
        }
        if (
          d.delivery_date === delivery.delivery_date &&
          d.driver_id === delivery.driver_id &&
          d.patient_id === delivery.patient_id &&
          d.status === 'completed'
        ) completedDeliveryExists = true;
      }

      if (futureRetryExists && futureReturnExists && blockingReturnExists && completedDeliveryExists) break;
    }

    return { hasFutureRetry: futureRetryExists, hasFutureReturn: futureReturnExists, hasBlockingReturn: blockingReturnExists, hasCompletedDelivery: completedDeliveryExists };
  }, [delivery, allDeliveries, patient, isPickup, patients, store]);

  const canRetry = useMemo(() => {
    if (!delivery || delivery.status !== 'failed' || isPickup || !patient) return true;
    // OWNER RULE (Nov 30 2026): a Return stop must not block Retry — the two
    // actions are independent. Only a completed stop or an existing RETRY does.
    if (hasFutureRetry || hasCompletedDelivery) return false;
    return true;
  }, [delivery, patient, isPickup, hasFutureRetry, hasCompletedDelivery]);

  useEffect(() => {
    if (delivery?.status !== 'failed' || isPickup) return;
    console.log('[StopCard Retry Flags]', {
      stopId: delivery?.stop_id,
      stopOrder: delivery?.stop_order,
      patientName: patient?.full_name || delivery?.patient_name,
      deliveryId: delivery?.id,
      deliveryDate: delivery?.delivery_date,
      isRetrying,
      isProcessingBackground,
      notCanRetry: !canRetry,
      hasFutureRetry,
      hasCompletedDelivery,
      isFailing
    });
    console.log('[StopCard Return Flags]', {
      stopId: delivery?.stop_id,
      stopOrder: delivery?.stop_order,
      patientName: patient?.full_name || delivery?.patient_name,
      deliveryId: delivery?.id,
      deliveryDate: delivery?.delivery_date,
      isPreparingReturn,
      isCreatingReturn,
      hasFutureReturn,
      hasCompletedDelivery,
      isFailing
    });
  }, [
    delivery?.status,
    delivery?.stop_id,
    delivery?.stop_order,
    delivery?.patient_name,
    delivery?.id,
    delivery?.delivery_date,
    patient?.full_name,
    isPickup,
    isRetrying,
    isProcessingBackground,
    canRetry,
    hasFutureRetry,
    hasCompletedDelivery,
    isFailing,
    isPreparingReturn,
    isCreatingReturn,
    hasFutureReturn
  ]);

  const isAssignedDriverOrAppOwner = useMemo(() => {
    if (!currentUser || !delivery) return false;
    if (isAppOwner(currentUser)) return true;
    if (!userHasRole(currentUser, 'driver')) return false;
    return delivery.driver_id === currentUser.id;
  }, [currentUser, delivery]);

  // OWNER REQUEST (Oct 28 2026, corrected same day): on a COMPLETED driver
  // route the whole action cluster is hidden, and the owner wants the patient
  // Call button re-opened there for ADMINISTRATORS ONLY — dispatchers never
  // need to call. Privacy redaction still applies.
  const canCallOnCompletedRoute = useMemo(() => {
    if (!currentUser) return false;
    return userHasRole(currentUser, 'admin') || isAppOwner(currentUser);
  }, [currentUser]);

  const isAssignedDispatcher = useMemo(() => {
    if (!currentUser || !delivery) return false;
    if (!isDispatcherLike(currentUser)) return false;
    const dispatcherStoreIds = currentUser.store_ids || [];
    return dispatcherStoreIds.includes(delivery.store_id);
  }, [currentUser, delivery]);

  const canAccessAcceptButtons = useMemo(() => {
    if (!currentUser || !delivery) return false;
    // OWNER DIRECTIVE (Dec 15 2026): "The Accept all button is for drivers only
    // not for Store Owners." A store-owner account never gets Accept All / Accept
    // single, even though the owner-TEST login (wizardworxx@gmail.com) counts as
    // an app owner elsewhere — that is the account this was reported on. An
    // account that also holds driver or admin keeps its own access.
    const storeOwnerOnly = userHasRole(currentUser, 'store_owner')
      && !userHasRole(currentUser, 'driver')
      && !userHasRole(currentUser, 'admin');
    if (storeOwnerOnly) return false;
    // The assigned driver can always accept their own pending stops.
    if (userHasRole(currentUser, 'driver') && delivery.driver_id === currentUser.id) return true;
    // Admins and the App Owner can accept on behalf of any driver (restored
    // behavior — the button was previously locked to the assigned driver only).
    // The pipeline is driver-scoped (delivery.driver_id) throughout, so an admin
    // click only changes WHO pressed the button, not which route is affected.
    return isAppOwner(currentUser) || userHasRole(currentUser, 'admin');
  }, [currentUser, delivery]);

  const acceptButtonText = 'Accept All';

  const resetActionLocks = useCallback((skipCardScroll = true) => {
    startTapLockRef.current = false;
    completeTapLockRef.current = false;
    actionTapLockRef.current = false;
    setIsStarting(false);
    setIsCompleting(false);
    setIsFailing(false);
    setIsRetrying(false);
    setIsRestarting(false);
    setIsProcessingBackground(false);
    setIsEntityUpdating(false);
    fabControlEvents.reactivateFAB(skipCardScroll);
  }, [setIsEntityUpdating]);

  const shouldCondenseCardOnAction = useCallback(() => {
    if (!isSelected) return false;
    const cardElement = document.getElementById(`stop-card-${delivery?.id}`);
    const cardSurface = cardElement?.querySelector('.rounded-xl');
    if (!cardSurface) return false;
    return cardSurface.offsetHeight > 72;
  }, [delivery?.id, isSelected]);

  const routeHasIncompleteStops = useMemo(() => {
    if (!delivery) return false;
    return (allDeliveries || []).some((item) => item && item.driver_id === delivery.driver_id && item.delivery_date === delivery.delivery_date && !FINISHED_STATUSES.includes(item.status) && item.status !== 'pending');
  }, [allDeliveries, delivery]);

  const shouldFade = !bulkSelectionEnabled && isFinishedDelivery && routeHasIncompleteStops && !isSelected && !isHovered;
  const isMobileCard = isMobileDevice();
  const isBulkSelected = !!selectedDeliveryIds?.[delivery?.id];
  const cardZIndex = isMobileCard
    ? isExpanded
      ? 320
      : isHovered && !isRailCentered
        ? 260
        : isRailCentered
          ? 250
          : isBulkSelected
            ? 230
            : 220
    : isExpanded
      ? 70
      : isHovered && !isRailCentered
        ? 52
        : isRailCentered
          ? 51
          : 50;
  const shouldAnchorExpandedCard = false;

  // For ISP/ISD deliveries, use the InterStoreLocation GPS coords (the to/from location).
  // ISP: driver navigates TO the inter-store pickup location.
  // ISD: driver navigates TO the inter-store dropoff destination (same location entity, parts[2] phone).
  const rawStopLatitude = (isISPorISD && interStoreLocation?.store_latitude) ? interStoreLocation.store_latitude : (isPickup ? store?.latitude : patient?.latitude);
  const rawStopLongitude = (isISPorISD && interStoreLocation?.store_longitude) ? interStoreLocation.store_longitude : (isPickup ? store?.longitude : patient?.longitude);
  const stopLat = Number(rawStopLatitude);
  const stopLon = Number(rawStopLongitude);
  const navigationHref = buildGoogleMapsCoordinateUrl(rawStopLatitude, rawStopLongitude);
  const shouldShowNavigationButton = isNextDelivery && !!navigationHref;
  // Use live ref (updated on each driverLocationsUpdated event) for freshest coordinates,
  // falling back to currentDriverAppUser prop (which may be slightly stale between refreshes).
  const driverLat = Number(liveDriverLocationRef.current?.lat ?? currentDriverAppUser?.current_latitude ?? currentUser?.current_latitude);
  const driverLon = Number(liveDriverLocationRef.current?.lon ?? currentDriverAppUser?.current_longitude ?? currentUser?.current_longitude);
  const driverDistanceToStopM = (Number.isFinite(driverLat) && Number.isFinite(driverLon) && !!navigationHref)
    ? calculateHaversineDistance(driverLat, driverLon, stopLat, stopLon)
    : null;
  const isWithinActiveStopRange = driverDistanceToStopM != null && driverDistanceToStopM <= 100;
  // OWNER (Nov 20 2026): a site gate is often further out than 100 m, so the
  // gate/security code pop-up fires from a wider radius (+50 m). Arrival and the
  // multi-arrival panel keep the strict 100 m rule — only the code dialog moved.
  const ACCESS_CODE_POP_RANGE_M = 150;
  const isWithinAccessCodeRange = driverDistanceToStopM != null && driverDistanceToStopM <= ACCESS_CODE_POP_RANGE_M;

  // Show multi-delivery arrival dialog when driver arrives at a location with
  // multiple active deliveries at the same address.
  const coLocatedCount = useMemo(() => {
    if (!delivery?.patient_id || !patient?.latitude || !patient?.longitude) return 0;
    // OWNER RULE (Oct 29 2026): pending stops are NOT part of the current visit.
    // Counting them opened the multi-delivery panel for a location that had one
    // actionable stop plus an unaccepted one ("if there are only two stops and
    // one is pending it should not be showing at all").
    const ACTIVE = new Set(['in_transit', 'en_route']);
    const FINISHED = new Set(FINISHED_STATUSES);
    const origin = { lat: Number(patient.latitude), lon: Number(patient.longitude) };
    let count = 0;
    for (const d of allDeliveries) {
      if (!d || d.id === delivery.id || !d.patient_id) continue;
      if (!ACTIVE.has(d.status) || FINISHED.has(d.status)) continue;
      if (d.driver_id !== delivery.driver_id || d.delivery_date !== delivery.delivery_date) continue;
      const p = patients.find((x) => x?.id === d.patient_id);
      if (!p?.latitude || !p?.longitude) continue;
      // Consolidated into geoUtils — identical math, single source of truth.
      if (haversineKm(origin.lat, origin.lon, Number(p.latitude), Number(p.longitude)) <= 0.025) count++;
    }
    return count;
  }, [delivery?.id, delivery?.patient_id, delivery?.driver_id, delivery?.delivery_date, patient, allDeliveries, patients]);

  const hasArrived = !!(delivery?.arrival_time) || isWithinActiveStopRange;
  const isActivePatientStop = !isPickup && delivery?.patient_id && (delivery?.status === 'in_transit' || delivery?.status === 'en_route');

  // Build the cluster key for deduplication across cards at the same location
  const clusterKey = useMemo(() => {
    if (!delivery?.patient_id || coLocatedCount === 0) return null;
    const GPS_THRESH = 0.025;
    const origin = patient ? { lat: Number(patient.latitude), lon: Number(patient.longitude) } : null;
    if (!origin) return null;
    const clusterIds = [delivery.id];
    for (const d of allDeliveries) {
      if (!d || d.id === delivery.id || !d.patient_id) continue;
      if (d.driver_id !== delivery.driver_id || d.delivery_date !== delivery.delivery_date) continue;
      const p = patients.find((x) => x?.id === d.patient_id);
      if (!p?.latitude || !p?.longitude) continue;
      // Consolidated into geoUtils — identical math, single source of truth.
      if (haversineKm(origin.lat, origin.lon, Number(p.latitude), Number(p.longitude)) <= GPS_THRESH) clusterIds.push(d.id);
    }
    return getClusterKey(delivery.driver_id, delivery.delivery_date, clusterIds.slice().sort());
  }, [delivery?.id, delivery?.patient_id, delivery?.driver_id, delivery?.delivery_date, coLocatedCount, patient, allDeliveries, patients]);

  // Check if ANY stop in this cluster has isNextDelivery=true — the multi-arrival dialog
  // should ONLY open when the driver's next stop is at this location, not when merely
  // driving by a clustered location where none of the stops are next in line.
  const clusterHasNextDelivery = useMemo(() => {
    if (!delivery?.patient_id || coLocatedCount === 0) return false;
    if (delivery.isNextDelivery) return true;
    const GPS_THRESH = 0.025;
    const origin = patient ? { lat: Number(patient.latitude), lon: Number(patient.longitude) } : null;
    if (!origin) return false;
    for (const d of allDeliveries) {
      if (!d || d.id === delivery.id || !d.patient_id) continue;
      if (d.driver_id !== delivery.driver_id || d.delivery_date !== delivery.delivery_date) continue;
      const p = patients.find((x) => x?.id === d.patient_id);
      if (!p?.latitude || !p?.longitude) continue;
      // Consolidated into geoUtils — identical math, single source of truth.
      if (haversineKm(origin.lat, origin.lon, Number(p.latitude), Number(p.longitude)) <= GPS_THRESH && d.isNextDelivery) return true;
    }
    return false;
  }, [delivery?.id, delivery?.patient_id, delivery?.driver_id, delivery?.delivery_date, coLocatedCount, patient, allDeliveries, patients]);

  // Refs so the arrival effect below can read the latest isSelected/onClick/delivery without
  // needing them in its dependency array — those values (especially the `delivery` object
  // reference) change on almost every re-render, and we only want the collapse-on-open logic
  // to fire once, at the moment the dialog actually opens, not every time this component
  // re-renders while the dialog stays open (which would fight a manual re-expand by the driver).
  const isSelectedRef = useRef(isSelected);
  useEffect(() => { isSelectedRef.current = isSelected; }, [isSelected]);
  const onClickRef = useRef(onClick);
  useEffect(() => { onClickRef.current = onClick; }, [onClick]);
  const deliveryRef = useRef(delivery);
  useEffect(() => { deliveryRef.current = delivery; }, [delivery]);

  useEffect(() => {
    const isActiveUser = delivery?.driver_id === currentUser?.id;
    // Only show on the driver's primary device — non-primary devices must not pop this dialog.
    // CRITICAL: Gate on isWithinActiveStopRange (the live 100m GPS proximity check), NOT hasArrived.
    // hasArrived includes delivery.arrival_time which persists in IDB across app restarts — if a
    // driver arrived at this stop yesterday, arrival_time is still set today, so the dialog would
    // pop immediately on restart or when isNextDelivery flips on a clustered stop, even if the
    // driver is kilometres away. The multi-arrival dialog must only open when the driver is
    // physically within 100m of the stop right now.
    if (!isActivePatientStop || !isWithinActiveStopRange || coLocatedCount === 0 || !isActiveUser || !isPrimaryDevice || !clusterHasNextDelivery) return;
    if (!clusterKey) return;
    // Only the first card in a cluster opens the dialog
    if (_openClusterKeys.has(clusterKey)) return;
    _openClusterKeys.add(clusterKey);
    setShowMultiArrivalDialog(true);
    // Multi-delivery arrivals are handled entirely inside the dialog — the underlying stop
    // card must not sit there expanded behind it (confusing double-UI). If this card happens
    // to already be expanded at the moment the dialog pops, collapse it once (onClick toggles
    // closed when the card is already selected). This fires exactly once per dialog-open, not
    // on every re-render, so it never fights a manual re-expand while the dialog stays open.
    if (isSelectedRef.current) onClickRef.current && onClickRef.current(deliveryRef.current);
  }, [isWithinActiveStopRange, coLocatedCount, isActivePatientStop, delivery?.driver_id, currentUser?.id, clusterKey, isPrimaryDevice, clusterHasNextDelivery]);

  // ── ACCESS CODE POP-UP (owner spec Oct 23 2026) ────────────────────────────
  // Parse ONLY the patient's notes (never driver notes / unit numbers / buzzer —
  // buzzers already render on cards) for door/lock/elevator/gate codes and pop
  // the AccessCodeDialog the moment the driver is physically within 150m of the
  // stop (owner raised it from 100m so gates further out still pop). Fires once
  // per visit (10-min cooldown per patient), on the driver's primary device only.
  // ── PATIENT ARRIVAL NOTICE (owner request Nov 26 2026) ────────────────────
  // Robert: "using the exact same arrival detection that the driver's device
  // already uses when it comes to the switching of the navigation button to the
  // update GPS button and the deactivation of the immersive mode — that point is
  // when there should be a message sent to the patient stating that the driver
  // has arrived." That detection is isWithinActiveStopRange (<=100m live GPS).
  // Driver's primary device only, active patient stop only, once per delivery.
  useEffect(() => {
    if (!isActivePatientStop || !isWithinActiveStopRange || !isNextDelivery) return;
    if (delivery?.driver_id !== currentUser?.id || !isPrimaryDevice) return;
    if (!patient?.id) return;
    sendPatientArrivalNotice({ delivery, patient, storeName: store?.name });
  }, [isActivePatientStop, isWithinActiveStopRange, isNextDelivery, delivery?.id, delivery?.driver_id, currentUser?.id, isPrimaryDevice, patient?.id]);

  const accessCodes = useMemo(() => {
    if (!patient?.notes || !delivery?.patient_id) return [];
    return parseAllAccessCodes(patient.notes)
      .map((c) => ({ ...c, patientName: patient.full_name, address: patient.address }));
  }, [patient?.id, patient?.notes, patient?.full_name, patient?.address, delivery?.patient_id]);

  const accessCodeKey = delivery?.patient_id ? `${delivery.driver_id}:${delivery.delivery_date}:${delivery.patient_id}` : null;

  useEffect(() => {
    const isActiveUser = delivery?.driver_id === currentUser?.id;
    if (!accessCodes.length || !isActiveUser || !isPrimaryDevice) return;
    // Same live-proximity gate as the multi-arrival dialog (never re-pops from a
    // stale arrival_time after app restart — driver must be within range NOW),
    // but with the wider 150 m gate-code radius so gates further out still pop.
    if (!isActivePatientStop || !isWithinAccessCodeRange || !accessCodeKey) return;
    const lastShown = _accessCodeShownAt.get(accessCodeKey) || 0;
    if (Date.now() - lastShown < ACCESS_CODE_REPOP_COOLDOWN_MS) return;
    _accessCodeShownAt.set(accessCodeKey, Date.now());
    setShowAccessCodeDialog(true);
    console.log(`🔐 [AccessCode] arrival pop-up for ${accessCodes[0].patientName || 'patient'} (${accessCodes.length} code(s))`);
  }, [accessCodes, isActivePatientStop, isWithinAccessCodeRange, delivery?.driver_id, currentUser?.id, isPrimaryDevice, accessCodeKey]);



  // Derived: driver has physically arrived at this pickup stop AND there are pending deliveries to accept.
  // Triggers on arrival_time (30s stationary) OR immediately when within 100m (same
  // proximity threshold as the Navigate→GPS button swap).
  // OWNER DIRECTIVE (Dec 22 2026): Cancel Pickup is offered even before the driver
  // reaches the store, so the confirm dialog names how many of this store's
  // deliveries would be left without a pickup.
  const pendingStoreDeliveryCount = useMemo(() => (allDeliveries || []).filter((d) =>
    d && d.id !== delivery?.id
    && d.store_id === delivery?.store_id
    && d.delivery_date === delivery?.delivery_date
    && d.status === 'pending'
    && !!d.patient_id
    && !d.is_cycling_marker
  ).length, [allDeliveries, delivery?.id, delivery?.store_id, delivery?.delivery_date]);

  const hasPendingPickups = Array.isArray(pendingPickups) && pendingPickups.length > 0;
  const isAtPickupLocation = Boolean(
    isPickup &&
    hasPendingPickups &&
    (delivery?.status === 'en_route' || delivery?.status === 'in_transit') &&
    !delivery?.actual_delivery_time &&
    (delivery?.arrival_time || (isNextDelivery && isWithinActiveStopRange))
  );

  useEffect(() => {
    if (!isNextDelivery || !navigationHref) return;
    console.log('[StopCard navigation]', {
      deliveryId: delivery?.id,
      patientId: delivery?.patient_id,
      isPickup,
      rawStopLatitude,
      rawStopLongitude,
      numericStopLat: stopLat,
      numericStopLon: stopLon,
      patientAddress: patient?.address,
      storeAddress: store?.address,
      navigationHref
    });
  }, [delivery?.id, delivery?.patient_id, isNextDelivery, isPickup, navigationHref, patient?.address, rawStopLatitude, rawStopLongitude, stopLat, stopLon, store?.address]);

  const {
    blockCardToggle,
    pendingCoolerLog,
    clearCoolerLog,
    handleAddCODPayment,
    handleAcceptAllStops,
    handleAcceptSingleStop,
    handleReturnClick,
    handleConfirmReturn,
    handleCancelReturn,
    handleRetryDelivery,
    restartCurrentDelivery,
    handleStartAction,
    handleCompleteAction,
    handleFailureConfirm
  } = useStopCardActions({
    delivery,
    store,
    patient,
    patients,
    stores,
    drivers,
    appUsers,
    allDeliveries,
    pendingPickups,
    currentUser,
    displayName,
    isPickup,
    isExpanded,
    isSelected,
    localDeviceTodayStr,
    localNowParts,
    shouldPreserveWindowTimesOnStart,
    currentDriverAppUser,
    safeDriver,
    codPayments,
    setCodPayments,
    hasCODRequired,
    codTotalRequired,
    codTotalCollected,
    onClick,
    onCODUpdate,
    onCreateReturn,
    onStatusUpdate,
    onDriverStatusChange,
    userHasRole,
    forceRefreshDriverDeliveries,
    updateDeliveriesLocally,
    setIsEntityUpdating,
    isCurrentCardStartLocked,
    isGlobalStartLocked,
    isGlobalCompleteLocked,
    isGlobalRestartLocked,
    isStarting,
    setIsStarting,
    isCompleting,
    setIsCompleting,
    isRetrying,
    setIsRetrying,
    isRestarting,
    setIsRestarting,
    isFailing,
    setIsFailing,
    isProcessingBackground,
    setIsProcessingBackground,
    isAcceptingAll,
    setIsAcceptingAll,
    isPreparingReturn,
    setIsPreparingReturn,
    isCreatingReturn,
    setIsCreatingReturn,
    returnPatient,
    setReturnPatient,
    existingReturn,
    setExistingReturn,
    showReturnConfirm,
    setShowReturnConfirm,
    pendingFailureStatus,
    setPendingFailureStatus,
    setShowFailureReasonDialog,
    startTapLockRef,
    completeTapLockRef,
    actionTapLockRef,
    FINISHED_STATUSES,
    currentUserCanTrack: true,
    showSignatureCapture,
    setShowSignatureCapture,
    showPhotoCapture,
    setShowPhotoCapture,
    setViewingImageUrl,
    scheduleCompletionSideEffects,
    setShowInterStoreDialog,
    setInterStoreMatch,
    setShowDmrDialog
  });

  // ── RxAssist bridge (v2.52.011) ─────────────────────────────────────────
  // The assistant can propose Start, Complete and Fail, but the write has to be
  // this card's own handler: they stamp actual_delivery_time, COD collection,
  // breadcrumbs, km and payroll, and a plain status write skips all of it.
  // So each mounted card registers its handlers under its delivery id and the
  // panel calls the same function its buttons call. Fail needs the reason dialog
  // (the reason is required data the model must not invent), so that entry opens
  // the dialog with the right status preselected rather than failing the stop.
  useEffect(() => {
    if (typeof window === 'undefined' || !delivery?.id) return;
    const registry = (window.__rxStopActions = window.__rxStopActions || {});
    // Deliberately the raw handlers, not the BLE wrappers: those wrappers are
    // declared further down this component, and naming them in a dependency
    // array up here is a temporal-dead-zone ReferenceError at render.
    const entry = {
      start: () => handleStartAction(null),
      complete: () => handleCompleteAction(null),
      fail: (status) => {
        setPendingFailureStatus(status === 'cancelled' ? 'cancelled' : 'failed');
        setShowFailureReasonDialog(true);
      },
      retry: () => handleRetryDelivery(),
      restart: () => restartCurrentDelivery(),
      // Return needs two hops: handleReturnClick resolves the return patient and
      // handleConfirmReturn's closure only sees it after a re-render.
      return: async () => {
        await handleReturnClick();
        setTimeout(() => {
          window.dispatchEvent(new CustomEvent('heydoc:stopAction', { detail: { deliveryId: delivery.id, action: 'return_confirm' } }));
        }, 150);
      },
      // Delete is destructive and consequential, so it opens the card's dialog.
      delete: () => setShowDeleteConfirm(true),
      status: String(delivery.status || ''),
      stopOrder: delivery.stop_order ?? null,
    };
    registry[delivery.id] = entry;
    return () => {
      if (registry[delivery.id] === entry) delete registry[delivery.id];
    };
  }, [
    delivery?.id,
    delivery?.status,
    delivery?.stop_order,
    handleStartAction,
    handleCompleteAction,
    handleRetryDelivery,
    restartCurrentDelivery,
    handleReturnClick,
    setPendingFailureStatus,
    setShowFailureReasonDialog,
  ]);

  // ── BLE reconnect: fired to LiveTempBadge via window event on any fridge-item tap ──
  // LiveTempBadge is the sole owner of the BluetoothDevice ref and GATT server.
  // We fire a custom event from within the user-gesture call stack so Chrome's
  // gesture-trust requirement is satisfied. The badge listener ignores the event
  // if it's already connected or no paired device is cached.
  const dispatchBleReconnect = useCallback(() => {
    // TEMP MONITORING KILL SWITCH (Oct 19 2026): no Inkbird connect attempts.
    if (TEMP_MONITORING_DISABLED) return;
    if (!delivery?.fridge_item) return;
    window.dispatchEvent(new CustomEvent('inkbirdReconnectRequest'));
  }, [delivery?.fridge_item]);

  // Start no longer fires a BLE reconnect — the driver's device picker shouldn't
  // pop up just because they tapped Start on a fridge-item delivery. Other actions
  // (Complete/Fail/Retry/Return/Restart) still fire dispatchBleReconnect.
  const handleStartActionWithBle    = useCallback((e) => handleStartAction(e), [handleStartAction]);
  const handleCompleteActionWithBle = useCallback((e) => { dispatchBleReconnect(); return handleCompleteAction(e); }, [dispatchBleReconnect, handleCompleteAction]);
  const handleFailureConfirmWithBle = useCallback((...args) => { dispatchBleReconnect(); return handleFailureConfirm(...args); }, [dispatchBleReconnect, handleFailureConfirm]);
  // OWNER BUG (Dec 22 2026, w580): this handler sat ABOVE both
  // pendingStoreDeliveryCount and handleFailureConfirmWithBle. A useCallback's
  // dependency array is evaluated at render time, so naming a later `const` there
  // threw "Cannot access 'pendingStoreDeliveryCount' before initialization" and the
  // dashboard died into the "Something went wrong" boundary on every load. It now
  // lives below every value it reads.
  // OWNER REQUEST (Dec 22 2026): tap-and-hold Complete is a ONE-TOUCH action, no
  // dialog. A delivery marks itself failed with the reason 'Patient Unavailable';
  // a store pickup cancels with 'No Deliveries'; an InterStore pickup or drop-off
  // cancels the transfer. A pickup that still has pending deliveries at its store
  // is NOT cancellable this way either — the owner corrected that rule the same
  // day, so the same count that hides the menu item blocks the hold.
  const handleCompleteHoldQuick = useCallback(() => {
    const status = String(delivery?.status || '');
    if (['completed', 'cancelled', 'failed'].includes(status)) return;
    if (isISPorISD) {
      cancelInterStoreStop({ delivery, currentUser, appUsers, rows: allDeliveries }).catch((err) => {
        console.warn('[StopCard] hold-to-cancel InterStore failed', err?.message || err);
      });
      return;
    }
    if (isPickup) {
      if (pendingStoreDeliveryCount > 0) {
        toast.warning(`Cancel unavailable: ${pendingStoreDeliveryCount} pending deliver${pendingStoreDeliveryCount === 1 ? 'y' : 'ies'} at this store.`);
        return;
      }
      handleFailureConfirmWithBle('No Deliveries', 'cancelled');
      return;
    }
    handleFailureConfirmWithBle('Patient Unavailable', 'failed');
  }, [delivery, isISPorISD, isPickup, pendingStoreDeliveryCount, currentUser, appUsers, allDeliveries, handleFailureConfirmWithBle]);
  // OWNER BUG (Nov 30 2026): this wrapper only forwarded the event, so the
  // confirm dialog's { targetDate } option never reached handleRetryDelivery —
  // Retry Tomorrow fell back to the original failed date (today). Forward
  // every argument.
  const handleRetryDeliveryWithBle  = useCallback((...args) => { dispatchBleReconnect(); return handleRetryDelivery(...args); }, [dispatchBleReconnect, handleRetryDelivery]);
  const handleReturnClickWithBle    = useCallback((e) => { dispatchBleReconnect(); return handleReturnClick(e);    }, [dispatchBleReconnect, handleReturnClick]);
  const restartWithBle              = useCallback((...args) => { dispatchBleReconnect(); return restartCurrentDelivery(...args); }, [dispatchBleReconnect, restartCurrentDelivery]);

  // ── Voice access to Update GPS ──────────────────────────────────────
  // handleUpdateGPS is declared below the early return, so the voice effect
  // cannot name it in a dependency array (that is the TDZ crash). A ref kept
  // fresh on every render reaches it without a hook after the guard.
  const gpsHandlerRef = useRef(null);
  useEffect(() => {
    gpsHandlerRef.current = handleUpdateGPS;
  });

  // ── STRAY-TAP GUARD FOR UPDATE GPS (owner report Dec 11 2026) ─────────
  // "map markers moving without anyone doing anything ... Jerry Moberly was
  // moved at the exact time the stop was completed." The face button under the
  // driver's thumb SWAPS from Navigate to Update GPS the instant the card
  // becomes the active stop or its status flips (within 100 m), so a tap or
  // double-tap aimed at the previous control lands on Update GPS and silently
  // writes the map-crosshair point onto the patient. A control that appears
  // under a finger must not act on that same touch: ignore an Update GPS tap
  // that arrives within 1.2 s of the card's stop or status changing.
  const gpsArmAtRef = useRef(0);
  useEffect(() => {
    gpsArmAtRef.current = Date.now();
  }, [delivery?.id, delivery?.status, isNextDelivery]);

  // ── Hey Doc voice stop actions ─────────────────────────────────────
  // The voice hook (useHeyDoc) asks "say yes to confirm"; only after the
  // driver says yes does it fire 'heydoc:stopAction' with the resolved
  // deliveryId. This card executes it if it's the targeted stop.
  // 'return' runs in two hops: handleReturnClick resolves the return
  // patient (needs a re-render for handleConfirmReturn's closure to see
  // it), so a delayed 'return_confirm' event re-enters this listener
  // after React has re-rendered with the fresh state.
  useEffect(() => {
    const handler = async (e) => {
      const { deliveryId, action } = e.detail || {};
      if (!delivery?.id || deliveryId !== delivery.id) return;
      try {
        if (action === 'complete') {
          handleCompleteActionWithBle();
        } else if (action === 'fail') {
          setPendingFailureStatus(isPickup ? 'cancelled' : 'failed');
          handleFailureConfirmWithBle('');
        } else if (action === 'start') {
          handleStartActionWithBle();
        } else if (action === 'retry') {
          handleRetryDeliveryWithBle();
        } else if (action === 'restart') {
          restartWithBle();
        } else if (action === 'update_gps') {
          gpsHandlerRef.current?.(null);
        } else if (action === 'delete') {
          // Voice never deletes outright. The card's own dialog is where the
          // real consequences live: a pickup carries its pending stops with it,
          // and a COD stop removes its Square catalog item. Show that dialog and
          // let the driver confirm what they can see.
          setShowDeleteConfirm(true);
        } else if (action === 'return') {
          await handleReturnClick();
          setTimeout(() => {
            window.dispatchEvent(new CustomEvent('heydoc:stopAction', { detail: { deliveryId, action: 'return_confirm' } }));
          }, 150);
        } else if (action === 'return_confirm') {
          await handleConfirmReturn();
          setShowReturnConfirm(false);
        }
      } catch (err) {
        console.warn('[StopCard] Hey Doc action failed:', err?.message || err);
      }
    };
    window.addEventListener('heydoc:stopAction', handler);
    return () => window.removeEventListener('heydoc:stopAction', handler);
  }, [delivery?.id, isPickup, handleCompleteActionWithBle, handleFailureConfirmWithBle, handleReturnClick, handleConfirmReturn,
    handleStartActionWithBle, handleRetryDeliveryWithBle, restartWithBle]);


  if (!delivery) return null;

  // OWNER FEATURE (Oct 22 2026): Update GPS now covers store pickups and
  // InterStore stops with the SAME rules as deliveries (source selection:
  // crosshair for completed stops / desktop devices, otherwise fresh device
  // GPS). Targets differ by stop type: regular delivery → the patient record
  // (unchanged), store pickup → the Store record, InterStore (ISP/ISD) → the
  // InterStoreLocation record.
  const handleUpdateGPS = async (e, opts = {}) => {
    e?.stopPropagation?.();
    // Never act on a tap that landed while the button was still being swapped in.
    if (opts?.fromMenu !== true && Date.now() - gpsArmAtRef.current < 1200) return;
    const fromMenu = opts?.fromMenu === true;
    const preferCrosshair = delivery?.status === 'completed' || (!isMobileDevice() && !isPrimaryDevice);
    // OWNER FIX (Dec 2 2026): the face button must always write a real antenna
    // fix — never the crosshair, never a cached point from the last stop. The
    // pop-up menu keeps the crosshair for out-of-range / finished stops, but
    // both paths now run the shared 150 m move guard before anything is saved.
    const requireFresh = !fromMenu && !preferCrosshair;
    const liveLat = Number(liveDriverLocationRef.current?.lat);
    const liveLon = Number(liveDriverLocationRef.current?.lon);
    const driverCoords = (Number.isFinite(liveLat) && Number.isFinite(liveLon))
      ? { latitude: liveLat, longitude: liveLon }
      : null;
    if (isISPorISD) {
      if (!interStoreLocation?.id) {
        toast.error("Update GPS unavailable", { description: "InterStore location not resolved yet" });
        return;
      }
      await updateInterStoreGPS({
        interStoreLocation,
        mapCrosshairCoords: window.__mapCrosshairCoords || null,
        preferCrosshair,
        currentCoords: { latitude: Number(interStoreLocation?.store_latitude), longitude: Number(interStoreLocation?.store_longitude) },
      });
      return;
    }
    if (isPickup) {
      if (!store?.id) {
        toast.error("Update GPS unavailable", { description: "Store not resolved" });
        return;
      }
      await updateStoreGPS({
        storeId: store.id,
        mapCrosshairCoords: window.__mapCrosshairCoords || null,
        preferCrosshair,
        currentStoreCoords: { latitude: Number(store?.latitude), longitude: Number(store?.longitude) },
      });
      return;
    }
    const gpsArgs = {
      patientId: patient.id,
      storeId: delivery.store_id,
      stores,
      mapCrosshairCoords: window.__mapCrosshairCoords || null,
      preferCrosshair,
      currentPatientCoords: { latitude: patient?.latitude, longitude: patient?.longitude },
      requireFresh,
      driverCoords,
    };
    const result = await updatePatientGPS(gpsArgs);
    if (result?.needsConfirm) {
      setGpsMoveConfirm({
        details: result,
        args: { ...gpsArgs, confirmed: true },
        patientName: patient?.full_name || '',
      });
    }
  };

  const confirmGpsMove = async () => {
    const pending = gpsMoveConfirm;
    if (!pending?.args) return;
    setGpsMoveBusy(true);
    try {
      await updatePatientGPS(pending.args);
      setGpsMoveConfirm(null);
    } finally {
      setGpsMoveBusy(false);
    }
  };


  return (
    <div
      id={`stop-card-${delivery.id}`}
      data-driver-id={delivery.driver_id}
      data-is-condensed={shouldFade && !isExpanded && !isHovered}
      className={`w-full cursor-pointer transition-all stop-card-enter ${showCenteredIncompleteCollapsed ? 'self-start' : ''} ${isSelected && !isStrippedDelivery ? 'ring-2 ring-blue-500' : ''}`}
      style={{ scrollSnapAlign: 'center', position: 'relative', zIndex: cardZIndex, isolation: isExpanded ? 'isolate' : 'auto' }}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}>

      <GpsMoveConfirmDialog
        open={!!gpsMoveConfirm}
        details={gpsMoveConfirm?.details}
        patientName={gpsMoveConfirm?.patientName}
        busy={gpsMoveBusy}
        onCancel={() => setGpsMoveConfirm(null)}
        onConfirm={confirmGpsMove}
      />
      
      {/* Bulk-select overlay: covers entire card when multi-select mode is active */}
      {bulkSelectionEnabled && (
        <div
          className="absolute inset-0 z-[400] cursor-pointer rounded-xl"
          style={{ WebkitTapHighlightColor: 'transparent' }}
          onClick={(e) => {
            e.stopPropagation();
            onSelectionChange?.(delivery.id, !isBulkSelected);
          }}
        />
      )}

      <Card
        data-route-completed-condensed={showCompletedRouteCenteredCondensed ? "true" : "false"} className="bg-card text-card-foreground rounded-xl border shadow-md cursor-pointer hover:shadow-lg transition-all duration-200 overflow-hidden min-h-0 h-auto self-start border-blue-500"
        onPointerDownCapture={(e) => {
          pointerDownOnActionRef.current = !!e.target?.closest?.(ACTION_CONTROL_SELECTOR);
        }}
        onClick={(e) => {
          const pressedOnAction = pointerDownOnActionRef.current;
          pointerDownOnActionRef.current = false; // consume: one press, one decision
          const actionButton = e.target?.closest?.(ACTION_CONTROL_SELECTOR);
          const checkboxArea = e.target?.closest?.('[data-stopcard-checkbox="true"]');
          if (checkboxArea || actionButton || pressedOnAction) {
            e.stopPropagation();
            return;
          }
          if (startTapLockRef.current || completeTapLockRef.current || actionTapLockRef.current || isStarting || isCompleting || isRestarting || isProcessingBackground || isFailing) return;
          onClick && onClick(delivery);
        }}
        style={{ borderColor: isNextDelivery ? '#10B981' : '#3B82F6', opacity: shouldFade ? 0.4 : 1, transition: 'opacity 0.2s ease-in-out', minWidth: cardWidthOverride ? `${cardWidthOverride}px` : '370px', maxWidth: cardWidthOverride ? `${cardWidthOverride}px` : '370px', maxHeight: shouldAnchorExpandedCard ? 'calc(100dvh - var(--bottom-nav-height, 64px) - 1rem)' : undefined }} className="bg-surface">
        
        <CardContent className={`p-6 px-1 flex flex-col py-0 ${shouldAnchorExpandedCard ? 'max-h-full overflow-y-auto overscroll-contain' : ''}`}>
          <div className="flex items-start">
            {showDragHandle && dragHandleProps && !FINISHED_STATUSES.includes(delivery.status) &&
            <div {...dragHandleProps} className="flex items-center justify-center cursor-grab active:cursor-grabbing pt-1 mr-1">
                <GripVertical className="w-5 h-5 text-slate-400 hover:text-slate-600 dark:text-slate-400 dark:hover:text-slate-300" />
              </div>
            }
            <StopCardHeader
              delivery={delivery}
              store={store}
              patient={patient}
              isPickup={isPickup}
              pendingPickups={pendingPickups}
              storeColor={storeColor}
              finalDisplayName={finalDisplayName}
              FINISHED_STATUSES={FINISHED_STATUSES}
              showDriverName={showDriverName}
              safeDriver={safeDriver}
              driverBadgeColor={driverBadgeColor}
              driverBadgeTextColor={driverBadgeTextColor}
              currentUser={currentUser}
              appUsers={appUsers}
              isReturnDelivery={false}
              bulkSelectionEnabled={bulkSelectionEnabled}
              onSelectionChange={onSelectionChange}
              isSelected={isSelected}
              selectedDeliveryIds={selectedDeliveryIds}
              ispSourceStore={ispSourceStore}
              allDeliveries={allDeliveries} />
            
          </div>

          {showMiddleSection && <div className="border-t border-surface"></div>}

          {showMiddleSection &&
          <div className="flex flex-col">
              <div className="flex items-start justify-between">
                <div className="flex flex-col justify-center gap-0.5 flex-1 min-w-0 min-h-[55px]">
                  {finalDisplayAddress ?
                <>
                      <div className="flex items-start gap-2 text-lg text-body-2">
                        <span className="text-xl font-medium truncate">{isISPorISD && interStoreLocation?.store_address ? interStoreLocation.store_address : finalDisplayAddress}</span>
                      </div>
                      {!isStrippedDelivery && !shouldRedact &&
                  <div className="flex items-center gap-3 min-h-[26px] text-label">
                          {(() => {
                      const unitNum = !isPickup ? delivery?.unit_number || patient?.unit_number : null;
                      const fullAddress = isPickup ? store?.address || '' : patient?.address || '';
                      const buzzerMatch = fullAddress.match(/buzz(?:er)?\s*(\d+)/i);
                      const buzzerNum = buzzerMatch ? buzzerMatch[1] : null;
                      return (
                        <div className="flex items-center gap-2 min-w-0 flex-1">
                                {unitNum && <span className="text-md">#{unitNum}</span>}
                                {buzzerNum && <span className="text-lg font-medium">Buzz {buzzerNum}</span>}
                              </div>);

                    })()}
                        </div>
                  }
                    </> :
                <div className="w-full h-[26px]" />}
                </div>
                {!routeCompletedForLayout && !isPastDeliveryDate && !shouldRedact && !isAssignedDispatcher &&
              <div className="flex items-center gap-2 flex-shrink-0 ml-2">
                    {/* When driver has arrived at pickup: show Accept All, hide Call & Navigate */}
                    {isAtPickupLocation && canAccessAcceptButtons && isPickup && (
                      <button
                        type="button"
                        disabled={isAcceptingAll}
                        onClick={async (e) => { e.stopPropagation(); await handleAcceptAllStops(); }}
                        className="inline-flex items-center gap-2 h-9 px-3 rounded-md text-xs font-semibold !text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 justify-center text-center leading-tight">
                        {isAcceptingAll ? 'Processing…' : acceptButtonText}
                      </button>
                    )}
                    {!isAtPickupLocation && finalDisplayPhone &&
                <CallButtonWithText
                  phone={finalDisplayPhone}
                  patient={patient}
                  patientName={finalDisplayName}
                  onBeforeCall={dispatchStopCardActionCollapse}
                />
                }
                    {!isAtPickupLocation && isNextDelivery && navigationHref && (
                isWithinActiveStopRange ?
                <button
 aria-label="Update GPS location"                  type="button"
                  onClick={handleUpdateGPS}
                  className="inline-flex h-14 w-14 items-center justify-center rounded-full transition-colors bg-emerald-600 text-white hover:bg-emerald-700">
                  
                          <LocateFixed className="w-6 h-6" />
                        </button> :

                <button
                  type="button"
                  aria-label="Navigate to stop"
                  onClick={(e) => {
                  e.stopPropagation();
                  dispatchStopCardActionCollapse();
                  // The card strip's touchstart fires USER_MAP_INTERACTION on ANY
                  // card tap — including this one — which unlocks the map-cycle FAB
                  // in phase 2/3 (gray) before this click even lands. Re-assert the
                  // phase so the FAB stays/gets ACTIVATED, matching the immersive-mode
                  // navigate FAB (which lives outside the card strip and never
                  // deactivates the FAB). The handler re-locks the current phase
                  // (2 or 3) and repositions the map regardless of lock state.
                  fabControlEvents.notifyNavigateButtonTapped();
                  const isNative = typeof window !== 'undefined' && !!window.Capacitor?.isNativePlatform?.();
                  if (isNative) {
                    window.open(navigationHref, '_system');
                  } else {
                    // iOS PWA (owner report Nov 23 2026): opening the raw Google
                    // web URL threw drivers into the App Store to "install or
                    // update Google Maps". The shared helper tries the Maps app
                    // and falls back to Apple Maps, never the web page.
                    openNavigationTo({ lat: rawStopLatitude, lon: rawStopLongitude });
                  }
                  }}
                  className="relative inline-flex h-14 w-14 items-center justify-center rounded-full transition-colors bg-[#00A3FF] text-white hover:bg-[#0090E0]">
                  <Navigation className="w-6 h-6" />
                  <span className="absolute top-2 left-2 font-bold text-[10px] pointer-events-none text-white/90">
                    {optimizationEngineMode === 'ai' ? 'A' : optimizationEngineMode === 'server' ? 'S' : 'C'}
                  </span>
                </button>)

                }
                  </div>
              }
              {/* OWNER REQUEST (Oct 28 2026): completed driver route - the action
                  cluster above is hidden for everyone, but ADMINS still need the
                  Call button to reach the patient. Call only, nothing else. */}
              {routeCompletedForLayout && canCallOnCompletedRoute && finalDisplayPhone && !shouldRedact &&
              <div className="flex items-center gap-2 flex-shrink-0 ml-2">
                    <CallButtonWithText
                      phone={finalDisplayPhone}
                      patient={patient}
                      patientName={finalDisplayName}
                      onBeforeCall={dispatchStopCardActionCollapse}
                    />
                  </div>
              }
              </div>
            </div>
          }

          <StopCardConfirmDialogs
            showDeleteConfirm={showDeleteConfirm}
            setShowDeleteConfirm={setShowDeleteConfirm}
            isPickup={isPickup}
            delivery={delivery}
            displayName={displayName}
            displayAddress={displayAddress}
            store={store}
            pendingPickups={pendingPickups}
            availableTransferPickups={availableTransferPickups}
            selectedTransferPickupId={selectedTransferPickupId}
            setSelectedTransferPickupId={setSelectedTransferPickupId}
            allDeliveries={allDeliveries}
            onDeleteDelivery={onDelete} />
          {/* Cold-chain temp logger — fires after complete/fail for fridge items */}
          {pendingCoolerLog && !TEMP_MONITORING_DISABLED && (
            <CoolerTempReader
              delivery={delivery}
              currentUser={currentUser}
              onDone={clearCoolerLog}
              actionLabel={pendingCoolerLog.actionLabel}
              sensorHook={undefined}
            />
          )}
          

          <StopCardReturnDialog
            showReturnConfirm={showReturnConfirm}
            returnPatient={returnPatient}
            existingReturn={existingReturn}
            handleCancelReturn={handleCancelReturn}
            handleConfirmReturn={handleConfirmReturn}
            isCreatingReturn={isCreatingReturn}
            store={store || stores.find((s) => s && s.id === delivery?.store_id)}
            delivery={delivery}
            driver={driver}
            patient={patient}
            allDeliveries={allDeliveries} />
          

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
            showButtons={false}
            currentUser={currentUser} />
          

          <FailureReasonDialog
            isOpen={showFailureReasonDialog}
            onClose={() => {setShowFailureReasonDialog(false);setPendingFailureStatus(null);}}
            onConfirm={handleFailureConfirmWithBle}
            deliveryName={displayName}
            isPickup={isPickup}
            statusType={pendingFailureStatus} />

          <AccessCodeDialog
            open={showAccessCodeDialog}
            onClose={() => setShowAccessCodeDialog(false)}
            codes={accessCodes} />

          <MultiDeliveryArrivalDialog
            open={showMultiArrivalDialog}
            onClose={() => {
              setShowMultiArrivalDialog(false);
              if (clusterKey) _openClusterKeys.delete(clusterKey);
            }}
            currentDelivery={delivery}
            allDeliveries={allDeliveries}
            patients={patients}
            onCompleteDelivery={async (targetDelivery) => {
              if (targetDelivery.id === delivery.id) {
                await handleCompleteActionWithBle(null);
              } else {
                // Run the same terminal path as the stop card: write status, then recalculate isNextDelivery
                const { updateDeliveryLocal } = await import('../utils/offlineMutations');
                const { generateCompletionTimestamp } = await import('../utils/timeRoundingHelper');
                const now = new Date();
                const localTimeString = generateCompletionTimestamp(targetDelivery, allDeliveries, FINISHED_STATUSES);
                const completionUpdate = {
                  status: 'completed',
                  actual_delivery_time: localTimeString || (() => { const w = toEdmontonWall(now); return `${String(w.h).padStart(2,'0')}:${String(w.mi).padStart(2,'0')}`; })(),
                  isNextDelivery: false,
                  PolylineUpdated: true,
                  finished_leg_transport_mode: currentDriverAppUser?.preferred_travel_mode || 'driving',
                };
                // 1. Write status update locally + backend
                await updateDeliveryLocal(targetDelivery.id, completionUpdate, { skipSmartRefresh: true, isCompletionAction: true });

                // 2. Recalculate isNextDelivery across all stops for this driver+date — same as executeTerminalAction
                const allDriverDeliveries = allDeliveries
                  .filter((d) => d && d.driver_id === targetDelivery.driver_id && d.delivery_date === targetDelivery.delivery_date)
                  .map((d) => d.id === targetDelivery.id ? { ...d, ...completionUpdate } : d);
                const electedNextId = allDriverDeliveries
                  .filter((d) => d.id !== targetDelivery.id && !FINISHED_STATUSES.includes(d.status) && d.status !== 'pending')
                  .sort((a, b) => (a.stop_order || 0) - (b.stop_order || 0))[0]?.id || null;
                await setAndCenterNextDelivery({
                  driverDeliveries: allDriverDeliveries,
                  targetDeliveryId: electedNextId,
                  updateDeliveryLocal,
                  updateDeliveriesLocally,
                  driverId: targetDelivery.driver_id,
                  deliveryDate: targetDelivery.delivery_date,
                  skipBackgroundSync: true,
                  persistToBackend: true,
                });

                // 2b. CLUSTERED STOPS (owner request Dec 17 2026): this dialog
                // exists because several stops share one address. When the driver
                // completes one that is NOT the flagged next delivery, the leg he
                // actually drove was recorded against the stop still to be
                // delivered and the next stop holds only the short hop between the
                // two. Swap the encoded polyline and the deviation points so the
                // driven leg follows the open stop and the finished one keeps the
                // hop. Runs after the flag is elected, so it targets the real next.
                if (targetDelivery.isNextDelivery !== true) {
                  try {
                    const { swapClusterLegData } = await import('../utils/clusterLegSwap');
                    await swapClusterLegData({
                      completedDelivery: { ...targetDelivery, ...completionUpdate, isNextDelivery: false },
                      allDeliveries: allDriverDeliveries,
                      patients,
                      stores,
                      nextDeliveryId: electedNextId,
                    });
                  } catch (_) { /* never block the completion */ }
                }

                // 3. Optimistic UI update + broadcast
                updateDeliveriesLocally([{ ...targetDelivery, ...completionUpdate }], false);
                window.dispatchEvent(new CustomEvent('deliveryStatusChanged', { detail: { triggeredBy: 'completed', driverId: targetDelivery.driver_id, deliveryDate: targetDelivery.delivery_date, maxStops: 5 } }));
                window.dispatchEvent(new CustomEvent('deliveriesUpdated', { detail: { triggeredBy: 'statusUpdate', driverId: targetDelivery.driver_id, deliveryDate: targetDelivery.delivery_date } }));
              }
            }}
            onFailDelivery={async (targetDelivery, reason) => {
              if (targetDelivery.id === delivery.id) {
                setPendingFailureStatus('failed');
                await handleFailureConfirmWithBle(reason);
              } else {
                const { updateDeliveryLocal } = await import('../utils/offlineMutations');
                const { generateCompletionTimestamp } = await import('../utils/timeRoundingHelper');
                const now = new Date();
                const localTimeString = generateCompletionTimestamp(targetDelivery, allDeliveries, FINISHED_STATUSES);
                const existingNotes = targetDelivery.delivery_notes || '';
                const updatedNotes = existingNotes ? `${existingNotes}\n[FAILED] ${reason}` : `[FAILED] ${reason}`;
                const failUpdate = {
                  status: 'failed',
                  delivery_notes: updatedNotes,
                  actual_delivery_time: localTimeString || (() => { const w = toEdmontonWall(now); return `${String(w.h).padStart(2,'0')}:${String(w.mi).padStart(2,'0')}`; })(),
                  isNextDelivery: false,
                  PolylineUpdated: true,
                  finished_leg_transport_mode: currentDriverAppUser?.preferred_travel_mode || 'driving',
                };
                // 1. Write status update locally + backend
                await updateDeliveryLocal(targetDelivery.id, failUpdate, { skipSmartRefresh: true, isCompletionAction: true });

                // 2. Recalculate isNextDelivery across all stops — same as executeTerminalAction
                const allDriverDeliveries = allDeliveries
                  .filter((d) => d && d.driver_id === targetDelivery.driver_id && d.delivery_date === targetDelivery.delivery_date)
                  .map((d) => d.id === targetDelivery.id ? { ...d, ...failUpdate } : d);
                await setAndCenterNextDelivery({
                  driverDeliveries: allDriverDeliveries,
                  targetDeliveryId: allDriverDeliveries
                    .filter((d) => d.id !== targetDelivery.id && !FINISHED_STATUSES.includes(d.status) && d.status !== 'pending')
                    .sort((a, b) => (a.stop_order || 0) - (b.stop_order || 0))[0]?.id || null,
                  updateDeliveryLocal,
                  updateDeliveriesLocally,
                  driverId: targetDelivery.driver_id,
                  deliveryDate: targetDelivery.delivery_date,
                  skipBackgroundSync: true,
                  persistToBackend: true,
                });

                // 3. Optimistic UI update + broadcast
                updateDeliveriesLocally([{ ...targetDelivery, ...failUpdate }], false);
                window.dispatchEvent(new CustomEvent('deliveryStatusChanged', { detail: { triggeredBy: 'failed', driverId: targetDelivery.driver_id, deliveryDate: targetDelivery.delivery_date, maxStops: 5 } }));
                window.dispatchEvent(new CustomEvent('deliveriesUpdated', { detail: { triggeredBy: 'statusUpdate', driverId: targetDelivery.driver_id, deliveryDate: targetDelivery.delivery_date } }));
              }
            }}
          />

          <InterStoreDropoffDialog
            open={showInterStoreDialog}
            delivery={delivery}
            match={interStoreMatch}
            realInterStoreLeg={parseInterStoreDeliveryId(delivery?.delivery_id)?.type === 'ISP'
              && !!parseInterStoreDeliveryId(delivery?.delivery_id)?.pickupLocationPhone
              && !!parseInterStoreDeliveryId(delivery?.delivery_id)?.assignedStorePhone}
            pickupPatientName={patient?.full_name || delivery?.patient_name}
            originatingStoreName={store?.name}
            store={store}
            // OWNER SPEC (Dec 17 2026): only computed while the dialog is open, so a
            // dashboard full of stop cards pays nothing for it.
            dropoffPatient={showInterStoreDialog ? resolveDropoffPatient({
              delivery,
              patients: patients || [],
              storeName: store?.name,
              interStoreMatch,
            }) : null}
            mergeToday={showInterStoreDialog ? findExistingDropoffStop({
              deliveries: Array.isArray(window.__appDeliveries) && window.__appDeliveries.length
                ? window.__appDeliveries
                : (allDeliveries || []),
              pickup: delivery,
              dropoffDayKey: dropoffDayKey('today'),
              dropoffPatient: resolveDropoffPatient({ delivery, patients: patients || [], storeName: store?.name, interStoreMatch }),
            }) : null}
            mergeTomorrow={showInterStoreDialog ? findExistingDropoffStop({
              deliveries: Array.isArray(window.__appDeliveries) && window.__appDeliveries.length
                ? window.__appDeliveries
                : (allDeliveries || []),
              pickup: delivery,
              dropoffDayKey: dropoffDayKey('tomorrow'),
              dropoffPatient: resolveDropoffPatient({ delivery, patients: patients || [], storeName: store?.name, interStoreMatch }),
            }) : null}
            onSkip={() => {
              setShowInterStoreDialog(false);
              setInterStoreMatch(null);
              // Release the prompt Promise in useStopCardActions so the terminal
              // action continues without creating a drop-off.
              window.dispatchEvent(new CustomEvent('interStoreDropoffSkipped'));
            }}
            onConfirm={async (choice = 'today') => {
              // OWNER RULE (Dec 4 2026): a true store-to-store pickup is an ISP id
              // that carries the two store phone numbers, so its drop-off is the
              // same record shape — ISD, a fresh timestamp, the SAME two numbers in
              // the same order and no patient — which keeps it a real inter-store
              // leg that edits in the InterStore form. Any other pickup (a DID- id,
              // like the Rexall run) uses that store's ISD patient row instead and
              // edits like a patient. An ISP id with no phone pair has nothing to
              // copy, so it falls back to the patient version.
              //
              // OWNER SPEC (Dec 17 2026): EVERY drop-off is now created on the
              // destination store's own "(ISD)" patient row, the ISP leg included.
              // Two halves of one prescription are collected at two stores and both
              // go back to the same store, so the patient row is the one key that
              // lets the second confirm land on the drop-off that already exists
              // instead of adding a twin stop at the same address.
              const ispParts = parseInterStoreDeliveryId(delivery?.delivery_id);
              const realInterStoreLeg = ispParts?.type === 'ISP'
                && !!ispParts.pickupLocationPhone
                && !!ispParts.assignedStorePhone;
              const _dropoffPatient = resolveDropoffPatient({
                delivery,
                patients: patients || [],
                storeName: store?.name,
                interStoreMatch,
              });
              if (!realInterStoreLeg && !interStoreMatch && !_dropoffPatient) {
                setShowInterStoreDialog(false);
                setInterStoreMatch(null);
                window.dispatchEvent(new CustomEvent('interStoreDropoffSkipped'));
                return;
              }
              const nextTrackingNumber = String((Number(delivery.tracking_number || 0) + 1)).padStart(2, '0');
              // OWNER SPEC (Dec 15 2026): the drop-off's start time matches the
              // originating store's delivery start window plus one minute (the
              // pickup's own window; the Store row carries none), and the chosen
              // day decides whether it goes back today or on tomorrow's route.
              const _dropoffKey = dropoffDayKey(choice);
              const _pickupKey = String(delivery.delivery_date || _dropoffKey).slice(0, 10);
              const _dropoffSameDay = _dropoffKey === _pickupKey;
              const deliveryTimeStart = resolveDropoffStartTime({ pickup: delivery, store });
              // OWNER REPORT (Dec 16 2026): a drop-off created from this dialog came out
              // with no stop_id — its custom 3-character SID — because only the form's
              // InterStore path (interStoreTransferHandler) mints one. Every stop the app
              // shows needs that SID, so mint it here against the chosen day's stops
              // (both the loaded list and the live one, since a just-created stop may not
              // be in the prop yet). The puid below still comes from the pickup.
              const _dropoffSidPool = (() => {
                const onDay = (d) => d && String(d.delivery_date || '').slice(0, 10) === _dropoffKey;
                const fromProps = (allDeliveries || []).filter(onDay);
                const fromLive = Array.isArray(window.__appDeliveries) ? window.__appDeliveries.filter(onDay) : [];
                return [...fromProps, ...fromLive];
              })();
              let _dropoffStopId = null;
              try { _dropoffStopId = generateUniqueSID(_dropoffSidPool); } catch (_) { _dropoffStopId = null; }
              const dropoffBase = {
                store_id: delivery.store_id,
                ...(_dropoffStopId ? { stop_id: _dropoffStopId } : {}),
                driver_id: delivery.driver_id,
                driver_name: delivery.driver_name,
                delivery_date: _dropoffKey,
                delivery_time_start: deliveryTimeStart,
                delivery_time_end: delivery.delivery_time_end,
                delivery_time_eta: delivery.delivery_time_eta,
                status: 'in_transit',
                puid: delivery.stop_id || delivery.puid || null,
                tracking_number: nextTrackingNumber,
                ampm_deliveries: delivery.ampm_deliveries,
                extra_time: 5,
              };
              const storePairLine = buildDropoffPairLine(delivery) || null;
              const _pickedUpNote = buildDropoffPickedUpNote(_dropoffKey, _pickupKey);
              const _pickupNote = buildPickupScheduledNote(_dropoffKey, _pickupKey);
              const _incomingKm = pickupDropoffKm(delivery);
              // OWNER REPORT (Dec 15 2026, Sharuk): stops 41 and 42 were the SAME
              // Summerwood -> Lakeland Ridge drop-off created twice, 3 minutes
              // apart, and the copy that never rendered could not be deleted.
              // OWNER SPEC (Dec 17 2026): a drop-off is now found by its
              // DESTINATION, so this also catches a second pickup from a different
              // store going back to the same place. The open drop-off is merged:
              // the new store pair goes under the ones it already lists, the extra
              // km override keeps the FURTHEST pickup's distance, and the pickup
              // itself still records where its bags went. One stop at the store,
              // never two.
              const _pickupLive = (Array.isArray(window.__appDeliveries)
                ? window.__appDeliveries.find((d) => d && d.id === delivery.id)
                : null) || delivery;
              const _dropoffPool = Array.isArray(window.__appDeliveries) && window.__appDeliveries.length
                ? [...window.__appDeliveries, ...(allDeliveries || [])]
                : (allDeliveries || []);
              const _existingDropoff = findExistingDropoffStop({
                deliveries: _dropoffPool,
                pickup: delivery,
                dropoffDayKey: _dropoffKey,
                dropoffPatient: _dropoffPatient,
              });
              if (_existingDropoff) {
                const _mergePatch = {};
                const _mergedNotes = mergeDropoffNotes(_existingDropoff.delivery_notes, storePairLine);
                if (_mergedNotes && _mergedNotes !== String(_existingDropoff.delivery_notes || '').trim()) {
                  _mergePatch.delivery_notes = _mergedNotes;
                }
                const _mergedKm = mergeDropoffKm(_existingDropoff.paid_km_override, _incomingKm);
                if (_mergedKm != null && _mergedKm !== Number(_existingDropoff.paid_km_override)) {
                  _mergePatch.paid_km_override = _mergedKm;
                }
                if (Object.keys(_mergePatch).length) {
                  try {
                    const { updateDeliveryLocal } = await import('../utils/offlineMutations');
                    await updateDeliveryLocal(_existingDropoff.id, _mergePatch, { skipSmartRefresh: true });
                  } catch (_) {}
                }
                // The pickup still says where its bags went, even when it joined
                // a drop-off that was already on the route.
                if (!String(_pickupLive.delivery_notes || '').includes(_pickupNote)) {
                  try {
                    const { updateDeliveryLocal } = await import('../utils/offlineMutations');
                    await updateDeliveryLocal(delivery.id, {
                      delivery_notes: appendNoteLine(delivery.delivery_notes, _pickupNote),
                    }, { skipSmartRefresh: true }).catch(() => {});
                  } catch (_) {}
                }
                setShowInterStoreDialog(false);
                setInterStoreMatch(null);
                window.dispatchEvent(new CustomEvent('interStoreDropoffConfirmed', {
                  detail: {
                    createdDeliveryId: _existingDropoff.id || null,
                    dropoffDayKey: _dropoffKey,
                    pickupDayKey: _pickupKey,
                    sameDay: _dropoffSameDay,
                    reusedExisting: true,
                    merged: true,
                  },
                }));
                return;
              }
              const _dropoffNoteBase = ['InterStore Drop-off', storePairLine].filter(Boolean).join('\n');
              const _dropoffKmPatch = _incomingKm ? { paid_km_override: _incomingKm } : {};
              const newDropoff = _dropoffPatient
                ? await createDeliveryLocal({
                    ...dropoffBase,
                    ..._dropoffKmPatch,
                    patient_id: _dropoffPatient.id,
                    patient_name: _dropoffPatient.full_name || '',
                    delivery_notes: appendNoteLine(_dropoffNoteBase, _pickedUpNote),
                  })
                : realInterStoreLeg
                ? await createDeliveryLocal({
                    ...dropoffBase,
                    delivery_id: `ISD-${Date.now()}-${ispParts.pickupLocationPhone}-${ispParts.assignedStorePhone}`,
                    transport_mode: delivery.transport_mode || 'driving',
                    _interstore_source_id: delivery._interstore_source_id || null,
                    _interstore_source_name: delivery._interstore_source_name || null,
                    _interstore_dest_id: delivery._interstore_dest_id || null,
                    _interstore_dest_name: delivery._interstore_dest_name || null,
                    delivery_notes: appendNoteLine(_dropoffNoteBase, _pickedUpNote),
                  })
                : await createDeliveryLocal({
                    ...dropoffBase,
                    patient_id: interStoreMatch.id,
                    delivery_notes: appendNoteLine(_dropoffNoteBase, _pickedUpNote)
                  });
              // OWNER SPEC (Dec 15 2026): the PICKUP's driver notes say when the
              // bags go back. Written here, before the terminal action runs, so the
              // note is on the pickup when the completion commits it.
              try {
                const { updateDeliveryLocal } = await import('../utils/offlineMutations');
                await updateDeliveryLocal(delivery.id, {
                  delivery_notes: appendNoteLine(delivery.delivery_notes, _pickupNote),
                }, { skipSmartRefresh: true }).catch(() => {});
              } catch (_) {}
              setShowInterStoreDialog(false);
              setInterStoreMatch(null);
              // Hand control back to useStopCardActions — the route optimizer now
              // runs with the ISP pickup still isNextDelivery=true (route origin)
              // before the terminal action flips the flag to the new drop-off.
              window.dispatchEvent(new CustomEvent('interStoreDropoffConfirmed', {
                detail: {
                  createdDeliveryId: newDropoff?.id || newDropoff?.data?.id || null,
                  dropoffDayKey: _dropoffKey,
                  pickupDayKey: _pickupKey,
                  sameDay: _dropoffSameDay,
                },
              }));
            }}
          />

          {/* DMR PICKUP completion prompt (owner request Dec 23 2026): completing a stop
              with 'DMR Pickup' ticked asks whether to create a DMR return so the
              collected prescriptions go back to the store. The return is an ordinary
              return stop against the store's own 'DMR (<Store>)' patient, created
              through the same handleCreateReturn path as Return (dmrReturn: true only
              changes the notes and skips the failed-delivery stamps). */}
          <DmrReturnDialog
            open={showDmrDialog}
            delivery={delivery}
            patient={patient}
            store={store}
            allDeliveries={allDeliveries}
            busy={isCreatingDmrReturn}
            dmrPatient={showDmrDialog ? findStoreDmrPatient(patients || [], delivery?.store_id) : null}
            existingDmrReturn={showDmrDialog ? findExistingReturnDelivery({
              allDeliveries,
              originalDelivery: delivery,
              returnPatient: findStoreDmrPatient(patients || [], delivery?.store_id),
              routeDate: new Date().toLocaleDateString('en-CA', { timeZone: 'America/Edmonton' }),
            }) : null}
            onSkip={() => {
              setShowDmrDialog(false);
              window.dispatchEvent(new CustomEvent('dmrReturnSkipped'));
            }}
            onConfirm={async (targetDate) => {
              if (isCreatingDmrReturn) return;
              setIsCreatingDmrReturn(true);
              try {
                const resolvedStore = store || stores.find((st) => st && st.id === delivery?.store_id);
                const dmrPatient = await resolveStoreDmrPatient({ patients, storeId: delivery?.store_id, base44 });
                if (!dmrPatient || !onCreateReturn) {
                  toast.error(!dmrPatient ? 'This store has no DMR patient, so no DMR return was created' : 'DMR return is unavailable on this card');
                  setShowDmrDialog(false);
                  window.dispatchEvent(new CustomEvent('dmrReturnSkipped'));
                  return;
                }
                const result = await onCreateReturn({
                  originalDelivery: delivery,
                  returnPatient: dmrPatient,
                  store: resolvedStore,
                  targetDate,
                  dmrReturn: true,
                  _skipPickupCreation: true,
                });
                const created = result?.delivery || result || null;
                setShowDmrDialog(false);
                window.dispatchEvent(new CustomEvent('dmrReturnConfirmed', {
                  detail: {
                    targetDate,
                    merged: result?.merged === true,
                    created: !!created,
                    returnDeliveryId: created?.id || created?.data?.id || null,
                  },
                }));
                toast.success(result?.merged ? 'Added to the open DMR return' : `DMR return created for ${targetDate}`);
              } catch (err) {
                console.error('[DmrReturn] create failed:', err);
                toast.error(`DMR return failed: ${err?.message || 'unknown error'}`);
                setShowDmrDialog(false);
                window.dispatchEvent(new CustomEvent('dmrReturnSkipped'));
              } finally {
                setIsCreatingDmrReturn(false);
              }
            }}
          />

          {showBodySection &&
          <StopCardBody
            isExpanded={isExpanded}
            isStrippedForDispatcher={isStrippedForDispatcher}
            finalDisplayPhone={finalDisplayPhone}
            alternateDisplayPhone={patient?.phone_secondary || ''}
            isFinishedDelivery={isFinishedDelivery}
            isPickup={isPickup}
            hasCODRequired={hasCODRequired}
            codTotalRequired={codTotalRequired}
            codPayments={codPayments}
            setCodPayments={setCodPayments}
            showCODCollection={showCODCollection}
            setShowCODCollection={setShowCODCollection}
            codFooterSwapActive={codFooterSwapActive}
            handleAddCODPayment={handleAddCODPayment}
            isStrippedForDriver={isStrippedForDriver}
            currentUser={currentUser}
            codTotalCollected={codTotalCollected}
            isCODComplete={isCODComplete}
            delivery={delivery}
            patient={patient}
            store={store}
            patients={patients}
            pendingPickups={pendingPickups}
            canAccessAcceptButtons={canAccessAcceptButtons}
            isAcceptingAll={isAcceptingAll}
            acceptButtonText={acceptButtonText}
            handleAcceptAllStops={handleAcceptAllStops}
            handleAcceptSingleStop={handleAcceptSingleStop}
            onEdit={onEdit}
            onCODUpdate={onCODUpdate}
            allDeliveries={allDeliveries}
            FINISHED_STATUSES={FINISHED_STATUSES}
            forceRefreshDriverDeliveries={forceRefreshDriverDeliveries}
            isCompleting={isCompleting}
            setIsCompleting={setIsCompleting}
            onSelectionChange={onSelectionChange}
            onClick={onClick}
            notesInput={notesInput}
            setNotesInput={setNotesInput}
            onNotesUpdate={onNotesUpdate}
            isCompleted={isCompleted}
            userHasRole={userHasRole}
            Textarea={Textarea}
            isAppOwnerFn={isAppOwner}
            isPastDate={isPastDeliveryDate}
            appUsers={appUsers}
            stopTravelMode={delivery?.transport_mode || delivery?.finished_leg_transport_mode || currentDriverAppUser?.preferred_travel_mode || 'driving'}
            onStopTravelModeToggle={handleStopTravelModeToggle}
            stopTravelModeDisabled={isCompleting || isFinishedDelivery}
            isAtStoreLocation={isAtPickupLocation} />

          }

          <StopCardFooter
            driverWithinStopRange={isWithinActiveStopRange}
            shouldAnchorExpandedCard={shouldAnchorExpandedCard}
            showCenteredIncompleteCollapsed={showCenteredIncompleteCollapsed}
            shouldCondenseCompletedRouteForDriver={shouldCondenseCompletedRouteForDriver}
            isAppOwner={isAppOwner}
            userHasRole={userHasRole}
            currentUser={currentUser}
            isAssignedDriverOrAppOwner={isAssignedDriverOrAppOwner}
            canEdit={canEdit}
            delivery={delivery}
            isPickup={isPickup}
            patient={patient}
            store={store}
            displayName={displayName}
            isNextDelivery={isNextDelivery}
            isFinishedDelivery={isFinishedDelivery}
            viewingImageUrl={viewingImageUrl}
            setViewingImageUrl={setViewingImageUrl}
            showSignatureCapture={showSignatureCapture}
            setShowSignatureCapture={setShowSignatureCapture}
            showPhotoCapture={showPhotoCapture}
            setShowPhotoCapture={setShowPhotoCapture}
            forceRefreshDriverDeliveries={forceRefreshDriverDeliveries}
            showDeleteConfirm={showDeleteConfirm}
            setShowDeleteConfirm={setShowDeleteConfirm}
            isStrippedForDispatcher={isStrippedForDispatcher}
            onEdit={onEdit}
            onEditPatient={onEditPatient}
            handleUpdateGPS={handleUpdateGPS}
            onStatusUpdate={onStatusUpdate}
            blockCardToggle={blockCardToggle}
            setPendingFailureStatus={setPendingFailureStatus}
            setShowFailureReasonDialog={setShowFailureReasonDialog}
            onCompleteHoldQuick={handleCompleteHoldQuick}
            routeCompleted={routeCompleted}
            isPastDeliveryDate={isPastDeliveryDate}
            onRestart={onRestart}
            restartCurrentDelivery={restartWithBle}
            isRestarting={isRestarting}
            isProcessingBackground={isProcessingBackground}
            isFailing={isFailing}
            isCompleting={isCompleting}
            isGlobalCompleteLocked={isGlobalCompleteLocked}
            isGlobalRestartLocked={isGlobalRestartLocked}
            startTapLockRef={startTapLockRef}
            handleStartAction={handleStartActionWithBle}
            isCurrentCardStartLocked={isCurrentCardStartLocked}
            isStarting={isStarting}
            isRetrying={isRetrying}
            handleRetryDelivery={handleRetryDeliveryWithBle}
            driver={driver}
            canRetry={canRetry}
            hasFutureRetry={hasFutureRetry}
            hasCompletedDelivery={hasCompletedDelivery}
            handleReturnClick={handleReturnClickWithBle}
            isPreparingReturn={isPreparingReturn}
            isCreatingReturn={isCreatingReturn}
            hasFutureReturn={hasFutureReturn}
            hasBlockingReturn={hasBlockingReturn}
            onDelete={onDelete}
            isExpanded={isExpanded}
            pendingPickups={pendingPickups}
            appUsers={appUsers}
            stores={stores}
            allDeliveries={allDeliveries}
            onStartDelivery={onStartDelivery}
            handleCompleteAction={handleCompleteActionWithBle}
            dispatchBleReconnect={dispatchBleReconnect}
            hasCODRequired={hasCODRequired}
            isCODComplete={isCODComplete}
            squareAppId={squareAppId}
            onExpandCard={() => { if (!isSelected) onClick && onClick(delivery); }}
            setShowCODCollection={setShowCODCollection}
            setCodPayments={setCodPayments}
            codPayments={codPayments}
            codTotalRequired={codTotalRequired}
            codTotalCollected={codTotalCollected}
            showCODCollection={showCODCollection}
            onCODUpdate={onCODUpdate}
            setIsCompleting={setIsCompleting}
            FINISHED_STATUSES={FINISHED_STATUSES}
            onSelectionChange={onSelectionChange}
            onClick={onClick}
            codFooterSwapActive={codFooterSwapActive} />
          
        </CardContent>
      </Card>
    </div>);

}