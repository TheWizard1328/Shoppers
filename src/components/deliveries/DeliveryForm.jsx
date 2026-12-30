/**
 * DeliveryForm - The logic/state layer for the delivery form.
 * Rendering is delegated to DeliveryFormView.jsx.
 */
import { useDevice } from '@/components/utils/DeviceContext';
import { offlineDB } from '@/components/utils/offlineDatabase';
import React, { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { FRIDGE_SCAN_EVENT } from './fridgeScanHint';
import { buildInTransitDirectSaveData } from './inTransitDirectSave';
import { format } from "date-fns";
import { edmontonHHmm, edmontonNowHHmm } from '../utils/albertaTime';
import { formatPhoneNumber } from '../utils/phoneFormatter';
import PatientMatchPopup from './PatientMatchPopup';
import { sortUsers } from "../utils/sorting";
import SpecialSymbolsBadges from '../utils/SpecialSymbolsBadges';
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { getDriverDisplayName, getDriverNameForStorage } from '../utils/driverUtils';
import { PhoneInput } from "@/components/ui/phone-input";
import { determineDeliveryAMPM, getStoreAssignedTimeSlot, getStoreAssignedTimeSlotForDriver, getPickupStopIdForDelivery } from '../utils/ampmUtils';
import { generateStopId } from '../utils/idGenerator';
import { base44 } from "@/api/base44Client";
import { useAppData } from '../utils/AppDataContext';
import { hydratePatientsFromIdbIfNeeded } from '../utils/idbFirstLoaders';

import { shouldShowStoreBadges, isAppOwner } from '../utils/userRoles';
import { getPreferredTravelMode } from '../dashboard/travelModeHelpers';
import {
  createPatient as createPatientLocal,
  updatePatient as updatePatientLocal,
  createDelivery as createDeliveryLocal,
  updateDelivery as updateDeliveryLocal,
  deleteDelivery as deleteDeliveryLocal
} from '../utils/entityMutations';
import { checkPayrollLock } from '../utils/payrollLockManager';
import { readAppUserFix, matchStoreWithinRadius, STORE_MATCH_RADIUS_M } from '../utils/defaultStoreResolver';
import { buildPatientUpdatePayload } from '../utils/patientUpdateHelper';
import { triggerPatientLastDeliverySync } from '../utils/directDeliverySideEffects';
import useDeliveryProjectionManager from './useDeliveryProjectionManager';
import { runDeliverySubmitSideEffects } from './deliverySubmitSideEffects';
import { getLastReturnedInfo } from '@/components/utils/patientHistoryUtils';
import { appendDatedNote, retriedStampText } from '@/components/common/stopCardActionHelpers';
import { resolvePatientDriverAssignment, buildSelectedPatientFormData, buildDuplicatePatientDraft, buildNewAddressPatientDraft } from './deliveryPatientSelectionHelpers';
import {
  getUserStoreIds,
  getOtherCompanyStores,
} from './patientTransferHelpers';
import { resetDraftEditorState, cleanupDetachedAutoCreatedPickups } from './deliveryDraftStateHelpers';
import { filterPendingDeliveriesForUser, mapPendingDeliveriesToStaged } from './deliveryPendingLoadHelpers';
import { scanPrescriptionLabel, handlePrescriptionScanResult } from './prescriptionScanHelpers';
import { buildDeliveryFormInitialState } from './deliveryFormInitialState';
import useDeliveryCamera from './useDeliveryCamera';
import { sortStagedDeliveries, sortProjectedDeliveries } from './deliverySortHelpers';
import { isCareProSearch } from '../utils/careProSearchHelper';
import { buildUpdatedDeliveryPayload } from './deliveryCodSaveHelpers';
import { syncCodCardSpendMark } from '@/components/square/codCardSpendMarkSync';
import { resolveTransferPlacement } from '../utils/transferStopPlacement';
import { resolveProjectedDeliveryDriver, buildProjectedStagedItem } from './projectedDeliveryHelpers';
import { prepareDeliverySaveData, buildPickupSnapshot, getDeliverySubmitFlags, shouldInheritSlotFromPickup } from './deliverySubmitHelpers';
import { resolveDistanceFromStore, buildPickupStagedDelivery, buildPatientStagedDelivery } from './deliveryStagingHelpers';
import { closeDeliveryFormAfterSave, flushPendingInterStoreOptimizations } from '../utils/deliveryFormActionHelpers';
import { cancelInterStoreStop } from '../common/cancelInterStoreStop';
import { resolveDefaultDriverForNewDelivery, expandStoresForTimeSlots } from './deliveryStoreResolutionHelpers';
import { resolveInterStoreDriver } from './interStoreDriverResolver';
import { loadStatHolidays, getStatHoliday } from '../utils/statHolidayResolver';
import { shouldUseImmediateAddToRouteStage, buildImmediateAddToRouteStage } from './Add2RouteStatusHelper';
import { isInterStoreDelivery, getInterStoreKindOf, isInterStoreRecord } from '../utils/interStoreDisplayName';
import { createPatientFromDraft, resolvePickupPuid, resolvePickupTimeWindow } from './deliveryAddHelpers';
import { addPickupToRoute } from './pickupAddHelpers';
import { getRoutePickupsForStore, choosePickupForNewDelivery, buildPickupSelectValue, buildPendingNewPickup, getStorePickupOptions } from './pickupSelectionHelpers';
import { isDmrDelivery, resolveNewDeliveryStageStatus, shouldCreateStorePickupForNewDelivery } from '../utils/dmrDelivery';
import { useConfirmDelete } from './useConfirmDelete';
import useFreshStores from './useFreshStores';
import { buildRecurringLabel } from './recurringLabels';
import { sortFilteredPatients } from './patientSearchSorter';
import { resumeDeliveryFormManagers } from './resumeDeliveryFormManagers';
import { clearRecurringSelection } from './recurringHelpers';
import { resetDriverFilterOnClear } from './deliveryClearFormHelper';
import { handleBatchSave as runHandleBatchSave } from './handleBatchSave';
import { pauseOfflineSync, resumeOfflineSync } from '../utils/offlineSync';
import { createInterStoreTransfer } from './interStoreTransferHandler';
import { setInterStoreMode } from '../dashboard/interStoreToggleStore';
import DeliveryFormView from './DeliveryFormView';
import { isAdminUser } from '@/components/utils/pastDateAddGuard';
import { syncDeliverySquareCod } from '../utils/squareCodSync';
import { calculateDistanceKmSafe as calculateDistance } from '@/components/utils/geoUtils';
import { locationTracker } from '@/components/utils/locationTracker';
import { remoteLogger } from '@/components/utils/remoteLogger';
import { resolveHereDistanceKm } from '@/components/utils/hereDistance';
import { edmontonTodayKey } from '@/components/utils/albertaTime';

const CheckboxField = ({ id, label, checked, onChange, disabled }) => (<div className="flex items-center space-x-2"><Checkbox id={id} checked={!!checked} onCheckedChange={onChange} disabled={disabled} /><Label htmlFor={id} className={`text-sm font-medium leading-none ${disabled ? 'text-slate-400 dark:text-slate-400' : ''}`}>{label}</Label></div>);

const statusColorMap = { 'Staged': 'text-purple-700 bg-purple-100 border-purple-200', 'pending': 'text-slate-500 dark:text-slate-400 bg-slate-100 dark:bg-slate-800 border-slate-200 dark:border-slate-700', 'in_transit': 'text-blue-700 bg-blue-100 border-blue-100', 'completed': 'text-emerald-700 bg-emerald-100 border-emerald-200', 'failed': 'text-red-700 bg-red-100 border-red-200', 'cancelled': 'text-red-700 bg-red-100 border-red-200', 'en_route': 'text-blue-700 bg-blue-100 border-blue-100', 'returned': 'text-red-700 bg-red-100 border-red-200' };
const getStatusColorClass = (status) => statusColorMap[status] || 'text-slate-700 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 border-slate-200 dark:border-slate-700';

const userHasRole = (user, role) => {
  if (!user || !role) return false;
  if (Array.isArray(user.app_roles)) return user.app_roles.includes(role);
  if (user.app_role === role) return true;
  return false;
};

const sortStores = (stores) => {
  if (!stores) return [];
  return [...stores].sort((a, b) => { const sA = a.sort_order ?? Infinity; const sB = b.sort_order ?? Infinity; return sA !== sB ? sA - sB : (a.name || '').localeCompare(b.name || ''); });
};

// Consolidated into geoUtils (Sep 6 2026) — undefined coords -> null (previous semantics).

export default function DeliveryForm({
  delivery,
  patients,
  stores,
  drivers,
  cities,
  onSave,
  onCancel,
  initialPatientId,
  suggestedDate,
  currentUser,
  allDeliveries,
  initialDriverId,
  defaultToPickupMode = false,
  closeOnSave = false,
  onCreatePatient,
  onDefaultStoreChange,
  openMode = null,
  forceOpenDriverOnLoad = false,
  interStorePrefill = null
}) {
  const { setIsFormOverlayOpen, appUsers, applyDeliveryChangesLocally } = useAppData();
  const freshStores = useFreshStores(stores);

  const allDrivers = useMemo(() => {
    // Prefer the passed drivers prop; fall back to appUsers from context if drivers is empty
    let source = drivers && drivers.length > 0 ? drivers : [];
    if (source.length === 0 && appUsers && appUsers.length > 0) {
      source = appUsers
        .filter((au) => au && au.app_roles?.includes('driver') && au.status !== 'inactive' && au.user_name)
        .map((au) => ({ ...au, id: au.id || au.user_id }));
    }
    const sorted = sortUsers(source);
    return sorted.filter((driver) => driver && driver.user_name && driver.status !== 'inactive');
  }, [drivers, appUsers]);

  // Guards the live WS merge below from clobbering an UNSAVED status edit the
  // user just made in this form (Oct 1 2026 fix — editing a completed delivery's
  // status briefly showed the new value then reverted: any unrelated background
  // write to this delivery, e.g. repairStopOrders bulk-saving the whole route,
  // rebroadcast the still-committed server status and the WS merge blindly
  // reapplied it). Tracks the last status value it's safe to overwrite with a
  // live update; once the user edits away from it, live updates stop touching
  // status until the form saves or resets for a different delivery.
  const baselineStatusRef = useRef(delivery?.status || null);
  // Oct 1 2026 — same unedited-guard pattern extended to date + time windows:
  // a background broadcast for this delivery (route repair, stop_order renumber,
  // sync pass) must never stomp the user's unsaved edits. These track the last
  // server values the form still displays; live updates only overwrite a field
  // while the form still holds that baseline value.
  const baselineDateRef = useRef(delivery?.delivery_date || null);
  // Set when this save is a date/driver transfer — the target route must re-run.
  const transferOptimizationRef = useRef(null);
  const baselineWindowStartRef = useRef(delivery?.delivery_time_start || null);
  const baselineWindowEndRef = useRef(delivery?.delivery_time_end || null);
  const [formData, setFormData] = useState(() => buildDeliveryFormInitialState({
    initialPatientId,
    patients,
    suggestedDate,
    delivery,
    currentUser,
    stores: freshStores || stores,
    drivers,
    allDrivers,
    initialDriverId,
    resolveDefaultDriverForNewDelivery,
    userHasRole,
    getDriverNameForStorage,
    allDeliveries
  }));

  const [patientSearch, setPatientSearch] = useState("");
  // Server-side patient hits — the last-resort search source (owner report Oct 31 2026).
  const [serverPatientHits, setServerPatientHits] = useState([]);
  // CROSS-STORE PEEK (owner feature Nov 24 2026): off by default, and reset on
  // every new query — the owner's rule is that the unlock never persists across
  // searches, so "Other Stores" only ever appears for a search that came up empty.
  const [otherStoresUnlocked, setOtherStoresUnlocked] = useState(false);
  const [selectedPatient, setSelectedPatient] = useState(() => (initialPatientId && Array.isArray(patients) ? (patients.find((pt) => pt && pt.id === initialPatientId) || null) : null));
  const [selectedPatientIds, setSelectedPatientIds] = useState(new Set());
  const [isMultiSelectMode, setIsMultiSelectMode] = useState(false);
  const [selectedPickupOption, setSelectedPickupOption] = useState('');
  const [selectedRoutePickup, setSelectedRoutePickup] = useState(null);
  const [pendingRoutePickup, setPendingRoutePickup] = useState(null);
  const [isPickupMode, setIsPickupMode] = useState(defaultToPickupMode);
  // OWNER REPORT (Dec 4 2026): "when I try to edit a delivery that has the ISP
  // or ISD in the patient name or the phrase interstore in the notes it's
  // treating it as an actual interstore edit but yet the delivery ID does not
  // start with ISP or ISD, it starts with a regular DID prefix." Inter-store
  // identity is the ID prefix plus the explicit _interstore_* fields, never free
  // text. A record that carries a patient_id and a DID- id IS a patient
  // delivery, so no caller can force it into the InterStore editor.
  // OWNER RULE (Dec 4 2026): "these interstore drop offs that get created via the
  // dialogue ... that actually has a patient ID should be edited like patients not
  // like interstores." A real inter-store leg is an ISP/ISD container with NO
  // patient_id. The return leg the drop-off dialog creates carries the store's
  // "(ISD)" pseudo-patient, so it is a patient delivery: it edits in the patient
  // form, never in the InterStore form, whatever its id or notes say.
  const _recordIsInterStore = !!delivery && !String(delivery.patient_id || '').trim() && (
    /^IS[PD]-/i.test(String(delivery.delivery_id || ''))
    || !!(delivery._interstore_source_id || delivery._interstore_dest_id || delivery._interstore_stop_type)
  );
  const _patientDelivery = !!delivery && !!delivery.patient_id && !_recordIsInterStore;
  const [isInterStoreMode, setIsInterStoreMode] = useState(!_patientDelivery && (openMode === 'interstore_edit' || openMode === 'interstore_add'));

  // Auto-select "in_transit" status when switching to InterStore mode on a new form,
  // OR when editing an existing interstore that has 'en_route' in the DB (a legacy
  // IDB-FIRST (owner directive Oct 22 2026): boot seeds only the patients
  // referenced by the selected date's deliveries. The patient search needs the
  // full DB — hydrate it from IDB on demand the first time a form opens this
  // session (one read, off the boot path; server not involved).
  const { patients: ctxPatientsForHydration, applyPatientChangesLocally } = useAppData();
  useEffect(() => {
    hydratePatientsFromIdbIfNeeded({ patients: ctxPatientsForHydration, applyPatientChanges: applyPatientChangesLocally }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // artifact from the time interstore deliveries incorrectly defaulted to en_route).
  // The interstore status dropdown only has in_transit / completed, so en_route
  // renders as a blank selection — normalise it to in_transit on form open.
  useEffect(() => {
    if (!isInterStoreMode) return;
    if (!delivery) {
      // New interstore: default to in_transit
      setFormData((prev) => ({ ...prev, status: 'in_transit' }));
    } else if (delivery.status === 'en_route') {
      // Existing interstore with legacy en_route status: coerce to in_transit
      setFormData((prev) => ({ ...prev, status: 'in_transit' }));
    }
  }, [isInterStoreMode, delivery?.id, delivery?.status]); // eslint-disable-line react-hooks/exhaustive-deps

  // Apply the From/To prefill when opening from the InterStore map layer.
  // Only applies for new (add) interstore forms triggered by a marker click.
  useEffect(() => {
    if (!isInterStoreMode || delivery || !interStorePrefill) return;
    const p = interStorePrefill;
    setFormData((prev) => ({
      ...prev,
      _interstore_stop_type: p.mode || prev._interstore_stop_type || 'pickup',
      ...(p.sourceId ? {
        _interstore_source_id: p.sourceId,
        _interstore_source_name: p.sourceName,
        _interstore_source_number: p.sourceNumber,
      } : {}),
      ...(p.destId ? {
        _interstore_dest_id: p.destId,
        _interstore_dest_name: p.destName,
        _interstore_dest_number: p.destNumber,
      } : {}),
      ...(p.storeId ? { store_id: p.storeId } : {}),
    }));
  }, [isInterStoreMode, interStorePrefill]); // eslint-disable-line react-hooks/exhaustive-deps

  // Sync completionTime when InterStore form sets actual_delivery_time directly
  useEffect(() => {
    if (!isInterStoreMode) return;
    const v = formData.actual_delivery_time;
    if (!v) return;
    const timeStr = v.includes('T') ? v.substring(11, 16) : v.substring(0, 5);
    if (timeStr && timeStr !== completionTime) setCompletionTime(timeStr);
  }, [formData.actual_delivery_time, isInterStoreMode]); // eslint-disable-line react-hooks/exhaustive-deps
  const [isInterStoreReady, setIsInterStoreReady] = useState(false);
  const [isCyclingMarkerMode, setIsCyclingMarkerMode] = useState(false);
  const [selectedStoreForPickup, setSelectedStoreForPickup] = useState(null);
  const [isSaving, setIsSaving] = useState(false);
  // ── Auto-commit inactivity timer for Add to Route mode ──
  // After 5 min of no user interaction, if there are staged deliveries,
  // commit any in-progress form entry, then batch-save everything to Pending.
  const INACTIVITY_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
  const lastInteractionRef = useRef(Date.now());
  const autoCommitInProgressRef = useRef(false);
  // Refs to always call the latest versions after state updates
  const handleBatchSaveRef = useRef(null);
  const handleAddToStagingRef = useRef(null);
  const handleUpdateStagedRef = useRef(null);
  const isSavingRef = useRef(false);
  // Countdown ring progress: 1.0 = full time remaining, 0.0 = about to auto-commit
  const [autoCommitProgress, setAutoCommitProgress] = useState(1);
  const [error, setError] = useState(null);
  const [highlightedPatientIndex, setHighlightedPatientIndex] = useState(-1);
  const patientSearchInputRef = useRef(null);
  const codAmountInputRef = useRef(null);
  const barcodeInputRef = useRef(null);
  const addPatientButtonRef = useRef(null);
  const patientNameInputRef = useRef(null);
  const patientAddressInputRef = useRef(null);
  
  const [newPatientMode, setNewPatientMode] = useState(null);
  const [stagedDeliveries, setStagedDeliveries] = useState([]);
  // OWNER REPORT (Nov 3 2026): deleting a projected patient from the staged or
  // pending list must put them straight back in the projections. The form's
  // allDeliveries prop still carries the deleted row until the next server
  // refresh, so every delivery id this form deletes is registered here and the
  // projection builder ignores it as if it were already gone.
  const [locallyDeletedDeliveryIds, setLocallyDeletedDeliveryIds] = useState([]);
  const registerDeletedDeliveryId = useCallback((id) => {
    if (!id) return;
    setLocallyDeletedDeliveryIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
  }, []);
  const [scheduledDriverMap, setScheduledDriverMap] = useState({}); // storeId -> driverId
  // One shared delivery pool for the staged loader, the projection builder and the
  // deleted-row prune (owner video Nov 8 2026: the list rendered correctly and then
  // reverted). They each used a different source, so every pass overwrote the last.
  // The pool is the dashboard slice unioned with the 2-week offline cache.
  const [cachedDeliveryPool, setCachedDeliveryPool] = useState([]);
  const widenedDeliveries = useMemo(() => {
    if (!cachedDeliveryPool.length) return allDeliveries;
    const byId = new Map();
    cachedDeliveryPool.forEach((row) => { if (row && (row.id || row.delivery_id)) byId.set(row.id || row.delivery_id, row); });
    (allDeliveries || []).forEach((row) => { if (row && (row.id || row.delivery_id)) byId.set(row.id || row.delivery_id, row); });
    return Array.from(byId.values());
  }, [cachedDeliveryPool, allDeliveries]);
  // OWNER FIX (Nov 9 2026): this duplicate-check pool used to read the ENTIRE
  // deliveries store on every mount and again on every allDeliveries growth,
  // which is what made the staged/pending list crawl and starved other IDB
  // readers. The pool only needs the form's own date plus future dates, so it
  // now uses the delivery_date index instead of a full-table getAll.
  const poolDate = formData?.delivery_date || delivery?.delivery_date || null;
  useEffect(() => {
    if (delivery) return undefined;
    if (!poolDate) return undefined;
    let alive = true;
    (async () => {
      try {
        const horizon = new Date(`${poolDate}T12:00:00`);
        horizon.setDate(horizon.getDate() + 60);
        const toDate = edmontonTodayKey(horizon);
        const cached = await offlineDB.getDeliveriesByDateRange(poolDate, toDate);
        if (alive && Array.isArray(cached) && cached.length) setCachedDeliveryPool(cached);
      } catch { /* cache unavailable */ }
    })();
    return () => { alive = false; };
  }, [delivery, poolDate, allDeliveries?.length]);
  const scheduledDriverMapRef = useRef({}); // always-current ref for handlePatientSelect closure
  // Slot-specific map of `${storeId}_AM`/`${storeId}_PM` -> scheduled driver display name
  // for slots that have a genuine scheduled driver for that exact slot (per-slot override
  // or enabled store default). Used ONLY for the pickup "Default" badge — NOT driver
  // auto-select (which stays slot-agnostic).
  const [defaultSlotDrivers, setDefaultSlotDrivers] = useState(new Map());
  // Slot -> default driver ID, built with the exact same rule as the "Default" badge
  // (per-slot override, else the store's ENABLED day-of-week default for that slot).
  // Used by pickup mode to auto-check only a driver's real assigned pickups.
  const [defaultSlotDriverIds, setDefaultSlotDriverIds] = useState(new Map());
  const {
    projectedDeliveries,
    setProjectedDeliveries,
    isLoadingPredictions,
    setIsLoadingPredictions,
    fullPredictionListRef,
    handleRefreshProjections,
    blockPredictions,
    unblockPredictions
  } = useDeliveryProjectionManager({
    delivery,
    currentUser,
    stores,
    patients,
    allDeliveries: widenedDeliveries,
    selectedDate: formData.delivery_date,
    stagedDeliveries,
    scheduledDriverMap,
    excludeDeliveryIds: locallyDeletedDeliveryIds
  });
  const [showDayPopup, setShowDayPopup] = useState(false);
  const [activeRecurringType, setActiveRecurringType] = useState(null);
  const [editingStagedId, setEditingStagedId] = useState(null);
  const [completionTime, setCompletionTime] = useState(() => {
    if (delivery?.actual_delivery_time) {
      const _hm = edmontonHHmm(delivery.actual_delivery_time);
      if (_hm) return _hm;
    }
    return edmontonNowHHmm();
  });
  const [showStagedPanel, setShowStagedPanel] = useState(false);
  const [deleteConfirmation, setDeleteConfirmation] = useState({ show: false, staged: null, transferPickupId: null });
  const [isDeletingPending, setIsDeletingPending] = useState(false);
  const [isPatientFormOpen, setIsPatientFormOpen] = useState(false);
  const transferDistanceTokenRef = useRef(0);
  const { deviceType } = useDevice();
  const isMobileDevice = deviceType === 'Mobile';
  const shouldAutoFocusFields = !isMobileDevice || (typeof window !== 'undefined' && typeof window.matchMedia === 'function' && (window.matchMedia('(pointer: fine)').matches || window.matchMedia('(any-pointer: fine)').matches) && (window.matchMedia('(hover: hover)').matches || window.matchMedia('(any-hover: hover)').matches));
  const hasLoadedPending = useRef(false);
  const [isScanning, setIsScanning] = useState(false);
  const [scanMatches, setScanMatches] = useState([]);
  const [showMatchPopup, setShowMatchPopup] = useState(false);
  const [extractedData, setExtractedData] = useState(null);
  const [hasPendingDeletes, setHasPendingDeletes] = useState(false);
  const [allDeletedWerePending, setAllDeletedWerePending] = useState(true);
  const [hasChanges, setHasChanges] = useState(false);
  const [isBatchFormSaving, setBatchFormSaving] = useState(false);
  const [isPayrollLocked, setIsPayrollLocked] = useState(false);
  const [payrollLockMessage, setPayrollLockMessage] = useState(null);
  const [isNewRouteWithZeroStops, setIsNewRouteWithZeroStops] = useState(false);
  const [pickupsAddedCount, setPickupsAddedCount] = useState(0);
  const addedPickupRoutesRef = useRef([]); // each entry: { driverId, deliveryDate, pickup? }
  const addedPickupRecordsRef = useRef([]); // actual created pickup records for dedup in batch save
  const [forceOpenDriverSelectOnLoad, setForceOpenDriverSelectOnLoad] = useState(forceOpenDriverOnLoad);

  // Once a driver has actually been chosen on a new delivery, clear the force-open flag
  // so a later re-render (e.g. the pickup-resolution effect updating puid/store_id) can't
  // re-trigger the driver-select open effect and steal focus back from the barcode field.
  useEffect(() => {
    if (!delivery && formData.driver_id) setForceOpenDriverSelectOnLoad(false);
  }, [delivery, formData.driver_id]);
  const [pidInputValue, setPidInputValue] = useState('');
  const [pidLookupStatus, setPidLookupStatus] = useState(null);
  const originalPidRef = useRef('');
  const autoCreatedPickupsRef = useRef(new Set()), batchSaveLockRef = useRef(false);
  const driverManuallyChangedRef = useRef(false); // true once user explicitly picks a driver
  // OWNER REPORT (Dec 12 2026): the id we resolved automatically for the CURRENT
  // date. An auto driver belongs to that date's schedule, so changing the date
  // must drop it and let the new date resolve its own default.
  const autoAssignedDriverRef = useRef(!delivery ? (formData.driver_id || '') : '');
  // True when the selected date's schedule resolved nobody: prompt the picker.
  const [driverUnresolved, setDriverUnresolved] = useState(false);
  const [statHolidayWarning, setStatHolidayWarning] = useState(null); // holiday name or null
  const statHolidaysRef = useRef(null); // cached holiday list

  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const [isCameraActive, setIsCameraActive] = useState(false);
  const [showCameraOverlay, setShowCameraOverlay] = useState(false);

  const [screenWidth, setScreenWidth] = useState(typeof window !== 'undefined' ? window.innerWidth : 1024);
  const [screenHeight, setScreenHeight] = useState(typeof window !== 'undefined' ? window.innerHeight : 768);
  const formRef = useRef(null);

  const DESKTOP_FORM_WIDTH = 825;
  const useMobileLayout = screenWidth < DESKTOP_FORM_WIDTH;
  const useFullscreen = useMobileLayout && isMobileDevice;

  useEffect(() => {
    const handleResize = () => {
      setScreenWidth(window.innerWidth);
      setScreenHeight(window.innerHeight);
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  useEffect(() => {
    if (delivery || formData.driver_id || driverManuallyChangedRef.current) return;
    const storesToUse = freshStores || stores;
    if (!currentUser || !storesToUse || !drivers || allDrivers.length === 0) return;
    const { driverId: driverIdToSet, driverName: driverNameToSet, allDriversDefault } = resolveDefaultDriverForNewDelivery({
      currentUser,
      stores: storesToUse,
      drivers,
      allDrivers,
      deliveryDate: formData.delivery_date,
      initialDriverId,
      userHasRole,
      getDriverNameForStorage,
      scheduledDriverMap: scheduledDriverMapRef.current,
      allDeliveries: allDeliveries || []
    });
    if (driverIdToSet && driverNameToSet) {
      autoAssignedDriverRef.current = driverIdToSet;
      setDriverUnresolved(false);
      setFormData((prev) => (prev.driver_id === driverIdToSet ? prev : { ...prev, driver_id: driverIdToSet, driver_name: driverNameToSet }));
    } else {
      // The selected date has no schedule driver for this store: leave the field
      // empty and prompt the dispatcher to pick one (owner report Dec 12 2026).
      // Only when the store is knowable: an admin with no store_ids and no store
      // picked yet resolves nothing by design, which is not a missing default.
      autoAssignedDriverRef.current = '';
      const storeKnown = !!formData.store_id || (currentUser.store_ids || []).length > 0;
      // ALL DRIVERS IS NOT A MISSING DEFAULT (owner rule Dec 30 2026): the App
      // Owner's form opens on All Drivers on purpose, so it must not raise the
      // pick-a-driver prompt the way an unresolved store schedule does.
      if (allDriversDefault) setDriverUnresolved(false);
      else if (storeKnown) setDriverUnresolved(true);
    }
  }, [delivery, currentUser, freshStores, stores, drivers, allDrivers, formData.delivery_date, formData.driver_id, scheduledDriverMap]);

  // ── InterStore driver auto-resolution — checks DriverScheduleOverride (via
  // scheduledDriverMap) for the From/To stores so selecting two stores auto-fills
  // the driver instead of forcing manual selection. Prefers the From store's
  // scheduled driver (the pickup origin). Only runs when no driver is set yet and
  // the user hasn't manually changed it, so it never overrides an explicit choice.
  useEffect(() => {
    if (delivery) return;
    if (!isInterStoreMode) return;
    if (formData.driver_id || driverManuallyChangedRef.current) return;
    if (!formData._interstore_source_id || !formData._interstore_dest_id) return;
    const storesToUse = freshStores || stores;
    if (!storesToUse || allDrivers.length === 0) return;
    const { driverId, driverName } = resolveInterStoreDriver({
      formData,
      stores: storesToUse,
      allDrivers,
      scheduledDriverMap: scheduledDriverMapRef.current,
      currentUser,
      getDriverNameForStorage,
      userHasRole,
    });
    if (driverId) {
      setFormData((prev) => (prev.driver_id === driverId ? prev : { ...prev, driver_id: driverId, driver_name: driverName }));
    }
  }, [isInterStoreMode, formData._interstore_source_id, formData._interstore_dest_id, formData.driver_id, formData.delivery_date, freshStores, stores, allDrivers, scheduledDriverMap]);

  // Driver auto-resolution from DriverScheduleOverride for admins & dispatchers is now
  // handled by the initial driver auto-select effect above (line ~318), which calls
  // resolveDefaultDriverForNewDelivery using the pre-built scheduledDriverMap.
  // The old dispatcher-only effect that did its own live query has been removed to
  // avoid redundant API calls and ensure admins with overrides get auto-selected too.

  const isLoadingExistingDelivery = useRef(false);
  const loadedDeliveryIdRef = useRef(null);

  useEffect(() => {
    if (!delivery || !delivery.delivery_date || !delivery.driver_id) return;
    const checkLock = async () => {
      const { isLocked, payrollRecord } = await checkPayrollLock(delivery.delivery_date, delivery.driver_id);
      setIsPayrollLocked(isLocked);
      if (isLocked && payrollRecord) {
        const periodLabel = `${new Date(payrollRecord.pay_period_start).toLocaleDateString()} - ${new Date(payrollRecord.pay_period_end).toLocaleDateString()}`;
        setPayrollLockMessage(`This delivery is locked. Payroll for ${periodLabel} has been finalized.`);
      } else {
        setPayrollLockMessage(null);
      }
    };
    checkLock();
  }, [delivery?.id, delivery?.delivery_date, delivery?.driver_id]);

  useEffect(() => {
    if (!delivery?.id) return;
    const handlePatientUpdated = (event) => {
      const { patientId, updates } = event.detail || {};
      if (patientId !== delivery.patient_id) return;
      setFormData(prev => ({ ...prev, patient_name: updates.full_name || prev.patient_name, patient_phone: updates.phone || prev.patient_phone, patient_phone_secondary: updates.phone_secondary !== undefined ? (updates.phone_secondary || '') : prev.patient_phone_secondary, unit_number: updates.unit_number || prev.unit_number, delivery_instructions: updates.notes || prev.delivery_instructions,
        ...(updates.time_window_start !== undefined ? { time_window_start: updates.time_window_start || '' } : {}),
        ...(updates.time_window_end !== undefined ? { time_window_end: updates.time_window_end || '' } : {}),
        mailbox_ok: updates.mailbox_ok !== undefined ? updates.mailbox_ok : prev.mailbox_ok, call_upon_arrival: updates.call_upon_arrival !== undefined ? updates.call_upon_arrival : prev.call_upon_arrival, ring_bell: updates.ring_bell !== undefined ? updates.ring_bell : prev.ring_bell, dont_ring_bell: updates.dont_ring_bell !== undefined ? updates.dont_ring_bell : prev.dont_ring_bell, back_door: updates.back_door !== undefined ? updates.back_door : prev.back_door, care_pros: updates.care_pros !== undefined ? updates.care_pros : prev.care_pros, cp_name: updates.cp_name !== undefined ? updates.cp_name : prev.cp_name, /* cp_envelopes intentionally NOT synced from patient updates — per-delivery envelope count is independent of the patient's default once a delivery exists (owner rule Sep 23 2026) */ signature_needed: updates.signature_needed !== undefined ? updates.signature_needed : prev.signature_needed, recurring: updates.recurring !== undefined ? updates.recurring : prev.recurring, recurring_daily: updates.recurring_daily !== undefined ? updates.recurring_daily : prev.recurring_daily, recurring_weekly_mon: updates.recurring_weekly_mon !== undefined ? updates.recurring_weekly_mon : prev.recurring_weekly_mon, recurring_weekly_tue: updates.recurring_weekly_tue !== undefined ? updates.recurring_weekly_tue : prev.recurring_weekly_tue, recurring_weekly_wed: updates.recurring_weekly_wed !== undefined ? updates.recurring_weekly_wed : prev.recurring_weekly_wed, recurring_weekly_thu: updates.recurring_weekly_thu !== undefined ? updates.recurring_weekly_thu : prev.recurring_weekly_thu, recurring_weekly_fri: updates.recurring_weekly_fri !== undefined ? updates.recurring_weekly_fri : prev.recurring_weekly_fri, recurring_weekly_sat: updates.recurring_weekly_sat !== undefined ? updates.recurring_weekly_sat : prev.recurring_weekly_sat, recurring_weekly_sun: updates.recurring_weekly_sun !== undefined ? updates.recurring_weekly_sun : prev.recurring_weekly_sun, recurring_biweekly: updates.recurring_biweekly !== undefined ? updates.recurring_biweekly : prev.recurring_biweekly, recurring_weekly_x4: updates.recurring_weekly_x4 !== undefined ? updates.recurring_weekly_x4 : prev.recurring_weekly_x4, recurring_monthly: updates.recurring_monthly !== undefined ? updates.recurring_monthly : prev.recurring_monthly, recurring_bimonthly: updates.recurring_bimonthly !== undefined ? updates.recurring_bimonthly : prev.recurring_bimonthly }));
    };
    const unsubscribeDelivery = base44.entities.Delivery.subscribe((event) => {
      const changedId = event?.id || event?.data?.id;
      if (changedId !== delivery.id) return;
      if (event?.type === 'delete') return onCancel?.();
      const d = event?.data; if (!d) return;
      const livePatient = delivery.patient_id ? patients?.find((p) => p && p.id === delivery.patient_id) : null;
      const isTransitioned = ['in_transit', 'en_route', 'completed', 'failed', 'cancelled'].includes(d.status);
      const canonicalTimeStart = d.delivery_time_start || (!isTransitioned ? livePatient?.time_window_start : '') || '';
      const canonicalTimeEnd = d.delivery_time_end || (!isTransitioned ? livePatient?.time_window_end : '') || '';
      setFormData(prev => {
        // Only let a live update move Status if the user hasn't edited it away
        // from the last known-safe server value in this open form. Otherwise an
        // unrelated background write to this delivery (route repair, sync pass,
        // etc.) would rebroadcast the old committed status and silently revert
        // the user's unsaved dropdown change.
        const statusIsUnedited = prev.status === baselineStatusRef.current;
        const nextStatus = statusIsUnedited ? (d.status || prev.status) : prev.status;
        if (statusIsUnedited) baselineStatusRef.current = nextStatus;
        // Date + window fields get the SAME unedited-guard: accept the live value
        // only while the form still shows the last known server value. Without
        // this, a mid-edit broadcast reverted the user's date change back to the
        // old server date before save ("moved my last stop to tomorrow — the
        // date did not save", Oct 1 2026) while the window edit landed fine.
        const dateIsUnedited = prev.delivery_date === baselineDateRef.current;
        const nextDate = dateIsUnedited ? (d.delivery_date || prev.delivery_date) : prev.delivery_date;
        if (dateIsUnedited && nextDate !== baselineDateRef.current) baselineDateRef.current = nextDate;
        const startIsUnedited = prev.delivery_time_start === baselineWindowStartRef.current;
        const nextStart = startIsUnedited ? (canonicalTimeStart || prev.delivery_time_start) : prev.delivery_time_start;
        if (startIsUnedited && nextStart !== baselineWindowStartRef.current) baselineWindowStartRef.current = nextStart;
        const endIsUnedited = prev.delivery_time_end === baselineWindowEndRef.current;
        const nextEnd = endIsUnedited ? (canonicalTimeEnd || prev.delivery_time_end) : prev.delivery_time_end;
        if (endIsUnedited && nextEnd !== baselineWindowEndRef.current) baselineWindowEndRef.current = nextEnd;
        return { ...prev, delivery_date: nextDate, delivery_time_start: nextStart, delivery_time_end: nextEnd, delivery_time_eta: d.delivery_time_eta || '', arrival_time: d.arrival_time || '', actual_delivery_time: d.actual_delivery_time || '', status: nextStatus, driver_name: d.driver_name || '', driver_id: d.driver_id || '', prescription_number: d.prescription_number || '', delivery_instructions: d.delivery_instructions || prev.delivery_instructions, delivery_notes: d.delivery_notes || '', cod_total_amount_required: d.cod_total_amount_required ? d.cod_total_amount_required * 100 : 0, cod_card_spend_expected: d.cod_card_spend_expected !== false, cod_payments: d.cod_payments || [], cod_payment_type: d.cod_payment_type || 'No Payment', cod_amount: d.cod_amount || '', tracking_number: d.tracking_number || '', stop_id: d.stop_id || '', puid: d.puid || '', store_phone: stores?.find((s) => s && s.id === d.store_id)?.phone || d.store_phone || '', store_id: d.store_id || '', ampm_deliveries: d.ampm_deliveries || null, signature_needed: d.signature_needed || false, fridge_item: d.fridge_item || false, oversized: d.oversized || false, dmr_pickup: d.dmr_pickup || false, after_hours_pickup: d.after_hours_pickup || false, no_charge: d.no_charge || false, extra_time: d.extra_time || 0, barcode_values: d.barcode_values || [], receipt_barcode_values: d.receipt_barcode_values || [], paid_km_override: d.paid_km_override ?? null };
      });
      if (d.actual_delivery_time) { const _hm = edmontonHHmm(d.actual_delivery_time); if (_hm) setCompletionTime(_hm); }
    });
    window.addEventListener('patientUpdated', handlePatientUpdated);
    return () => { window.removeEventListener('patientUpdated', handlePatientUpdated); unsubscribeDelivery?.(); };
  }, [delivery?.id, delivery?.patient_id, stores]);

  useEffect(() => {
    if (delivery) {
      if (loadedDeliveryIdRef.current === delivery.id) return;
      loadedDeliveryIdRef.current = delivery.id;
      isLoadingExistingDelivery.current = true;
      const patient = delivery.patient_id ? patients?.find((p) => p && p.id === delivery.patient_id) : null;
      let finalStoreId = delivery.store_id || "";
      let finalAmpm = delivery.ampm_deliveries || null;
      if (delivery.patient_id && delivery.puid && allDeliveries) {
        const parentPickup = allDeliveries.find((d) => d && !d.patient_id && d.stop_id === delivery.puid);
        if (parentPickup) {
          // The delivery's own store_id is authoritative — only fall back to the parent
          // pickup's store_id when the delivery record is missing its own (e.g. legacy
          // data or a partial IDB write that lost the field). Inheriting the pickup's
          // store_id when the delivery already has its own would silently reassign the
          // stop on the next save.
          finalStoreId = delivery.store_id || parentPickup.store_id || "";
          finalAmpm = delivery.ampm_deliveries || parentPickup.ampm_deliveries || null;
        }
      }
      setFormData({
        patient_id: delivery.patient_id || "", delivery_date: delivery.delivery_date || format(new Date(), 'yyyy-MM-dd'),
        delivery_time_start: delivery.delivery_time_start || (!['in_transit', 'en_route', 'completed', 'failed', 'cancelled'].includes(delivery.status) ? patient?.time_window_start : "") || "", delivery_time_end: delivery.delivery_time_end || (!['in_transit', 'en_route', 'completed', 'failed', 'cancelled'].includes(delivery.status) ? patient?.time_window_end : "") || "", 
        arrival_time: delivery.arrival_time ? (delivery.arrival_time.includes('T') ? delivery.arrival_time.substring(11, 16) : delivery.arrival_time) : "",
        time_window_start: patient?.time_window_start || delivery.time_window_start || "", time_window_end: patient?.time_window_end || delivery.time_window_end || "",
        status: (() => {
          const raw = delivery.status || 'Ready For Pickup';
          // Interstore deliveries (ISP-/ISD-) only have in_transit/completed as valid statuses.
          // If the DB has 'en_route' (legacy write bug), normalize it to 'in_transit' immediately
          // so the Select shows a valid value instead of rendering blank.
          const resolved = (isInterStoreDelivery(delivery.delivery_id) && raw === 'en_route') ? 'in_transit' : raw;
          baselineStatusRef.current = resolved;
          baselineDateRef.current = delivery.delivery_date || null;
          baselineWindowStartRef.current = delivery.delivery_time_start || null;
          baselineWindowEndRef.current = delivery.delivery_time_end || null;
          return resolved;
        })(), driver_name: delivery.driver_name || '', driver_id: delivery.driver_id || '',
        prescription_number: delivery.prescription_number || "", delivery_instructions: patient?.notes || delivery.delivery_instructions || "",
        delivery_notes: delivery.delivery_notes || "", cod_total_amount_required: delivery.cod_total_amount_required ? delivery.cod_total_amount_required * 100 : 0,
        cod_payments: delivery.cod_payments || [], cod_payment_type: delivery.cod_payment_type || "No Payment", cod_amount: delivery.cod_amount || "",
        tracking_number: delivery.tracking_number || "", delivery_stop_id: delivery.delivery_stop_id || "", stop_id: delivery.stop_id || "", puid: delivery.puid || "",
        patient_name: patient?.full_name || delivery.patient_name || "", patient_phone: patient?.phone || delivery.patient_phone || "",
        patient_email: patient?.email || delivery.patient_email || "",
        patient_phone_secondary: patient?.phone_secondary || "", unit_number: patient?.unit_number || delivery.unit_number || "",
        store_phone: stores?.find((s) => s && s.id === finalStoreId)?.phone || delivery.store_phone || "", store_id: finalStoreId, ampm_deliveries: finalAmpm,
        mailbox_ok: patient?.mailbox_ok !== undefined && patient?.mailbox_ok !== null ? patient.mailbox_ok : (delivery.mailbox_ok || false),
        call_upon_arrival: patient?.call_upon_arrival !== undefined && patient?.call_upon_arrival !== null ? patient.call_upon_arrival : (delivery.call_upon_arrival || false),
        ring_bell: patient?.ring_bell !== undefined && patient?.ring_bell !== null ? patient.ring_bell : (delivery.ring_bell || false),
        dont_ring_bell: patient?.dont_ring_bell !== undefined && patient?.dont_ring_bell !== null ? patient.dont_ring_bell : (delivery.dont_ring_bell || false),
        back_door: patient?.back_door !== undefined && patient?.back_door !== null ? patient.back_door : (delivery.back_door || false),
        care_pros: patient?.care_pros !== undefined && patient?.care_pros !== null ? patient.care_pros : (delivery.care_pros || false),
        cp_name: patient?.cp_name !== undefined && patient?.cp_name !== null ? patient.cp_name : (delivery.cp_name || ''),
        // Per-delivery envelope count is authoritative once a delivery exists — it must
        // NOT be re-derived from the patient's default every time the form loads (owner
        // rule Sep 23 2026). Patient default only fills in for legacy deliveries that
        // predate per-delivery storage (cp_envelopes truly undefined/null on the record).
        cp_envelopes: delivery.cp_envelopes !== undefined && delivery.cp_envelopes !== null ? delivery.cp_envelopes : (patient?.cp_envelopes || 0),
        signature_needed: delivery.signature_needed || false, fridge_item: delivery.fridge_item || false, oversized: delivery.oversized || false, dmr_pickup: delivery.dmr_pickup || false,
        after_hours_pickup: delivery.after_hours_pickup || false, no_charge: delivery.no_charge || false, extra_time: delivery.extra_time || 0,
        // Square card badge: absent on older rows reads as Card Spend (the default).
        cod_card_spend_expected: delivery.cod_card_spend_expected !== false,
        barcode_values: delivery.barcode_values || [], receipt_barcode_values: delivery.receipt_barcode_values || [],
        transport_mode: delivery.transport_mode || delivery.finished_leg_transport_mode || 'driving',
        finished_leg_transport_mode: delivery.transport_mode || delivery.finished_leg_transport_mode || 'driving',
        recurring: patient?.recurring || false, recurring_daily: patient?.recurring_daily || false,
        recurring_weekly_mon: patient?.recurring_weekly_mon || false, recurring_weekly_tue: patient?.recurring_weekly_tue || false,
        recurring_weekly_wed: patient?.recurring_weekly_wed || false, recurring_weekly_thu: patient?.recurring_weekly_thu || false,
        recurring_weekly_fri: patient?.recurring_weekly_fri || false, recurring_weekly_sat: patient?.recurring_weekly_sat || false,
        recurring_weekly_sun: patient?.recurring_weekly_sun || false, recurring_biweekly: patient?.recurring_biweekly || false,
        recurring_weekly_x4: patient?.recurring_weekly_x4 || false, recurring_monthly: patient?.recurring_monthly || false,
        recurring_bimonthly: patient?.recurring_bimonthly || false, paid_km_override: delivery.paid_km_override ?? null,
        is_cycling_marker: delivery.is_cycling_marker || false,
        cycling_latitude: delivery.cycling_latitude ?? null, cycling_longitude: delivery.cycling_longitude ?? null,
        actual_delivery_time: delivery.actual_delivery_time || '',
        // InterStore fields — pre-populate so the edit form shows the correct From/To stores
        // These may already be saved on the delivery, or will be resolved from delivery_id phones below
        _interstore_source_id: delivery._interstore_source_id || '',
        _interstore_source_name: delivery._interstore_source_name || '',
        _interstore_source_number: delivery._interstore_source_number || '',
        _interstore_dest_id: delivery._interstore_dest_id || '',
        _interstore_dest_name: delivery._interstore_dest_name || '',
        _interstore_dest_number: delivery._interstore_dest_number || '',
        _interstore_distance_km: delivery.estimated_distance_km ?? null,
        _interstore_notes: '', // notes are baked into delivery_notes; leave blank on edit
        _interstore_resolving: !delivery._interstore_source_id && !delivery._interstore_dest_id, // flag while async lookup is running
        _interstore_stop_type: getInterStoreKindOf(delivery) === 'ISP' ? 'pickup' : 'dropoff',
      });
      // OWNER REPORT Nov 16 2026: "even when I try to edit the marker it's editing it as
      // though it's a pickup and not an interstore." A recreated InterStore drop-off is
      // saved with a plain DID- delivery_id, so the prefix-only test said "pickup". Use the
      // record-level detector so any InterStore stop opens the InterStore editor.
      const _interStoreKindOnOpen = getInterStoreKindOf(delivery);
      // OWNER REPORT (Dec 15 2026, Robert): the auto-created return leg for a
      // Rexall -> Shoppers pickup is a PATIENT drop-off — patient_id is the
      // destination store's "(ISD)" pseudo-patient (Callingwood(ISD)) and the id
      // is a plain DID-. Its notes carry the "InterStore Drop-off" label the
      // return dialog writes, so the notes-based detector reported ISD and this
      // effect forced the InterStore editor over the patient editor EVERY time he
      // opened it. A record that carries a patient_id is a patient delivery and
      // edits in the patient form, which is exactly what _recordIsInterStore
      // above already rules. The Nov 16 2026 case this line was added for (a
      // recreated drop-off with NO patient at all) still opens the InterStore
      // editor, because that one has no patient_id.
      const _hasPatientOnRecord = !!String(delivery.patient_id || '').trim();
      const _interStoreEditOnOpen = !!_interStoreKindOnOpen && !_hasPatientOnRecord;
      // OWNER REPORT (Dec 15 2026, Robert, second pass): "Now that interstore drop
      // off of mine is opening up an editing like a store pickup instead of the
      // patient ID for the Collingwood ISD." A record that carries a patient_id is
      // a patient delivery, full stop: it can never open as a store pickup or as the
      // InterStore editor, whatever its notes say and whatever openMode the caller
      // passed. And when the patient row is not in the `patients` array this form is
      // handed (that array is seeded per selected date, so a stop on another day's
      // route can arrive without it) the patient box came up empty, which reads as a
      // store pickup. Resolve the row by id instead — IDB first, then the API.
      if (_hasPatientOnRecord) {
        setIsPickupMode(false);
        setIsInterStoreMode(false);
      } else {
        setIsPickupMode(!_interStoreKindOnOpen);
        if (_interStoreEditOnOpen) setIsInterStoreMode(true);
      }
      if (_interStoreKindOnOpen || (_hasPatientOnRecord && !patient)) {
        console.warn(`[DeliveryForm] open ${delivery.id} id=${delivery.delivery_id || '-'} patient_id=${delivery.patient_id || 'none'} kind=${_interStoreKindOnOpen || 'none'} patientInList=${!!patient} openMode=${openMode || '-'}`);
      }
      if (!patient && _hasPatientOnRecord) {
        (async () => {
          let row = null;
          try { row = await offlineDB.getById(offlineDB.STORES.PATIENTS, delivery.patient_id); } catch (_) { /* fall through to API */ }
          if (!row) {
            try {
              const rows = await base44.entities.Patient.filter({ id: delivery.patient_id });
              row = Array.isArray(rows) ? rows[0] : null;
            } catch (_) { /* non-critical */ }
          }
          if (!row) {
            console.warn(`[DeliveryForm] patient ${delivery.patient_id} could not be resolved for delivery ${delivery.id}`);
            return;
          }
          setSelectedPatient((prev) => prev || row);
          setFormData((prev) => ({
            ...prev,
            patient_id: prev.patient_id || row.id,
            patient_name: prev.patient_name || row.full_name || '',
            patient_phone: prev.patient_phone || row.phone || '',
            patient_email: prev.patient_email || row.email || '',
            patient_phone_secondary: prev.patient_phone_secondary || row.phone_secondary || '',
            unit_number: prev.unit_number || row.unit_number || '',
            time_window_start: prev.time_window_start || row.time_window_start || '',
            time_window_end: prev.time_window_end || row.time_window_end || '',
          }));
        })();
      }
      if (patient) {
        setSelectedPatient(patient);
        const initialPid = patient?.patient_id || '';
        setPidInputValue(initialPid);
        originalPidRef.current = initialPid;
        setPidLookupStatus(null);
      }
      setTimeout(() => { isLoadingExistingDelivery.current = false; }, 500);
    }
  }, [delivery?.id]);

  const hasFormData = useMemo(() => !!(
  formData.patient_id || formData.patient_name || formData.patient_phone ||
  formData.unit_number || formData.delivery_notes || formData.prescription_number ||
  formData.cod_total_amount_required > 0 || formData.recurring),
  [formData]);

  const buttonState = useMemo(() => {
    if (delivery) return 'update';
    if (editingStagedId) return 'updateStaged';
    if (!isInterStoreMode && (stagedDeliveries.length > 0 || hasPendingDeletes) && !hasFormData && !(isPickupMode && !delivery && (selectedPickupOption || formData.store_id || formData.delivery_notes || formData.after_hours_pickup))) return 'done';
    if (!isInterStoreMode && isPickupMode && pickupsAddedCount > 0 && !hasFormData) return 'done';
    return 'add';
  }, [openMode, delivery, editingStagedId, stagedDeliveries.length, hasFormData, hasPendingDeletes, isPickupMode, isInterStoreMode, selectedPickupOption, formData.store_id, formData.delivery_notes, formData.after_hours_pickup, pickupsAddedCount]);

  const cancelButtonState = useMemo(() => (hasFormData || !!editingStagedId) ? 'clear' : 'cancel', [hasFormData, editingStagedId]);
  const isCompletionStatus = useMemo(() => ['completed', 'cancelled', 'failed', 'returned'].includes(formData.status), [formData.status]);
  const isFormLockedByPayroll = useMemo(() => {
    if (!delivery || !isPayrollLocked) return false;
    if (currentUser && userHasRole(currentUser, 'admin')) return false;
    return true;
  }, [delivery, isPayrollLocked, currentUser]);

  useEffect(() => {
    if (delivery && isCompletionStatus && !delivery.actual_delivery_time) {
      setCompletionTime(edmontonNowHHmm());
    }
  }, [formData.status, delivery, isCompletionStatus]);

  // In Add-to-Route mode, the detail section (notes, options, COD, patient address, etc.)
  // must stay disabled until a patient is selected — Pickup and InterStore sub-modes have
  // their own fields and don't need a patient, so they're excluded here.
  const isPatientSelectionRequired = !isPickupMode && !isInterStoreMode && !delivery;
  const isFormDisabled = isPatientSelectionRequired && !selectedPatient && !editingStagedId;

  const selectedDateObj = useMemo(() => {
    if (!formData.delivery_date) return null;
    try { return new Date(formData.delivery_date + 'T00:00:00'); } catch (error) { return null; }
  }, [formData.delivery_date]);

  const availableStores = useMemo(() => {
    const storesToUse = freshStores || stores;
    if (!storesToUse || !Array.isArray(storesToUse)) return [];
    let relevantStores = storesToUse;
    if (!isPickupMode && !delivery) {
      const patientToCheck = selectedPatient || (formData.patient_id && patients ? patients.find((p) => p && p.id === formData.patient_id) : null);
      if (patientToCheck && patientToCheck.store_id) {
        const patientStore = storesToUse.find((s) => s && s.id === patientToCheck.store_id);
        if (!patientStore) return [];
        const officialOptions = sortStores(expandStoresForTimeSlots({ stores: [patientStore], deliveryDate: formData.delivery_date }));
        return getStorePickupOptions({ store: patientStore, allDeliveries, stagedDeliveries, driverId: formData.driver_id, deliveryDate: formData.delivery_date, officialStoreOptions: officialOptions });
      }
      if (userHasRole(currentUser, 'dispatcher')) {
        const dispatcherStoreIds = currentUser.store_ids || [];
        relevantStores = stores.filter((s) => s && dispatcherStoreIds.includes(s.id));
      }
    } else if (isPickupMode) {
      if (userHasRole(currentUser, 'admin')) { relevantStores = storesToUse; }
      else if (userHasRole(currentUser, 'dispatcher')) { const dispatcherStoreIds = currentUser.store_ids || []; relevantStores = storesToUse.filter((s) => s && dispatcherStoreIds.includes(s.id)); }
    } else if (delivery) {
      // EDITING an existing record: build the full pickup option list (existing pickup
      // records with their live times + create-new slot variants) instead of only slot
      // variants — previously manually-created pickups were invisible when re-assigning
      // an existing delivery, leaving dead/cancelled pickups as the only attach targets.
      const editedPatient = formData.patient_id && patients ? patients.find((p) => p && p.id === formData.patient_id) : null;
      const scopeStoreId = formData.store_id || editedPatient?.store_id;
      const scopeStore = scopeStoreId ? storesToUse.find((s) => s && s.id === scopeStoreId) : null;
      const dispatcherStoreIds = userHasRole(currentUser, 'dispatcher') ? (currentUser.store_ids || []) : null;
      if (scopeStore && (!dispatcherStoreIds || dispatcherStoreIds.includes(scopeStore.id))) {
        // Store re-assignment (Sep 23 2026): when a patient was moved to a different
        // store, their existing delivery still points at the old one. Offer BOTH the
        // delivery's current store AND the patient's newly assigned store in the
        // dropdown so the delivery can be re-assigned from the form — previously the
        // edit dropdown only listed the delivery's own store, forcing a manual DB edit.
        const scopedStores = [scopeStore];
        const editedPatientStoreId = editedPatient?.store_id;
        if (editedPatientStoreId && editedPatientStoreId !== scopeStore.id) {
          const editedPatientStore = storesToUse.find((st) => st && st.id === editedPatientStoreId);
          if (editedPatientStore && (!dispatcherStoreIds || dispatcherStoreIds.includes(editedPatientStore.id))) {
            scopedStores.push(editedPatientStore);
          }
        }
        return sortStores(scopedStores.flatMap((scopedStore) => getStorePickupOptions({
          store: scopedStore,
          allDeliveries,
          stagedDeliveries,
          driverId: formData.driver_id,
          deliveryDate: formData.delivery_date,
          officialStoreOptions: sortStores(expandStoresForTimeSlots({ stores: [scopedStore], deliveryDate: formData.delivery_date }))
        })));
      }
      if (userHasRole(currentUser, 'admin')) { relevantStores = storesToUse; }
      else if (editedPatient && editedPatient.store_id) { const patientStore = storesToUse.find((s) => s && s.id === editedPatient.store_id); relevantStores = patientStore ? [patientStore] : storesToUse; }
      if (userHasRole(currentUser, 'dispatcher')) { const storeIds = currentUser.store_ids || []; relevantStores = relevantStores.filter((s) => s && storeIds.includes(s.id)); }
    }
    const expandedStores = expandStoresForTimeSlots({ stores: relevantStores, deliveryDate: formData.delivery_date });

    // CRITICAL: When editing an existing pickup/delivery, the form may carry an
    // AM/PM slot for a store that has no scheduled driver for that slot on this
    // day-of-week (e.g. a manually-created PM pickup on a day with no PM driver).
    // expandStoresForTimeSlots only emits slot variants for slots that have a
    // driver — so without this guard the "Pickup Store" dropdown has no option
    // matching formData.store_id + formData.ampm_deliveries and renders blank,
    // silently dropping the store assignment. Force-include the form's slot
    // variant so the store + AM/PM stays populated and selected for edits.
    if (delivery && formData.store_id && formData.ampm_deliveries) {
      const slotVariantId = `${formData.store_id}_${formData.ampm_deliveries}`;
      const alreadyHasVariant = expandedStores.some((s) => s && s.id === slotVariantId);
      if (!alreadyHasVariant) {
        const baseStore = (storesToUse || []).find((s) => s && s.id === formData.store_id);
        if (baseStore) {
          expandedStores.push({
            ...baseStore,
            id: slotVariantId,
            name: `${baseStore.name} [${formData.ampm_deliveries}]`,
            _originalStoreId: baseStore.id,
            _timeSlot: formData.ampm_deliveries
          });
        }
      }
    }

    return sortStores(expandedStores);
  }, [freshStores, stores, isPickupMode, formData.patient_id, formData.driver_id, formData.delivery_date, formData.store_id, formData.ampm_deliveries, patients, currentUser, selectedPatient, delivery, allDeliveries, stagedDeliveries]);

  // OWNER SPEC (Dec 7 2026): the moment Add to Route opens for anyone who is not a
  // dispatcher, locate the user ONCE and work out which store they are standing at or
  // nearest to. That store leads every search in this form (its patients are listed
  // first) and it is the store the Add New Patient form opens on, so a driver at a
  // counter never has to pick the store by hand. Dispatchers are exempt: they work
  // across stores by design and already search their own store list.
  const [nearestStoreId, setNearestStoreId] = useState(null);
  const nearestStoreResolvedRef = useRef(false);
  useEffect(() => {
    if (!currentUser || nearestStoreResolvedRef.current) return;
    // OWNER CORRECTION (Dec 7 2026): the App Owner's own account carries the
    // dispatcher role, so skipping every dispatcher skipped HIM — no lookup ran, no
    // log line appeared, no store was picked and the Add New Patient store stayed
    // blank. Only a PURE dispatcher (no admin, no driver) is exempt now.
    if (userHasRole(currentUser, 'dispatcher') && !userHasRole(currentUser, 'admin') && !userHasRole(currentUser, 'driver')) {
      nearestStoreResolvedRef.current = true;
      return;
    }
    if (!stores || stores.length === 0) return; // wait for the store list before asking for a fix
    nearestStoreResolvedRef.current = true;
    let cancelled = false;
    // OWNER RULE (Dec 7 2026): this is a RADIUS match, not a nearest-store match. A
    // store only counts when the driver is within STORE_MATCH_RADIUS_M of that store's
    // own coordinates. Standing nowhere near any store opts NO store in, and the
    // search then keeps its normal store order instead of leading with a far-away one.
    // Radius shared with the Add New Patient form (defaultStoreResolver).
    // OWNER REPORT (Dec 8 2026): parked at Beverly (0.2 m from the store, well inside the
    // 150 m radius) the Add New Patient form still opened with the store blank. The only
    // fix this form ever asked for was one navigator.geolocation call with a 6 s timeout;
    // on a cold form that can come back empty or land after the driver has already tapped
    // Add New Patient, and then no store is opted in at all. The live GPS tracker is
    // already running and holds the position it is using for breadcrumbs, so read that
    // first and keep the one-shot request as the fallback.
    // OWNER REPORT (Dec 11 2026): standing at Hamptons the Add New Patient store
    // still opened blank. A driver who is NOT MOVING gets no fresh tracker fixes
    // (Chrome throttles watchPosition), so the 5 minute cut-off threw away a fix
    // that was still exactly right, fell through to the 6 s one-shot, and the store
    // resolved after the driver had already tapped Add New Patient. A stationary
    // fix stays usable; the 150 m radius is what decides, not the stopwatch.
    const STORE_FIX_MAX_AGE_MS = 30 * 60 * 1000;
    const trackerFix = () => {
      try {
        const cached = locationTracker?.getCachedPosition?.();
        if (!cached) return null;
        const lat = Number(cached.latitude);
        const lng = Number(cached.longitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
        const ts = Number(cached.timestamp);
        if (Number.isFinite(ts) && ts > 1e12 && Date.now() - ts > STORE_FIX_MAX_AGE_MS) return null;
        return { lat, lng, accuracy: Number(cached.accuracy) || 0, source: 'tracker' };
      } catch (_) { return null; }
    };

    const settle = (lat, lng, accuracy, source) => {
      if (cancelled) return;
      const latN = Number(lat); const lngN = Number(lng);
      if (!Number.isFinite(latN) || !Number.isFinite(lngN)) return;
      let best = null; let bestM = Infinity;
      (stores || []).forEach((st) => {
        if (!st || st.latitude == null || st.longitude == null) return;
        const km = calculateDistance(latN, lngN, Number(st.latitude), Number(st.longitude));
        if (km == null) return;
        const metres = km * 1000;
        if (metres < bestM) { bestM = metres; best = st; }
      });
      if (!best) return;
      const label = best.abbreviation || best.name || best.id;
      if (bestM > STORE_MATCH_RADIUS_M) {
        setNearestStoreId(null);
        const line = `[DeliveryForm] no store within ${STORE_MATCH_RADIUS_M} m (closest ${label} at ${bestM.toFixed(0)} m, fix accuracy ${Math.round(Number(accuracy) || 0)} m, source ${source || '?'}) — no store opted in`;
        console.log(line);
        // console.log never reaches the server log, which is why the blank store could not
        // be traced from the phone. This one line per form open makes the decision visible.
        try { remoteLogger.warn(line); } catch (_) { /* logging must never break the form */ }
        return;
      }
      setNearestStoreId(best.id);
      const okLine = `[DeliveryForm] inside ${label} radius: ${bestM.toFixed(0)} m (fix accuracy ${Math.round(Number(accuracy) || 0)} m, source ${source || '?'})`;
      console.log(okLine);
      try { remoteLogger.warn(okLine); } catch (_) { /* ignore */ }
    };
    // OWNER RULE (Dec 7 2026): if the fix is unavailable, no store is opted in either.
    // Guessing a store is what put far-away patients at the top in the first place.
    const fallback = (why) => {
      if (cancelled) return;
      setNearestStoreId(null);
      const line = `[DeliveryForm] no location fix (${why || 'unknown'}) — no store opted in`;
      console.log(line);
      try { remoteLogger.warn(line); } catch (_) { /* ignore */ }
    };
    // 1. The tracker already knows where the phone is (this is the fix breadcrumbs use).
    const cached = trackerFix();
    if (cached) {
      settle(cached.lat, cached.lng, cached.accuracy, 'tracker');
      return () => { cancelled = true; };
    }
    // 2. The AppUser record holds the last position the tracker uploaded
    //    (current_latitude / current_longitude, stamped location_updated_at). It is
    //    already on the device, so the store is known on the first frame instead of
    //    after a 6 s round trip the driver can out-run.
    const appUser = readAppUserFix(currentUser);
    if (appUser) {
      settle(appUser.lat, appUser.lng, 0, appUser.source);
      return () => { cancelled = true; };
    }
    // 3. No usable tracker fix yet: ask the platform once.
    if (typeof navigator === 'undefined' || !navigator.geolocation) { fallback('geolocation unavailable'); return () => { cancelled = true; }; }
    navigator.geolocation.getCurrentPosition(
      (pos) => settle(pos?.coords?.latitude, pos?.coords?.longitude, pos?.coords?.accuracy, 'geolocation'),
      (err) => {
        // 4. The one-shot failed (timeout / denied / unavailable). Re-check the tracker
        //    before giving up: it may have landed a fix while the request was running.
        const late = trackerFix();
        if (late) { settle(late.lat, late.lng, late.accuracy, 'tracker-late'); return; }
        fallback(`geolocation error ${err?.code ?? '?'}`);
      },
      { enableHighAccuracy: true, timeout: 6000, maximumAge: 60000 }
    );
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentUser, stores]);

  // OWNER SPEC (Dec 7 2026, corrected 8:40 PM): the wording is the SELECTED DRIVER's
  // next stop, not the logged-in user's. The stop being added belongs to that driver's
  // route, so if THEIR next stop is a store pickup, that pickup's store outranks the
  // GPS radius match: the search leads with that store's patients and the Add New
  // Patient form opens on it. For a driver the selected driver is themselves.
  // Pickup identity mirrors clientRouteEngine's isPickupRecord: no patient_id and not
  // an inter-store leg.
  const targetDriverId = formData?.driver_id
    || initialDriverId
    || (userHasRole(currentUser, 'driver') ? currentUser?.id : null)
    || null;
  const nextPickupStoreId = useMemo(() => {
    if (!targetDriverId || !Array.isArray(allDeliveries)) return null;
    const isPickupRecord = (d) => !String(d.patient_id || '').trim() && !isInterStoreRecord(d);
    const active = allDeliveries.filter((d) => d && d.driver_id === targetDriverId
      && !['completed', 'failed', 'cancelled'].includes(String(d.status || '')));
    const next = active.find((d) => d.isNextDelivery);
    if (next) {
      // The flag is authoritative when it is here: if their next stop is a patient
      // delivery, no pickup store is opted in.
      if (!next.store_id) return null;
      return isPickupRecord(next) ? next.store_id : null;
    }
    // OWNER REPORT (Dec 23 2026): "we are losing the auto store name pick again when
    // the Add New Patient form opens from the Add To Route form." On a shell that holds
    // a stale local route copy (the monitoring tablet, which also has no GPS of its own
    // because both tablet records are non-primary) there is no isNextDelivery flag at
    // all, so both sources of the default store were empty and the form opened blank.
    // The store is still known from the route itself: the earliest uncompleted store
    // pickup for that driver on the date being added to. That is evidence, not a guess,
    // and it only runs when the flag is genuinely absent.
    const forDate = (d) => !formData?.delivery_date
      || !d.delivery_date
      || String(d.delivery_date) === String(formData.delivery_date);
    const pickups = active
      .filter((d) => isPickupRecord(d) && d.store_id && forDate(d))
      .sort((a, b) => (Number(a.stop_order) || 1e9) - (Number(b.stop_order) || 1e9));
    return pickups[0]?.store_id || null;
  }, [allDeliveries, targetDriverId, formData?.delivery_date]);

  // The one store every search and the new-patient form use, in priority order:
  // the store this form is already working with, then the store of the patient already
  // picked, then the selected driver's next stop when it is a pickup, then the store
  // matched by the 150 m radius.
  const defaultStoreSource = formData?.store_id
    ? 'this form already has that store'
    : (selectedPatient?.store_id
      ? 'the selected patient belongs to it'
      : (nextPickupStoreId
        ? `selected driver ${targetDriverId} next stop is a pickup`
        : (nearestStoreId ? 'within 150 m of the store' : null)));
  const defaultStoreId = formData?.store_id
    || selectedPatient?.store_id
    || nextPickupStoreId
    || nearestStoreId;

  // OWNER REPORT (Dec 23 2026): the blank store could not be traced, because this line
  // was console.log and never reached the server. It now goes to the remote log with the
  // winning source, and the NO-store case is logged too, which is the one that matters.
  useEffect(() => {
    const line = defaultStoreId
      ? `[DeliveryForm] default store: ${defaultStoreId} (${defaultStoreSource})`
      : '[DeliveryForm] default store: NONE (no form store, no patient store, no driver pickup flag, no fix within 150 m) - Add New Patient will open blank';
    console.log(line);
    try { remoteLogger.warn(line); } catch (_) { /* logging must never break the form */ }
    // Hand the resolved store to the Add New Patient dialog as it lands, so a late fix
    // still preselects instead of leaving the form blank (see PatientForm's adopt effect).
    try { onDefaultStoreChange?.(defaultStoreId || null); } catch (_) { /* never break the form */ }
  }, [defaultStoreId, defaultStoreSource, onDefaultStoreChange]);

  const localPatientMatches = useMemo(() => {
    if (!patientSearch || !patients || formData.patient_id) return [];
    const searchLower = patientSearch.toLowerCase().trim();
    if (!searchLower) return [];
    let availablePatients = patients || [];
    const stagedPatientIds = new Set(stagedDeliveries.map((d) => d.patient_id).filter(Boolean));
    const stagedPendingIds = new Set(stagedDeliveries.filter((d) => d && d.patient_id && d.id).map((d) => d.patient_id));
    if (userHasRole(currentUser, 'dispatcher')) {
      const dispatcherStoreIds = currentUser.store_ids || [];
      if (dispatcherStoreIds.length > 0) availablePatients = availablePatients.filter((p) => p && p.store_id && dispatcherStoreIds.includes(p.store_id));
    } else if (userHasRole(currentUser, 'driver') && !userHasRole(currentUser, 'admin')) {
      // Base store IDs from the driver's profile
      const driverStoreIds = new Set([
        ...(currentUser.store_ids || []),
        ...(currentUser.store_id ? [currentUser.store_id] : [])
      ]);
      // Also include any stores where this driver is the scheduled driver (overrides or store defaults)
      Object.entries(scheduledDriverMap).forEach(([key, driverId]) => {
        if (driverId === currentUser.id) {
          // key may be "storeId", "storeId_AM", or "storeId_PM" — extract base store id
          const baseStoreId = key.replace(/_AM$|_PM$/, '');
          driverStoreIds.add(baseStoreId);
        }
      });
      // NEW RULE: also include stores where the driver has en-route pickups in their current route
      if (allDeliveries && allDeliveries.length > 0) {
        const routeDate = formData.delivery_date;
        if (routeDate) {
          allDeliveries
            .filter(d => d && d.driver_id === currentUser.id && d.puid && !d.patient_id &&
              d.delivery_date === routeDate && d.status === 'en_route')
            .forEach(d => { if (d.store_id) driverStoreIds.add(d.store_id); });
        }
      }
      // OWNER SPEC (Dec 7 2026): the store the driver is nearest to is always in
      // scope, so standing at a store that is not on their profile still searches
      // that store's patients first instead of coming back empty.
      if (defaultStoreId) driverStoreIds.add(defaultStoreId);
      if (driverStoreIds.size > 0) {
        availablePatients = availablePatients.filter((p) => p && p.store_id && driverStoreIds.has(p.store_id));
      }
    }
    const careProKeywordSearch = isCareProSearch(searchLower);
    const matchesSearch = (patient) => {
      if (!patient) return false;
      const name = patient.full_name?.toLowerCase() || '';
      if (name.includes('deceased') || name.includes('(old')) return false;
      if (careProKeywordSearch && patient.care_pros) return true;
      return patient.full_name?.toLowerCase().includes(searchLower) || patient.address?.toLowerCase().includes(searchLower) || patient.phone?.toLowerCase().includes(searchLower) || patient.notes?.toLowerCase().includes(searchLower) || patient.cp_name?.toLowerCase().includes(searchLower);
    };
    const storeRestricted = availablePatients !== patients && availablePatients.length !== (patients || []).length;
    let results = availablePatients.filter(matchesSearch);
    // Owner report Oct 31 2026 (Sharuk at Beverly: no patients in the search list):
    // the store scoping above hid every patient the user's own store list did not
    // cover, so a legitimate Beverly search came back empty. When the scoped
    // search finds nothing, fall back to the full patient list instead of a blank
    // dropdown - the stop can still be added, and scoped matches always win.
    // OWNER SPEC (Nov 24 2026): other stores' patients are no longer offered
    // silently. A dispatcher or driver with no match in their own stores now
    // gets the "Other Stores" button instead, and only then are cross-store
    // records shown (Transfer in place of Duplicate/Change). Admins already
    // search the whole company, so their fallback stays.
    if (results.length === 0 && storeRestricted && userHasRole(currentUser, 'admin')) {
      results = (patients || []).filter(matchesSearch);
      if (results.length > 0) {
        console.log(`[DeliveryForm] patient search "${searchLower}" had no store-scoped match - fell back to all patients (${results.length})`);
      }
    }
    results = sortFilteredPatients(results, { currentUser, userHasRole, stores, stagedPatientIds, calculateDistance, nearestStoreId: defaultStoreId });
    return results.slice(0, 50).map(patient => ({ ...patient, _isAlreadyStaged: stagedPatientIds.has(patient.id), _alreadyPending: stagedPendingIds.has(patient.id) }));
  }, [patientSearch, patients, stores, currentUser, formData.patient_id, stagedDeliveries, allDeliveries, defaultStoreId]);

  // ── CROSS-STORE PEEK ────────────────────────────────────────────────────────
  // The user's own store ids (dispatcher store list, driver's assigned stores for
  // the day, plus any store they run a pickup for) — the scope the normal search
  // uses. Anything outside it counts as "another store".
  const ownStoreIds = useMemo(
    () => getUserStoreIds(currentUser, scheduledDriverMap, allDeliveries, formData.delivery_date),
    [currentUser, scheduledDriverMap, allDeliveries, formData.delivery_date]
  );

  // Admins never see the peek (owner rule): they already search every store.
  const canOfferOtherStores = useMemo(
    () => !userHasRole(currentUser, 'admin') &&
      (userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'driver')),
    [currentUser]
  );

  // Same company, not one of ours, active stores.
  const otherCompanyStores = useMemo(
    () => getOtherCompanyStores({ stores, ownStoreIds, currentUser }),
    [stores, ownStoreIds, currentUser]
  );

  // The unlock resets on every new query (owner rule).
  useEffect(() => { setOtherStoresUnlocked(false); }, [patientSearch]);

  const otherStoreMatches = useMemo(() => {
    if (!otherStoresUnlocked || !patientSearch || formData.patient_id) return [];
    const searchLower = patientSearch.toLowerCase().trim();
    if (!searchLower) return [];
    const allowed = new Set(otherCompanyStores.map((st) => st && st.id).filter(Boolean));
    if (allowed.size === 0) return [];
    const stagedPatientIds = new Set(stagedDeliveries.map((d) => d.patient_id).filter(Boolean));
    const stagedPendingIds = new Set(stagedDeliveries.filter((d) => d && d.patient_id && d.id).map((d) => d.patient_id));
    const careProKeywordSearch = isCareProSearch(searchLower);
    const matches = (patient) => {
      if (!patient || !patient.store_id || !allowed.has(patient.store_id)) return false;
      const name = patient.full_name?.toLowerCase() || '';
      if (name.includes('deceased') || name.includes('(old')) return false;
      if (String(patient.status || 'active').toLowerCase() !== 'active') return false;
      if (careProKeywordSearch && patient.care_pros) return true;
      return name.includes(searchLower)
        || patient.address?.toLowerCase().includes(searchLower)
        || patient.phone?.toLowerCase().includes(searchLower)
        || patient.cp_name?.toLowerCase().includes(searchLower);
    };
    return (patients || []).filter(matches)
      .slice(0, 50)
      .map((patient) => ({
        ...patient,
        _isAlreadyStaged: stagedPatientIds.has(patient.id),
        _alreadyPending: stagedPendingIds.has(patient.id),
        _isOtherStore: true,
      }));
  }, [otherStoresUnlocked, patientSearch, patients, otherCompanyStores, formData.patient_id, stagedDeliveries]);

  // OWNER REPORT (Oct 31 2026, Sharuk at Beverly): his device's patient cache
  // only holds the stores that were hydrated for him, so a Beverly patient the
  // dispatcher assigned (visible on the stop card, which carries its own name)
  // was in NEITHER the store-scoped list NOR the full local list — the v39
  // local fallback still came back empty. Final fallback: ask the SERVER for
  // the form's selected store (then all active patients), debounced, only when
  // the local lists produced nothing.
  useEffect(() => {
    const term = (patientSearch || '').trim();
    if (term.length < 2 || formData.patient_id || localPatientMatches.length > 0 || otherStoreMatches.length > 0) {
      setServerPatientHits((prev) => (prev.length ? [] : prev));
      return;
    }
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const needle = term.toLowerCase();
        const stagedIds = new Set(stagedDeliveries.map((d) => d.patient_id).filter(Boolean));
        const stagedPendingIds = new Set(stagedDeliveries.filter((d) => d && d.patient_id && d.id).map((d) => d.patient_id));
        const matchFn = (p) => {
          if (!p) return false;
          const name = (p.full_name || '').toLowerCase();
          if (name.includes('deceased') || name.includes('(old')) return false;
          return name.includes(needle)
            || (p.address || '').toLowerCase().includes(needle)
            || (p.phone || '').toLowerCase().includes(needle)
            || (p.cp_name || '').toLowerCase().includes(needle);
        };
        // Scope to the form's store, or every store in the user's list when no
        // store is chosen yet. PAGED: the API caps one response, so a single
        // big-limit filter could return a slice that misses the patient.
        // OTHER-STORES PEEK: once unlocked the server question is the opposite
        // one — which of the OTHER stores in this company has this person. The
        // user's own stores are excluded so the peek can never quietly hand back
        // a same-store record with a Transfer button on it.
        const otherIds = otherStoresUnlocked
          ? otherCompanyStores.map((st) => st && st.id).filter(Boolean)
          : [];
        // OWNER BUG (Nov 24 2026): the pre-unlock fallback used to widen to every
        // store in the user's city, so 3-5s after the empty result (once this
        // debounced query finished) OTHER-store patients landed in the list,
        // the Other Stores / Add New Patient buttons vanished, and those rows
        // offered Duplicate/Change instead of Transfer. Pre-unlock now asks only
        // about the user's OWN stores, so an empty own-store search stays empty
        // and the peek buttons stay put.
        const ownIds = [...new Set([
          ...(ownStoreIds || []),
          ...(formData.store_id ? [formData.store_id] : []),
          ...(defaultStoreId ? [defaultStoreId] : []),
          ...((currentUser?.store_ids) || []),
          ...(currentUser?.store_id ? [currentUser.store_id] : []),
        ].filter(Boolean))];
        const storeIds = otherStoresUnlocked ? otherIds : ownIds;
        const scopedRows = [];
        for (let skip = 0; skip < 2000; skip += 500) {
          const query = storeIds.length
            ? { store_id: { $in: storeIds } }
            : {};
          const page = await base44.entities.Patient.filter(query, '-updated_date', 500, skip).catch(() => []);
          if (!Array.isArray(page) || page.length === 0) break;
          scopedRows.push(...page);
          if (page.length < 500) break;
        }
        const otherSet = new Set(otherIds);
        const ownSet = new Set(ownIds);
        const hits = scopedRows.filter(matchFn).filter((p) => {
          if (!p?.store_id) return false;
          if (!otherStoresUnlocked) {
            // Never let another store's record into the pre-unlock list — that is
            // what silently turned the peek into a Duplicate/Change card.
            return ownSet.has(p.store_id);
          }
          return otherSet.has(p.store_id) &&
            String(p.status || 'active').toLowerCase() === 'active';
        });
        if (cancelled) return;
        console.log(`[DeliveryForm] server patient search "${needle}" -> ${hits.length} hit(s)`);
        setServerPatientHits(hits.slice(0, 50).map((p) => ({
          ...p,
          _isAlreadyStaged: stagedIds.has(p.id),
          _alreadyPending: stagedPendingIds.has(p.id),
          ...(otherStoresUnlocked ? { _isOtherStore: true } : {}),
        })));
      } catch {
        if (!cancelled) setServerPatientHits([]);
      }
    }, 400);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [patientSearch, formData.patient_id, formData.store_id, localPatientMatches.length, otherStoreMatches.length, otherStoresUnlocked, otherCompanyStores, stagedDeliveries, ownStoreIds, currentUser?.store_ids, currentUser?.store_id, currentUser?.city_id, stores]);

  // Local matches always win; server hits only fill a genuinely empty list.
  const filteredPatients = (() => {
    const base = localPatientMatches.length > 0
      ? localPatientMatches
      : otherStoreMatches.length > 0
        ? otherStoreMatches
        : serverPatientHits;
    // OWNER SPEC (Dec 7 2026): patients from the store the user is nearest to are
    // listed FIRST; every other row keeps the order it already had behind them.
    if (!defaultStoreId || !base || base.length < 2) return base;
    const near = base.filter((p) => p && p.store_id === defaultStoreId);
    if (near.length === 0 || near.length === base.length) return base;
    return [...near, ...base.filter((p) => !p || p.store_id !== defaultStoreId)];
  })();

  const hasAnyDaySelected = useMemo(() => {
    return formData.recurring_weekly_mon || formData.recurring_weekly_tue || formData.recurring_weekly_wed || formData.recurring_weekly_thu || formData.recurring_weekly_fri || formData.recurring_weekly_sat || formData.recurring_weekly_sun;
  }, [formData]);

  const currentFrequency = useMemo(() => !formData.recurring ? '' : formData.recurring_daily ? 'daily' : formData.recurring_biweekly && hasAnyDaySelected ? 'bi-weekly' : formData.recurring_weekly_x4 ? 'weekly-x4' : hasAnyDaySelected ? 'weekly' : formData.recurring_monthly ? 'monthly' : formData.recurring_bimonthly ? 'bi-monthly' : '', [formData, hasAnyDaySelected]);
  const weeklyLabel = useMemo(() => currentFrequency === 'weekly' && hasAnyDaySelected ? buildRecurringLabel(formData, 'Weekly') : 'Weekly', [currentFrequency, hasAnyDaySelected, formData]);
  const biWeeklyLabel = useMemo(() => currentFrequency === 'bi-weekly' && hasAnyDaySelected ? buildRecurringLabel(formData, 'Bi-Weekly') : 'Bi-Weekly', [currentFrequency, hasAnyDaySelected, formData]);
  const weeklyX4Label = useMemo(() => currentFrequency === 'weekly-x4' && hasAnyDaySelected ? buildRecurringLabel(formData, 'Weekly x4') : 'Weekly x4', [currentFrequency, hasAnyDaySelected, formData]);

  // Retry-style barcode input focus. The old single setTimeout(..., 0) fired
  // BEFORE React committed the setFormData re-render triggered just above it,
  // so SmartBarcodeScanner hadn't re-attached its input yet (or focus was
  // stolen by the re-render) — the field "sometimes" didn't get focused after
  // selecting a patient. Attempt at staggered delays and stop as soon as the
  // input actually holds focus.
  const focusBarcodeInputWithRetry = () => {
    [120, 300, 600].forEach((delay) => {
      setTimeout(() => {
        const el = barcodeInputRef.current;
        if (el && document.activeElement !== el) {
          try { el.focus?.(); } catch (_) { /* detached between renders */ }
        }
      }, delay);
    });
  };

  const handlePatientSelect = useCallback(async (patient, autoAddToStaged = false, options = {}) => {
    if (!patient) return;
    const { driverLocationPoller } = await import('../utils/driverLocationPoller');
    driverLocationPoller.pause();
    const alreadyStaged = stagedDeliveries.some(s => s.patient_id === patient.id);
    if (alreadyStaged) {
      setPatientSearch(''); setHighlightedPatientIndex(-1);
      // The patient is already staged — still return the caret to the barcode
      // input so the user can keep scanning. Single-shot focus at 0ms races the
      // re-render; use the same retrying helper as the fresh-select path.
      if (shouldAutoFocusFields) {
        if (formData.driver_id) focusBarcodeInputWithRetry();
        else window.dispatchEvent(new CustomEvent('forceOpenDeliveryDriverSelect'));
      }
      driverLocationPoller.resume(); return;
    }
    if (isLoadingExistingDelivery.current) { driverLocationPoller.resume(); return; }
    const hasCompletedDelivery = allDeliveries?.some((d) => d && d.patient_id === patient.id && d.status === 'completed');
    const isFirstDelivery = !hasCompletedDelivery;
    setSelectedPatient(patient);
    const patientStore = (freshStores || stores).find((s) => s && s.id === patient.store_id);
    const { autoSelectedDriverId: resolvedDriverId, autoSelectedDriverName: resolvedDriverName, deliveryAMPM } = resolvePatientDriverAssignment({ patient, patientStore, deliveryDate: formData.delivery_date, drivers, allDeliveries, getDriverNameForStorage, currentUser, scheduledDriverMap: scheduledDriverMapRef.current, statHolidays: statHolidaysRef.current });

    // If the dispatcher/admin manually chose a driver, keep it — don't override with the scheduled driver
    const autoSelectedDriverId = driverManuallyChangedRef.current && formData.driver_id ? formData.driver_id : resolvedDriverId;
    // Remember it as an AUTO pick: it belongs to this date, so a later date change
    // must drop it and resolve the new date's own default (owner report Dec 12 2026).
    if (!driverManuallyChangedRef.current) {
      autoAssignedDriverRef.current = resolvedDriverId || '';
      if (resolvedDriverId) setDriverUnresolved(false);
    }
    const autoSelectedDriverName = driverManuallyChangedRef.current && formData.driver_id ? formData.driver_name : resolvedDriverName;

    const updatedFormData = { ...buildSelectedPatientFormData({ formData, patient, deliveryAMPM, autoSelectedDriverId, autoSelectedDriverName }), patient_email: patient.email || '' };
    // OWNER REQUEST (Dec 16 2026): the label scan's snowflake applies at the
    // moment this patient is chosen. It is written onto the built form data
    // (rather than relying on an earlier state update) because this call
    // replaces the whole object from its own closure and would drop it.
    if (options?.fridge) updatedFormData.fridge_item = true;
    const isDMR = isDmrDelivery(patient) || isDmrDelivery(updatedFormData);
    // DMR deliveries never get a store pickup created (owner rule, Dec 23 2026):
    // there is nothing to collect, so the delivery stands on its own. An EXISTING
    // route pickup may still be reused, which keeps puid grouping intact.
    const routePickups = getRoutePickupsForStore({ allDeliveries, stagedDeliveries, storeId: patient.store_id, driverId: autoSelectedDriverId, deliveryDate: formData.delivery_date });
    const fallbackPickup = shouldCreateStorePickupForNewDelivery({ formData: updatedFormData, patient })
      ? buildPendingNewPickup({ store: patientStore, formData: { ...updatedFormData, store_id: patient.store_id }, driverName: autoSelectedDriverName, stopId: generateStopId() })
      : null;
    const chosenPickup = choosePickupForNewDelivery({ pickups: routePickups, fallbackPickup, patientTimeStart: patient.time_window_start });
    setSelectedRoutePickup(chosenPickup);
    setPendingRoutePickup(chosenPickup?._pendingCreate ? chosenPickup : null);
    setSelectedPickupOption(buildPickupSelectValue(chosenPickup));
    setFormData({ ...updatedFormData, store_id: patient.store_id, puid: chosenPickup?.stop_id || chosenPickup?.puid || '' });
    if (!updatedFormData.driver_id) setForceOpenDriverSelectOnLoad(true);
    if (!autoAddToStaged) {
      if (shouldAutoFocusFields) {
        if (updatedFormData.driver_id) focusBarcodeInputWithRetry();
        else window.dispatchEvent(new CustomEvent('forceOpenDeliveryDriverSelect'));
      }
      setPatientSearch(openMode === 'add_to_route' ? '__locked__' : '');
      setHighlightedPatientIndex(-1);
      driverLocationPoller.resume();
      return;
    }
    if (!patientStore || !autoSelectedDriverId) { driverLocationPoller.resume(); return; }
    if (!patient._isNew) { try { await updatePatientLocal(patient.id, buildPatientUpdatePayload(updatedFormData)); } catch (error) { console.error('Failed to update patient:', error); } }
    const distanceFromStore = resolveDistanceFromStore({ patient, store: patientStore, calculateDistance });
    const timeSlot = getStoreAssignedTimeSlotForDriver(patientStore, formData.delivery_date, autoSelectedDriverId, allDeliveries);
    const puid = await resolvePickupPuid({ stagedDeliveries, allDeliveries, storeId: patientStore.id, deliveryDate: formData.delivery_date, driverId: autoSelectedDriverId, timeSlot });
    const stagedDelivery = { ...buildPatientStagedDelivery({ formData: updatedFormData, patient, store: patientStore, codAmount: updatedFormData.cod_total_amount_required > 0 ? updatedFormData.cod_total_amount_required / 100 : 0, puid, timeSlot, distanceFromStore, isNewPatient: isFirstDelivery }), time_window_start: patient.time_window_start || '', time_window_end: patient.time_window_end || (patient.time_window_start ? '' : ''), status: resolveNewDeliveryStageStatus({ isInterStore: !!(updatedFormData?._interstore_source_id || updatedFormData?._interstore_dest_id), formData: updatedFormData, patient }), isNextDelivery: false, latitude: patient.latitude, longitude: patient.longitude };
    // OWNER SPEC (Dec 2 2026): if this patient's last delivery was RETURNED
    // after a failure, the new stop's driver notes get the same [Retried] stamp
    // the Retry button would have written, so it reads as a retry from day one.
    try {
      const _ret = getLastReturnedInfo(patient);
      if (_ret && !String(stagedDelivery.delivery_notes || '').includes('[Retried]')) {
        const _stamp = retriedStampText(_ret.delivery_date, stagedDelivery.delivery_date || updatedFormData.delivery_date);
        stagedDelivery.delivery_notes = appendDatedNote(stagedDelivery.delivery_notes, '[Retried]', _stamp.replace('[Retried]', '').trim());
      }
    } catch (_e) { /* stamp is cosmetic, never block the add */ }
    setStagedDeliveries((prev) => [...prev, stagedDelivery]);
    setHasChanges(true);
    const stagedPatientIds = new Set([...stagedDeliveries.map(d => d.patient_id), patient.id].filter(Boolean));
    const filteredPredictions = fullPredictionListRef.current.filter(pred => !stagedPatientIds.has(pred.patient_id) && !(allDeliveries||[]).some(d => d && d.delivery_date === formData.delivery_date && d.patient_id === pred.patient_id));
    setProjectedDeliveries(filteredPredictions);
    resetDraftEditorState({ setSelectedPatient, setSelectedPatientIds, setPatientSearch, setError, setEditingStagedId, setHighlightedPatientIndex, setFormData, setSelectedPickupOption, shouldAutoFocusFields, focusRef: codAmountInputRef });
    driverLocationPoller.resume();
  }, [formData, freshStores, stores, drivers, allDeliveries, stagedDeliveries, isMobileDevice]);

  const handleAddSelectedPatients = useCallback(async () => {
    if (selectedPatientIds.size === 0) return;
    const patientsToAdd = filteredPatients.filter((p) => selectedPatientIds.has(p.id));
    for (const patient of patientsToAdd) { await handlePatientSelect(patient, true); }
    setSelectedPatientIds(new Set());
  }, [selectedPatientIds, filteredPatients, handlePatientSelect]);

  const handleCameraScan = useCallback(async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setIsScanning(true); setError(null);
    try {
      const result = await scanPrescriptionLabel({ file, mode: 'fileUrl', appUser: currentUser });
      await handlePrescriptionScanResult({ result, onCreatePatient, handlePatientSelect, setScanMatches, setShowMatchPopup, setExtractedData, setIsPatientFormOpen });
    } catch (error) { console.error('Error scanning prescription:', error); setError(`Scan failed: ${error.message}`); }
    finally { setIsScanning(false); if (patientSearchInputRef.current) patientSearchInputRef.current.value = ''; }
  }, [onCreatePatient, handlePatientSelect]);

  const { startCamera, stopCamera, handleCameraCapture } = useDeliveryCamera({ videoRef, canvasRef, setIsCameraActive, setShowCameraOverlay, setIsScanning, setError, onCreatePatient, handlePatientSelect, setScanMatches, setShowMatchPopup, setExtractedData, setIsPatientFormOpen, appUser: currentUser });
  // OWNER REQUEST (Dec 16 2026): a snowflake / FRIDGE sticker seen by the label
  // reader or the barcode scanner ticks Fridge Item. Tick only, never untick.
  useEffect(() => {
    const onFridgeHint = () => setFormData((prev) => (prev?.fridge_item ? prev : { ...prev, fridge_item: true }));
    window.addEventListener(FRIDGE_SCAN_EVENT, onFridgeHint);
    return () => window.removeEventListener(FRIDGE_SCAN_EVENT, onFridgeHint);
  }, []);
  // OWNER REQUEST (Dec 16 2026): a 100% auto-match and a hand-picked lower
  // match both tick Fridge Item when the label carried a snowflake. The flag
  // comes from the overlay's own result (meta) or from the scan's extracted
  // data, and is read BEFORE extractedData is cleared below.
  const handleSelectMatchedPatient = useCallback(async (patient, _exact, meta) => {
    const fridge = meta?.fridge === true || extractedData?.fridge === true;
    setShowMatchPopup(false); setScanMatches([]); setExtractedData(null);
    await handlePatientSelect(patient, false, { fridge });
  }, [handlePatientSelect, extractedData]);

  const handleDuplicatePatient = useCallback((patient) => {
    if (!patient || !onCreatePatient) return;
    const { patientWithEmpty, nextFormData, duplicateSelectedPatient } = buildDuplicatePatientDraft({ patient, patients, deliveryDate: formData.delivery_date, stores, drivers, allDeliveries, getDriverNameForStorage, formData, statHolidays: statHolidaysRef.current });
    setIsPatientFormOpen(true);
    onCreatePatient((createdPatient) => { setIsPatientFormOpen(false); handlePatientSelect(createdPatient, false); }, patientWithEmpty, 'duplicate');
    setPatientSearch(''); setHighlightedPatientIndex(-1); setFormData(nextFormData); setSelectedPatient(duplicateSelectedPatient);
    if (shouldAutoFocusFields) setTimeout(() => patientNameInputRef.current?.focus(), 150);
  }, [patients, formData, stores, drivers, allDeliveries, onCreatePatient, handlePatientSelect, shouldAutoFocusFields]);

  // ── CROSS-STORE TRANSFER (owner spec Nov 24 2026) ──────────────────────────
  // Dispatcher: copy the patient straight into their own store — new active
  // record linked to the original, original set inactive, pickup location and
  // distance from store follow the new store. Driver: the system cannot know
  // which store is meant, so the Add New Patient form opens prefilled with the
  // source data and the store cleared, forcing the pick.
  const handleTransferPatient = useCallback(async (patient) => {
    if (!patient || !patient.id) return;
    if (userHasRole(currentUser, 'admin')) return; // admins keep Duplicate/Change
    if (!onCreatePatient) return;

    const isDriverOnly = userHasRole(currentUser, 'driver') && !userHasRole(currentUser, 'dispatcher');

    if (isDriverOnly) {
      // Driver: the system cannot know which store is meant, so the Add New Patient
      // form opens prefilled with the store cleared, forcing the pick.
      setPatientSearch('');
      setHighlightedPatientIndex(-1);
      const prefill = {
        ...patient,
        id: undefined,
        patient_id: '',
        store_id: '',
        status: 'active',
        email: '',
        signature_image_url: '',
        delivery_history: [],
        last_delivery_date: '',
        portal_login_count: 0,
        source_patient_id: patient.id,
        source_store_id: patient.store_id || null,
        transferred_at: new Date().toISOString(),
        _transferSource: true,
        _isNew: true,
      };
      setIsPatientFormOpen(true);
      onCreatePatient(async (createdPatient) => {
        setIsPatientFormOpen(false);
        if (createdPatient?.id) {
          await updatePatientLocal(patient.id, { status: 'inactive' }).catch(() => {});
        }
        if (createdPatient) await handlePatientSelect(createdPatient, false);
      }, prefill, 'transfer');
      return;
    }

    // OWNER SPEC (Nov 24 2026): a dispatcher's Transfer fills the Add To Route form
    // with the patient's details, their own store and the distance from THAT store.
    // Nothing is written to the patient DB here — the new record is created and the
    // source set inactive only when "+ Add" is pressed (handleAddToStaging), so the
    // transfer stays temporary and cancellable until then.
    const myStoreIds = [...new Set([
      ...((currentUser?.store_ids) || []),
      ...(currentUser?.store_id ? [currentUser.store_id] : []),
    ].filter(Boolean))];
    const targetStoreId = myStoreIds.includes(formData.store_id) ? formData.store_id : (myStoreIds[0] || '');
    const targetStore = (stores || []).find((st) => st && st.id === targetStoreId);
    if (!targetStore) {
      setError('Cannot transfer: no store is assigned to your account.');
      return;
    }

    const km = calculateDistance(targetStore.latitude, targetStore.longitude, patient.latitude, patient.longitude);
    const draft = {
      ...patient,
      id: null,
      _transferSource: patient,
      store_id: targetStore.id,
      store_name: targetStore.name,
      status: 'active',
      distance_from_store: km === null ? null : Math.round(km * 100) / 100,
    };

    setNewPatientMode('transfer');
    setPatientSearch('');
    setHighlightedPatientIndex(-1);
    const distanceToken = ++transferDistanceTokenRef.current;
    await handlePatientSelect(draft, false);
    // OWNER RULE (Nov 24 2026): the form's Dist from store is the HERE road
    // distance. The straight-line stamp above only holds the field until HERE answers.
    resolveHereDistanceKm(targetStore.latitude, targetStore.longitude, patient.latitude, patient.longitude)
      .then((hereKm) => {
        if (distanceToken !== transferDistanceTokenRef.current || hereKm === null) return;
        setSelectedPatient((prev) => (prev && prev._transferSource?.id === patient.id ? { ...prev, distance_from_store: hereKm } : prev));
        setFormData((prev) => (
          prev.patient_name === draft.full_name && prev.store_id === targetStore.id
            ? { ...prev, distance_from_store: hereKm }
            : prev
        ));
      })
      .catch(() => {});
    // handlePatientSelect re-locks the search in add_to_route mode, which made the
    // no-match panel (Other Stores / Add New Patient) reappear over the filled form.
    // A transfer is a finished choice, so the panel closes and stays closed.
    setPatientSearch('');
    setHighlightedPatientIndex(-1);
  }, [currentUser, formData.store_id, stores, onCreatePatient, handlePatientSelect, updatePatientLocal, setPatientSearch, setHighlightedPatientIndex, setError]);

  const handleNewAddressPatient = useCallback((patient) => {
    if (!patient || !onCreatePatient) return;
    const { nextFormData, patientWithoutAddress } = buildNewAddressPatientDraft({ patient, patients, deliveryDate: formData.delivery_date, stores, drivers, allDeliveries, getDriverNameForStorage, formData, shouldAutoFocusFields, statHolidays: statHolidaysRef.current });
    setNewPatientMode('new_address'); setSelectedPatient(null); setPatientSearch(''); setHighlightedPatientIndex(-1); setFormData(nextFormData); setSelectedPatient(patientWithoutAddress);
    setIsPatientFormOpen(true);
    onCreatePatient((createdPatient) => { setIsPatientFormOpen(false); setNewPatientMode(null); handlePatientSelect(createdPatient, false); }, patientWithoutAddress, 'newAddress');
  }, [patients, formData, stores, drivers, allDeliveries, onCreatePatient, handlePatientSelect, shouldAutoFocusFields]);

  const handleStagedDeliveryClick = useCallback((staged) => {
    if (isMobileDevice) setShowStagedPanel(false);
    setEditingStagedId(staged._tempId);
    const stagedPatient = staged.patient_id ? patients?.find((p) => p && p.id === staged.patient_id) : null;
    let formDataToSet = { ...staged, puid: staged.puid || '', driver_id: staged.driver_id || '', driver_name: staged.driver_name || '', patient_phone: staged.patient_phone || stagedPatient?.phone || '', unit_number: staged.unit_number || stagedPatient?.unit_number || '', delivery_instructions: staged.delivery_instructions || stagedPatient?.notes || '', cod_total_amount_required: staged.cod_total_amount_required > 0 ? staged.cod_total_amount_required * 100 : 0, delivery_time_start: staged.delivery_time_start || stagedPatient?.time_window_start || '', delivery_time_end: staged.delivery_time_end || stagedPatient?.time_window_end || '', time_window_start: stagedPatient?.time_window_start || staged.time_window_start || '', time_window_end: stagedPatient?.time_window_end || staged.time_window_end || '' };
    if (staged.patient_id && staged.puid) {
      const allPossiblePickups = [...stagedDeliveries, ...(allDeliveries || [])];
      const parentPickup = allPossiblePickups.find((d) => d && !d.patient_id && d.stop_id === staged.puid);
      if (parentPickup) {
        // The staged item's own store_id is authoritative — only fall back to the parent
        // pickup's store_id when the staged item is missing its own (e.g. legacy data or
        // a partial IDB write that lost the field). Inheriting the pickup's store_id when
        // the staged item already has its own would silently reassign the stop on save.
        formDataToSet.store_id = staged.store_id || parentPickup.store_id || '';
        formDataToSet.ampm_deliveries = staged.ampm_deliveries || parentPickup.ampm_deliveries || null;
      }
    }
    setFormData(formDataToSet); setSelectedPatient(null);
    if (staged.store_id && isPickupMode) {
      const timeSlot = formDataToSet.ampm_deliveries || determineDeliveryAMPM(staged);
      let matchingStoreId = null;
      if (timeSlot) { const variantId = `${staged.store_id}_${timeSlot}`; if (availableStores.some((s) => s && s.id === variantId)) matchingStoreId = variantId; }
      if (!matchingStoreId) { if (availableStores.some((s) => s && s.id === staged.store_id)) matchingStoreId = staged.store_id; }
      if (matchingStoreId) setSelectedPickupOption(matchingStoreId);
    }
    if (staged.patient_id && patients) { const patient = patients.find((p) => p && p.id === staged.patient_id); if (patient) setSelectedPatient(patient); }
  }, [isPickupMode, stores, patients, availableStores, stagedDeliveries, allDeliveries]);

  // OWNER REQUEST (Dec 7 2026): "if a user types in a patient in the search and the
  // search field shows that that patient is already staged or pending ... if they
  // select that patient in the drop-down search it reopens that staged or pending
  // patient from the sidebar. It's currently blocked from being clicked because
  // they're already staged or pending." The dropdown used to swallow that click.
  // Now it loads the entry back into the form from the Deliveries list beside it
  // (S: staged drafts, P: pending deliveries), the same thing clicking that card does.
  const handleOpenExistingPatient = useCallback((patient) => {
    if (!patient?.id) return;
    setPatientSearch('');
    setHighlightedPatientIndex(-1);
    const entry = stagedDeliveries.find((s) => s && s.patient_id === patient.id);
    if (!entry) return;
    handleStagedDeliveryClick(entry);
  }, [stagedDeliveries, handleStagedDeliveryClick, setPatientSearch, setHighlightedPatientIndex]);

  const isFormValid = useMemo(() => {
    if (delivery) return true;
    if (editingStagedId) { if (isPickupMode) return !!formData.store_id && !!formData.delivery_date && !!formData.driver_id; return (!!formData.patient_id || !!formData.patient_name) && !!formData.store_id && !!formData.delivery_date; }
    if (isPickupMode) return selectedPickupOption !== '' && !!formData.delivery_date && !!formData.driver_id;
    return (!!formData.patient_id || !!formData.patient_name) && !!formData.store_id && !!formData.delivery_date && !isFormDisabled;
  }, [formData, selectedPickupOption, isPickupMode, delivery, isFormDisabled, editingStagedId]);

  // ── InterStore transfer handler — delegates to interStoreTransferHandler.js ──
  const handleAddInterStoreTransfer = useCallback(async () => {
    // OWNER REQUEST (Dec 22 2026): the InterStore edit form's Status options now
    // include Cancelled. If a save ever arrives carrying that status for an
    // existing transfer, it must run the real cancel path — paired leg cancelled,
    // no drop-off prompt, still paid — never a bare status write, which would
    // leave the partner leg live and the payroll rule unapplied.
    const _istIdUpper = String(delivery?.delivery_id || '').toUpperCase();
    const _isInterStoreLeg = !!delivery && (
      _istIdUpper.startsWith('ISP-') || _istIdUpper.startsWith('ISD-')
      || !!(delivery._interstore_source_id || delivery._interstore_dest_id));
    if (_isInterStoreLeg && formData.status === 'cancelled' && delivery.status !== 'cancelled') {
      setIsSaving(true);
      setError(null);
      try {
        await cancelInterStoreStop({ delivery, currentUser, appUsers });
        closeDeliveryFormAfterSave({ handleClearForm, onCancel });
      } catch (err) {
        setError(err?.message || 'Failed to cancel inter-store transfer.');
      } finally {
        setIsSaving(false);
      }
      return;
    }

    setIsSaving(true);
    setError(null);
    try {
      await createInterStoreTransfer({
        formData,
        allDrivers,
        allDeliveries,
        appUsers,
        stores,
        patients,
        currentUser,
        getDriverNameForStorage,
        applyDeliveryChangesLocally,
        handleClearForm: () => handleClearForm(),
        onCancel,
      });
      // CRITICAL: Reset the force-open flag after a successful InterStore save so the
      // driver dropdown doesn't auto-open on the blank form that follows.
      setForceOpenDriverSelectOnLoad(false);

      // Marker-prefill flow (openMode === 'interstore_add') always closes so the
      // dispatcher returns to the map; flush the deferred optimization now.
      // Add-to-Route does NOT auto-close or flush here — the form stays open (button
      // toggles to "Done") and the deferred-optimization queue stays intact so the
      // dispatcher can click Done to trigger the optimization via handleBatchSave.
      const isMarkerPrefillFlow = !delivery && openMode === 'interstore_add';
      if (isMarkerPrefillFlow) {
        flushPendingInterStoreOptimizations();
        closeDeliveryFormAfterSave({ handleClearForm, onCancel });
      }
      // Always reset the InterStore pickup/dropoff toggle on the stats card back
      // to 'off' after a transfer is saved so both buttons are neutral next time.
      setInterStoreMode('off');
    } catch (err) {
      setError(err.message || 'Failed to create inter-store transfer.');
    } finally {
      setIsSaving(false);
    }
  }, [formData, allDrivers, allDeliveries, appUsers, currentUser, getDriverNameForStorage, applyDeliveryChangesLocally, onCancel,
      delivery, openMode, stagedDeliveries, hasChanges, hasPendingDeletes]);

  const stagedSigRef = useRef('');
  // OWNER RULE (Nov 19 2026): a row that was just written by the Update button is
  // authoritative until the pending pool catches up. Without this the pool's stale
  // copy (old date / old driver / old patient name) repainted straight back over
  // the edit, so "Update" looked like it did nothing.
  const pendingRowOverridesRef = useRef(new Map());
  // OWNER RULE (Nov 19 2026): the staged panel refreshes only on Clear, Add and
  // Update. Bumping this key re-runs the pending loader exactly then.
  const [pendingReloadKey, setPendingReloadKey] = useState(0);
  const bumpPendingReload = useCallback(() => setPendingReloadKey((k) => k + 1), []);
  const handleClearForm = useCallback(() => {
    void cleanupDetachedAutoCreatedPickups({ stagedDeliveries, deleteDeliveryLocal, autoCreatedPickupsRef, setStagedDeliveries });
    resetDraftEditorState({ setSelectedPatient, setSelectedPatientIds, setPatientSearch, setError, setEditingStagedId, setHighlightedPatientIndex, setFormData, setSelectedPickupOption, shouldAutoFocusFields, focusRef: patientSearchInputRef, setNewPatientMode });
    // Always reset the force-open flag on clear so it doesn't bleed into the next form state
    setForceOpenDriverSelectOnLoad(false);
    // Admins always reset to "All Drivers" on Clear
    if (userHasRole(currentUser, 'admin')) {
      setFormData((prev) => ({ ...prev, driver_id: '', driver_name: '' }));
    }
    // Sole drivers always stay selected as themselves after clearing
    const isSoleDriver = userHasRole(currentUser, 'driver') && !userHasRole(currentUser, 'admin') && !userHasRole(currentUser, 'dispatcher');
    if (isSoleDriver && currentUser?.id) {
      const selfDriver = allDrivers.find((d) => d && d.id === currentUser.id);
      if (selfDriver) {
        setFormData((prev) => ({ ...prev, driver_id: currentUser.id, driver_name: getDriverNameForStorage(selfDriver) }));
      }
    }
    resetDriverFilterOnClear(currentUser, stores, userHasRole);
    bumpPendingReload();
  }, [stagedDeliveries, shouldAutoFocusFields, currentUser, stores, allDrivers, bumpPendingReload]);

  const handleAddToStaging = useCallback(async (overrideFormData, extraPickups = []) => {
    const fd = overrideFormData || formData;
    if (!fd.delivery_date || !fd.driver_id || (!fd.store_id)) { setError(!fd.delivery_date || !fd.driver_id ? 'Please select both a date and driver before adding.' : 'Please fill all required fields.'); return null; }
    const resolvedFormData = fd;
    // Resolved before the draft-patient block: a transfer draft needs the store to
    // stamp the new record's distance from store.
    const store = (freshStores || stores).find((s) => s && s.id === resolvedFormData.store_id);
    let patient = null; let isNewPatient = false;
    if (!isPickupMode) {
      patient = patients.find((p) => p && p.id === resolvedFormData.patient_id);
      if (!patient && resolvedFormData.patient_name && (newPatientMode === 'duplicate' || newPatientMode === 'new_address' || newPatientMode === 'transfer')) {
        try { const created = await createPatientFromDraft({ formData: resolvedFormData, selectedPatient, createPatientLocal, setFormData, store, updatePatientLocal }); patient = created.patient; isNewPatient = created.isNewPatient; }
        catch (error) { console.error('Failed to create new patient:', error); setError(error.message || 'Failed to create new patient. Please try again.'); return; }
        // The transfer is committed now; keep the created record as the selection.
        if (isNewPatient && newPatientMode === 'transfer' && patient?.id) {
          setSelectedPatient(patient);
          setNewPatientMode(null);
        }
      } else if (!patient && !resolvedFormData.patient_name) { setError('Patient information missing.'); return; }
    }
    if (!store) { setError('Store information missing.'); return; }
    const codAmount = resolvedFormData.cod_total_amount_required > 0 ? resolvedFormData.cod_total_amount_required / 100 : 0;
    if (resolvedFormData.patient_id && !isNewPatient) { try { await updatePatientLocal(resolvedFormData.patient_id, buildPatientUpdatePayload(resolvedFormData)); } catch (error) { console.error('Failed to update patient:', error); setError('Failed to update patient data. Delivery will still be staged.'); } }
    const distanceFromStore = resolveDistanceFromStore({ patient, store, calculateDistance });
    const timeSlot = resolvedFormData.ampm_deliveries || getStoreAssignedTimeSlotForDriver(store, resolvedFormData.delivery_date, resolvedFormData.driver_id, allDeliveries) || 'AM';
    let newStagedDelivery;
    if (isPickupMode) {
      const createdPickup = await addPickupToRoute({ formData: resolvedFormData, store, allDeliveries, stagedDeliveries, extraPickups, setHasChanges, setPickupsAddedCount, addedPickupRoutesRef, setError, handleClearForm, scheduledDriverMap: scheduledDriverMapRef.current });
      if (createdPickup) addedPickupRecordsRef.current.push(createdPickup);
      return createdPickup;
    }
    else {
      const puid = await resolvePickupPuid({ stagedDeliveries, allDeliveries, storeId: store.id, deliveryDate: resolvedFormData.delivery_date, driverId: resolvedFormData.driver_id, timeSlot });
      newStagedDelivery = buildPatientStagedDelivery({ formData: resolvedFormData, patient, store, codAmount, puid, timeSlot, distanceFromStore, isNewPatient });
    }
    setStagedDeliveries((prev) => [...prev, newStagedDelivery]);
    setHasChanges(true);
    const stagedPatientIds = new Set([...stagedDeliveries.map(d => d.patient_id), resolvedFormData.patient_id].filter(Boolean));
    const filteredPredictions = fullPredictionListRef.current.filter(pred => !stagedPatientIds.has(pred.patient_id) && !(allDeliveries||[]).some(d => d && d.delivery_date === resolvedFormData.delivery_date && d.patient_id === pred.patient_id));
    setProjectedDeliveries(filteredPredictions);
    setSelectedRoutePickup(null); setPendingRoutePickup(null);
    bumpPendingReload();
    resetDraftEditorState({ setSelectedPatient, setSelectedPatientIds, setPatientSearch, setError, setEditingStagedId, setHighlightedPatientIndex, setFormData, setSelectedPickupOption, shouldAutoFocusFields, focusRef: patientSearchInputRef, setNewPatientMode });
  }, [formData, patients, freshStores, stores, isPickupMode, newPatientMode, selectedPatient, stagedDeliveries, isMobileDevice, isNewRouteWithZeroStops, allDeliveries, availableStores, selectedPickupOption, bumpPendingReload]);

  useEffect(() => {
    if (delivery || isPickupMode || !selectedPatient || !formData.driver_id || !formData.delivery_date) return;
    const patientStore = (freshStores || stores).find((s) => s && s.id === selectedPatient.store_id);
    if (!patientStore) return;
    const routePickups = getRoutePickupsForStore({ allDeliveries, stagedDeliveries, storeId: selectedPatient.store_id, driverId: formData.driver_id, deliveryDate: formData.delivery_date });
    // Same DMR rule on the driver/date re-resolve: never mint a pickup for one.
    const fallbackPickup = shouldCreateStorePickupForNewDelivery({ formData, patient: selectedPatient })
      ? buildPendingNewPickup({ store: patientStore, formData: { ...formData, store_id: selectedPatient.store_id }, driverName: formData.driver_name, stopId: generateStopId() })
      : null;
    const chosenPickup = choosePickupForNewDelivery({ pickups: routePickups, fallbackPickup, patientTimeStart: selectedPatient.time_window_start });
    const nextPuid = chosenPickup?.stop_id || chosenPickup?.puid || '';
    setSelectedRoutePickup(chosenPickup); setPendingRoutePickup(chosenPickup?._pendingCreate ? chosenPickup : null); setSelectedPickupOption(buildPickupSelectValue(chosenPickup));
    setFormData((prev) => prev.puid === nextPuid && prev.store_id === selectedPatient.store_id ? prev : { ...prev, store_id: selectedPatient.store_id, puid: nextPuid });
  }, [delivery, isPickupMode, selectedPatient?.id, formData.driver_id, formData.delivery_date, allDeliveries, stagedDeliveries, freshStores, stores]);

  const handleUpdateStaged = useCallback(async () => {
    if (!editingStagedId) return;
    if (!isFormValid || !isPickupMode && !formData.patient_id && !formData.patient_name || !formData.store_id) { setError('Please fill all required fields.'); return; }
    let patient = null;
    if (!isPickupMode) { patient = patients.find((p) => p && p.id === formData.patient_id); if (!patient && !formData.patient_name) { setError('Patient information missing.'); return; } }
    const store = stores.find((s) => s && s.id === formData.store_id);
    if (!store) { setError('Store information missing.'); return; }
    const distanceFromStore = resolveDistanceFromStore({ patient, store, calculateDistance });
    const selectedStaged = stagedDeliveries.find((staged) => staged._tempId === editingStagedId);
    if (selectedStaged?.id) {
      // Same invariant as handleSubmit: the attached pickup decides the slot, so a
      // record saved with puid=AM can never keep a stale PM field.
      // A staged PICKUP's own AM/PM edit wins (owner report Nov 14 2026) — the
      // self-match below used to force the old slot straight back.
      if (selectedStaged.patient_id) {
        try {
          const _picked = [...(stagedDeliveries || []), ...(allDeliveries || [])]
            .find((d) => d && !d.patient_id && (d.stop_id || d.puid) && (d.stop_id || d.puid) === (formData.puid || selectedStaged.puid));
          if (_picked?.ampm_deliveries && _picked.ampm_deliveries !== formData.ampm_deliveries) setFormData((prev) => ({ ...prev, ampm_deliveries: _picked.ampm_deliveries }));
        } catch (_) { /* keep the form value */ }
      }
      const { persistPendingDeliveryUpdate } = await import('./persistPendingDeliveryUpdate.jsx');
      const { stagedDelivery, deliveryId } = await persistPendingDeliveryUpdate({ selectedStaged, formData, patient, store, editingStagedId, distanceFromStore });
      await runResequencePolicy({
        prevDeliveryDate: selectedStaged?.delivery_date || '',
        prevDriverId: selectedStaged?.driver_id || '',
      });
      pendingRowOverridesRef.current.set(String(deliveryId), { ...stagedDelivery });
      stagedSigRef.current = ''; // force the panel to repaint from the edited values
      setStagedDeliveries((prev) => prev.map((staged) => staged._tempId === editingStagedId ? stagedDelivery : staged)); setHasChanges(true);
      // CRITICAL: Do NOT dispatch refreshDeliveryStats or deliveriesUpdated here.
      // updateDeliveryLocal already called notifyMutation() which updated the
      // Layout's deliveries state.  The extra events were triggering a full
      // DeliveryMap re-render (setRouteRenderKey), DashboardQuickStats 3× IDB
      // getAll + heavy filtering, and useLiveBreadcrumbsSync IDB reload —
      // all for a single staged-delivery field edit.  Stats refresh naturally
      // on the next smartRefresh cycle.
    } else {
      const codAmount = formData.cod_total_amount_required > 0 ? formData.cod_total_amount_required / 100 : 0;
      if (formData.patient_id) { try { await updatePatientLocal(formData.patient_id, buildPatientUpdatePayload(formData)); } catch (error) { console.error('Failed to update patient:', error); setError('Failed to update patient data. Delivery will still be updated.'); } }
      setStagedDeliveries((prev) => prev.map((staged) => staged._tempId !== editingStagedId ? staged : ({ ...formData, cod_total_amount_required: codAmount, _tempId: editingStagedId, _wasEdited: false, id: staged.id, patient_name: formData.patient_name || patient?.full_name || 'N/A (Pickup)', store_name: store.name, store_abbreviation: store.abbreviation, distanceFromStore: distanceFromStore, delivery_address: patient?.address || store.address, first_delivery: formData.first_delivery || false, oversized: formData.oversized || false, dmr_pickup: formData.dmr_pickup || false, fridge_item: formData.fridge_item || false, signature_needed: formData.signature_needed || false, paid_km_override: formData.paid_km_override !== null && formData.paid_km_override !== undefined ? parseFloat(formData.paid_km_override.toFixed(2)) : null })));
      setHasChanges(true);
    }
    setError(null); setEditingStagedId(null); setSelectedRoutePickup(null); setPendingRoutePickup(null); setSelectedPatient(null); setSelectedPatientIds(new Set()); setPatientSearch(''); setHighlightedPatientIndex(-1);
    const { getClearedDraftFormData } = await import('../utils/deliveryFormActionHelpers');
    setFormData((prev) => getClearedDraftFormData(prev)); setSelectedPickupOption('');
    bumpPendingReload();
    if (shouldAutoFocusFields) setTimeout(() => patientSearchInputRef.current?.focus(), 100);
  }, [editingStagedId, formData, isFormValid, patients, stores, isPickupMode, isMobileDevice, bumpPendingReload]);

  const handleBatchSave = useCallback(async () => {
    // OWNER SPEC (Oct 23 2026): Done ALWAYS ends with the route optimizer +
    // polyline generator for every affected route. Store pickups added this
    // session were persisted directly (never staged), so collect their routes
    // here and pass them into the batch save — its universal last step
    // (runDoneOptimizationLastStep) schedules optimization for them alongside
    // the manually-in-transit staged route and the InterStore deferred queue,
    // on EVERY Done path (staged-empty, mixed, delete-only, and main).
    const addedPickupRoutes = Array.from(
      new Map(addedPickupRoutesRef.current.map((r) => [`${r.driverId}__${r.deliveryDate}`, r])).values()
    );
    addedPickupRoutesRef.current = [];
    const shouldCreateImmediateStagedDelivery = shouldUseImmediateAddToRouteStage({ openMode, delivery, stagedDeliveries, formData });
    const stagedDeliveriesForSave = shouldCreateImmediateStagedDelivery ? [buildImmediateAddToRouteStage({ formData, selectedPatient, stores, allDeliveries })] : stagedDeliveries;
    if (shouldCreateImmediateStagedDelivery) { setStagedDeliveries(stagedDeliveriesForSave); setHasChanges(true); }
    // CRITICAL: Merge already-created pickups (from addPickupToRoute) into allDeliveries so
    // ensurePickupForDelivery finds them and doesn't create duplicates.
    const alreadyCreatedPickups = addedPickupRecordsRef.current.filter(Boolean);
    const allDeliveriesWithPickups = alreadyCreatedPickups.length > 0
      ? [...(allDeliveries || []), ...alreadyCreatedPickups]
      : allDeliveries;
    addedPickupRecordsRef.current = [];
    const _batchOutcome = await runHandleBatchSave({ batchSaveLockRef, isSaving: isSavingRef.current, blockPredictions, stagedDeliveries: stagedDeliveriesForSave, hasPendingDeletes, allDeletedWerePending, setStagedDeliveries, setProjectedDeliveries, setHasPendingDeletes, setHasChanges, hasLoadedPending, unblockPredictions, setIsLoadingPredictions, handleClearForm, onCancel, formData, allDeliveries: allDeliveriesWithPickups, stores, setIsSaving, setError, setBatchFormSaving, updateDeliveryLocal, updatePatientLocal, onSave, isNewRouteWithZeroStops, currentUser, patients, appUsers, addedPickupRoutes });
    // Done always resequences TR#s for this Store + Date + Driver, even when the
    // batch had nothing new to write (owner report Nov 9 2026).
    await runResequencePolicy({});
    return _batchOutcome;
  }, [stagedDeliveries, hasPendingDeletes, formData, allDeliveries, stores, onCancel, onSave, isNewRouteWithZeroStops, handleClearForm, openMode, delivery, selectedPatient, setStagedDeliveries, setHasChanges]);

  // Keep ref in sync so auto-commit can call the latest version after staged state updates
  useEffect(() => { handleBatchSaveRef.current = handleBatchSave; }, [handleBatchSave]);
  useEffect(() => { handleAddToStagingRef.current = handleAddToStaging; }, [handleAddToStaging]);
  useEffect(() => { handleUpdateStagedRef.current = handleUpdateStaged; }, [handleUpdateStaged]);
  useEffect(() => { isSavingRef.current = isSaving; }, [isSaving]);

  const handleSearchKeyDown = useCallback((e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      if (hasFormData) { resetDraftEditorState({ setSelectedPatient, setSelectedPatientIds, setPatientSearch, setError, setEditingStagedId, setHighlightedPatientIndex, setFormData, setSelectedPickupOption, shouldAutoFocusFields, focusRef: patientSearchInputRef, setNewPatientMode }); }
      else { setPatientSearch(''); setHighlightedPatientIndex(-1); }
      return;
    }
    if (e.key === 'Enter' && !patientSearch.trim()) {
      e.preventDefault();
      if (buttonState === 'done') { handleBatchSave(); } else if (buttonState === 'add' && isFormValid) { handleAddToStaging(); } else if (buttonState === 'updateStaged' && isFormValid) { handleUpdateStaged(); }
      return;
    }
    if (!patientSearch) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); if (filteredPatients.length > 0) { setHighlightedPatientIndex((prev) => prev < filteredPatients.length - 1 ? prev + 1 : prev); } else if (filteredPatients.length === 0 && addPatientButtonRef.current) { addPatientButtonRef.current.focus(); } }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setHighlightedPatientIndex((prev) => prev > 0 ? prev - 1 : -1); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      if (highlightedPatientIndex >= 0 && filteredPatients.length > 0) { const selectedPat = filteredPatients[highlightedPatientIndex]; if (selectedPat) { handlePatientSelect(selectedPat, false); setPatientSearch(''); setHighlightedPatientIndex(-1); } }
      else if (filteredPatients.length === 0 && onCreatePatient && (userHasRole(currentUser, 'admin') || userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'driver'))) {
        if (addPatientButtonRef.current) { addPatientButtonRef.current.click(); }
        else { setIsPatientFormOpen(true); onCreatePatient((newPatient) => { setIsPatientFormOpen(false); handlePatientSelect(newPatient); setPatientSearch(''); }, defaultStoreId ? { store_id: defaultStoreId, status: 'active', _isNew: true } : null); }
      } else if (!hasFormData) { if (buttonState === 'done') handleBatchSave(); else if (buttonState === 'updateStaged' && isFormValid) handleUpdateStaged(); else if (buttonState === 'add' && isFormValid) handleAddToStaging(); }
    }
  }, [patientSearch, filteredPatients, highlightedPatientIndex, handlePatientSelect, hasFormData, buttonState, isFormValid, handleBatchSave, handleUpdateStaged, handleAddToStaging, onCreatePatient, currentUser]);

  // Build scheduledDriverMap: storeId -> driverId, based on DriverScheduleOverride → store default fallback.
  // Kept in sync whenever the delivery date or stores/drivers change so it's ready when a patient is selected.
  useEffect(() => {
    if (!formData.delivery_date || !stores || stores.length === 0 || allDrivers.length === 0) {
      scheduledDriverMapRef.current = {};
      setScheduledDriverMap({});
      setDefaultSlotDrivers(new Map());
      setDefaultSlotDriverIds(new Map());
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const overrides = await base44.entities.DriverScheduleOverride.filter({ date: formData.delivery_date });
        if (cancelled) return;
        const dateObj = new Date(formData.delivery_date + 'T00:00:00');
        const dow = dateObj.getDay();
        const prefix = dow === 0 ? 'sunday' : dow === 6 ? 'saturday' : 'weekday';
        const map = {};
        const defaultSlotMap = new Map();
        const defaultSlotIdMap = new Map();
        // For dispatchers: only map their single store; for admins/others: map all stores
        const isDispatcherOnly = userHasRole(currentUser, 'dispatcher') && !userHasRole(currentUser, 'admin');
        const storesToMap = isDispatcherOnly
          ? stores.filter((s) => s && s.id === (currentUser.store_ids || [])[0])
          : stores;
        for (const store of storesToMap) {
          if (!store) continue;
          // Slot-agnostic override: ANY DriverScheduleOverride for this store/date
          // means that driver covers ALL slots (AM & PM) per user requirement.
          const anyOverride = overrides.find((o) => o.store_id === store.id);
          const overrideDriverId = anyOverride ? anyOverride.driver_id : null;

          // When no override, use slot-specific store defaults; when override exists,
          // the override driver covers both slots.
          const amDriverId = overrideDriverId || store[`${prefix}_am_driver_id`] || null;
          const pmDriverId = overrideDriverId || store[`${prefix}_pm_driver_id`] || null;
          if (amDriverId) {
            const driver = allDrivers.find((d) => d && (d.id === amDriverId || d.user_id === amDriverId));
            if (driver) map[`${store.id}_AM`] = driver.id;
          }
          if (pmDriverId) {
            const driver = allDrivers.find((d) => d && (d.id === pmDriverId || d.user_id === pmDriverId));
            if (driver) map[`${store.id}_PM`] = driver.id;
          }
          // Slot-specific "default" detection for the badge: a slot is a default time
          // slot only when THAT slot has a scheduled driver — a per-slot override (with a
          // real driver, not '__booked_off__') OR the store's enabled day-of-week default
          // for that slot. A slot-agnostic override must NOT spread the badge to the
          // other slot (e.g. an AM-only reschedule must not flag PM).
          const amSlotOverride = overrides.find((o) => o.store_id === store.id && o.slot_key === `${prefix}_am`);
          const amOverrideDriver = amSlotOverride && amSlotOverride.driver_id && amSlotOverride.driver_id !== '__booked_off__' ? amSlotOverride.driver_id : null;
          const amStoreDriver = store[`${prefix}_am_enabled`] === true ? (store[`${prefix}_am_driver_id`] || null) : null;
          const amDefaultDriverId = amOverrideDriver || amStoreDriver;
          if (amDefaultDriverId) {
            const driver = allDrivers.find((d) => d && (d.id === amDefaultDriverId || d.user_id === amDefaultDriverId));
            if (driver) {
              defaultSlotMap.set(`${store.id}_AM`, driver.user_name || driver.full_name || 'Driver');
              defaultSlotIdMap.set(`${store.id}_AM`, driver.id);
            }
          }
          const pmSlotOverride = overrides.find((o) => o.store_id === store.id && o.slot_key === `${prefix}_pm`);
          const pmOverrideDriver = pmSlotOverride && pmSlotOverride.driver_id && pmSlotOverride.driver_id !== '__booked_off__' ? pmSlotOverride.driver_id : null;
          const pmStoreDriver = store[`${prefix}_pm_enabled`] === true ? (store[`${prefix}_pm_driver_id`] || null) : null;
          const pmDefaultDriverId = pmOverrideDriver || pmStoreDriver;
          if (pmDefaultDriverId) {
            const driver = allDrivers.find((d) => d && (d.id === pmDefaultDriverId || d.user_id === pmDefaultDriverId));
            if (driver) {
              defaultSlotMap.set(`${store.id}_PM`, driver.user_name || driver.full_name || 'Driver');
              defaultSlotIdMap.set(`${store.id}_PM`, driver.id);
            }
          }
          // Base store key = override driver (preferred) or AM default for backwards compat
          const primaryDriverId = overrideDriverId || store[`${prefix}_am_driver_id`] || store[`${prefix}_pm_driver_id`];
          if (primaryDriverId) {
            const driver = allDrivers.find((d) => d && (d.id === primaryDriverId || d.user_id === primaryDriverId));
            if (driver) map[store.id] = driver.id;
          }
        }
        if (!cancelled) {
          scheduledDriverMapRef.current = map;
          setScheduledDriverMap(map);
          setDefaultSlotDrivers(defaultSlotMap);
          setDefaultSlotDriverIds(defaultSlotIdMap);
        }
      } catch { /* silent */ }
    })();
    return () => { cancelled = true; };
  }, [formData.delivery_date, stores, allDrivers]);

  useEffect(() => { setHighlightedPatientIndex(-1); }, [filteredPatients.length]);
  useEffect(() => { if (highlightedPatientIndex >= 0) { const element = document.getElementById(`patient-item-${highlightedPatientIndex}`); if (element) element.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } }, [highlightedPatientIndex]);

  // TR resequence policy (owner rules Nov 9 2026): pickups keep their numbers, pending
  // deliveries are renumbered by distance from store. A transfer to ANOTHER driver
  // leaves TR numbers untouched; the same driver on a new date resequences both
  // dates; an ADMIN resequences every driver on that date.
  const runResequencePolicy = useCallback(async ({ prevDeliveryDate = '', prevDriverId = '', deliveryDate, driverId } = {}) => {
    try {
      const { resequencePendingTrackingNumbers } = await import('@/components/utils/recalculateTrackingNumbersLocal');
      await resequencePendingTrackingNumbers({
        user: currentUser,
        storeIds: currentUser?.store_ids,
        deliveryDate: deliveryDate || formData.delivery_date,
        driverId: driverId || formData.driver_id,
        prevDeliveryDate,
        prevDriverId,
        stores,
        patients,
        updateDeliveryLocal,
        fallbackDeliveries: [...(allDeliveries || []), ...(stagedDeliveries || [])],
      });
    } catch (_) { /* best effort */ }
  }, [currentUser, formData.delivery_date, formData.driver_id, formData.company_id, stores, patients, allDeliveries, stagedDeliveries]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (isSaving) return false;
    setIsSaving(true); setError(null);
    try {
      const currentTravelMode = getPreferredTravelMode(appUsers || [], currentUser?.id);
      const dataToSave = await buildInTransitDirectSaveData({ prepareDeliverySaveData, formData, delivery, isCompletionStatus, completionTime, selectedPatient, stores, allDeliveries, stagedDeliveries, currentTravelMode });
      // OWNER REPORT (Nov 9 2026): records reached the DB with a pickup pointing at the
      // AM stop while ampm_deliveries still said PM, and a save then wrote the stale PM
      // back (remote log: puid zsA + ampm PM in the same payload). The pickup attached
      // through puid is the source of truth, so resolve the slot from it at write time.
      // EXCEPTION (owner report Nov 14 2026): when the record being saved IS the
      // pickup itself, its own AM/PM edit is authoritative. The lookup below
      // matched the pickup against ITSELF (stop_id === puid), rewrote the new
      // slot back to the old one, and the snapshot compare then decided nothing
      // had changed — so "Update Pickup" closed the form without ever saving.
      const inheritSlotFromPickup = shouldInheritSlotFromPickup({ delivery, formData, dataToSave });
      if (inheritSlotFromPickup) {
        try {
          const _slotPickup = [...(allDeliveries || []), ...(stagedDeliveries || [])]
            .find((d) => d && !d.patient_id && (d.stop_id || d.puid) && (d.stop_id || d.puid) === (dataToSave.puid || formData.puid));
          if (_slotPickup?.ampm_deliveries) dataToSave.ampm_deliveries = _slotPickup.ampm_deliveries;
        } catch (_) { /* no pickup available: keep the form value */ }
      }
      if (delivery?.id && !delivery?.patient_id && buildPickupSnapshot(delivery) === buildPickupSnapshot(dataToSave)) { import('../utils/deliveryFormActionHelpers').then(({ closeDeliveryFormAfterSave }) => closeDeliveryFormAfterSave({ handleClearForm, onCancel })).catch(() => { handleClearForm(); onCancel(); }); return true; }
      if (delivery?.id && delivery?.patient_id && formData.patient_id) { try { await updatePatientLocal(formData.patient_id, buildPatientUpdatePayload(formData)); } catch (error) { console.error('❌ [DeliveryForm] Failed to sync patient changes:', error); } }
      const { driverChanged, dateChanged, timeWindowChanged, travelModeChanged, statusChangedToInTransit, statusChangedToCompletion, actualDeliveryTimeChanged, codWasRemoved } = getDeliverySubmitFlags({ delivery, formData, dataToSave });
      // Reopening a terminal stop (completed/failed/cancelled) MUST clear its completion
      // stamps. The old actual_delivery_time/arrival_time belong to the abandoned
      // attempt — while they remain, downstream logic (finished-stop sorting, stats,
      // dashboard grouping) still treats the stop as complete and reverts the card.
      const TERMINAL = ['completed', 'failed', 'cancelled'];
      const reopenedFromTerminal = !!delivery?.id && TERMINAL.includes(delivery?.status) && !TERMINAL.includes(formData.status);
      if (reopenedFromTerminal) {
        dataToSave.actual_delivery_time = null;
        dataToSave.arrival_time = null;
      }
      const travelModeOnly = !!delivery && travelModeChanged && !driverChanged && !dateChanged && !timeWindowChanged && !statusChangedToInTransit && !statusChangedToCompletion && !actualDeliveryTimeChanged;
      const oldDriver = driverChanged ? drivers.find((d) => d?.id === delivery.driver_id) : null;
      const newDriver = driverChanged ? drivers.find((d) => d?.id === formData.driver_id) : null;
      // OWNER RULE (Nov 26 2026): a date move clears the windows — never stamp a
      // hardcoded '10:00' window (it floored the sort and the ETA ladder).
      // OWNER RULE (Dec 16 2026): "make sure the transferred stop keeps its
      // status whether it's pending or in transit." A date change used to force
      // every moved stop to in_transit, which mislabelled a pending stop as
      // already in hand on its new day. The status now travels with the stop.
      if (dateChanged) { dataToSave.time_window_start = ''; dataToSave.time_window_end = ''; }
      // Reassignment (driver or date change) resets stale attempt timestamps: the
      // arrival/actual-delivery times belong to the previous attempt context and
      // must not carry over to the new driver/date. Completed stops keep their
      // times (history/payroll integrity); dateChanged already forces in_transit.
      if (delivery?.id && (driverChanged || dateChanged) && (dataToSave.status || formData.status) !== 'completed') {
        dataToSave.arrival_time = null;
        dataToSave.actual_delivery_time = null;
      }
      // ── OWNER SPEC Nov 3 2026: FISH THE TRANSFERRED STOP INTO THE NEW DAY ──
      // A date and/or driver move is not just a field edit: the stop has to be
      // re-hung on the target day's pickup skeleton. The shared corridor rule in
      // routeRules.js decides its start time (09:00 lead before the first pickup,
      // a pickup window + 5, or the tail pickup + 5), the PUID re-points at the
      // patient's store pickup when the DATE changes (created first if that day
      // has no pickups yet), the old window's end time is cleared, and the
      // transfer note is appended. Same-date driver moves keep their PUID.
      let transferTarget = null;
      if (delivery?.id && delivery?.patient_id && (driverChanged || dateChanged)
        && !TERMINAL.includes(formData.status) && !delivery.is_cycling_marker
        && !String(delivery.id).toUpperCase().startsWith('ISP-')
        && !String(delivery.id).toUpperCase().startsWith('ISD-')) {
        try {
          const placement = await resolveTransferPlacement({
            delivery,
            targetDate: dataToSave.delivery_date || formData.delivery_date,
            targetDriverId: dataToSave.driver_id || formData.driver_id,
            targetDriverName: formData.driver_name || delivery.driver_name || '',
            allDeliveries,
            stores,
            drivers,
            patients,
          });
          if (placement) {
            if (placement.puid) dataToSave.puid = placement.puid;
            // OWNER DECISION (Nov 25 2026): a date change leaves the start BLANK
            // (unless the patient has her own window) so the new date's optimizer
            // places the stop freely instead of clamping it to a fixed time.
            if (placement.clearStart) {
              dataToSave.delivery_time_start = '';
              dataToSave.delivery_time_end = '';
              // A cleared window must not keep the ETA computed from it.
              dataToSave.delivery_time_eta = '';
              dataToSave.time_window_start = '';
              dataToSave.time_window_end = '';
              // Save-time signal: handleSaveDelivery must not refill these from
              // the patient window (owner report Nov 25 2026).
              dataToSave._blankWindowOnTransfer = true;
            }
            else if (placement.delivery_time_start) dataToSave.delivery_time_start = placement.delivery_time_start;
            dataToSave.delivery_time_end = '';
            if (placement.delivery_notes) dataToSave.delivery_notes = placement.delivery_notes;
            // Belt and braces on the leg state: the central write gateways already
            // drop this on a move (applyMoveReset), but the transfer payload carries
            // it explicitly so a stale leg can never survive the save.
            dataToSave.encoded_polyline = null;
            dataToSave.polyline_from_order = null;
            dataToSave.PolylineUpdated = false;
            dataToSave.deviation_waypoints = [];
            dataToSave.estimated_distance_km = null;
            dataToSave.estimated_duration_minutes = null;
            dataToSave.travel_dist = 0;
          }
          // The transfer has to RE-RUN the target route, not just re-tag the stop
          // (owner report Nov 3 2026: the moved stop kept its old position, leg and
          // TR#). Stashed here; the side effects kick it off AFTER the write lands,
          // because the optimizer reads the route from the server.
          transferOptimizationRef.current = { placed: !!placement };
          if (placement) {
            transferTarget = {
              deliveryId: delivery.id,
              driverId: dataToSave.driver_id || formData.driver_id,
              deliveryDate: dataToSave.delivery_date || formData.delivery_date,
            };
          }
        } catch (err) {
          console.warn('[DeliveryForm] transfer placement failed:', err?.message || err);
        }
      }
      if (statusChangedToCompletion) dataToSave.isNextDelivery = false;
      // OWNER RULE (Dec 16 2026): "any next delivery flags need to be set to
      // false for transferred stops to another date or driver." The moved stop
      // used to carry the flag onto its new route, where the old route's guard
      // and the new route's guard fought over it and the stop bounced dates.
      if (driverChanged || dateChanged) {
        dataToSave.isNextDelivery = false;
        dataToSave.next_flag_owner = null;
      }
      // COD removed on an existing delivery — clear payment bookkeeping on the save
      // (replicates the old updateSquareCODIfChanged case-2 mutation).
      const codRemovedOnEdit = delivery?.id && Number(delivery.cod_total_amount_required || 0) > 0 && Number(formData.cod_total_amount_required || 0) <= 0;
      if (codRemovedOnEdit) {
        dataToSave.cod_payments = []; dataToSave.cod_payment_type = 'No Payment'; dataToSave.cod_amount = '';
        // CARD BALANCE REVERSAL (owner rule Nov 18 2026, Londonderry $10.50):
        // the COD was being deducted from the store card estimate, so removing
        // it must add that amount back. Fire-and-forget, never blocks the save.
        try {
          const { reverseCodDeductionForDelivery } = await import('../utils/cardBalanceAdjustments');
          reverseCodDeductionForDelivery({ ...delivery, id: delivery.id, cod_total_amount_required: delivery.cod_total_amount_required, store_id: delivery.store_id || formData.store_id, patient_name: delivery.patient_name || formData.patient_name }, { kind: 'cod_removed', storeName: delivery?.store_name || null }).catch(() => null);
        } catch (_) { /* non-fatal */ }
      }
      if (delivery?.id) {
        // Re-sync the baseline to the value we're about to commit — once this save
        // lands, that status is the new known-safe value, so live updates for the
        // rest of this open session compare against it instead of the stale one.
        baselineStatusRef.current = dataToSave.status || formData.status;
        baselineDateRef.current = dataToSave.delivery_date || formData.delivery_date || null;
        baselineWindowStartRef.current = dataToSave.delivery_time_start ?? formData.delivery_time_start ?? null;
        baselineWindowEndRef.current = dataToSave.delivery_time_end ?? formData.delivery_time_end ?? null;
        // Register before the backend write so the WS echo is recognized as self-originated
        try { const { smartRefreshManager: srm } = await import('../utils/smartRefreshManager'); srm.registerPendingUpdate(delivery.id, formData.driver_id, formData.delivery_date); } catch (_) {}
        // OWNER REPORT Nov 3 2026: a transfer used to reach the receiving device as
        // 3-5 separate renders (record write + sweep + optimizer + marker). On a
        // transfer the record write goes out SILENT and the single route_commit
        // marker fired at the end of the placement run carries the whole change.
        await updateDeliveryLocal(delivery.id, buildUpdatedDeliveryPayload({ dataToSave, formData }), { skipSmartRefresh: true, silentServer: Boolean(transferTarget) });
        // SQUARE BALANCES LINK (owner request Dec 24 2026): "we need that to link
        // to the square balances page so that the not tapped in the card spend
        // badge and totals match up." The badge chosen here is the same choice the
        // balances page's pill shows, and the card math reads that pill's mark, so
        // red writes Not Tapped and green writes Card Spend. A stop whose COD was
        // cleared drops its mark. Fire-and-forget: the delivery write never waits.
        syncCodCardSpendMark(
          delivery.id,
          Number(formData.cod_total_amount_required || 0) > 0 ? formData.cod_card_spend_expected !== false : null,
          currentUser?.id
        ).catch(() => {});
        // OWNER REPORT (Nov 9 2026): Update must resequence TR#s for the same
        // Store + Date + Driver, sorted by distance from store first. This is the
        // path the Edit Delivery form actually takes, so the resequence lives here
        // too (the dashboard handler is not involved for a saved stop).
        await runResequencePolicy({
          prevDeliveryDate: delivery?.delivery_date || '',
          prevDriverId: delivery?.driver_id || '',
          deliveryDate: dataToSave.delivery_date || formData.delivery_date,
          driverId: dataToSave.driver_id || formData.driver_id,
        });
        // ONE Square reconcile for every edit path (create-on-activate, amount change,
        // COD added/removed, terminal transition). The backend decides from the
        // authoritative record; the patch carries the just-written form values.
        syncDeliverySquareCod(delivery.id, {
          status: formData.status,
          cod_total_amount_required: Number(formData.cod_total_amount_required || 0) / 100,
          cod_payments: formData.cod_payments,
          cod_payment_type: formData.cod_payment_type,
          patient_name: formData.patient_name,
          delivery_date: formData.delivery_date,
          store_id: formData.store_id
        });
        // OWNER DIRECTIVE (Dec 22 2026): "keep the status as canceled and just allow
        // us to hit the update interstore button to save the canceled state." The
        // bottom Cancel button is gone from the InterStore form, so saving Cancelled
        // through Update must do everything the old cancel path did: cancel the
        // paired leg, stamp the missing arrival/completed times, tell the driver and
        // re-elect the next flag. Runs AFTER the record write above, so the stamps
        // land on a row that already reads cancelled and nothing overwrites them.
        try {
          const _istUpper = String(delivery.delivery_id || '').toUpperCase();
          const _isInterStoreLegSaved = _istUpper.startsWith('ISP-') || _istUpper.startsWith('ISD-')
            || !!(delivery._interstore_source_id || delivery._interstore_dest_id);
          if (_isInterStoreLegSaved && formData.status === 'cancelled' && delivery.status !== 'cancelled') {
            cancelInterStoreStop({ delivery, currentUser, appUsers, rows: allDeliveries })
              .catch((err) => console.warn('[DeliveryForm] InterStore cancel side-effects failed:', err?.message || err));
          }
        } catch (err) {
          console.warn('[DeliveryForm] InterStore cancel side-effects failed:', err?.message || err);
        }
        const skipImmediateDeliveriesUpdatedEvent = Boolean(timeWindowChanged || travelModeOnly);
        if (['completed', 'failed', 'cancelled'].includes(formData.status)) {
          const expectedTravelDist = Number(dataToSave.travel_dist ?? formData.travel_dist ?? 0);
          const currentTravelDist = Number(delivery?.travel_dist ?? 0);
          const shouldRefreshTravelDist = currentTravelDist <= 0 || (expectedTravelDist > 0 && Math.abs(currentTravelDist - expectedTravelDist) > 0.25);
          if (shouldRefreshTravelDist) { setTimeout(() => { base44.functions.invoke('recalculateTravelDistance', { deliveryId: delivery.id, expectedTravelDist, force: false }).catch((err) => console.warn('⚠️ [DeliveryForm] Travel distance refresh failed:', err?.message || err)); }, 0); }
        }
        if (statusChangedToCompletion) triggerPatientLastDeliverySync({ delivery: { ...delivery, ...dataToSave, status: formData.status, patient_id: delivery.patient_id, delivery_date: formData.delivery_date }, previousStatus: delivery.status });
        // Only refresh stats on terminal status changes — pending/Staged edits don't affect stats
        // (pending stops are already counted, staged stops aren't on the route yet).
        if (statusChangedToCompletion) window.dispatchEvent(new CustomEvent('refreshDeliveryStats'));
        if (!skipImmediateDeliveriesUpdatedEvent) { window.dispatchEvent(new CustomEvent('deliveriesUpdated', { detail: { deliveryId: delivery.id, deliveryDate: formData.delivery_date, driverId: formData.driver_id, triggeredBy: travelModeOnly ? 'deliveryFormTravelModeOnly' : 'deliveryFormUpdate', preserveLocalState: true } })); }
      } else {
        if (buttonState === 'add' || buttonState === 'updateStaged' || buttonState === 'done') { setIsSaving(false); return false; }
        let resolvedPuid = dataToSave.puid || '';
        const _isDMR = isDmrDelivery(formData) || isDmrDelivery(selectedPatient);
        if (!delivery?.id && pendingRoutePickup?._pendingCreate && !isPickupMode && !_isDMR) {
          const pickupStore = stores?.find((s) => s && s.id === pendingRoutePickup.store_id);
          const pickupTimes = resolvePickupTimeWindow({ store: pickupStore, deliveryDate: pendingRoutePickup.delivery_date, timeSlot: pendingRoutePickup.ampm_deliveries || 'AM' });
          const createdPickup = await createDeliveryLocal({ ...pendingRoutePickup, status: 'en_route', delivery_time_start: pickupTimes?.delivery_time_start || '', delivery_time_end: pickupTimes?.delivery_time_end || '', time_window_start: pickupTimes?.delivery_time_start || '', time_window_end: pickupTimes?.delivery_time_end || '' });
          resolvedPuid = createdPickup?.stop_id || createdPickup?.puid || pendingRoutePickup.stop_id || '';
          setPendingRoutePickup(null); setSelectedRoutePickup(createdPickup || null); setSelectedPickupOption(buildPickupSelectValue(createdPickup || pendingRoutePickup));
        }
        // A new DMR delivery is created as in_transit whatever the form's status
        // dropdown says (owner rule, Dec 23 2026).
        const _createStatus = (!delivery?.id && _isDMR) ? 'in_transit' : dataToSave.status;
        await onSave({ ...dataToSave, status: _createStatus, puid: resolvedPuid, receipt_barcode_values: Array.isArray(formData.receipt_barcode_values) ? formData.receipt_barcode_values : [] });
      }
      await runDeliverySubmitSideEffects({ delivery, formData, selectedPatient, currentUser, oldDriver, newDriver, driverChanged, isCurrentUserDriver: userHasRole(currentUser, 'driver'), statusChangedToCompletion, actualDeliveryTimeChanged, timeWindowChanged, travelModeChanged, t: dataToSave.actual_delivery_time, allDeliveries, isPickupMode, updateDeliveryLocal, dateChanged, transferOptimized: Boolean(transferOptimizationRef.current?.placed), skipRouteOptimization: Boolean(delivery?.isNextDelivery && ['completed', 'failed', 'cancelled'].includes(formData.status)) });

      // OWNER FIX Nov 3 2026: place the transferred stop on its new route NOW, from
      // local data, and renumber TR# with it. Runs after the write so IDB already
      // holds the new date/driver; fire-and-forget so the form closes instantly.
      if (transferTarget) {
        (async () => {
          try {
            const { optimizeTransferredStopRoute } = await import('../utils/optimizeTransferredStopRoute');
            await optimizeTransferredStopRoute({
              ...transferTarget,
              stores,
              patients,
              // OWNER RULE (Nov 9 2026): a transferred delivery KEEPS its TR#
              // and neither route gets renumbered. Only the ORDER changes.
              recalcTrackingNumbers: false,
              source: 'transfer_new_route',
            });
          } catch (err) {
            console.warn('⚠️ [DeliveryForm] Transfer re-optimization failed:', err?.message || err);
          }
        })();
      }
      transferOptimizationRef.current = null;
      return true;
    } catch (error) { setError(error.message); return false; }
    finally { setIsSaving(false); }
  };

  const handleCancelClick = useCallback(() => {
    const hasNewStagedDeliveries = stagedDeliveries.some((d) => !d.id);
    if (hasNewStagedDeliveries && !delivery) {
      const confirmed = window.confirm('You have unsaved deliveries. Discard them?');
      if (confirmed) {
        (async()=>{try{const c=stagedDeliveries.filter(d=>!d.patient_id&&d._autoCreated);for(const p of c){const attached=stagedDeliveries.some(sd=>sd.patient_id&&sd.puid===p.stop_id);if(!attached&&p.id){await deleteDeliveryLocal(p.id);autoCreatedPickupsRef.current.delete(p.id);}}setStagedDeliveries(prev=>{const hasAttached=(sid)=>prev.some(sd=>sd.patient_id&&sd.puid===sid);return prev.filter(d=>!( !d.patient_id && d._autoCreated && !hasAttached(d.stop_id) ));});}catch(e){}})();
        setStagedDeliveries([]); setProjectedDeliveries([]); hasLoadedPending.current = false;
        import('../utils/deliveryFormActionHelpers').then(({ resumeDeliveryFormManagers }) => resumeDeliveryFormManagers()).catch((error) => { console.warn('⚠️ [DeliveryForm] Failed to resume managers:', error); });
        flushPendingInterStoreOptimizations();
        import('../utils/deliveryFormActionHelpers').then(({ closeDeliveryFormAfterSave }) => closeDeliveryFormAfterSave({ handleClearForm, onCancel })).catch(()=>{handleClearForm();onCancel();});
      }
    } else {
      if (!delivery) hasLoadedPending.current = false;
      // OWNER REPORT (Dec 23 2026): the Add To Route footer read "S: 0 P: 1" on a
      // blank form. The queue was only ever cleared in the confirm branch above,
      // i.e. only when a NEW (no id) delivery was staged. An existing staged row
      // (a delivery staged earlier in the session, or an auto-created pickup that
      // already has an id) therefore survived the close, so it reappeared as a
      // phantom P count on every later open of the dialog — and Done would have
      // re-saved that row. Cancel means discard: close the dialog with an empty
      // queue. Nothing is deleted here, so a record that already exists is left
      // exactly as it is.
      if (!delivery && stagedDeliveries.length > 0) {
        setStagedDeliveries([]);
        setProjectedDeliveries([]);
      }
      resumeDeliveryFormManagers().catch((error) => { console.warn('⚠️ [DeliveryForm] Failed to resume managers:', error); });
      flushPendingInterStoreOptimizations();
      import('../utils/deliveryFormActionHelpers').then(({ closeDeliveryFormAfterSave }) => closeDeliveryFormAfterSave({ handleClearForm, onCancel })).catch(()=>{handleClearForm();onCancel();});
    }
  }, [stagedDeliveries, onCancel, delivery]);

  useEffect(() => {
    const handleEscapeKey = (event) => {
      if (event.key !== 'Escape') return;
      // OWNER SPEC (Nov 24 2026): Escape closes the TOP-MOST form/dialog first and
      // leaves the layers below untouched. A dialog or the patient form stacked
      // above this form handles its own Escape, so bail out and let it close.
      if (isPatientFormOpen) return;
      const openOverlay = document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]');
      if (openOverlay) return;
      event.preventDefault();
      // The open patient-results panel sits above the form too: close it only.
      if (patientSearch && patientSearch !== '__locked__') {
        setPatientSearch(''); setHighlightedPatientIndex(-1);
        return;
      }
      if (showCameraOverlay) { stopCamera(); setShowCameraOverlay(false); setIsScanning(false); }
      else if (delivery || cancelButtonState !== 'clear') { handleCancelClick(); }
      else { handleClearForm(); }
    };
    document.addEventListener('keydown', handleEscapeKey);
    return () => document.removeEventListener('keydown', handleEscapeKey);
  }, [cancelButtonState, delivery, handleCancelClick, handleClearForm, showCameraOverlay, stopCamera, isPatientFormOpen, patientSearch]);

  useEffect(() => {
    const handleKeyDown = (e) => { if (e.shiftKey || e.ctrlKey || e.metaKey) setIsMultiSelectMode(true); };
    const handleKeyUp = (e) => { if (!e.shiftKey && !e.ctrlKey && !e.metaKey) setIsMultiSelectMode(false); };
    window.addEventListener('keydown', handleKeyDown);
    return () => { window.removeEventListener('keydown', handleKeyDown); window.removeEventListener('keyup', handleKeyUp); };
  }, []);

  // The patient form is the top-most layer while it is open: one Escape closes it
  // and nothing else. Capture phase so it beats the delivery form's own handler.
  useEffect(() => {
    if (!isPatientFormOpen) return;
    const handlePatientFormEscape = (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setIsPatientFormOpen(false);
    };
    document.addEventListener('keydown', handlePatientFormEscape, true);
    return () => document.removeEventListener('keydown', handlePatientFormEscape, true);
  }, [isPatientFormOpen]);

  useEffect(() => {
    if (shouldAutoFocusFields) requestAnimationFrame(() => { patientSearchInputRef.current?.focus?.(); });
    setIsFormOverlayOpen(true);
    // Pause managers individually so one failure doesn't block the rest
    import('../utils/smartRefreshManager').then(({ smartRefreshManager }) => smartRefreshManager.pause()).catch(() => {});
    import('../utils/routePolylineManager').then(({ routePolylineManager }) => routePolylineManager?.pause?.()).catch(() => {});
    import('../utils/fabControlEvents').then(({ fabControlEvents }) => fabControlEvents.pauseFAB()).catch(() => {});
    return () => {
      setIsFormOverlayOpen(false);
      loadedDeliveryIdRef.current = null;
      import('../utils/smartRefreshManager').then(({ smartRefreshManager }) => { smartRefreshManager.resume(); }).catch(() => {});
      import('../utils/routePolylineManager').then(({ routePolylineManager }) => routePolylineManager?.resume?.()).catch(() => {});
      import('../utils/fabControlEvents').then(({ fabControlEvents }) => fabControlEvents.resumeFAB()).catch(() => {});
      // Removed refreshDeliveryStats — handleSubmit and handleBatchSave fire it conditionally.
      // Form unmount fires after every interaction including staging-only, causing redundant IDB scans.
    };
  }, [setIsFormOverlayOpen]);

  const handleRecurringChange = useCallback((checked) => {
    if (!checked) { setFormData((prev) => clearRecurringSelection(prev)); setShowDayPopup(false); }
    else { setFormData((prev) => ({ ...prev, recurring: true })); }
  }, []);

  const handleFrequencyChange = useCallback((newFrequency) => {
    if (newFrequency === 'weekly' || newFrequency === 'bi-weekly' || newFrequency === 'weekly-x4') { setActiveRecurringType(newFrequency); setShowDayPopup(true); }
    else { setShowDayPopup(false); setActiveRecurringType(null); }
    setFormData((prev) => {
      const newState = { ...prev, recurring_daily: newFrequency === 'daily', recurring_biweekly: newFrequency === 'bi-weekly', recurring_weekly_x4: newFrequency === 'weekly-x4', recurring_monthly: newFrequency === 'monthly', recurring_bimonthly: newFrequency === 'bi-monthly' };
      if (newFrequency !== 'weekly' && newFrequency !== 'bi-weekly' && newFrequency !== 'weekly-x4') { newState.recurring_weekly_mon = false; newState.recurring_weekly_tue = false; newState.recurring_weekly_wed = false; newState.recurring_weekly_thu = false; newState.recurring_weekly_fri = false; newState.recurring_weekly_sat = false; newState.recurring_weekly_sun = false; }
      if (newFrequency) newState.recurring = true;
      return newState;
    });
  }, []);

  const handleWeeklyDaysDone = useCallback(() => {
    setShowDayPopup(false); setActiveRecurringType(null);
    setFormData((prev) => {
      const anyDaySelected = prev.recurring_weekly_mon || prev.recurring_weekly_tue || prev.recurring_weekly_wed || prev.recurring_weekly_thu || prev.recurring_weekly_fri || prev.recurring_weekly_sat || prev.recurring_weekly_sun;
      const newRecurringState = anyDaySelected || prev.recurring_daily || prev.recurring_biweekly || prev.recurring_weekly_x4 || prev.recurring_monthly || prev.recurring_bimonthly;
      return { ...prev, recurring: newRecurringState };
    });
  }, []);

  useEffect(() => {
    if (delivery || !allDeliveries || !formData.driver_id || !formData.delivery_date) return;
    const existingActiveStops = allDeliveries.filter((d) => d && d.patient_id && d.driver_id === formData.driver_id && d.delivery_date === formData.delivery_date && ['pending', 'en_route', 'in_transit'].includes(d.status));
    setIsNewRouteWithZeroStops(existingActiveStops.length === 0);
  }, [delivery, allDeliveries, formData.driver_id, formData.delivery_date]);

  useEffect(() => {
    if (delivery || stagedDeliveries.length === 0) return;
    // OWNER RULE (Nov 19 2026): a row the Update button just wrote, or the row being
    // edited, is never "deleted". The pool is a date window, so moving a stop to an
    // earlier date briefly drops it out of the window and this check used to queue a
    // real deletion for it.
    const deletedPendingDeliveries = stagedDeliveries.filter((staged) => {
      if (!staged.id) return false;
      if (staged._tempId === editingStagedId) return false;
      if (pendingRowOverridesRef.current.has(String(staged.id))) return false;
      return !widenedDeliveries?.some((d) => d && d.id === staged.id);
    });
    if (deletedPendingDeliveries.length > 0) {
      deletedPendingDeliveries.forEach((del) => registerDeletedDeliveryId(del.id));
      setStagedDeliveries((prev) => prev.filter((staged) => !deletedPendingDeliveries.some((del) => del.id === staged.id)));
      const remainingStagedIds = new Set(stagedDeliveries.filter((staged) => !deletedPendingDeliveries.some((del) => del.id === staged.id)).map((d) => d.patient_id).filter(Boolean));
      const filteredPredictions = fullPredictionListRef.current.filter((pred) => !remainingStagedIds.has(pred.patient_id));
      setProjectedDeliveries(filteredPredictions);
      if (editingStagedId && deletedPendingDeliveries.some((d) => d._tempId === editingStagedId)) { setEditingStagedId(null); handleClearForm(); }
    }
  }, [widenedDeliveries, stagedDeliveries.length, delivery, editingStagedId]);

  // Pending panel follows the FORM's Delivery Date + Driver, not the dashboard date,
  // and reloads whenever either changes (owner fix Nov 8 2026). The old guard
  // (hasLoadedPending) fired once per form-open, so switching the form date kept the
  // previous date's rows, complete with their old date section headers.
  // OWNER FIX (Nov 8 2026): two separate faults made the panel depend on WHEN it opened.
  // 1) the load required the dashboard allDeliveries prop, which is not populated yet if
  //    the form opens straight after boot; 2) a one-shot key latched the first result, so a
  //    later date change never reloaded. Both are gone: every run gets a request id, only
  //    the newest run may write, and the pool comes from the cache plus the server.
  const pendingReqRef = useRef(0);
  const pendingPoolSignature = useMemo(
    () => (widenedDeliveries || []).map((d) => `${d.id || d.delivery_id}:${d.updated_date || ''}`).sort().join(','),
    [widenedDeliveries]
  );
  useEffect(() => {
    if (delivery) return;
    // OWNER RULE (Nov 19 2026): while a staged/pending row is being edited the
    // panel must NOT reload from the pool. Changing the date or driver mid-edit
    // re-filtered the list, rebuilt the card from stale data and dragged the row
    // out from under the editor. The panel refreshes only on Clear, Add or Update.
    if (editingStagedId) return;
    const formDate = formData.delivery_date || suggestedDate || '';
    const formDriverId = formData.driver_id || '';
    if (!formDate || !currentUser || !Array.isArray(patients) || !Array.isArray(stores) || !patients.length || !stores.length) return;
    const reqId = ++pendingReqRef.current;
    let cancelled = false;
    hasLoadedPending.current = true;
    (async () => {
      let pool = Array.isArray(widenedDeliveries) ? widenedDeliveries : (Array.isArray(allDeliveries) ? allDeliveries : []);
      let pendingDeliveries = [];
      // The two-week future pass in the boot sync is what fills the cache for the
      // selected city, so the panel normally needs no query of its own. Only when the
      // pool still has nothing do we ask the server for pending posts from this date on.
      try {
        const cached = await offlineDB.getRecentDeliveries(30);
        if (Array.isArray(cached) && cached.length) {
          // OWNER REPORT (Dec 3 2026): "I scan barcodes or change delivery data on the
          // Add to Route form, it reverts, and only appears once I update another
          // pending stop — and editing the same stop again loses what I saved."
          // The old merge spread [...cached, ...pool], so the DASHBOARD's in-memory
          // list (widenedDeliveries, refreshed later by WS/notifyMutation) overwrote the
          // freshly written IndexedDB row for the same id. The panel then repainted the
          // OLD values, and a second edit read them back and saved them over the real
          // data. Keep the row with the newer updated_date instead: our own
          // updateDeliveryLocal write stamps updated_date = now, so it wins until the
          // pool genuinely catches up.
          const _rowTs = (row) => {
            const t = Date.parse(row?.updated_date || '') || 0;
            return Number.isFinite(t) ? t : 0;
          };
          const byId = new Map();
          [...cached, ...pool].forEach((row) => {
            if (!row || !(row.id || row.delivery_id)) return;
            const key = row.id || row.delivery_id;
            const existing = byId.get(key);
            if (!existing) { byId.set(key, row); return; }
            byId.set(key, _rowTs(row) > _rowTs(existing) ? row : existing);
          });
          pool = Array.from(byId.values());
        }
      } catch { /* no cache available, fall through to the server */ }
      if (cancelled || pendingReqRef.current !== reqId) return;
      pendingDeliveries = filterPendingDeliveriesForUser({
        allDeliveries: pool, selectedDate: formDate, selectedDriverId: formDriverId, currentUser, userHasRole
      });
      if (pendingDeliveries.length === 0) {
        try {
          const serverPending = await base44.entities.Delivery
            .filter({ status: 'pending', delivery_date: { $gte: formDate } }, '-delivery_date', 300)
            .catch(() => []);
          if (Array.isArray(serverPending) && serverPending.length) {
            const scoped = filterPendingDeliveriesForUser({
              allDeliveries: serverPending, selectedDate: formDate, selectedDriverId: formDriverId, currentUser, userHasRole
            });
            if (scoped.length) { pendingDeliveries = scoped; pool = [...serverPending, ...pool]; }
          }
        } catch { /* offline */ }
      }
      if (cancelled || pendingReqRef.current !== reqId) return;
      const stagedItems = pendingDeliveries.length
        ? mapPendingDeliveriesToStaged({ pendingDeliveries, patients, stores, allDeliveries: pool, calculateDistance })
        : [];
      // OWNER REPORT (Nov 8 2026): a projected patient added with the + icon (or a
      // patient added through the search field) flashed in then vanished while the
      // info side still showed it. This loader replaces the whole list from the
      // pending pool, and unsaved rows are not in that pool, so every pool refresh
      // wiped them. Unsaved rows (no server id) are now carried across every reload.
      const mergeUnsavedBase = (prev) => {
        // SCANNED BARCODES SURVIVE A POOL REFRESH (owner report Dec 30 2026):
        // "barcodes scanned into deliveries for Collingwood ... keep having them
        // here and disappear in the stage panel." A pool refresh rebuilds every row
        // from the pending set, and a row that arrives WITHOUT barcode_values (the
        // store device's write is still queued, or the server copy predates it)
        // replaced the row that had them, so the count badge vanished and came back.
        // A barcode list is only ever added to by scanning, so an incoming row that
        // carries none keeps what the panel already shows for the same row.
        const _keepScans = (incoming) => {
          const _key = (r) => (r?.id ? `id:${r.id}` : (r?.patient_id ? `pid:${r.patient_id}` : null));
          const byKey = new Map();
          for (const r of (prev || [])) {
            const k = _key(r);
            if (k) byKey.set(k, r);
          }
          const has = (v) => Array.isArray(v) && v.length > 0;
          const out = (incoming || []).map((it) => {
            const k = _key(it);
            const local = k ? byKey.get(k) : null;
            if (!local) return it;
            const keepRx = !has(it.barcode_values) && has(local.barcode_values);
            const keepRcpt = !has(it.receipt_barcode_values) && has(local.receipt_barcode_values);
            if (!keepRx && !keepRcpt) return it;
            return {
              ...it,
              ...(keepRx ? { barcode_values: local.barcode_values } : {}),
              ...(keepRcpt ? { receipt_barcode_values: local.receipt_barcode_values } : {}),
            };
          });
          return out;
        };
        // Only rows that still belong to THIS form's date/driver are carried over,
        // so switching date or driver never drags a stale unsaved row along.
        const unsaved = (prev || []).filter((it) => it && !it.id
          && (!it.delivery_date || it.delivery_date === formDate)
          && (!formDriverId || !it.driver_id || it.driver_id === formDriverId));
        if (!unsaved.length) return _keepScans(stagedItems2);
        const poolIds = new Set(stagedItems2.map((it) => String(it.id || '')).filter(Boolean));
        const kept = unsaved.filter((it) => !(it.id && poolIds.has(String(it.id))));
        const keptPatientIds = new Set(kept.map((it) => String(it.patient_id || '')).filter(Boolean));
        return _keepScans([...kept, ...stagedItems2.filter((it) => !keptPatientIds.has(String(it.patient_id || '')))]);
      };
      const mergeUnsaved = mergeUnsavedBase;
      // Apply the just-written rows, then drop any pool row whose authoritative
      // override now belongs to a different date/driver (it moved out of scope).
      const overrides = pendingRowOverridesRef.current;
      // Fields the Add to Route form can actually change on a pending row. The
      // override used to be released as soon as date + driver + patient name
      // matched, which is ALWAYS true right after an edit — so the stale pool row
      // won and the saved barcodes/times/notes visibly reverted. Only release the
      // override when the pool row really carries every edited value.
      const OVERRIDE_FIELDS = [
        'patient_name', 'patient_phone', 'delivery_date', 'delivery_time_start', 'delivery_time_end',
        'delivery_time_eta', 'driver_id', 'driver_name', 'store_id', 'ampm_deliveries',
        'prescription_number', 'delivery_instructions', 'delivery_notes', 'tracking_number',
        'stop_id', 'puid', 'status', 'cod_total_amount_required', 'barcode_values',
        'receipt_barcode_values', 'paid_km_override', 'signature_needed', 'fridge_item',
        'oversized', 'dmr_pickup', 'after_hours_pickup', 'no_charge', 'extra_time',
        'cod_card_spend_expected'
      ];
      const _normOverrideVal = (v) => (Array.isArray(v) ? JSON.stringify(v) : (v === null || v === undefined ? '' : String(v)));
      const _overrideCaughtUp = (it, ov) => OVERRIDE_FIELDS.every((f) => {
        if (!(f in it)) {
          // The pool mapping does not expose this field, so it cannot confirm the
          // edit. Releasing the override on that silence is how saved scans were
          // lost: the row fell back to a pool copy with no barcode_values. A field
          // the override actually filled must be confirmed by the pool row first.
          const v = ov[f];
          return v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0);
        }
        return _normOverrideVal(it[f]) === _normOverrideVal(ov[f]);
      });
      const resolvedItems = stagedItems.map((it) => {
        const ov = it?.id ? overrides.get(String(it.id)) : null;
        if (!ov) return it;
        if (_overrideCaughtUp(it, ov)) { overrides.delete(String(it.id)); return it; }
        return { ...it, ...ov };
      }).filter((it) => {
        const ov = it?.id ? overrides.get(String(it.id)) : null;
        if (!ov) return true;
        const date = ov.delivery_date || it.delivery_date;
        const driver = ov.driver_id || it.driver_id;
        return (!formDate || String(date || '') === String(formDate))
          && (!formDriverId || !driver || String(driver) === String(formDriverId));
      });
      const stagedItems2 = resolvedItems;
      const sig = stagedItems2.map((it) => `${it.id || it._tempId}:${it.delivery_date || ''}:${it.driver_id || ''}:${it.patient_name || ''}`).sort().join(',');
      if (sig === stagedSigRef.current) return; // identical set, do not repaint (kills the flicker)
      stagedSigRef.current = sig;
      setStagedDeliveries((prev) => mergeUnsaved(prev));
      setHasChanges(false);
      // A later effect can still clear the list right after this write (owner saw the
      // future rows appear and then vanish as the form finished loading). Re-assert the
      // same rows once more if the panel came up empty.
      if (stagedItems.length) {
        setTimeout(() => {
          if (cancelled) return;
          setStagedDeliveries((prev) => (prev.length === 0 ? mergeUnsaved(prev) : prev));
        }, 500);
      }
    })();
    return () => { cancelled = true; };
  }, [delivery, pendingPoolSignature, currentUser, patients, stores, suggestedDate, formData.delivery_date, formData.driver_id, editingStagedId, pendingReloadKey]);

  // Resolve InterStore From/To locations from delivery_id phone numbers when editing
  useEffect(() => {
    if (!delivery?.id || !isInterStoreMode) return;
    // Already have IDs saved on the delivery — nothing to do
    if (delivery._interstore_source_id && delivery._interstore_dest_id) return;

    const deliveryId = delivery.delivery_id || '';
    if (!deliveryId) return;

    // Parse: ISP-{timestamp}-{fromPhone}-{toPhone}
    const parts = deliveryId.split('-');
    if (parts.length < 4) return;
    const fromPhone = parts[2];
    const toPhone = parts[3];
    if (!fromPhone || !toPhone) return;

    let cancelled = false;
    const resolve = async () => {
      try {
        const allLocs = await base44.entities.InterStoreLocation.list();
        if (cancelled) return;

        const findByPhone = (phone) => allLocs?.find((l) => l?.store_phone && String(l.store_phone).replace(/\D/g, '') === phone);
        const srcLoc = findByPhone(fromPhone);
        const dstLoc = findByPhone(toPhone);

        if (srcLoc || dstLoc) {
          setFormData((prev) => ({
            ...prev,
            _interstore_resolving: false,
            ...(srcLoc ? {
              _interstore_source_id: srcLoc.id,
              _interstore_source_name: srcLoc.store_name,
              _interstore_source_number: srcLoc.store_number || srcLoc.store_name,
            } : {}),
            ...(dstLoc ? {
              _interstore_dest_id: dstLoc.id,
              _interstore_dest_name: dstLoc.store_name,
              _interstore_dest_number: dstLoc.store_number || dstLoc.store_name,
            } : {}),
          }));
        } else {
          setFormData((prev) => ({ ...prev, _interstore_resolving: false }));
        }
      } catch {
        if (!cancelled) setFormData((prev) => ({ ...prev, _interstore_resolving: false }));
      }
    };
    resolve();
    return () => { cancelled = true; };
  }, [delivery?.id, isInterStoreMode]); // eslint-disable-line react-hooks/exhaustive-deps

  const initialPuidRef = useRef(null);
  useEffect(() => { if (delivery && delivery.puid) initialPuidRef.current = delivery.puid; }, [delivery?.id]);
  useEffect(() => {
    if (delivery && initialPuidRef.current) return;
    if (delivery && !isPickupMode && formData.store_id && formData.delivery_date && allDeliveries && stores && !initialPuidRef.current) {
      const store = stores.find((s) => s && s.id === formData.store_id);
      if (store) { const timeSlot = getStoreAssignedTimeSlot(store, formData.delivery_date, allDeliveries); const newPuid = getPickupStopIdForDelivery(store.id, formData.delivery_date, timeSlot, allDeliveries, formData.driver_id); if (newPuid !== formData.puid) setFormData((prev) => ({ ...prev, puid: newPuid || '' })); }
    }
  }, [formData.store_id, delivery, isPickupMode, formData.delivery_date, stores, allDeliveries]);

  const confirmAddProjectedToStaged = useCallback(async (projected) => {
    const store = (freshStores || stores).find((s) => s && s.id === projected.store_id);
    if (!store) { console.error('Store not found for projected delivery:', projected.store_id); return; }
    const patient = patients.find((p) => p && p.id === projected.patient_id);
    if (!patient) { console.error('Patient not found for projected delivery:', projected.patient_id); return; }
    const distanceFromStore = resolveDistanceFromStore({ patient, store, calculateDistance });
    const { autoSelectedDriverId, autoSelectedDriverName } = resolveProjectedDeliveryDriver({ store, patient, deliveryDate: formData.delivery_date, drivers, getDriverNameForStorage, scheduledDriverMap: scheduledDriverMapRef.current });
    const autoDriverId = autoSelectedDriverId || formData.driver_id;
    const timeSlot = formData.ampm_deliveries || getStoreAssignedTimeSlotForDriver(store, formData.delivery_date, autoDriverId, allDeliveries);
    const puid = await resolvePickupPuid({ stagedDeliveries, allDeliveries, storeId: projected.store_id, deliveryDate: formData.delivery_date, driverId: autoDriverId, timeSlot });
    const newStagedItem = buildProjectedStagedItem({ projected, patient, store, formData, timeSlot, autoSelectedDriverId, autoSelectedDriverName, distanceFromStore });
    const finalStagedItem = puid ? { ...newStagedItem, puid } : newStagedItem;
    setProjectedDeliveries((prev) => prev.filter((p) => p.patient_id !== projected.patient_id));
    setStagedDeliveries((prev) => [...prev, finalStagedItem]);
    setHasChanges(true);
    // Auto-select the newly added item so it can be edited immediately
    setTimeout(() => handleStagedDeliveryClick(finalStagedItem), 0);
  }, [formData, freshStores, stores, patients, drivers, allDeliveries, stagedDeliveries, handleStagedDeliveryClick]);

  const sortedStagedDeliveries = useMemo(() => sortStagedDeliveries({ stagedDeliveries, stores, selectedDriverId: formData.driver_id }), [stagedDeliveries, stores, formData.driver_id]);
  // OWNER REPORT (Nov 16 2026): selecting a pending stop for Wednesday made every Monday
  // staged/pending row disappear. The list is filtered to the FORM's driver, and picking a
  // future stop switches that driver, so the other driver's rows were filtered out of view.
  // The staged panel gets an unfiltered copy for its PENDING rows (unsaved staged rows keep
  // following the form's driver) so nothing a user might select again ever vanishes.
  const sortedStagedDeliveriesAll = useMemo(() => sortStagedDeliveries({ stagedDeliveries, stores, selectedDriverId: null }), [stagedDeliveries, stores]);
  const isDispatcherOnly = userHasRole(currentUser, 'dispatcher') && !userHasRole(currentUser, 'admin');
  // OWNER SPEC (Dec 22 2026): projections (the suppressed "No delivery in 2
  // rotations" group included) are filtered to the selected driver's OWN stores,
  // which is their AppUser store_ids, not only the stores where they happen to be
  // the scheduled default. Read here so the sort helper stays a pure function.
  const selectedDriverStoreIds = useMemo(() => {
    const id = formData.driver_id;
    if (!id || id === 'all') return [];
    const u = (appUsers || []).find((a) => a && String(a.id) === String(id));
    return Array.isArray(u?.store_ids) ? u.store_ids : [];
  }, [formData.driver_id, appUsers]);
  const sortedProjectedDeliveries = useMemo(() => sortProjectedDeliveries({ projectedDeliveries, allDeliveries, stores, patients, selectedDriverId: formData.driver_id, deliveryDate: formData.delivery_date, isDispatcher: isDispatcherOnly, scheduledDriverMap, calculateDistance, currentUser, selectedDriverStoreIds }), [projectedDeliveries, allDeliveries, stores, patients, formData.driver_id, formData.delivery_date, isDispatcherOnly, scheduledDriverMap, currentUser, selectedDriverStoreIds]);
  const handleConfirmDelete = useConfirmDelete({ deleteConfirmation, setDeleteConfirmation, sortedStagedDeliveries, stagedDeliveries, editingStagedId, handleClearForm, setStagedDeliveries, setProjectedDeliveries, fullPredictionListRef, allDeliveries, formData, setHasChanges, setHasPendingDeletes, setEditingStagedId, setError, setIsDeletingPending, setAllDeletedWerePending, patientSearchInputRef, shouldAutoFocusFields, registerDeletedDeliveryId });

  // Stat holiday enforcement — on a stat holiday the driver is NOT pre-selected at
  // form-open for dispatchers/admins; it is resolved only after a patient is selected
  // (see resolvePatientDriverAssignment), based on that patient's store's Stats flag.
  // Sole drivers always auto-select themselves on any date, so they are skipped here.
  useEffect(() => {
    if (delivery) return; // only for new deliveries
    if (!formData.delivery_date) { setStatHolidayWarning(null); return; }
    let cancelled = false;
    (async () => {
      try {
        if (!statHolidaysRef.current) statHolidaysRef.current = await loadStatHolidays();
        if (cancelled) return;
        const holiday = getStatHoliday(formData.delivery_date, statHolidaysRef.current);
        if (holiday) {
          setStatHolidayWarning(holiday.holiday_name);
          if (driverManuallyChangedRef.current) return; // user already picked — respect their choice

          // Sole drivers always auto-select themselves — don't clear their driver.
          const isSoleDriver = userHasRole(currentUser, 'driver') && !userHasRole(currentUser, 'admin') && !userHasRole(currentUser, 'dispatcher');
          if (isSoleDriver) return;

          // Dispatchers + admins on a stat holiday: leave the driver blank and do NOT
          // auto-open the dropdown. The driver is resolved after a patient is selected.
          setFormData((prev) => ({ ...prev, driver_id: '', driver_name: '' }));
        } else {
          setStatHolidayWarning(null);
        }
      } catch { /* non-critical */ }
    })();
    return () => { cancelled = true; };
  }, [delivery, formData.delivery_date, currentUser, allDeliveries, allDrivers]);

  // Reset manual-change flag whenever the delivery date changes (so auto-select re-runs)
  const prevDeliveryDateRef = useRef(formData.delivery_date);
  useEffect(() => {
    if (formData.delivery_date !== prevDeliveryDateRef.current) {
      prevDeliveryDateRef.current = formData.delivery_date;
      driverManuallyChangedRef.current = false; // date changed — re-derive scheduled driver
      // OWNER REPORT (Dec 12 2026): a Wednesday stop kept Sharuk, who only drives
      // today. The auto driver was resolved for the OLD date and the auto-select
      // effect skips a filled field, so it survived the date change. Clear it when
      // it is the one we assigned; a driver the user picked is never touched.
      if (!delivery) {
        const autoId = autoAssignedDriverRef.current;
        setFormData((prev) => (autoId && prev.driver_id === autoId
          ? { ...prev, driver_id: '', driver_name: '' }
          : prev));
      }
    }
  }, [formData.delivery_date, delivery]);

  // ── Inactivity auto-commit: only in add_to_route mode, not InterStore, not editing ──
  // Timer continues even when app is backgrounded — so changes are saved rather than lost.
  useEffect(() => {
    if (openMode !== 'add_to_route' || isInterStoreMode || delivery) return;

    const checkInactivity = () => {
      // Use refs for isSaving so we always have the CURRENT value, not a stale closure copy.
      // The closure's isSaving can be stale if a save started/ended between effect re-runs.
      if (autoCommitInProgressRef.current || isSavingRef.current) {
        console.log('[AddToRoute] Auto-commit skipped: in progress or saving');
        return;
      }
      const elapsed = Date.now() - lastInteractionRef.current;
      if (elapsed < INACTIVITY_TIMEOUT_MS) return;

      // Need staged deliveries, pending deletes, OR an in-progress form to auto-commit.
      // Check hasFormData (patient fields) OR core form fields (covers pickup mode where
      // hasFormData is false but store/date/driver are filled).
      const hasCoreFormFields = !!(formData.delivery_date && formData.driver_id && formData.store_id);
      const hasData = stagedDeliveries.length > 0 || hasPendingDeletes || hasFormData || hasCoreFormFields;
      if (!hasData) {
        console.log('[AddToRoute] Auto-commit skipped: no data to save');
        return;
      }

      autoCommitInProgressRef.current = true;
      console.log('[AddToRoute] Auto-commit triggered after 5 min inactivity', {
        stagedCount: stagedDeliveries.length,
        hasFormData: hasFormData,
        hasCoreFormFields,
        hasPendingDeletes,
        editingStagedId: !!editingStagedId
      });

      (async () => {
        try {
          // If editing a staged delivery, update it instead of adding a new one
          if (editingStagedId && hasFormData) {
            console.log('[AddToRoute] Auto-commit: updating staged delivery', editingStagedId);
            await handleUpdateStagedRef.current();
            await new Promise(r => setTimeout(r, 300));
          }
          // If there's an in-progress form with enough data, stage it first
          else if (hasFormData && formData.delivery_date && formData.driver_id && formData.store_id) {
            console.log('[AddToRoute] Auto-committing in-progress form entry before batch save');
            await handleAddToStagingRef.current();
            // Wait for React to flush the stagedDeliveries state update so the
            // batch-save closure (recreated via useCallback deps) sees the new item.
            await new Promise(r => setTimeout(r, 300));
          }
          // If there are core fields but no patient data (pickup mode), try staging as pickup
          else if (!hasFormData && hasCoreFormFields && isPickupMode) {
            console.log('[AddToRoute] Auto-committing pickup form entry before batch save');
            await handleAddToStagingRef.current();
            await new Promise(r => setTimeout(r, 300));
          }

          // Now batch-save all staged deliveries to Pending.
          // Use the ref so we always call the latest version with updated state.
          console.log('[AddToRoute] Auto-commit: firing handleBatchSave');
          await handleBatchSaveRef.current();
        } catch (err) {
          console.error('[AddToRoute] Auto-commit failed:', err);
        } finally {
          autoCommitInProgressRef.current = false;
          lastInteractionRef.current = Date.now();
          console.log('[AddToRoute] Auto-commit complete, timer reset');
        }
      })();
    };

    // Update countdown ring progress every second
    const progressId = setInterval(() => {
      const elapsed = Date.now() - lastInteractionRef.current;
      const remaining = Math.max(0, INACTIVITY_TIMEOUT_MS - elapsed);
      setAutoCommitProgress(remaining / INACTIVITY_TIMEOUT_MS);
    }, 1000);

    const intervalId = setInterval(checkInactivity, 10_000); // check every 10s

    // Instant check on foreground return — don't wait up to 10s for the interval
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        console.log('[AddToRoute] Visibility changed to visible, checking inactivity');
        checkInactivity();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      clearInterval(intervalId);
      clearInterval(progressId);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [openMode, isInterStoreMode, delivery, stagedDeliveries.length, hasPendingDeletes,
      hasFormData, formData.delivery_date, formData.driver_id, formData.store_id,
      editingStagedId, isPickupMode]);

  // ── Track user interactions to reset the inactivity clock ──
  // Scoped to the form container so background dashboard activity doesn't reset the timer.
  useEffect(() => {
    if (openMode !== 'add_to_route' || isInterStoreMode || delivery) return;

    const resetClock = () => { lastInteractionRef.current = Date.now(); };

    // Any real user action in the form resets the 5-min clock
    const events = ['input', 'change', 'click', 'keydown', 'touchstart', 'pointerdown', 'scroll', 'wheel'];
    const target = formRef.current || window;
    events.forEach((evt) => target.addEventListener(evt, resetClock, { passive: true, capture: true }));

    return () => {
      events.forEach((evt) => target.removeEventListener(evt, resetClock, { passive: true, capture: true }));
    };
  }, [openMode, isInterStoreMode, delivery]);

  // ── PAST-DATE BACKSTOP (owner spec Oct 28 2026) ───────────────────────
  // The dashboard gate covers the + / Add To Route button, this covers EVERY
  // other way the form can open (Patients page, guide assistant, events):
  // a NEW delivery aimed at a past date is refused outright for drivers and
  // dispatchers, and flagged in amber for an admin.
  const pastDateTarget = useMemo(() => {
    if (delivery) return false;                       // editing an existing stop
    if (isInterStoreMode || isPickupMode) return false; // separate flows
    const dateStr = formData?.delivery_date;
    if (!dateStr) return false;
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const target = new Date(`${dateStr}T00:00:00`);
    if (Number.isNaN(target.getTime())) return false;
    return target.getTime() < today.getTime();
  }, [delivery, isInterStoreMode, isPickupMode, formData?.delivery_date]);

  const pastDateAddBlocked = pastDateTarget && !isAdminUser(currentUser);

  return (
    <DeliveryFormView
      pastDateAddBlocked={pastDateAddBlocked}
      pastDateTarget={pastDateTarget}
      formRef={formRef} useMobileLayout={useMobileLayout} isMobileDevice={isMobileDevice} useFullscreen={useFullscreen}
      delivery={delivery} formData={formData} setFormData={setFormData} isPickupMode={isPickupMode} setIsPickupMode={setIsPickupMode} isInterStoreMode={isInterStoreMode} setIsInterStoreMode={setIsInterStoreMode}
      isCyclingMarkerMode={isCyclingMarkerMode} setIsCyclingMarkerMode={setIsCyclingMarkerMode}
      isSaving={isSaving} error={error} isPayrollLocked={isPayrollLocked} payrollLockMessage={payrollLockMessage} isFormLockedByPayroll={isFormLockedByPayroll}
      isFormDisabled={isFormDisabled} isCompletionStatus={isCompletionStatus}
      patientSearch={patientSearch} setPatientSearch={setPatientSearch} selectedPatient={selectedPatient} filteredPatients={filteredPatients}
      highlightedPatientIndex={highlightedPatientIndex} setHighlightedPatientIndex={setHighlightedPatientIndex}
      selectedPatientIds={selectedPatientIds} setSelectedPatientIds={setSelectedPatientIds} isMultiSelectMode={isMultiSelectMode}
      patientSearchInputRef={patientSearchInputRef} addPatientButtonRef={addPatientButtonRef} patientNameInputRef={patientNameInputRef}
      isScanning={isScanning} showCameraOverlay={showCameraOverlay}
      handleSearchKeyDown={handleSearchKeyDown} handlePatientSelect={handlePatientSelect} handleAddSelectedPatients={handleAddSelectedPatients}
      handleDuplicatePatient={handleDuplicatePatient} handleNewAddressPatient={handleNewAddressPatient}
      handleTransferPatient={handleTransferPatient} otherStoresMode={otherStoresUnlocked}
      canOfferOtherStores={canOfferOtherStores} onUnlockOtherStores={() => setOtherStoresUnlocked(true)}
      otherStoreMatches={otherStoreMatches}
      onCreatePatient={onCreatePatient} setIsPatientFormOpen={setIsPatientFormOpen}
      newPatientDefaultStoreId={defaultStoreId}
      videoRef={videoRef} canvasRef={canvasRef} handleCameraCapture={handleCameraCapture}
      startCamera={startCamera} stopCamera={stopCamera} setShowCameraOverlay={setShowCameraOverlay} setIsScanning={setIsScanning}
      showMatchPopup={showMatchPopup} scanMatches={scanMatches} extractedData={extractedData} handleSelectMatchedPatient={handleSelectMatchedPatient}
      setShowMatchPopup={setShowMatchPopup} setScanMatches={setScanMatches} setExtractedData={setExtractedData}
      availableStores={availableStores} allDrivers={allDrivers} stores={stores} patients={patients} currentUser={currentUser}
      onDriverManuallyChanged={() => { driverManuallyChangedRef.current = true; setDriverUnresolved(false); }}
      appUsers={appUsers} cities={cities}
      allDeliveries={allDeliveries} selectedPickupOption={selectedPickupOption} setSelectedPickupOption={setSelectedPickupOption}
      getDriverDisplayName={getDriverDisplayName} getDriverNameForStorage={getDriverNameForStorage}
      editingStagedId={editingStagedId} setStagedDeliveries={setStagedDeliveries} setHasChanges={setHasChanges}
      completionTime={completionTime} setCompletionTime={setCompletionTime}
      sortedStagedDeliveries={sortedStagedDeliveries} pendingSourceDeliveries={sortedStagedDeliveriesAll} sortedProjectedDeliveries={sortedProjectedDeliveries} stagedDeliveries={stagedDeliveries}
      projectedDeliveries={projectedDeliveries} setProjectedDeliveries={setProjectedDeliveries} fullPredictionListRef={fullPredictionListRef}
      setEditingStagedId={setEditingStagedId} handleStagedDeliveryClick={handleStagedDeliveryClick} onOpenExistingPatient={handleOpenExistingPatient} handleClearForm={handleClearForm}
      confirmAddProjectedToStaged={confirmAddProjectedToStaged} isLoadingPredictions={isLoadingPredictions}
      handleRefreshProjections={handleRefreshProjections} showStagedPanel={showStagedPanel} setShowStagedPanel={setShowStagedPanel}
      deleteConfirmation={deleteConfirmation} setDeleteConfirmation={setDeleteConfirmation} isDeletingPending={isDeletingPending}
      handleConfirmDelete={handleConfirmDelete}
      currentFrequency={currentFrequency} weeklyLabel={weeklyLabel} biWeeklyLabel={biWeeklyLabel} weeklyX4Label={weeklyX4Label}
      showDayPopup={showDayPopup} setShowDayPopup={setShowDayPopup} setActiveRecurringType={setActiveRecurringType}
      handleRecurringChange={handleRecurringChange} handleFrequencyChange={handleFrequencyChange} handleWeeklyDaysDone={handleWeeklyDaysDone}
      pidInputValue={pidInputValue} setPidInputValue={setPidInputValue} pidLookupStatus={pidLookupStatus} setPidLookupStatus={setPidLookupStatus}
      originalPidRef={originalPidRef} updatePatientLocal={updatePatientLocal} codAmountInputRef={codAmountInputRef} barcodeInputRef={barcodeInputRef}
      handleCancelClick={handleCancelClick} handleBatchSave={handleBatchSave} handleUpdateStaged={handleUpdateStaged} handleAddToStaging={handleAddToStaging} handleAddInterStoreTransfer={handleAddInterStoreTransfer}
      handleSubmit={handleSubmit} buttonState={buttonState} cancelButtonState={cancelButtonState} pickupsAddedCount={pickupsAddedCount}
      isFormValid={isFormValid} hasChanges={hasChanges} isPatientFormOpen={isPatientFormOpen}
      closeOnSave={closeOnSave} onCancel={onCancel} openMode={openMode}
      forceOpenDriverOnLoad={forceOpenDriverSelectOnLoad}
      driverRequiredPrompt={driverUnresolved && !formData.driver_id}
      applyDeliveryChangesLocally={applyDeliveryChangesLocally}
      scheduledDriverMap={scheduledDriverMap}
      defaultSlotDrivers={defaultSlotDrivers}
      defaultSlotDriverIds={defaultSlotDriverIds}
      statHolidayWarning={statHolidayWarning}
      autoCommitProgress={autoCommitProgress}
    />
  );
}