/**
 * DeliveryFormView - The pure render/JSX layer for DeliveryForm.
 * All logic remains in DeliveryForm.jsx; this file just renders it.
 */
import useMobileChromeHeights from '@/components/utils/useMobileChromeHeights';
import { resolveDeliveryCompanyId } from '@/components/utils/deliveryIdentity';
import { useCompanyStoreScope, filterRowsByCompany } from '@/components/utils/companyScope';
import React, { useEffect, useMemo, useRef, useState, useCallback } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { createPortal } from 'react-dom';
import { Card, CardContent, CardHeader, CardTitle, CardFooter } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { format } from "date-fns";
import { X, Save, Package, Plus, CheckCircle, Edit2, AlertCircle, Car, Bike, Footprints, Sparkles, MapPin, CreditCard } from "lucide-react";
import StopPolylineDeviationMap from '../admin/StopPolylineDeviationMap';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Badge } from "@/components/ui/badge";
import CodCardSpendBadge from '@/components/square/CodCardSpendBadge';
import { applyCodCardSpend, revertCodCardSpend } from '@/components/square/codCardSpendStore';
import { locationTracker } from "@/components/utils/locationTracker";
import { Checkbox } from "@/components/ui/checkbox";
import { PhoneInput } from "@/components/ui/phone-input";
import { getPickupStopIdForDelivery, determineDeliveryAMPM, getStoreAssignedTimeSlot } from '../utils/ampmUtils';
import { generateBikDeliveryId } from '@/components/utils/idGenerator';
import { isAppOwner } from '../utils/userRoles';
import { getLastDeliveryDate } from '@/components/utils/patientHistoryUtils';
import SmartBarcodeScanner from './SmartBarcodeScanner';
import PatientMatchPopup from './PatientMatchPopup';
import DeliveryPatientSearch from './DeliveryPatientSearch';
import DeliveryRecurringOptions from './DeliveryRecurringOptions';
import { getAddButtonStatus } from './Add2RouteStatusHelper';
import LargeBarcodePreview from './LargeBarcodePreview';
import DeliveryStatusAndTiming from './DeliveryStatusAndTiming';
import AddressActionBadges from '../common/AddressActionBadges';
import TextBadge from '../common/TextBadge';
import DistanceFromStoreBadge from '../common/DistanceFromStoreBadge';
import DeliveryCameraOverlay from './DeliveryCameraOverlay';
import { DeliveryStagedPanelDesktop, DeliveryStagedPanelMobile, DeliveryDeleteConfirmDialog } from './DeliveryStagedPanel';
import { runPostDeliveryUpdateSync, closeDeliveryFormAfterSave } from '../utils/deliveryFormActionHelpers';
import { pauseDeferredReoptimization, resumeDeferredReoptimization } from '../utils/deferredRouteReoptimization';
import { recalculateAndUpdateStopOrders } from '../utils/stopOrderManager';
import { handleBatchSaveDelivery } from '@/components/dashboard/handleBatchSaveDelivery.jsx';
import { toast } from 'sonner';
import { globalFilters } from '@/components/utils/globalFilters';
import { base44 } from '@/api/base44Client';
import { fabControlEvents } from '@/components/utils/fabControlEvents';
import { acquireDeliveryActionLock, releaseDeliveryActionLock, getActiveDeliveryAction, subscribeDeliveryActionLock } from '../utils/deliveryActionLock';
import { renderDeliveryIdentifiersSection } from './deliveryFormHelpers';
import PickupLocationMultiSelect from './PickupLocationMultiSelect';
import { buildDeliveryStagedPanelProps } from './deliveryStagedPanelPropsHelper';
import InterStoreFormContent from './InterStoreFormContent';
import CyclingLocationSearch from './CyclingLocationSearch';
import { edmontonTodayKey } from '@/components/utils/albertaTime';
import { useWinterModeEnabled } from '@/components/utils/travelModeDisplay';
import { resolveModeSwitchStart } from '@/components/utils/cyclingAcceptAnchor';
import { resolvePickupDefaultWindow } from './pickupWindowDefaults';


const CheckboxField = ({ id, label, checked, onChange, disabled, tooltip }) =>
<div className="flex items-center space-x-2">
    {/* Coerce to a real boolean so the underlying Radix checkbox stays
    controlled for its entire lifetime (avoids React's
    "controlled -> uncontrolled" warning when formData fields are undefined). */}
    <Checkbox id={id} checked={Boolean(checked)} onCheckedChange={onChange} disabled={disabled} />
    <Label htmlFor={id} title={tooltip} className="text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70">{label}</Label>
  </div>;

const TravelModeButtons = ({ value, onChange, disabled, currentUser, appUsers = [], useMobileLayout = false }) => {
  // OWNER REQUEST (Dec 2 2026): while winter mode is on, cycling is SHOWN as
  // walking (walking man instead of a bicycle). The value written on click is
  // still 'cycling' — only the icon and label change.
  const winterOn = useWinterModeEnabled();
  const cyclingShownAsWalking = winterOn;
  const options = [
  { value: 'driving', label: 'Driving', icon: Car },
  { value: 'cycling', label: cyclingShownAsWalking ? 'Walking' : 'Cycling', icon: cyclingShownAsWalking ? Footprints : Bike }];

  return (
    <div className={`${useMobileLayout ? 'flex flex-col gap-1' : 'flex flex-row gap-2'} shrink-0`}>
      {options.map((option) => {
        const Icon = option.icon;
        const isActive = value === option.value;

        return (
          <button
            key={option.value}
            type="button"
            title={option.label}
            aria-label={option.label}
            onClick={async () => {
              await onChange(option.value, currentUser, appUsers);
            }}
            disabled={disabled}
            className={`h-12 w-12 rounded-full border transition-all flex items-center justify-center ${
            isActive ?
            'bg-emerald-600 border-emerald-600 text-white' :
            'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-600 text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:bg-slate-800 dark:hover:bg-slate-700'}`
            }>
            <Icon className="w-5 h-5" />
          </button>);

      })}
    </div>);

};

const userHasRole = (user, role) => {
  if (!user || !role) return false;
  if (Array.isArray(user.app_roles)) return user.app_roles.includes(role);
  if (user.app_role === role) return true;
  return false;
};

export default function DeliveryFormView({
  // Layout
  formRef, useMobileLayout, isMobileDevice, useFullscreen,
  // Core state
  delivery, formData, setFormData, isPickupMode, setIsPickupMode, isInterStoreMode, setIsInterStoreMode,
  isCyclingMarkerMode = false, setIsCyclingMarkerMode,
  isSaving, isDeliveryActionBusy = false, error, isPayrollLocked, payrollLockMessage, isFormLockedByPayroll,
  isFormDisabled, isCompletionStatus,
  // Patient search
  patientSearch, setPatientSearch, selectedPatient, filteredPatients,
  highlightedPatientIndex, setHighlightedPatientIndex,
  selectedPatientIds, setSelectedPatientIds, isMultiSelectMode,
  patientSearchInputRef, addPatientButtonRef, patientNameInputRef,
  shouldAutoFocusFields = !isMobileDevice,
  isScanning, showCameraOverlay,
  handleSearchKeyDown, handlePatientSelect, handleAddSelectedPatients,
  handleDuplicatePatient, handleNewAddressPatient,
  handleTransferPatient, otherStoresMode, canOfferOtherStores, onUnlockOtherStores, otherStoreMatches,
  onCreatePatient, setIsPatientFormOpen,
  // Camera
  videoRef, canvasRef, handleCameraCapture,
  startCamera, stopCamera, setShowCameraOverlay, setIsScanning,
  // Patient match popup
  showMatchPopup, scanMatches, extractedData, handleSelectMatchedPatient,
  setShowMatchPopup, setScanMatches, setExtractedData,
  // Stores/drivers
  availableStores, allDrivers, stores, patients, currentUser,
  appUsers, cities = [], allDeliveries, selectedPickupOption, setSelectedPickupOption,
  getDriverDisplayName, getDriverNameForStorage,
  editingStagedId, setStagedDeliveries, setHasChanges,
  // Completion time
  completionTime, setCompletionTime,
  // Staged panel
  sortedStagedDeliveries, sortedProjectedDeliveries, stagedDeliveries,
  projectedDeliveries, setProjectedDeliveries, fullPredictionListRef,
  setEditingStagedId, handleStagedDeliveryClick, onOpenExistingPatient, handleClearForm,
  confirmAddProjectedToStaged, isLoadingPredictions,
  handleRefreshProjections, showStagedPanel, setShowStagedPanel,
  // Delete dialog
  deleteConfirmation, setDeleteConfirmation, isDeletingPending,
  handleConfirmDelete,
  // Recurring
  currentFrequency, weeklyLabel, biWeeklyLabel, weeklyX4Label,
  showDayPopup, setShowDayPopup, setActiveRecurringType,
  handleRecurringChange, handleFrequencyChange, handleWeeklyDaysDone,
  // PID
  pidInputValue, setPidInputValue, pidLookupStatus, setPidLookupStatus,
  originalPidRef, updatePatientLocal, codAmountInputRef, barcodeInputRef,
  // Actions
  handleCancelClick: _handleCancelClickProp, handleBatchSave, handleUpdateStaged, handleAddToStaging, handleAddInterStoreTransfer,
  handleSubmit, handleClearForm: _handleClearForm,
  buttonState, cancelButtonState, isFormValid, hasChanges, isPatientFormOpen,
  closeOnSave, onCancel, openMode, forceOpenDriverOnLoad = false, driverRequiredPrompt = false, pickupsAddedCount = 0,
  applyDeliveryChangesLocally, onDriverManuallyChanged,
  scheduledDriverMap = {},
  defaultSlotDrivers = null,
  defaultSlotDriverIds = null,
  statHolidayWarning = null,
  autoCommitProgress = 1,
  pastDateAddBlocked = false,
  pastDateTarget = false
}) {
  // ── CARD SPEND: INSTANT EVERYWHERE, AND UNDONE ON CANCEL (owner Dec 24 2026) ──
  // "if I tap the badge to change it to not tapped on the stop card or in the edit
  // delivery form I need those to reflect right away and the money back on the
  // card ... if I tap it again to say card spend I need you to reflect right away
  // throughout the app that the money has been deducted off the card."
  // The form used to keep the colour in formData and only push it on save, so the
  // Square Balances card figure sat still until the whole delivery was saved. A
  // tap now applies immediately through the shared store (badges, balances and
  // totals all move on the same tick) and the mark write is queued durably. The
  // colour the record had when the form opened is remembered so Cancel puts it
  // back instead of leaving a mark the user walked away from.
  const _codCardSpendOriginalRef = useRef(null);
  useEffect(() => {
    if (!delivery?.id) { _codCardSpendOriginalRef.current = null; return; }
    if (_codCardSpendOriginalRef.current?.id === String(delivery.id)) return;
    _codCardSpendOriginalRef.current = {
      id: String(delivery.id),
      cardSpend: delivery.cod_card_spend_expected !== false,
    };
  }, [delivery?.id, delivery?.cod_card_spend_expected]);

  const handleCancelClick = useCallback((...args) => {
    const original = _codCardSpendOriginalRef.current;
    if (original?.id) {
      const current = formData?.cod_card_spend_expected !== false;
      if (current !== original.cardSpend) {
        revertCodCardSpend(original.id, original.cardSpend, { by: currentUser?.id ?? null });
      }
    }
    return _handleCancelClickProp?.(...args);
  }, [_handleCancelClickProp, formData?.cod_card_spend_expected, currentUser?.id]);

  const activeFieldScrollFrameRef = useRef(null);

  // Owner spec (Sep 24 2026): PAUSE the deferred 5s window-edit reoptimization
  // countdown while this form is open (Delivery Edit / Add To Route / InterStore
  // all render through this view). When the form closes, the countdown restarts
  // from the full 5 seconds — back-to-back edits batch into ONE optimization.
  useEffect(() => {
    const token = pauseDeferredReoptimization('delivery_form');
    return () => resumeDeferredReoptimization(token);
  }, []);

  // Broadcast delivery-form open/close so the global Guide Assistant FAB can
  // relocate into this header (mobile only) while the form is visible.
  useEffect(() => {
    window.dispatchEvent(new CustomEvent('deliveryFormOpenChange', { detail: { open: true } }));
    return () => {
      window.dispatchEvent(new CustomEvent('deliveryFormOpenChange', { detail: { open: false } }));
    };
  }, []);
  // Multi-select pickup store IDs (local to view)

  // Store object behind the two address action badges (needs latitude/longitude).
  const badgeStore = useMemo(() => {
    const list = (stores && stores.length ? stores : availableStores) || [];
    return list.find((st) => st && st.id === formData.store_id) || null;
  }, [stores, availableStores, formData.store_id]);

  const [selectedPickupStoreIds, setSelectedPickupStoreIds] = React.useState(new Set());
  // Cycling location library selection
  const [selectedCyclingLocation, setSelectedCyclingLocation] = React.useState(null);
  const [saveToLibrary, setSaveToLibrary] = React.useState(false);
  const isAdmin = userHasRole(currentUser, 'admin');
  // OWNER SPEC (Dec 22 2026): "a driver only user should not be able to assign pickups
  // to other drivers. only to them selves." A user whose only role is driver can pick
  // up for themselves and nobody else, so every driver field in this form is reduced to
  // their own record. Dispatchers, admins, store owners and the app owner keep the full
  // list — they are the ones who assign work.
  const isDriverOnlyUser = !!(currentUser
    && userHasRole(currentUser, 'driver')
    && !userHasRole(currentUser, 'admin')
    && !userHasRole(currentUser, 'dispatcher')
    && !userHasRole(currentUser, 'store_owner')
    && !isAppOwner(currentUser));
  // OWNER SPEC (Dec 22 2026): "the Add Pickup Tab should not be visible for
  // dispatchers since adding a delivery also adds the pickup if one is needed."
  // A dispatcher (or store owner) who adds a delivery already gets its pickup, so the
  // manual tab is noise and a way to create duplicate pickups. Drivers keep it (they
  // can only pick up for themselves), and admins / the app owner keep it for fixes.
  const canUseAddPickupTab = !(
    (userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'store_owner'))
    && !userHasRole(currentUser, 'admin')
    && !isAppOwner(currentUser)
  );
  const assignableDrivers = React.useMemo(() => {
    const list = allDrivers || [];
    if (!isDriverOnlyUser) return list;
    const self = list.find((d) => d && (
      String(d.id) === String(currentUser?.id) ||
      String(d.user_id || '') === String(currentUser?.id) ||
      String(d.id) === String(currentUser?.user_id || '')
    ));
    return self ? [self] : (currentUser ? [currentUser] : []);
  }, [isDriverOnlyUser, allDrivers, currentUser]);
  const coordsLocked = !isAdmin && !!selectedCyclingLocation;
  // Buzzer # floating dialog
  const [showBuzzerInput, setShowBuzzerInput] = React.useState(false);
  const [buzzerValue, setBuzzerValue] = React.useState('');
  const [buzzerAnchorRect, setBuzzerAnchorRect] = React.useState(null);
  const buzzerInputRef = React.useRef(null);

  const handleBuzzerOpen = React.useCallback((e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    setBuzzerAnchorRect(rect);
    // Pre-populate with existing buzzer number if present
    const existing = (e.currentTarget.closest('[data-unit-section]') ? formData.unit_number : formData.unit_number) || '';
    const match = existing.match(/\bBuzz\s+(\S+)/i);
    setBuzzerValue(match ? match[1] : '');
    setShowBuzzerInput(true);
    setTimeout(() => buzzerInputRef.current?.focus(), 50);
  }, [formData.unit_number]);

  const handleBuzzerConfirm = React.useCallback(() => {
    const buzz = buzzerValue.trim();
    if (buzz) {
      setFormData((p) => {
        const base = (p.unit_number || '').replace(/\s*Buzz\s*\S+$/i, '').trim();
        return { ...p, unit_number: `${base} Buzz ${buzz}`.trim() };
      });
    }
    setShowBuzzerInput(false);
    setBuzzerValue('');
  }, [buzzerValue, setFormData]);

  // ── After Hours for regular deliveries ─────────────────────────────────
  // For a patient delivery, the After Hours checkbox is only enabled when an
  // after-hours pickup exists for this delivery's store/date/slot. We check the
  // exact parent pickup (delivery.puid → pickup.stop_id) first, then fall back to
  // ANY pickup for the same store + date + AM/PM slot — so the box is reachable
  // even when the delivery's puid is missing or points at a non-after-hours
  // pickup while a sibling after-hours pickup exists for that slot. Admins can
  // then toggle it; everyone else sees it disabled.
  const parentPickupHasAfterHours = React.useMemo(() => {
    if (isPickupMode || isInterStoreMode) return false;
    const deliveries = allDeliveries || [];

    // 1) Exact link via puid → pickup.stop_id
    if (formData.puid) {
      const parent = deliveries.find(
        (d) => d && !d.patient_id && d.stop_id === formData.puid
      );
      if (parent?.after_hours_pickup) return true;
    }

    // 2) Fallback: any pickup for the same store/date/AM-PM slot is after hours
    const storeId = formData.store_id || selectedPatient?.store_id;
    const date = formData.delivery_date;
    const slot = formData.ampm_deliveries || (
    selectedPatient ? determineDeliveryAMPM(selectedPatient) : '') ||
    'AM';
    if (storeId && date) {
      const slotAfterHours = deliveries.some(
        (d) => d && !d.patient_id &&
        d.store_id === storeId &&
        d.delivery_date === date &&
        (d.ampm_deliveries || 'AM') === (slot || 'AM') &&
        d.after_hours_pickup
      );
      if (slotAfterHours) return true;
    }

    return false;
  }, [isPickupMode, isInterStoreMode, formData.puid, formData.store_id,
  formData.delivery_date, formData.ampm_deliveries, allDeliveries, selectedPatient]);

  // InterStore: tracks whether both From + To are selected (gates the Add/Done button)
  // OWNER REPORT (Nov 17 2026): the distance refresh badge updated the patient
  // record but the Distance From Store badge on this form kept the old number
  // until the form was reopened. AddressActionBadges reports the new value here,
  // so both the Edit Delivery and Add To Route forms repaint immediately.
  const [refreshedPatientKm, setRefreshedPatientKm] = React.useState(null);
  const effectivePatientDistanceKm = refreshedPatientKm ?? selectedPatient?.distance_from_store;
  React.useEffect(() => { setRefreshedPatientKm(null); }, [selectedPatient?.id]);

  const [interStoreReady, setInterStoreReady] = React.useState(false);
  // InterStore: force-open the driver dropdown when both stores selected but no driver
  const [forceOpenInterStoreDriverSelect, setForceOpenInterStoreDriverSelect] = React.useState(false);
  // OWNER SPEC (Dec 22 2026): Clear also empties the InterStore From / To store-filter searches,
  // which live inside the panels, so the button bumps a counter they watch.
  const [interStoreSearchClearTick, setInterStoreSearchClearTick] = React.useState(0);
  const prevInterStoreReadyRef = React.useRef(false);
  React.useEffect(() => {
    // Only open the driver dropdown when interStoreReady TRANSITIONS from false → true
    // (i.e. the user just completed both store selections). Never open it on re-renders
    // where interStoreReady was already true before (e.g. after a form reset).
    const justBecameReady = interStoreReady && !prevInterStoreReadyRef.current;
    prevInterStoreReadyRef.current = interStoreReady;

    if (!isInterStoreMode || !justBecameReady || formData.driver_id) return;

    // Both stores just selected and no driver yet — try to auto-select from schedule
    const deliveryDate = formData.delivery_date;
    if (deliveryDate) {
      // Try destination store first (match InterStoreLocation name → Store), fall back to origin store
      const destLocName = formData._interstore_dest_name || '';
      const srcLocName = formData._interstore_source_name || '';
      const destStore = stores?.find((s) => s && s.name && destLocName && s.name.toLowerCase() === destLocName.toLowerCase());
      const srcStore = stores?.find((s) => s && s.name && srcLocName && s.name.toLowerCase() === srcLocName.toLowerCase());
      const storeToUse = destStore || srcStore;
      if (storeToUse) {
        const { driverId } = getDefaultDriverForStoreSlot(storeToUse.id, 'AM', deliveryDate);
        if (driverId) {
          const driver = allDrivers.find((d) => d.id === driverId);
          // Off-duty guard: if the store's default driver is off duty (or has no
          // recorded status), leave the field blank and force the dispatcher to
          // choose a driver manually.
          const driverAu = (appUsers || []).find((au) => au && (au.user_id === driverId || au.id === driverId));
          const isOffDuty = !driverAu || driverAu.driver_status === 'off_duty';
          if (driver && !isOffDuty) {
            setFormData((prev) => ({ ...prev, driver_id: driverId, driver_name: getDriverNameForStorage(driver) }));
            return;
          }
        }
      }
    }
    // No scheduled driver found — prompt manual selection
    setForceOpenInterStoreDriverSelect(true);
  }, [isInterStoreMode, interStoreReady, formData.driver_id]);
  // In interstore mode the action button toggles with the form: when a From/To
  // store or a driver is selected it's '+ InterStore' (add another stop); once
  // the form is cleared (after a stop is created, or on open with nothing picked)
  // it becomes 'Done' so the user can close/commit. Editing an existing interstore
  // delivery keeps the default buttonState. In pickup mode with stores checked,
  // keep 'add' active so user can add more pickups.
  // A driver alone is not an InterStore entry: the Add button also needs both stores
  // (its own rule). Counting a leftover driver here kept the button on 'add' after a
  // transfer was created, so Done never appeared (owner report Dec 16 2026).
  const hasInterStoreFormInput = !!(formData._interstore_source_id || formData._interstore_dest_id);
  // OWNER REPORT (Dec 16 2026): "when an interstore pickup or drop off is created and
  // no other pickups or regular deliveries are in the stage list or pending list
  // adding the interstore does not activate the done button." The ready flag below is
  // reported by InterStoreFormContent while it is mounted; if it unmounts or the form
  // resets while both stores are still flagged, nothing ever reports false again and
  // the Done button stays disabled for the rest of the session. Force it down whenever
  // the interstore form has no stores picked, and never let it gate Done: Done's only
  // job here is to close the form and run the deferred optimization for the stops the
  // InterStore form already created.
  React.useEffect(() => {
    if (!isInterStoreMode) { setInterStoreReady(false); return; }
    if (!formData._interstore_source_id || !formData._interstore_dest_id) setInterStoreReady(false);
  }, [isInterStoreMode, formData._interstore_source_id, formData._interstore_dest_id]);
  const effectiveButtonState = isInterStoreMode && !delivery ?
  hasInterStoreFormInput ? 'add' : 'done' :
  isPickupMode && !delivery && selectedPickupStoreIds.size > 0 ? 'add' :
  buttonState;

  // Clear selectedPickupStoreIds when form is cleared (selectedPickupOption reset to '')
  React.useEffect(() => {
    if (!selectedPickupOption && !formData.store_id) {
      setSelectedPickupStoreIds(new Set());
    }
  }, [selectedPickupOption, formData.store_id]);

  // Handle the Add button: iterate through all selected stores sequentially
  const handleAddPickupsMulti = React.useCallback(async () => {
    if (!isPickupMode) {
      await handleAddToStaging();
      return;
    }

    // Build the list of stores to add — either multi-select or single (current formData)
    // Sort by delivery_time_start so pickups are added in chronological order
    const idsToAdd = selectedPickupStoreIds.size > 0 ?
    Array.from(selectedPickupStoreIds) :
    selectedPickupOption ? [selectedPickupOption] : [];

    if (idsToAdd.length === 0) {
      await handleAddToStaging();
      return;
    }

    // Sort the store options by their scheduled start time before processing
    const getStoreSlotStartTime = (store) => {
      if (!store) return '';
      const slot = store._timeSlot || 'AM';
      const dateObj = new Date((formData.delivery_date || '') + 'T00:00:00');
      const day = dateObj.getDay(); // 0=Sun, 6=Sat
      if (slot === 'PM') {
        if (day === 6) return store.saturday_pm_start || '';
        if (day === 0) return store.sunday_pm_start || '';
        return store.weekday_pm_start || '';
      }
      if (day === 6) return store.saturday_am_start || '';
      if (day === 0) return store.sunday_am_start || '';
      return store.weekday_am_start || '';
    };

    const sortedIds = [...idsToAdd].sort((a, b) => {
      const storeA = availableStores.find((s) => s && s.id === a);
      const storeB = availableStores.find((s) => s && s.id === b);
      return getStoreSlotStartTime(storeA).localeCompare(getStoreSlotStartTime(storeB));
    });

    setSelectedPickupStoreIds(new Set());

    const createdPickupsThisBatch = [];
    for (const storeOptionId of sortedIds) {
      const sel = availableStores.find((s) => s && s.id === storeOptionId);
      if (!sel) continue;
      const baseId = sel._originalStoreId || sel.id;
      const slot = sel._timeSlot || 'AM';
      // Build override form data for this store
      const overrideFormData = {
        ...formData,
        store_id: baseId,
        ampm_deliveries: slot
      };
      // Pass previously created pickups so tracking numbers don't collide
      const created = await handleAddToStaging(overrideFormData, createdPickupsThisBatch);
      if (created) createdPickupsThisBatch.push(created);
    }

    // After all pickups are created, recalculate stop orders once so they sort by ETA/time
    if (createdPickupsThisBatch.length > 0) {
      const driverId = formData.driver_id;
      const deliveryDate = formData.delivery_date;
      if (driverId && deliveryDate) {
        setTimeout(() => {
          recalculateAndUpdateStopOrders(driverId, deliveryDate, true);
        }, 500);
      }
    }
  }, [isPickupMode, selectedPickupStoreIds, selectedPickupOption, availableStores, formData, handleAddToStaging]);
  const shouldUseCompactPickupEditHeight = Boolean(delivery && isPickupMode && !useMobileLayout);
  const stagedCount = React.useMemo(() => ({
    new: sortedStagedDeliveries.filter((s) => !s.id).length,
    pending: sortedStagedDeliveries.filter((s) => s.id).length
  }), [sortedStagedDeliveries]);
  const [activeDeliveryAction, setActiveDeliveryAction] = React.useState(getActiveDeliveryAction());
  const effectiveDeliveryActionBusy = isDeliveryActionBusy || !!activeDeliveryAction && activeDeliveryAction !== 'update_delivery';
  const enterActionLockRef = React.useRef(false);

  React.useEffect(() => subscribeDeliveryActionLock(setActiveDeliveryAction), []);

  const runLockedAction = React.useCallback(async (actionName, action) => {
    const lock = acquireDeliveryActionLock(actionName);
    if (!lock) {
      toast.message('Please wait for the current delivery action to finish.');
      return;
    }

    // Update/Clear/Done/Add are deliberate terminal actions — blur any focused
    // field and force-close the keyboard-reserved space immediately. Without
    // this, a field left focused (or a field removed from the DOM mid-clear/
    // update) can leave isKeyboardLikelyOpen stuck true, collapsing the
    // safe-area/nav-bar bottom padding to 0px and hiding the form footer
    // behind the phone's navigation bar.
    try {document.activeElement?.blur?.();} catch (_) {}
    setIsKeyboardLikelyOpen(false);

    try {
      return await action();
    } finally {
      releaseDeliveryActionLock(lock);
    }
  }, []);

  // Require driver selection when no regular pickup exists for the patient's store/date/slot,
  // OR when the delivery date is a stat holiday (must always pick manually).
  const requiresDriverSelection = (() => {
    if (delivery || isPickupMode || isInterStoreMode) return false; // only for new patient deliveries
    // On a stat holiday, only force manual driver selection once a patient (or store)
    // is in context — never auto-open/highlight the driver on a blank form open.
    if (statHolidayWarning && !formData?.driver_id && (selectedPatient || formData?.patient_id || formData?.store_id)) return true;
    if (formData?.driver_id) return false; // driver already chosen
    const patientToCheck = selectedPatient || (formData?.patient_id && patients ? patients.find((p) => p && p.id === formData.patient_id) : null);
    const storeId = patientToCheck?.store_id || formData?.store_id;
    if (!storeId || !formData?.delivery_date) return false; // don't block when incomplete
    const storeObj = stores?.find((s) => s && s.id === storeId);
    const slot = determineDeliveryAMPM(patientToCheck) || getStoreAssignedTimeSlot(storeObj, formData.delivery_date, allDeliveries) || 'AM';
    const existsInStaged = (stagedDeliveries || []).some((d) => !d.patient_id && d.store_id === storeId && d.delivery_date === formData.delivery_date && (d.ampm_deliveries || 'AM') === slot);
    const existsInSaved = (allDeliveries || []).some((d) => d && !d.patient_id && d.store_id === storeId && d.delivery_date === formData.delivery_date && (d.ampm_deliveries || 'AM') === slot && !['completed', 'cancelled', 'returned'].includes(d.status));
    return !(existsInStaged || existsInSaved);
  })();

  // OWNER REPORT (Dec 12 2026): when the selected date has no scheduled driver
  // and nothing else resolved one, the form must ask instead of guessing. This
  // joins the existing "no pickup for this store/date/slot" prompt so the panel
  // turns red, the dropdown opens and saving waits for a real choice.
  const needsDriverPrompt = requiresDriverSelection || driverRequiredPrompt;

  const hasSelectedLocationAndDriver = Boolean(
    formData?.delivery_date && formData?.driver_id && (formData?.store_id || selectedPatient?.store_id || selectedPickupOption)
  );

  // Auto-open the driver dropdown when a driver must be selected
  const [forceOpenDriverSelect, setForceOpenDriverSelect] = React.useState(false);
  const prevRequiresDriverSelectionRef = React.useRef(false);
  React.useEffect(() => {
    const shouldOpen = (needsDriverPrompt || forceOpenDriverOnLoad) && !isInterStoreMode;
    // Only open programmatically when transitioning from not-required → required.
    // Never force-close via this effect — the Select's onValueChange handles that,
    // preventing the double-open caused by the effect firing after a driver is chosen.
    if (shouldOpen && !prevRequiresDriverSelectionRef.current) {
      setForceOpenDriverSelect(true);
    }
    prevRequiresDriverSelectionRef.current = needsDriverPrompt;
  }, [needsDriverPrompt, forceOpenDriverOnLoad]);

  React.useEffect(() => {
    const handleForceOpenDriverSelect = () => setForceOpenDriverSelect(true);
    window.addEventListener('forceOpenDeliveryDriverSelect', handleForceOpenDriverSelect);
    return () => window.removeEventListener('forceOpenDeliveryDriverSelect', handleForceOpenDriverSelect);
  }, []);

  // Helper: get default driver ID for a store based on date and time slot.
  // Checks DriverScheduleOverride (via scheduledDriverMap, which is already override-aware)
  // first, then falls back to the store's default driver fields.
  const getDefaultDriverForStoreSlot = (storeId, timeSlot, deliveryDate) => {
    const store = stores?.find((s) => s && s.id === storeId);
    if (!store || !deliveryDate) return { driverId: null, resolvedSlot: timeSlot || null, hasAnyAssignedSlot: false, hasSlotDriver: false };

    // scheduledDriverMap is keyed by storeId and already resolves overrides → store default.
    // Use it when the date matches the form's current delivery_date (the common case).
    if (scheduledDriverMap && deliveryDate === formData.delivery_date) {
      const overrideDriverId = scheduledDriverMap[storeId] || null;
      if (overrideDriverId) {
        return { driverId: overrideDriverId, resolvedSlot: timeSlot || 'AM', hasAnyAssignedSlot: true, hasSlotDriver: true };
      }
    }

    // Fallback: read directly from store fields (covers date mismatches or map not yet loaded)
    const dateObj = new Date(deliveryDate + 'T00:00:00');
    const day = dateObj.getDay();
    const prefix = day === 0 ? 'sunday' : day === 6 ? 'saturday' : 'weekday';
    const amDriverId = store[`${prefix}_am_driver_id`] || null;
    const pmDriverId = store[`${prefix}_pm_driver_id`] || null;

    // The explicitly chosen slot ALWAYS wins (2:00 PM cutoff rule) — never silently
    // rewrite a PM selection back to AM (or vice versa) just because the store has
    // no driver scheduled for that slot. After-hours pickups are legitimate.
    // hasSlotDriver = the REQUESTED slot has its own scheduled driver.
    // When it doesn't, the other slot's driver is suggested (hasSlotDriver: false) so
    // callers can apply driver-selection rules (self-assign for drivers, prompt, etc.).
    if (timeSlot === 'PM') {
      if (pmDriverId) return { driverId: pmDriverId, resolvedSlot: 'PM', hasAnyAssignedSlot: true, hasSlotDriver: true };
      // No PM driver — keep PM slot; suggest the AM driver as the default.
      if (amDriverId) return { driverId: amDriverId, resolvedSlot: 'PM', hasAnyAssignedSlot: true, hasSlotDriver: false };
      return { driverId: null, resolvedSlot: 'PM', hasAnyAssignedSlot: false, hasSlotDriver: false };
    }

    if (amDriverId) return { driverId: amDriverId, resolvedSlot: 'AM', hasAnyAssignedSlot: true, hasSlotDriver: true };
    // No AM driver — keep AM slot; suggest the PM driver as the default.
    if (pmDriverId) return { driverId: pmDriverId, resolvedSlot: 'AM', hasAnyAssignedSlot: true, hasSlotDriver: false };
    return { driverId: null, resolvedSlot: timeSlot || 'AM', hasAnyAssignedSlot: false, hasSlotDriver: false };
  };

  // OWNER RULE (Nov 19 2026): manually picking a driver in PICKUP MODE auto-checks that
  // driver's default pickup locations in the pickup filter — but never one that is already
  // in their route for that date, because that pickup already exists.
  // "Default pickup location for a driver" = the store they are the scheduled/default driver
  // for on that date and slot (the inverse of getDefaultDriverForStoreSlot above).
  const getDefaultPickupVariantIdsForDriver = (driverId, deliveryDate) => {
    if (!driverId || !deliveryDate) return [];
    // SLOT-STRICT (owner report Nov 19 2026): only a slot that really is this driver's
    // assigned default counts. The first version resolved through
    // getDefaultDriverForStoreSlot(), whose store-keyed scheduledDriverMap entry and
    // "other slot's driver" fallback both reported a default for BOTH slots, so every AM
    // and PM variant of the store got ticked. defaultSlotDriverIds carries the exact
    // per-slot default (per-slot override, else the store's ENABLED day-of-week default
    // for that slot) — the same rule as the "Default" badge — so a PM pickup is only
    // ticked when the driver is genuinely the PM default.
    if (defaultSlotDriverIds && defaultSlotDriverIds.size > 0) {
      const ids = [];
      (availableStores || []).forEach((store) => {
        if (!store || store.status === 'inactive') return;
        const storeId = store._originalStoreId || store.id;
        const slot = store._timeSlot || 'AM';
        const slotDriverId = defaultSlotDriverIds.get(`${storeId}_${slot}`);
        if (slotDriverId && String(slotDriverId) === String(driverId)) ids.push(store.id);
      });
      return ids;
    }
    // Fallback (map not loaded yet): the store's own slot field, with no cross-slot
    // suggestion and no store-keyed override spreading to the other slot.
    const dateObj = new Date(`${deliveryDate}T00:00:00`);
    const day = dateObj.getDay();
    const prefix = day === 0 ? 'sunday' : day === 6 ? 'saturday' : 'weekday';
    const ids = [];
    (availableStores || []).forEach((store) => {
      if (!store || store.status === 'inactive') return;
      const storeId = store._originalStoreId || store.id;
      const slot = store._timeSlot || 'AM';
      const base = (stores || []).find((s) => s && s.id === storeId) || store;
      if (base[`${prefix}_${String(slot).toLowerCase()}_enabled`] !== true) return;
      const slotDriverId = base[`${prefix}_${String(slot).toLowerCase()}_driver_id`];
      if (slotDriverId && String(slotDriverId) === String(driverId)) ids.push(store.id);
    });
    return ids;
  };

  // A pickup already sits in this driver's route for that store and date.
  const pickupAlreadyInDriverRoute = (storeId, driverId, deliveryDate) => {
    if (!storeId || !driverId || !deliveryDate) return false;
    const day = String(deliveryDate).slice(0, 10);
    return (allDeliveries || []).some((d) => {
      if (!d || d.patient_id || d.is_cycling_marker === true) return false;
      if (String(d.store_id || '') !== String(storeId)) return false;
      if (String(d.delivery_date || '').slice(0, 10) !== day) return false;
      if (['cancelled', 'failed'].includes(String(d.status || ''))) return false;
      return String(d.driver_id || '') === String(driverId);
    });
  };

  // OWNER SPEC (Dec 22 2026): "now the Add To Route form needs to also follow the
  // Companies filter for the Add Pickup tabs store filter. ie: If sharuk adds pickups
  // manually he should only be seeing RGistics stores since he is only assigned to
  // RGistics. If Robert then he should see all companies stores because he is assigned
  // to both companies."
  // useCompanyStoreScope resolves the sidebar pick first and falls back to the signed-in
  // user's own companies, so a single-company user never sees another company's store
  // and the App Owner assigned to both still sees both. The company's own store set is
  // authoritative (it covers company.store_ids as well as store.company_id); the
  // company_id filter is only the fallback while that set is still resolving.
  const { companyIds: formCompanyIds, storeIds: formCompanyStoreIds } = useCompanyStoreScope();
  const pickupScopedStores = React.useMemo(() => {
    const base = availableStores || [];
    if (formCompanyStoreIds && formCompanyStoreIds.size > 0) {
      return base.filter((variant) => variant && formCompanyStoreIds.has(String(variant._originalStoreId || variant.id)));
    }
    return filterRowsByCompany(base, formCompanyIds);
  }, [availableStores, formCompanyStoreIds, formCompanyIds]);

  // ── PICKUP START / END TIME DEFAULTS (owner spec Dec 22 2026) ──────────────
  // "have delivery start time and delivery end time options right above the pickup
  // note section ... a default set of times entered in once a pickup location has
  // been selected based on the current time of day using the stores default a.m. or
  // p.m. pickup times if available. If that selected store has already been
  // completed for the a.m. then it will use the PM times if the PM time is already
  // completed then we will use a 6:00 p.m. to 7:00 p.m. time."
  //
  // Fires once per store+date, so a time the user typed by hand is never overwritten
  // by a re-render, and switching store or date re-defaults. The touched flag rides
  // on formData so the save path (pickupAddHelpers) knows the typed window wins.
  const pickupWindowKeyRef = useRef('');
  useEffect(() => {
    if (!isPickupMode || delivery) return;
    const activeStoreId = String(formData.store_id || '').split('_')[0];
    if (!activeStoreId) return;
    const store = (pickupScopedStores || []).find(
      (s) => s && (String(s.id) === activeStoreId || String(s._originalStoreId || '') === activeStoreId)
    );
    if (!store) return;
    const key = `${activeStoreId}|${formData.delivery_date || ''}`;
    if (pickupWindowKeyRef.current === key) return;
    const win = resolvePickupDefaultWindow({
      store,
      deliveryDate: formData.delivery_date,
      allDeliveries,
      stagedDeliveries,
    });
    pickupWindowKeyRef.current = key;
    setFormData((prev) => ({
      ...prev,
      delivery_time_start: win.start,
      delivery_time_end: win.end,
      ampm_deliveries: win.slot,
      _pickupTimesTouched: false,
      _pickupWindowAuto: win.bothCompleted ? 'late' : 'slot',
    }));
  }, [isPickupMode, delivery, formData.store_id, formData.delivery_date, pickupScopedStores, allDeliveries, stagedDeliveries, setFormData]);

  const driverDefaultPickupVariants = (driverId) => {
    if (!driverId) return [];
    const date = formData.delivery_date;
    // OWNER RULES (Dec 22 2026), after three passes at this:
    //   "it is still wanting to add all the default stores for the selected driver
    //    even if there are no patients for that store yet" ... "I am still seeing the
    //    My Store being auto selected even though My Store has no patients yet" ...
    //   "it always selects only 1 store instead of all the missing default stores".
    // The test is whether the STORE HAS PATIENTS AT ALL, not whether it has
    // deliveries today. My Store is a test store with zero patients (live data: 0,
    // against 90-230 for every real store) and must never tick; every real store
    // ticks even on a quiet day. Reading patient assignments keeps this stable
    // across dates, unlike the day-based tests that emptied the tab or hid stores.
    const patientRows = Array.isArray(patients) ? patients : [];
    const storeHasPatients = (storeId) => {
      if (!storeId) return false;
      // OWNER REPORT (Dec 23 2026): "we are getting inconsistant stop order numbers.
      // current order is 1, 3, 4, 5, 6". The missing #2 was the Wizard Worxx "My
      // Store" pickup (zero patients, the owner's own home address) sitting on
      // Robert's route: his dashboard hides it because it belongs to another
      // company, so the visible cards printed 1,3,4,5,6 while the numbering itself
      // was contiguous 1..6. It came back because this fallback said "has patients"
      // for EVERY store while the patient list was still loading, so a cold open of
      // the Add Pickup tab ticked the zero-patient test store.
      // Unknown is not "has patients" any more: with the list missing nothing is
      // ticked, and the fill effect below waits for the list before it stamps the
      // driver+date as done, so the tick still happens once the data lands.
      if (patientRows.length === 0) return false;
      return patientRows.some((pt) => pt && String(pt.store_id || '') === String(storeId));
    };
    return getDefaultPickupVariantIdsForDriver(driverId, date)
      .map((variantId) => (pickupScopedStores || []).find((s) => s && s.id === variantId))
      .filter(Boolean)
      .filter((variant) => storeHasPatients(variant._originalStoreId || variant.id))
      .filter((variant) => !pickupAlreadyInDriverRoute(variant._originalStoreId || variant.id, driverId, date));
  };

  const autoCheckDriverDefaultPickups = (driverId, { reset = false } = {}) => {
    if (!driverId) return [];
    const candidates = driverDefaultPickupVariants(driverId);
    // OWNER SPEC (Dec 22 2026): "if I select a driver that already has all his default
    // stores it should be clearing any already selected stores in the filter so we can
    // manually add others." A driver whose defaults are ALL already on their route has
    // nothing missing, so the tab is emptied instead of keeping the previous driver's
    // ticks. Only done when the driver really does have defaults for the date: an empty
    // default list (stores or the slot map still loading) must never wipe a selection.
    if (candidates.length === 0) {
      const hasDefaultsForDate = getDefaultPickupVariantIdsForDriver(driverId, formData.delivery_date).length > 0;
      if (hasDefaultsForDate) {
        setSelectedPickupStoreIds(new Set());
        setSelectedPickupOption('');
      }
      return [];
    }
    const first = candidates[0] || null;
    setSelectedPickupStoreIds((prev) => {
      // RESET (owner report Dec 22 2026): "when a user selects the Add Pickup tab it
      // is remembering any prior checked stores if the tab was selected then changed
      // and selected again with a different driver". A driver change now clears the
      // previous driver's ticks and leaves ONLY this driver's missing stores.
      const next = reset ? new Set() : new Set(prev);
      candidates.forEach((variant) => next.add(variant.id));
      return next;
    });
    // Fill the pickup slot fields only when nothing is chosen yet, so a manual pick wins.
    if (first) {
      setSelectedPickupOption((prev) => (reset ? first.id : (prev || first.id)));
      setFormData((prev) => ((!reset && prev.store_id) ? prev : {
        ...prev,
        store_id: first._originalStoreId || first.id,
        ampm_deliveries: first._timeSlot || 'AM',
      }));
    }
    return candidates;
  };

  // If the form is opened straight into pickup mode (openMode) by someone who cannot use
  // the tab, fall back to Add Delivery instead of showing a tab they cannot leave.
  React.useEffect(() => {
    if (!canUseAddPickupTab && isPickupMode) setIsPickupMode(false);
  }, [canUseAddPickupTab, isPickupMode]);

  // A driver-only user cannot be given a driver choice: the pickup tab's driver field is
  // pinned to them the moment the tab opens.
  React.useEffect(() => {
    if (!isPickupMode || !isDriverOnlyUser || delivery) return;
    const self = assignableDrivers[0];
    if (!self) return;
    if (String(formData.driver_id || '') === String(self.id)) return;
    setFormData((prev) => ({
      ...prev,
      driver_id: self.id,
      driver_name: getDriverNameForStorage(self) || prev.driver_name,
    }));
  }, [isPickupMode, isDriverOnlyUser, delivery, assignableDrivers, formData.driver_id]);

  // OWNER SPEC (Dec 22 2026): "if a driver selects the Add Pickup tab on the Add to
  // Route form, the form should auto populate the selected pickups with any of that
  // drivers default pickups that aren't already on their current selected dates route."
  // Entering the tab now runs the same tick the manual driver pick runs. It fires once
  // per driver+date, and only once the pickup variants exist, because an empty list on
  // the first paint would mark the pair done and leave the tab blank. Leaving the tab
  // clears the guard so coming back fills again.
  const pickupAutoFillKeyRef = React.useRef(null);
  // Which driver+date the ticks were filled for. Kept across tab exits so coming back
  // to the SAME driver keeps manual ticks, while a different driver or date replaces
  // them with that driver's own missing stores.
  const pickupAutoFillOwnerRef = React.useRef({ driverId: null, date: null });
  React.useEffect(() => {
    if (!isPickupMode || isInterStoreMode || delivery) {
      if (!isPickupMode) pickupAutoFillKeyRef.current = null;
      return;
    }
    const driverId = formData.driver_id;
    const date = formData.delivery_date;
    if (!driverId || !date) return;
    const day = String(date).slice(0, 10);
    const scopeKey = formCompanyIds && formCompanyIds.size ? [...formCompanyIds].sort().join(',') : 'all';
    const key = `${driverId}|${day}|${scopeKey}`;
    if (pickupAutoFillKeyRef.current === key) return;
    if (!(pickupScopedStores || []).length) return;
    const owner = pickupAutoFillOwnerRef.current;
    // OWNER REPORT (Dec 22 2026): "if I manually change the driver it clears all but
    // 1 of the already selected stores ... when I try to add another store it
    // unselects the already selected store". The fill used to re-run whenever its
    // inputs changed identity, replacing the ticks mid-edit. It now runs once per
    // driver+date and never touches the selection again until the driver or date
    // actually changes.
    const changed = !!(owner.driverId || owner.date)
      && (owner.driverId !== driverId || owner.date !== day || owner.scope !== scopeKey);
    // OWNER REPORT (Dec 22 2026): the tab once opened blank for Mathew and later filled
    // on its own, which points at data still loading. The per-slot default-driver map is
    // fetched async by date, so stamping this driver+date as done on the first paint left
    // the tab empty for good. The stamp now waits for that map: until it has arrived (or
    // the driver really has no defaults) the effect stays armed and retries when it lands.
    // OWNER REPORT (Dec 23 2026): the same cold-load hole let a zero-patient store
    // (Wizard Worxx "My Store") be ticked and added to Robert's route, where it ate
    // stop #2. Like the slot map below, the fill must not stamp this driver+date as
    // done until the patient list has actually arrived, or the tab fills once from
    // an empty list and never corrects itself.
    const patientsReady = Array.isArray(patients) && patients.length > 0;
    if (!patientsReady) return;
    const slotMapReady = !!(defaultSlotDriverIds && defaultSlotDriverIds.size > 0);
    const found = slotMapReady ? null : getDefaultPickupVariantIdsForDriver(driverId, date);
    if (!slotMapReady && (!found || found.length === 0)) {
      return;
    }
    pickupAutoFillKeyRef.current = key;
    pickupAutoFillOwnerRef.current = { driverId, date: day, scope: scopeKey };
    autoCheckDriverDefaultPickups(driverId, { reset: changed });
  }, [isPickupMode, isInterStoreMode, delivery, formData.driver_id, formData.delivery_date, pickupScopedStores, formCompanyIds, defaultSlotDriverIds, patients?.length]);

  // NOTE: Driver auto-set from patient selection is handled in DeliveryForm's handlePatientSelect
  // (which uses scheduledDriverMap with schedule overrides). This view-level effect is intentionally
  // removed to prevent it from overwriting the scheduled driver with the store default.

  const stagedPanelProps = buildDeliveryStagedPanelProps({
    sortedStagedDeliveries,
    sortedProjectedDeliveries,
    stores,
    patients,
    currentUser,
    editingStagedId,
    isMobileDevice,
    handleStagedDeliveryClick,
    handleClearForm,
    stagedDeliveries,
    fullPredictionListRef,
    setProjectedDeliveries,
    setStagedDeliveries,
    setEditingStagedId,
    patientSearchInputRef,
    confirmAddProjectedToStaged,
    setDeleteConfirmation,
    isLoadingPredictions,
    handleRefreshProjections,
    shouldAutoFocusFields,
    selectedDate: formData.delivery_date
  });

  const hasTimeWindowChanges = Boolean(
    delivery && (
    (delivery.delivery_time_start || '') !== (formData.delivery_time_start || '') ||
    (delivery.delivery_time_end || '') !== (formData.delivery_time_end || '') ||
    (delivery.time_window_start || '') !== (formData.time_window_start || '') ||
    (delivery.time_window_end || '') !== (formData.time_window_end || ''))

  );

  // Live chrome heights (owner report Nov 7 2026: the app header covered the form
  // title and the footer buttons sat behind the bottom nav). Measured in a hook
  // after layout and re-measured on resize instead of read once during render.
  // header height is intentionally NOT used on phones any more: the form covers
  // the app header (owner spec Nov 7 2026). `area` drives the desktop fill.
  const { bottomNav: mobileBottomNavHeight, area: contentArea } = useMobileChromeHeights(true);

  // KEYBOARD-AWARE BOTTOM INSET (Android APK fix, take 3):
  // Take 1 compared window.innerHeight vs visualViewport.height — doesn't work because this
  // WebView uses adjustResize (both shrink together, diff stays ~0).
  // Take 2 tracked focus on text inputs — this got the bottom nav / footer STUCK missing
  // after the keyboard closed. Root cause: numeric fields (e.g. the COD amount input) get
  // dismissed via the keyboard's own "done/enter" action key, which on this Android WebView
  // does not reliably fire a DOM blur/focusout event — so isKeyboardLikelyOpen never flipped
  // back to false, and the form kept sitting flush at 0px with the nav bar and footer both
  // gone even though the keyboard was visually closed.
  // Fix: track the real window resize directly instead of guessing from focus events. Since
  // adjustResize genuinely shrinks window.innerHeight while the keyboard is up, we record the
  // tallest height ever observed (the true no-keyboard baseline) and flag "keyboard open"
  // whenever the current height drops more than 15% below that baseline. This is driven by
  // the OS's own resize of the window, so it can't get stuck — closing the keyboard by ANY
  // method (enter key, back button, tap-away) always restores innerHeight, which always
  // fires a 'resize' event and flips the flag back correctly.
  const [isKeyboardLikelyOpen, setIsKeyboardLikelyOpen] = React.useState(false);
  const fullViewportHeightRef = React.useRef(typeof window !== 'undefined' ? window.innerHeight : 0);
  const vvBaselineRef = React.useRef(0);
  React.useEffect(() => {
    if (!useMobileLayout || !isMobileDevice) return;
    if (typeof window === 'undefined') return;

    const KEYBOARD_DROP_RATIO = 0.15; // keyboards eat well over 15% of screen height

    // Signal 1: window resize — adjustResize shrinks innerHeight when keyboard opens
    const handleResize = () => {
      const currentHeight = window.innerHeight;
      const baseline = fullViewportHeightRef.current;
      if (currentHeight > baseline) {
        fullViewportHeightRef.current = currentHeight;
        setIsKeyboardLikelyOpen(false);
        return;
      }
      const dropRatio = (baseline - currentHeight) / baseline;
      setIsKeyboardLikelyOpen(dropRatio > KEYBOARD_DROP_RATIO);
    };

    // Signal 2: visualViewport resize — fires on keyboard open/close even when
    // window.resize doesn't fire (some Android WebViews). Compare vv.height to
    // its own stored baseline instead of window.innerHeight (they shrink
    // together under adjustResize, so comparing them to each other is useless).
    const handleVVResize = () => {
      const vv = window.visualViewport;
      if (!vv) return;
      if (vvBaselineRef.current === 0 || vv.height > vvBaselineRef.current) {
        vvBaselineRef.current = vv.height;
        setIsKeyboardLikelyOpen(false);
        return;
      }
      const dropRatio = (vvBaselineRef.current - vv.height) / vvBaselineRef.current;
      setIsKeyboardLikelyOpen(dropRatio > KEYBOARD_DROP_RATIO);
    };

    // Native picker input types (time/date/datetime-local/month/week) open an OS-level
    // floating dialog on Android — NOT a soft keyboard. That dialog never resizes the
    // WebView viewport (signals 1 & 2 never fire), and Android typically keeps DOM focus
    // on the input after the picker closes (signal 3's focusout never fires either). Any
    // of these inputs setting isKeyboardLikelyOpen=true on focus would get PERMANENTLY
    // stuck true — collapsing the footer's safe-area/nav-bar reserved space to 0px forever,
    // hiding the form footer behind the phone's nav bar until some unrelated resize event
    // happens to fire. Fix: these input types never need the keyboard-reserved space, so
    // they're excluded from triggering the "keyboard open" state entirely.
    const NATIVE_PICKER_TYPES = new Set(['time', 'date', 'datetime-local', 'month', 'week']);
    const isNativePickerInput = (el) => el?.tagName === 'INPUT' && NATIVE_PICKER_TYPES.has(el?.type);

    // The SmartBarcodeScanner's visible + hidden inputs (marked data-keyboard-safe-scan)
    // get refocused programmatically after every camera scan and focusTrigger bump so
    // the field is ready for the next scan — with NO real soft keyboard involved (the
    // hidden input is inputMode="none"; the visible one is refocused by code, not a
    // user tap). That refocus was firing signal 3 below and setting the flag true, but
    // since no keyboard actually opened there was never a real resize (signals 1/2) to
    // flip it back — leaving the safe-area top/bottom padding collapsed to 0px
    // permanently after scanning barcodes/labels in the APK. These inputs are excluded
    // from signal 3 entirely; a genuine manual tap-to-type in the visible field still
    // gets caught correctly by signals 1/2 (the real viewport shrink from an actual
    // keyboard opening).
    const isKeyboardSafeScanInput = (el) => !!el?.closest?.('[data-keyboard-safe-scan="true"]');

    // Signal 3: input focus — immediate response (no waiting for resize event).
    // The "done/enter key doesn't fire blur" problem from Take 2 is handled
    // because signals 1 and 2 will flip the flag back to false when the
    // keyboard actually closes and the viewport restores.
    const handleFocusIn = (e) => {
      if (isNativePickerInput(e.target) || isKeyboardSafeScanInput(e.target)) return;
      const tag = e.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
        setIsKeyboardLikelyOpen(true);
      }
    };
    const handleFocusOut = (e) => {
      if (isNativePickerInput(e.target) || isKeyboardSafeScanInput(e.target)) return;
      const tag = e.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
        // Delay to allow focus to move to another input (keyboard stays open)
        setTimeout(() => {
          const active = document.activeElement;
          const activeTag = active?.tagName;
          if (activeTag !== 'INPUT' && activeTag !== 'TEXTAREA' && activeTag !== 'SELECT') {
            // No input focused — check viewport to confirm keyboard actually closed
            const vv = window.visualViewport;
            if (vv && vvBaselineRef.current > 0) {
              const dropRatio = (vvBaselineRef.current - vv.height) / vvBaselineRef.current;
              if (dropRatio < KEYBOARD_DROP_RATIO) {
                setIsKeyboardLikelyOpen(false);
              }
            } else {
              setIsKeyboardLikelyOpen(false);
            }
          }
        }, 150);
      }
    };

    // Defensive belt-and-suspenders: if a native picker input somehow left the flag
    // stuck true (e.g. it was focused right as a text field's keyboard was closing),
    // force it false the moment the picker dialog confirms a value — 'change' on these
    // input types only ever fires once the OS dialog has fully closed.
    const handleNativePickerChange = (e) => {
      if (isNativePickerInput(e.target)) {
        setIsKeyboardLikelyOpen(false);
      }
    };

    handleResize();
    if (window.visualViewport) {
      handleVVResize();
      window.visualViewport.addEventListener('resize', handleVVResize);
    }
    window.addEventListener('resize', handleResize);
    document.addEventListener('focusin', handleFocusIn);
    document.addEventListener('focusout', handleFocusOut);
    document.addEventListener('change', handleNativePickerChange, true);
    return () => {
      window.removeEventListener('resize', handleResize);
      window.visualViewport?.removeEventListener('resize', handleVVResize);
      document.removeEventListener('focusin', handleFocusIn);
      document.removeEventListener('focusout', handleFocusOut);
      document.removeEventListener('change', handleNativePickerChange, true);
    };
  }, [useMobileLayout, isMobileDevice]);

  // `position: fixed` measures `bottom` from the TRUE viewport edge, ignoring
  // ancestor padding. The bottom nav sits ABOVE the phone's safe-area inset
  // (that inset is reserved as .app-container's own padding-bottom, below the
  // nav) — so a bare `bottom: mobileBottomNavHeight` stops short of the nav's
  // real top edge by exactly the safe-area amount, leaving a blank strip that
  // neither this overlay nor the nav render into. Add the safe-area inset to
  // close that gap (same formula already proven for BulkEditStopsPanel).
  // DESKTOP-CLASS (tablet landscape + PC): the form fills the measured content
  // box - right of the (user-resizable) sidebar, below any top chrome - instead
  // of floating as a capped 468-1050px card with dead margins around it.
  // OWNER REVERSAL (Nov 8 2026): the measured fill (desktop content box, phone
  // status-bar-to-nav) made these forms nearly full screen. Back to the capped,
  // CENTRED card: the dialog keeps its own max-width (468-1050px by mode) and the
  // overlay centres it. Both styles stay declared but empty so every call site and
  // the `||` fallbacks below keep working.
  const desktopFillStyle = undefined;

  // OWNER FIX (Nov 8 2026): full-bleed on a phone needs the hidden chrome back. The
  // APK renders under the status bar and over the bottom nav, and Capacitor reports a
  // zero safe-area, so the measured nav height alone left the form short at the top and
  // clipped at the bottom. Native gets a minimum status-bar band and a minimum handle
  // band on top of the measured heights.
  const isNativeShell = (() => {
    try {
      if (typeof window === 'undefined') return false;
      if (window.Capacitor?.isNativePlatform?.()) return true;
      return /; wv\)/.test(navigator.userAgent || '') && !!window.androidBridge;
    } catch { return false; }
  })();
  // OWNER SPEC (Nov 15 2026): "extend the edit stop forms height to full vertical view
  // port". The phone overlay now fills the whole viewport edge to edge (no overlay
  // padding at all) - it is portalled above the mobile header and bottom nav, so it can
  // own the full height. The safe-area/gutter inset moved INSIDE the card instead, so the
  // title bar clears the iPhone status bar and the buttons clear the home indicator while
  // the form itself stays full-bleed. Native keeps its 30px/14px floors because Capacitor
  // reports a zero safe area.
  // OWNER REPORT (Nov 15 2026, w34 photo): a dead band remained under the Cancel / Update
  // row on iOS PWA even with the footer pad cut to 6px. `fixed inset-0` resolves bottom:0
  // against the layout viewport, which in iOS standalone is TALLER than what is visible
  // (probe: 100lvh 896 vs innerHeight 848), so the card's bottom edge sat below the
  // screen's drawn area while its flex column ended short. The phone overlay is now pinned
  // to the real visual viewport: top:0 / left:0 / right:0 with an explicit pixel height of
  // window.visualViewport.height (falling back to innerHeight), so the footer's bottom edge
  // is the bottom edge of what the user can actually see.
  // OWNER SPEC (Nov 19 2026): "make all of these pop up forms ... the same height and width
  // coding as the edit patient form cuz that one is perfect". Edit Patient sizes itself with
  // plain CSS - a `fixed inset-0` overlay, paddingTop/paddingBottom from --app-inset-top /
  // --app-inset-bottom, and a card at height:100% - and never reads a pixel height from JS.
  // This form used to pin itself to window.visualViewport.height, which on the edge-to-edge
  // APK is taller than the usable screen, so Add To Route / Edit Delivery / Edit Pickup /
  // Edit InterStore / Cycling Marker all stretched under the phone's navigation bar no matter
  // how the inset was subtracted. It now uses Edit Patient's exact sizing, so every one of
  // these forms lands between the notification bar and the navigation bar.
  // OWNER SPEC (Nov 15 2026, all devices): every time an edit form or Add To Route opens, the
  // inner scrolling section must start at the TOP. It was opening part way down (or at the
  // bottom) whenever the container was reused, the browser restored a previous scroll
  // position, or late layout work (fonts, keyboard handlers, patient/pickup hydration) grew
  // the content after paint. The reset is applied on open and again on the next frame plus a
  // short delayed pass so late layout cannot scroll it back off the top.
  const formScrollRef = React.useRef(null);
  const scrollFormToTop = React.useCallback(() => {
    const el = formScrollRef.current;
    if (!el) return;
    try {
      el.scrollTop = 0;
      // Desktop/tablet layouts scroll a nested column instead of the card body, so reset
      // every scroller inside the form, not just the outer one.
      // OWNER REPORT (Dec 2 2026): "if the user clicks on a staged or pending card that
      // is below the viewing area of the side panel the panel always re-renders and
      // scrolls back to the top". Clicking a card changes editingStagedId, which changes
      // formOpenKey, so this reset fired on every selection and also zeroed the
      // always-visible pending/staged list. Worse, the programmatic scrollTop = 0 fires
      // the list's own onScroll handler, which then saved 0 as the position to restore,
      // so its restore could not recover. Any scroller marked data-preserve-scroll is the
      // list itself and is left alone; only the form body is reset.
      el.querySelectorAll('.overflow-y-auto, .overflow-auto').forEach((child) => {
        if (child.dataset && child.dataset.preserveScroll) return;
        child.scrollTop = 0;
      });
    } catch (_) {}
  }, []);
  const formOpenKey = `${delivery?.id || 'new'}|${editingStagedId || ''}|${openMode || ''}|${isPickupMode ? 'pu' : ''}|${isInterStoreMode ? 'is' : ''}|${isCyclingMarkerMode ? 'cy' : ''}|${formData?.patient_id || ''}`;
  React.useLayoutEffect(() => {
    scrollFormToTop();
    const raf = requestAnimationFrame(scrollFormToTop);
    const t1 = setTimeout(scrollFormToTop, 120);
    const t2 = setTimeout(scrollFormToTop, 400);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [formOpenKey, scrollFormToTop]);

  // Deviation-point editor toggle for the cycling marker form (owner spec Nov 18 2026).
  const [showCyclingDeviationMap, setShowCyclingDeviationMap] = useState(false);

  // OWNER REPORT (Dec 8 2026): "all the forms that overlay on top of the main area of the
  // app seem to reduce in size by the exact height of the bottom nav bar on mobile
  // devices as soon as the keyboard opens ... not just by the height of the keyboard but
  // by the extra height of either the navigation bar of the phone or the app's bottom
  // navbar." The overlay is fixed inset-0 with a CONSTANT --app-inset-bottom reserve.
  // Under adjustResize the window already shrinks by the keyboard, so that reserve sits
  // underneath the keyboard as dead space and costs the form one nav bar of height on top
  // of the keyboard. The flag below has been computed here for months but never read;
  // now it collapses the reserve to 0 while the keyboard is up and restores it on close.
  const mobileFormInsetStyle = useMobileLayout && isMobileDevice
    ? {
        paddingTop: 'var(--app-inset-top)',
        paddingBottom: isKeyboardLikelyOpen ? '0px' : 'var(--app-inset-bottom)',
      }
    : undefined;
  // OWNER SPEC (Nov 15 2026, second pass): "we can extend the height even more, there is
  // still extra space". Keeping the safe-area inset on the CARD still left a 48px band
  // above the title bar and a 34px band below the footer on iOS, so the card itself now
  // runs edge to edge too. The inset moved onto the two chrome rows instead: the title bar
  // clears the status bar and the button footer clears the home indicator, while the form's
  // top and bottom borders sit flush with the screen edges.
  const mobileCardInsetStyle = undefined;
  // OWNER REPORT (Nov 19 2026): "remove the extra padding at the top of the edit form ...
  // there is a slight white base padding above the header and the X". Since w197 the OVERLAY
  // reserves --app-inset-top (Edit Patient's sizing), so the header padding here counted the
  // same inset a second time and showed as a white band above the title row. Edit Patient's
  // header has no inset of its own, so this one doesn't either.
  const mobileHeaderSafeTop = undefined;
  // OWNER SPEC (Nov 15 2026, third pass): the 34px home-indicator pad inside the footer
  // read as dead space under the Cancel / Update row on iOS PWA. The footer now keeps only
  // a 6px gutter on a browser/PWA phone (native keeps its 14px floor, where Capacitor
  // reports a zero safe area and the buttons genuinely need lifting off the bezel).
  // OWNER REPORT (Nov 15 2026, iPhone photo of Edit Pickup): a band sat below the After Hours
  // row and the Cancel / Update buttons. That was this footer pad - max(env(safe-area-inset-
  // bottom), 6px) resolves to the 34px home indicator on an iPhone, so the form grew a strip
  // under its own last row. The overlay is already pinned to the visual viewport (w34), so the
  // footer's bottom edge IS the bottom of the usable screen; a flat 6px gutter is enough and
  // the buttons stay clear of the indicator bar. Native keeps its 14px floor.
  // Edit Patient's footer has NO extra bottom pad - the overlay already reserves
  // --app-inset-bottom - so this form matches it exactly (the old 6px/14px gutter
  // double-counted the inset once the overlay started reserving it).
  const mobileFooterSafeBottom = useMobileLayout && isMobileDevice
    ? 0
    : undefined;

  // Auto-focus the barcode scanner manual input when a staged or pending item is selected (desktop only)
  React.useEffect(() => {
    if (editingStagedId && shouldAutoFocusFields) {
      setTimeout(() => {
        try {barcodeInputRef?.current?.focus?.();} catch {}
      }, 120);
    }
  }, [editingStagedId, shouldAutoFocusFields, barcodeInputRef]);

  React.useEffect(() => {
    if (!useMobileLayout) return;

    const ensureActiveFieldVisible = (target) => {
      const field = target instanceof HTMLElement ? target : null;
      if (!field) return;
      if (!field.matches('input, textarea, [contenteditable="true"]')) return;

      if (activeFieldScrollFrameRef.current) {
        cancelAnimationFrame(activeFieldScrollFrameRef.current);
      }

      activeFieldScrollFrameRef.current = requestAnimationFrame(() => {
        try {
          field.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
        } catch {}
      });
    };

    const handleFocusIn = (event) => ensureActiveFieldVisible(event.target);
    const handleInput = (event) => ensureActiveFieldVisible(event.target);

    document.addEventListener('focusin', handleFocusIn);
    document.addEventListener('input', handleInput, true);

    return () => {
      document.removeEventListener('focusin', handleFocusIn);
      document.removeEventListener('input', handleInput, true);
      if (activeFieldScrollFrameRef.current) {
        cancelAnimationFrame(activeFieldScrollFrameRef.current);
      }
    };
  }, [useMobileLayout]);

  const handleGlobalKeyDown = (e) => {
    if (e.key === 'Enter') {
      if (e.repeat || e.nativeEvent?.isComposing || e.defaultPrevented) return;
      // Skip if focused on textarea, button, footer actions, select-like controls, or the patient search input (handled elsewhere)
      if (e.target.tagName === 'TEXTAREA' || e.target.tagName === 'BUTTON' || e.target.type === 'submit') {
        return;
      }
      if (e.target === patientSearchInputRef?.current || e.target.closest?.('button, footer, [role="combobox"], [data-radix-select-trigger], [data-hotkey-add="false"]')) {
        return;
      }

      e.preventDefault();
      e.stopPropagation();

      if (enterActionLockRef.current || isSaving || effectiveDeliveryActionBusy) return;
      enterActionLockRef.current = true;
      setTimeout(() => {enterActionLockRef.current = false;}, 400);

      if (effectiveButtonState === 'done') {
        const isDisabled = isSaving || effectiveDeliveryActionBusy || !isInterStoreMode && !hasChanges;
        if (!isDisabled) {
          if (isInterStoreMode && interStoreReady) {
            runLockedAction('add_interstore_transfer', async () => {await handleAddInterStoreTransfer();});
          } else {
            runLockedAction('batch_save', handleBatchSave);
          }
        }
      } else if (effectiveButtonState === 'updateStaged') {
        const isDisabled = isSaving || effectiveDeliveryActionBusy || !isFormValid;
        if (!isDisabled) {
          runLockedAction('update_staged_delivery', handleUpdateStaged);
        }
      } else if (effectiveButtonState === 'add') {
        const isDisabled = isSaving || effectiveDeliveryActionBusy || !formData?.driver_id || !hasSelectedLocationAndDriver || !isFormValid && !hasSelectedLocationAndDriver || needsDriverPrompt && !hasSelectedLocationAndDriver;
        if (!isDisabled) {
          runLockedAction('add_staged_delivery', async () => {
            await handleAddToStaging();
            if (userHasRole(currentUser, 'admin')) {
              setFormData((prev) => ({ ...prev, driver_id: '', driver_name: '' }));
            }
          });
        }
      } else if (effectiveButtonState === 'update' || !effectiveButtonState) {
        const isDisabled = isSaving || effectiveDeliveryActionBusy || !isFormValid || isFormLockedByPayroll;
        if (!isDisabled) {
          // Snapshot all needed values before form closes
          const _driverId = formData?.driver_id;
          const _deliveryDate = formData?.delivery_date;
          const _previousDriverId = delivery?.driver_id;
          const _previousDeliveryDate = delivery?.delivery_date;
          // Time-window edits on PENDING stops must NOT reoptimize the route (owner rule,
          // Sep 24 2026): pending stops are not on the active route — their windows are
          // consumed later by Accept All / Assign All / the manual re-optimize FAB.
          const _pendingStaysPending = String(delivery?.status || '') === 'pending' && String(formData?.status || '') === 'pending';
          const _shouldOptimizeInBackground = !_pendingStaysPending && ((delivery?.delivery_time_start || '') !== (formData?.delivery_time_start || '') || (delivery?.delivery_time_end || '') !== (formData?.delivery_time_end || ''));
          const _travelModeOnly = !!delivery &&
          !_shouldOptimizeInBackground &&
          (formData?.transport_mode || formData?.finished_leg_transport_mode || '') !== (delivery?.transport_mode || delivery?.finished_leg_transport_mode || '') &&
          (formData?.driver_id || '') === (delivery?.driver_id || '') &&
          (formData?.delivery_date || '') === (delivery?.delivery_date || '');
          const _formDataSnapshot = { ...formData };
          const _deliverySnapshot = delivery ? { ...delivery } : null;
          const _allDeliveriesSnapshot = [...(allDeliveries || [])];
          const _wasPendingStaysPending = String(_deliverySnapshot?.status || "") === "pending" && String(_formDataSnapshot?.status || "") === "pending";
          const _submitEvent = { preventDefault: () => {}, stopPropagation: () => {} };

          // CLOSE IMMEDIATELY — same as button onClick
          handleCancelClick();
          window.dispatchEvent(new CustomEvent('collapseSelectedStopCard'));

          // Fire-and-forget: all saves happen after form is gone
          (async () => {
            try {
              const { smartRefreshManager } = await import('../utils/smartRefreshManager');
              smartRefreshManager.pause();
              try {
                await handleSubmit(_submitEvent);
              } finally {
                smartRefreshManager.resume();
              }

              // NOTE: no Square reconcile here — DeliveryForm's handleSubmit already
              // fires exactly ONE syncDeliverySquareCod per save. A second concurrent
              // reconcile here raced it: both saw "no existing item" (Square catalog
              // search lags) and both CREATED one → duplicate catalog items on every
              // COD edit/add (the second item became a bookkeeping-less orphan the
              // dedupe pass can't see).

              const FINISHED_STATUSES = ['completed', 'failed', 'cancelled'];
              const routeDriverId = _formDataSnapshot.driver_id || _deliverySnapshot?.driver_id;
              const routeDate = _formDataSnapshot.delivery_date || _deliverySnapshot?.delivery_date;
              const routeDeliveries = _allDeliveriesSnapshot.filter(
                (d) => d && d.driver_id === routeDriverId && d.delivery_date === routeDate && !d.is_cycling_marker
              );
              if (routeDeliveries.length > 1) {
                const parseActualTime = (d) => {const t = new Date(d.actual_delivery_time || '');return Number.isNaN(t.getTime()) ? Infinity : t.getTime();};
                const parseEta = (d) => {if (!d.delivery_time_eta) return Infinity;const [h, m] = d.delivery_time_eta.split(':').map(Number);return Number.isNaN(h) ? Infinity : h * 60 + (m || 0);};
                const finished = routeDeliveries.filter((d) => FINISHED_STATUSES.includes(d.status)).sort((a, b) => parseActualTime(a) - parseActualTime(b));
                const incomplete = routeDeliveries.filter((d) => !FINISHED_STATUSES.includes(d.status)).sort((a, b) => {const diff = parseEta(a) - parseEta(b);return diff !== 0 ? diff : Number(a.stop_order || 0) - Number(b.stop_order || 0);});
                const reorderUpdates = [];
                [...finished, ...incomplete].forEach((d, idx) => {const newOrder = idx + 1;if (Number(d.stop_order || 0) !== newOrder) reorderUpdates.push({ ...d, stop_order: newOrder });});
                if (reorderUpdates.length > 0) {
                  import('../utils/offlineDatabase').then(({ offlineDB }) => offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, reorderUpdates).catch(() => null)).catch(() => null);
                  reorderUpdates.forEach(({ id, stop_order: so }) => import('@/api/base44Client').then(({ base44 }) => base44.entities.Delivery.update(id, { stop_order: so }).catch(() => null)).catch(() => null));
                  applyDeliveryChangesLocally?.({ upserts: reorderUpdates, deleteIds: [] });
                }
              }

              if (_travelModeOnly) {
                runPostDeliveryUpdateSync({ driverId: _driverId, deliveryDate: _deliveryDate, hasTimeWindowChanges: _shouldOptimizeInBackground, travelModeOnly: _travelModeOnly, currentUser, skipStatsRefresh: _wasPendingStaysPending });
                return;
              }

              const affectedRoutes = [[_driverId, _deliveryDate], [_previousDriverId, _previousDeliveryDate]].filter(([rid, rd]) => rid && rd);
              await Promise.all(
                Array.from(new Set(affectedRoutes.map(([rid, rd]) => `${rid}__${rd}`))).map((key) => {
                  const [rid, rd] = key.split('__');
                  return recalculateAndUpdateStopOrders(rid, rd);
                })
              );
              runPostDeliveryUpdateSync({ driverId: _driverId, deliveryDate: _deliveryDate, hasTimeWindowChanges: _shouldOptimizeInBackground, travelModeOnly: _travelModeOnly, currentUser, skipStatsRefresh: _wasPendingStaysPending });
            } catch (_) {}
          })();
        }
      }
    }
  };

  const overlayContent = (
    <div
    // role="dialog" (without data-state) deliberately opts this wrapper OUT
    // of every native-APK ".fixed.inset-0" safe-area catch-all rule in
    // layoutStyles.jsx — those all either exclude role="dialog" outright or
    // require it paired with data-state="open" (which we don't set). Those
    // catch-all rules exist for overlays that DON'T already compute their
    // own insets (camera/barcode scanners) — this form already does via
    // mobileFormInsetStyle above, so letting the catch-all also add
    // padding-bottom here just double-counts the safe-area gap.
    role="dialog"
    // OWNER REPORT (Nov 15 2026, iPhone screenshot): on iOS the app's mobile header and
    // bottom nav painted OVER the form. Keep the phone form above both: the mobile
    // header is z-50 and the bottom nav z-150, and this overlay is z-[60000] on a phone
    // (above the sidebar's 50000 too) so the form's title and footer can never be
    // covered. Desktop/tablet keep z-[10020].
    className={`fixed inset-0 overflow-hidden bg-black/60 flex items-center justify-center ${useMobileLayout && isMobileDevice ? 'p-0 z-[60000]' : 'p-4 z-[10020]'}`}
    data-delivery-form-overlay="true"
    style={mobileFormInsetStyle || desktopFillStyle}>
      
      {/* OWNER SPEC (Nov 19 2026): the Add to Route form (desktop/tablet) is tall
          enough that its main section needs no scrollbar — the height cap is now
          70rem = the 57rem the owner approved PLUS the patient info panel (Address / Unit / Name / Email / phones, ~13.5rem). min(95vh, 1100px) keeps the old behaviour on
          shorter screens (95% of the viewport) and mobile is untouched (h-full). */}
      <motion.div
        ref={formRef}
        initial={{ opacity: 0, scale: useMobileLayout && isMobileDevice ? 1 : 0.95 }}
        animate={{ opacity: 1, y: 0 }}
        className={`w-full min-w-0 ${useMobileLayout && isMobileDevice ? 'h-full max-h-none flex' : isInterStoreMode ? (useMobileLayout ? 'max-w-[620px] h-auto max-h-[95vh]' : 'max-w-[64rem] h-[min(92vh,880px)] max-h-[95vh]') : shouldUseCompactPickupEditHeight ? 'max-w-[468px] h-auto max-h-[95vh]' : isCyclingMarkerMode && !delivery ? 'max-w-[480px] h-auto max-h-[95vh]' : isPickupMode ? 'max-w-[520px] h-auto max-h-[90vh]' : !delivery ? 'max-w-[67.5rem] h-[min(95vh,1126px)] max-h-[1126px]' : 'max-w-[50rem] h-auto max-h-[95vh]'} flex`}
        >
        <Card
          onKeyDown={handleGlobalKeyDown}
          style={mobileCardInsetStyle}
          className={`border-0 flex flex-col w-full ${useMobileLayout && isMobileDevice ? 'h-full' : 'rounded-xl shadow-xl overflow-hidden'} text-body bg-surface border-surface`}>
          
          {/* PAST-DATE ADD WARNING (owner spec Oct 28 2026) */}
          {pastDateTarget &&
          <div className={`px-4 py-1.5 text-xs font-medium flex items-center gap-2 flex-shrink-0 ${pastDateAddBlocked ? 'bg-red-50 text-red-700 border-b border-red-200 dark:bg-red-950 dark:text-red-200 dark:border-red-800' : 'bg-amber-50 text-amber-800 border-b border-amber-200 dark:bg-amber-950 dark:text-amber-100 dark:border-amber-800'}`}>
              <span className="text-base leading-none">{pastDateAddBlocked ? '🚫' : '⚠️'}</span>
              {pastDateAddBlocked ?
            'This is a past date. Only an admin can add a delivery to a past date.' :
            'Adding to a PAST date. This will reopen/alter that past route.'}
            </div>
          }

          {/* Header */}
          <CardHeader className="px-4 py-1 flex flex-col space-y-1.5 border-b flex-shrink-0 border-surface" style={mobileHeaderSafeTop ? { paddingTop: mobileHeaderSafeTop } : undefined}>
            <div className="flex items-center justify-between gap-3">
              <div className={`flex ${useMobileLayout && isMobileDevice ? 'items-center gap-2 min-w-0' : 'items-center gap-3'}`}>
                <Package className="w-5 h-5 text-emerald-600 flex-shrink-0" />
                <div className={`flex items-center gap-2 ${useMobileLayout && isMobileDevice ? 'min-w-0' : ''}`}>
                  <CardTitle className="text-xl font-bold truncate text-body">
                   {delivery ? delivery.is_cycling_marker ? 'Edit Cycling Marker' : isInterStoreMode ? 'Edit InterStore' : isPickupMode ? 'Edit Pickup' : 'Edit Delivery' : isCyclingMarkerMode ? 'Add Cycling Marker' : 'Add To Route'}
                  </CardTitle>
                  {(() => {
                    let patientToCheck = selectedPatient;
                    if (!patientToCheck && formData.patient_id && patients) {
                      patientToCheck = patients.find((p) => p && p.id === formData.patient_id);
                    }
                    const lastDate = getLastDeliveryDate(patientToCheck);
                    if (!lastDate) return null;
                    try {
                      const date = new Date(lastDate + 'T00:00:00');
                      if (isNaN(date.getTime())) return null;
                      return <Badge variant="outline" className="text-xs font-normal ml-2">LD: {format(date, 'MMM d, yyyy')}</Badge>;
                    } catch {return null;}
                  })()}
                </div>
              </div>
              <div className="flex items-center gap-1">
                {(() => {
                  // Universal auto-save timer pill — works on all device types.
                  // Only visible in add_to_route mode (not InterStore, not editing).
                  const showTimer = openMode === 'add_to_route' && !isInterStoreMode;
                  if (!showTimer) return null;
                  const pct = Math.max(0, Math.min(1, autoCommitProgress));
                  const totalRemainingSeconds = Math.ceil(pct * 5 * 60);
                  const isUnderOneMin = totalRemainingSeconds < 60;
                  const timeLabel = isUnderOneMin ? `${totalRemainingSeconds}s` : `${Math.ceil(totalRemainingSeconds / 60)}m`;
                  const timeTitle = isUnderOneMin ? `${totalRemainingSeconds} sec` : `${Math.ceil(totalRemainingSeconds / 60)} min`;
                  const ringColor = pct < 0.2 ? '#ef4444' : pct < 0.5 ? '#f59e0b' : '#10b981';
                  return (
                    <div
                      className="flex items-center gap-1.5 select-none cursor-pointer"
                      title={`Auto-save in ${timeTitle} — tap to reset`}
                      onClick={() => {if (typeof window.__openGuideAssistant === 'function') window.__openGuideAssistant();else window.dispatchEvent(new CustomEvent('openGuideAssistant'));}}>
                      
                      <div className="relative" style={{ width: 28, height: 28 }}>
                        <svg width={28} height={28} className="absolute inset-0" style={{ transform: 'rotate(-90deg)' }}>
                          <circle cx={14} cy={14} r={12} fill="none" stroke="currentColor" strokeWidth={2} className="opacity-10" />
                          <circle cx={14} cy={14} r={12} fill="none" stroke={ringColor} strokeWidth={2}
                          strokeDasharray={`${2 * Math.PI * 12 * pct} ${2 * Math.PI * 12 * (1 - pct)}`}
                          strokeLinecap="round" style={{ transition: 'stroke-dasharray 1s linear, stroke 0.3s ease' }} />
                        </svg>
                        <Sparkles className="w-3 h-3 text-emerald-600 absolute inset-0 m-auto pointer-events-none" />
                      </div>
                      {!useMobileLayout || !isMobileDevice ?
                      <span className="text-xs font-medium tabular-nums" style={{ color: ringColor }}>
                          {timeLabel}
                        </span> :
                      null}
                    </div>);

                })()}
                <Button variant="ghost" size="icon" onClick={handleCancelClick} disabled={isSaving} aria-label="Close form"><X className="w-4 h-4" /></Button>
              </div>
            </div>
            {!delivery &&
            <div className={`flex gap-2 ${useMobileLayout && isMobileDevice ? 'w-full flex-nowrap' : 'ml-7 flex-wrap'}`}>
                <Button type="button" size="sm" className={`${useMobileLayout && isMobileDevice ? 'flex-1 px-2 text-[11px]' : ''} ${!isPickupMode && !isInterStoreMode && !isCyclingMarkerMode ? "bg-emerald-600 hover:bg-emerald-700 !text-white" : ""}`} onClick={() => {setIsPickupMode(false);setIsInterStoreMode?.(false);setIsCyclingMarkerMode?.(false);}} style={isPickupMode || isInterStoreMode || isCyclingMarkerMode ? { background: 'var(--bg-white)', borderColor: 'rgba(148, 163, 184, 0.85)', color: 'var(--text-slate-900)' } : {}}>
                  Add Delivery
                </Button>
                <Button type="button" size="sm" className={`${useMobileLayout && isMobileDevice ? 'flex-1 px-2 text-[11px]' : ''} ${isInterStoreMode ? "bg-emerald-600 hover:bg-emerald-700 !text-white" : ""}`} onClick={() => {setIsPickupMode(false);setIsInterStoreMode?.(true);setIsCyclingMarkerMode?.(false);}} style={!isInterStoreMode ? { background: 'var(--bg-white)', borderColor: 'rgba(148, 163, 184, 0.85)', color: 'var(--text-slate-900)' } : {}}>
                  InterStores
                </Button>
                {canUseAddPickupTab &&
                <Button type="button" size="sm" className={`${useMobileLayout && isMobileDevice ? 'flex-1 px-2 text-[11px]' : ''} ${isPickupMode && !isInterStoreMode ? "bg-emerald-600 hover:bg-emerald-700 !text-white" : ""}`} onClick={() => {setIsPickupMode(true);setIsInterStoreMode?.(false);setIsCyclingMarkerMode?.(false);}} style={!isPickupMode || isInterStoreMode ? { background: 'var(--bg-white)', borderColor: 'rgba(148, 163, 184, 0.85)', color: 'var(--text-slate-900)' } : {}}>
                  Add Pickup
                </Button>
                }
                {userHasRole(currentUser, 'driver') &&
              <Button type="button" size="sm" className={`${useMobileLayout && isMobileDevice ? 'flex-1 px-2 text-[11px]' : ''} ${isCyclingMarkerMode ? "bg-emerald-600 hover:bg-emerald-700 !text-white" : ""}`} onClick={() => {
                setIsPickupMode(false);
                setIsInterStoreMode?.(false);
                setIsCyclingMarkerMode?.(true);
                setFormData((prev) => {
                  // Generate a collision-free BIK id for this new cycling marker
                  const existingBikIds = (allDeliveries || []).
                  filter((d) => d?.delivery_id?.startsWith('BIK-')).
                  map((d) => d.delivery_id);
                  const bikId = prev.delivery_id?.startsWith('BIK-') ?
                  prev.delivery_id :
                  generateBikDeliveryId(existingBikIds);
                  // AM before 14:00, PM from 14:00 onwards
                  const ampmNow = new Date().getHours() < 14 ? 'AM' : 'PM';
                  // created_by_app_user_id = the AppUser record id for the current user
                  const driverAppUser = (appUsers || []).find((au) => au?.user_id === currentUser?.id);
                  const createdByAppUserId = driverAppUser?.id || null;
                  return {
                    ...prev,
                    driver_id: prev.driver_id || currentUser?.id || '',
                    driver_name: prev.driver_name || currentUser?.user_name || '',
                    delivery_notes: prev.delivery_notes || 'Cycling Route Start',
                    is_cycling_marker: true,
                    status: 'in_transit',
                    delivery_id: bikId,
                    ampm_deliveries: prev.ampm_deliveries || ampmNow,
                    created_by_app_user_id: prev.created_by_app_user_id || createdByAppUserId
                  };
                });
                // Auto-populate GPS coords from the tracker's cached position
                // — no async, no timeout, survives backgrounding.
                const cachedPos = locationTracker.getCachedPosition();
                if (cachedPos) {
                  setFormData((prev) => ({
                    ...prev,
                    cycling_latitude: parseFloat(cachedPos.latitude.toFixed(7)),
                    cycling_longitude: parseFloat(cachedPos.longitude.toFixed(7))
                  }));
                }
              }} style={!isCyclingMarkerMode ? { background: 'var(--bg-white)', borderColor: 'rgba(148, 163, 184, 0.85)', color: 'var(--text-slate-900)' } : {}}>
                  Cycling Marker
                </Button>
              }
              </div>
            }
          </CardHeader>

          {statHolidayWarning &&
          <div className="px-3 py-2 text-sm font-semibold flex items-center gap-2 border-b" style={{ background: '#fef3c7', color: '#92400e', borderColor: '#fcd34d' }}>
            🎉 {statHolidayWarning} — Stat Holiday. Please select a driver manually.
          </div>
          }
          {error && <div className="p-3 text-sm text-center" style={{ background: '#fee2e2', color: '#991b1b' }}>Error: {error}</div>}
          {isPayrollLocked && payrollLockMessage &&
          <div className="p-3 text-sm text-center border-b flex items-center justify-center gap-2" style={{ background: '#fef3c7', color: '#78350f', borderColor: '#fcd34d' }}>
              <AlertCircle className="w-4 h-4" /><span>{payrollLockMessage}</span>
            </div>
          }

          <CardContent ref={formScrollRef} data-form-scroller="" className={`p-3 relative ${useMobileLayout ? `flex-1 overflow-y-auto overflow-x-hidden min-h-0 flex flex-col` : shouldUseCompactPickupEditHeight ? 'overflow-visible' : isInterStoreMode ? (useMobileLayout ? 'overflow-y-auto overflow-x-hidden' : 'flex flex-1 flex-col min-h-0 overflow-y-auto overflow-x-hidden') : isCyclingMarkerMode && !delivery ? 'overflow-y-auto overflow-x-hidden' : isPickupMode && !delivery ? 'overflow-y-auto overflow-x-hidden' : delivery ? 'overflow-y-auto overflow-x-hidden' : 'flex-1 overflow-hidden'}`}>

            {/* ── InterStore tab body ───────────────────────────────────── */}
            {isInterStoreMode &&
            <div className={useMobileLayout ? 'flex flex-col gap-3' : 'flex flex-col gap-3 flex-1 min-h-0'}>
                {/* Date + Driver + Travel Mode row (same as pickup mode).
                    Static at the top while the form scrolls, and (owner spec Nov 15 2026) the
                    Travel Mode control now sits next to the driver on the InterStore path too. */}
                {/* OWNER REPORT (Dec 22 2026): form content scrolled into view ABOVE this pinned row.
                    The scroller has p-3 and `top-0` pins to its padding edge, so a pinned row with -mt-3
                    sat 12px down with a see-through strip over it. `-top-3` pins it flush to the top. */}
                <div data-sticky-header="" className={`flex gap-3 ${useMobileLayout ? 'sticky -top-3 z-30 -mx-3 -mt-3 px-3 pt-3 pb-2 bg-surface' : ''}`}>
                  <div className="flex-1 space-y-1 p-3 rounded-lg border border-surface" style={{ background: 'var(--bg-slate-50)' }}>
                    <Label className="text-sm font-semibold text-body">Transfer Date *</Label>
                    <Input type="date" value={formData.delivery_date} onChange={(e) => setFormData((prev) => ({ ...prev, delivery_date: e.target.value }))} disabled={isSaving} onClick={(e) => { try { e.currentTarget.showPicker?.(); } catch {} }} className="h-9" />
                  </div>
                  <div className={`flex-1 space-y-1 p-3 rounded-lg border transition-all ${interStoreReady && !formData.driver_id ? 'border-amber-400 ring-2 ring-amber-300' : ''}`} style={interStoreReady && !formData.driver_id ? { background: '#fffbeb', borderColor: '#fbbf24' } : { background: 'var(--bg-slate-50)', borderColor: 'rgba(148, 163, 184, 0.85)' }}>
                    <Label className="text-sm font-semibold" style={{ color: interStoreReady && !formData.driver_id ? '#92400e' : 'var(--text-slate-900)' }}>Driver {interStoreReady && !formData.driver_id ? '⚠ Required' : ''}</Label>
                    <Select open={forceOpenInterStoreDriverSelect} onOpenChange={setForceOpenInterStoreDriverSelect} value={formData.driver_id || 'all'} onValueChange={(driverId) => {
                    const newDriverId = driverId === 'all' ? '' : driverId;
                    const driver = driverId === 'all' ? null : allDrivers.find((d) => d.id === driverId);
                    setFormData((prev) => ({ ...prev, driver_id: newDriverId, driver_name: driver ? getDriverNameForStorage(driver) : '' }));
                    setForceOpenInterStoreDriverSelect(false);
                  }} disabled={isSaving}>
                      <SelectTrigger className="h-9"><SelectValue placeholder="Select driver" /></SelectTrigger>
                      <SelectContent className="z-[999999]">
                        <SelectItem value="all">No Driver</SelectItem>
                        {allDrivers.map((d) => <SelectItem key={d.id} value={d.id}>{getDriverDisplayName(d)}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </div>
                  {userHasRole(currentUser, 'driver') &&
                  <div className="px-1 py-1 rounded-lg w-fit border flex flex-col items-start justify-start gap-1 border-surface" style={{ background: 'var(--bg-slate-50)' }}>
                      {!useMobileLayout &&
                    <Label className="text-sm font-semibold text-body">Travel Mode</Label>
                      }
                      <TravelModeButtons
                      value={formData.transport_mode || formData.finished_leg_transport_mode || delivery?.transport_mode || delivery?.finished_leg_transport_mode || 'driving'}
                      onChange={(mode) => setFormData((prev) => {
                        const updates = { transport_mode: mode, finished_leg_transport_mode: mode };
                        // OWNER RULE (Dec 14 2026): a manual mode switch on an already-accepted
                        // stop re-stamps its start (cycling = now, driving = active cycling end
                        // marker + 5, else now). Pending stops keep the blank start for the accept.
                        if (delivery && !delivery.is_cycling_marker && String(delivery.status || '') !== 'pending') {
                          const stamped = resolveModeSwitchStart({
                            toMode: mode,
                            deliveries: allDeliveries || [],
                            driverId: delivery.driver_id,
                            deliveryDate: delivery.delivery_date,
                          });
                          if (stamped) {
                            updates.delivery_time_start = stamped;
                            // A mode-switch stamp is a generic clock value, never a
                            // promise (owner rule Dec 30 2026), so it must not gate.
                            updates.time_window_inferred = true;
                          }
                        }
                        return { ...prev, ...updates };
                      })}
                      currentUser={currentUser}
                      appUsers={appUsers}
                      useMobileLayout={useMobileLayout}
                      disabled={isSaving} />
                    </div>
                  }
                </div>
                {delivery && renderDeliveryIdentifiersSection({
                delivery,
                isAppOwner,
                currentUser,
                formData,
                setFormData,
                isSaving,
                isPickupMode: false,
                pidInputValue,
                setPidInputValue,
                pidLookupStatus,
                setPidLookupStatus,
                patients,
                updatePatientLocal,
                originalPidRef
              })}
                <InterStoreFormContent formData={formData} setFormData={setFormData} isSaving={isSaving} currentUser={currentUser} stores={stores} onReady={setInterStoreReady} delivery={delivery} isAddToRouteMode={!delivery} selectedDriver={allDrivers.find((d) => d.id === formData.driver_id) || null} searchClearTick={interStoreSearchClearTick} wide={!useMobileLayout} allDeliveries={allDeliveries} appUsers={appUsers} onCancelled={handleCancelClick} />
              </div>
            }

            {/* ── Add Cycling Marker form body ──────────────────────────── */}
            {isCyclingMarkerMode && !delivery &&
            <div className="flex flex-col gap-3">
                {/* Date + Driver row (pinned on mobile, same as the other edit paths) */}
                <div data-sticky-header="" className={`flex gap-3 ${useMobileLayout ? 'sticky -top-3 z-30 -mx-3 -mt-3 px-3 pt-3 pb-2 bg-surface' : ''}`}>
                  <div className="flex-1 space-y-1 p-3 rounded-lg border border-surface" style={{ background: 'var(--bg-slate-50)' }}>
                    <Label className="text-sm font-semibold text-body">Date *</Label>
                    <Input type="date" value={formData.delivery_date} onChange={(e) => setFormData((prev) => ({ ...prev, delivery_date: e.target.value }))} disabled={isSaving} onClick={(e) => { try { e.currentTarget.showPicker?.(); } catch {} }} className="h-9" />
                  </div>
                  <div className="flex-1 space-y-1 p-3 rounded-lg border border-surface" style={{ background: 'var(--bg-slate-50)' }}>
                    <Label className="text-sm font-semibold text-body">Driver</Label>
                    <Select value={formData.driver_id || currentUser?.id || 'none'} onValueChange={(driverId) => {
                    const driver = allDrivers.find((d) => d.id === driverId);
                    setFormData((prev) => ({ ...prev, driver_id: driverId, driver_name: driver ? getDriverNameForStorage(driver) : '' }));
                  }} disabled={isSaving}>
                      <SelectTrigger className="h-9"><SelectValue placeholder="Select driver" /></SelectTrigger>
                      <SelectContent className="z-[999999]">
                        {allDrivers.map((d) => <SelectItem key={d.id} value={d.id}>{getDriverDisplayName(d)}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
                {/* Cycling Point selector */}
                <div className="p-3 rounded-lg border space-y-2 border-surface" style={{ background: 'var(--bg-slate-50)' }}>
                  <Label className="text-sm font-semibold text-body">Cycling Point</Label>
                  <div className="flex gap-2">
                    {['Cycling Route Start', 'Cycling Route End'].map((label) => {
                    const isSelected = formData.delivery_notes === label;
                    return (
                      <button
                        key={label}
                        type="button"
                        onClick={() => setFormData((prev) => ({ ...prev, delivery_notes: label, is_cycling_marker: true }))}
                        disabled={isSaving}
                        className={`flex-1 py-2 px-3 rounded-lg border text-sm font-medium transition-all ${isSelected ? 'bg-emerald-600 border-emerald-600 text-white' : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-600 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:bg-slate-800 dark:hover:bg-slate-800'}`}>
                          {label}
                        </button>);

                  })}
                  </div>
                </div>
                {/* Status / Arrival / Completion */}
                <div className="p-3 rounded-lg border border-surface" style={{ background: 'var(--bg-slate-50)' }}>
                  <DeliveryStatusAndTiming
                  formData={formData} setFormData={setFormData}
                  delivery={null} isPickupMode={false} isSaving={isSaving}
                  isCompletionStatus={isCompletionStatus}
                  completionTime={completionTime} setCompletionTime={setCompletionTime}
                  availableStores={availableStores} allDeliveries={allDeliveries}
                  patientDistanceKm={effectivePatientDistanceKm}
                  currentUser={currentUser} setSelectedPickupOption={setSelectedPickupOption}
                  isCyclingMarker={true} />
                </div>
                {/* Library search */}
                <div className="p-3 rounded-lg border space-y-2 border-surface" style={{ background: 'var(--bg-slate-50)' }}>
                  <CyclingLocationSearch
                  cities={cities}
                  currentUser={currentUser}
                  appUsers={appUsers}
                  selectedLocation={selectedCyclingLocation}
                  disabled={isSaving}
                  onSelect={(loc) => {
                    setSelectedCyclingLocation(loc);
                    setSaveToLibrary(false);
                    setFormData((prev) => ({
                      ...prev,
                      cycling_latitude: loc.latitude,
                      cycling_longitude: loc.longitude,
                      cycling_location_id: loc.id
                    }));
                  }}
                  onClearSelection={() => {
                    setSelectedCyclingLocation(null);
                    setFormData((prev) => ({ ...prev, cycling_location_id: null }));
                  }} />
                
                  {/* Save to library toggle — only when no library location is linked */}
                  {!selectedCyclingLocation &&
                <div className="flex items-center gap-2 pt-1">
                      <Checkbox
                    id="save_to_library"
                    checked={saveToLibrary}
                    onCheckedChange={setSaveToLibrary}
                    disabled={isSaving} />
                  
                      <Label htmlFor="save_to_library" className="text-sm text-slate-600 dark:text-slate-400 cursor-pointer">
                        Save this location for other drivers
                      </Label>
                    </div>
                }
                  {saveToLibrary && !selectedCyclingLocation &&
                <div className="space-y-1">
                      <Label className="text-xs font-medium text-slate-600 dark:text-slate-400">Location Name *</Label>
                      <Input
                    type="text"
                    value={formData._cycling_location_name || ''}
                    onChange={(e) => setFormData((prev) => ({ ...prev, _cycling_location_name: e.target.value }))}
                    placeholder="e.g. Behind Save-On Foods lot"
                    className="h-9 text-sm"
                    disabled={isSaving} />
                  
                    </div>
                }
                </div>
                {/* Lat / Lng */}
                <div className="flex gap-3">
                  <div className="flex-1 space-y-1 p-3 rounded-lg border border-surface" style={{ background: 'var(--bg-slate-50)' }}>
                    <Label className="text-sm font-semibold text-body">
                      Latitude {coordsLocked && <span className="text-xs font-normal text-slate-400 dark:text-slate-400 ml-1">(locked)</span>}
                    </Label>
                    <Input type="number" step="any" value={formData.cycling_latitude ?? ''} onChange={(e) => setFormData((prev) => ({ ...prev, cycling_latitude: e.target.value === '' ? null : parseFloat(parseFloat(e.target.value).toFixed(7)) }))} placeholder="e.g. 53.5461" disabled={isSaving || coordsLocked} className="h-9" />
                  </div>
                  <div className="flex-1 space-y-1 p-3 rounded-lg border border-surface" style={{ background: 'var(--bg-slate-50)' }}>
                    <Label className="text-sm font-semibold text-body">
                      Longitude {coordsLocked && <span className="text-xs font-normal text-slate-400 dark:text-slate-400 ml-1">(locked)</span>}
                    </Label>
                    <Input type="number" step="any" value={formData.cycling_longitude ?? ''} onChange={(e) => setFormData((prev) => ({ ...prev, cycling_longitude: e.target.value === '' ? null : parseFloat(parseFloat(e.target.value).toFixed(7)) }))} placeholder="e.g. -113.4938" disabled={isSaving || coordsLocked} className="h-9" />
                  </div>
                </div>
              </div>
            }

            {!isInterStoreMode && !isCyclingMarkerMode && <div className={`${!delivery && !useMobileLayout && !isPickupMode ? 'h-full min-h-0 grid-rows-[minmax(0,1fr)] grid-cols-[minmax(0,1fr)_300px]' : 'grid-cols-1'} ${useMobileLayout && !delivery && !isPickupMode ? 'flex flex-col flex-1 min-h-0 overflow-hidden' : 'grid'} gap-3`}>
              <div className={`flex flex-col gap-3 ${useMobileLayout || delivery ? 'overflow-visible' : 'min-h-0 overflow-hidden'} ${useMobileLayout && !delivery && !isPickupMode ? 'flex-1 min-h-0 overflow-hidden' : ''}`}>

              {/* Pickup mode: Row 1 = Pickup Location (multi-select dropdown), Row 2 = Date + Driver */}
              {isPickupMode && !delivery &&
                <div className="flex flex-col gap-3">
                  {/* Row 1: Pickup Location multi-select dropdown */}
                  <PickupLocationMultiSelect
                    currentUser={currentUser}
                    availableStores={pickupScopedStores}
                    selectedPickupStoreIds={selectedPickupStoreIds}
                    setSelectedPickupStoreIds={setSelectedPickupStoreIds}
                    selectedPickupOption={selectedPickupOption}
                    setSelectedPickupOption={setSelectedPickupOption}
                    formData={formData}
                    setFormData={setFormData}
                    allDeliveries={allDeliveries}
                    allDrivers={allDrivers}
                    getDefaultDriverForStoreSlot={getDefaultDriverForStoreSlot}
                    getDriverNameForStorage={getDriverNameForStorage}
                    setForceOpenDriverSelect={setForceOpenDriverSelect}
                    scheduledDriverMap={scheduledDriverMap}
                    defaultSlotDrivers={defaultSlotDrivers}
                    isSaving={isSaving} />
                  
                  {/* Row 2: Date + Driver */}
                  <div className="flex gap-3">
                    <div className="flex-1 space-y-1 p-3 rounded-lg border border-surface" style={{ background: 'var(--bg-slate-50)' }}>
                      <Label className="text-sm font-semibold text-body">Delivery Date *</Label>
                      <Input type="date" value={formData.delivery_date} onChange={(e) => setFormData((prev) => ({ ...prev, delivery_date: e.target.value }))} disabled={isSaving} onClick={(e) => { try { e.currentTarget.showPicker?.(); } catch {} }} className="h-9" />
                    </div>
                    <div className={`flex-1 space-y-1 p-3 rounded-lg border transition-colors ${forceOpenDriverSelect ? 'border-red-400 ring-2 ring-red-300' : ''}`} style={forceOpenDriverSelect ? { background: 'var(--form-error-bg, #fef2f2)', borderColor: '#f87171' } : { background: 'var(--bg-slate-50)', borderColor: 'rgba(148, 163, 184, 0.85)' }}>
                      <Label className="text-sm font-semibold text-body">Driver</Label>
                      <Select open={forceOpenDriverSelect} onOpenChange={setForceOpenDriverSelect} value={formData.driver_id || 'all'} onValueChange={(driverId) => {
                        const newDriverId = driverId === 'all' ? '' : driverId;
                        const driver = driverId === 'all' ? null : assignableDrivers.find((d) => d.id === driverId);
                        const newDriverName = driver ? getDriverNameForStorage(driver) : '';
                        onDriverManuallyChanged?.();
                        setFormData((prev) => ({ ...prev, driver_id: newDriverId, driver_name: newDriverName }));
                        // Auto-check this driver's default pickup locations (never one already
                        // in their route) — owner rule Nov 19 2026.
                        autoCheckDriverDefaultPickups(newDriverId, { reset: isPickupMode });
                        setForceOpenDriverSelect(false);
                      }} disabled={isSaving || isDriverOnlyUser}>
                        <SelectTrigger className="h-9"><SelectValue placeholder="Select driver" /></SelectTrigger>
                        <SelectContent className="z-[999999]" onCloseAutoFocus={(e) => e.preventDefault()}>
                          {!isDriverOnlyUser && <SelectItem value="all">All Drivers</SelectItem>}
                          {assignableDrivers.map((driver) => <SelectItem key={driver.id} value={driver.id}>{getDriverDisplayName(driver)}</SelectItem>)}
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                </div>
                }

              {/* Delivery mode: Patient Search / Date / Driver row */}
              {!(isPickupMode && !delivery) &&
                <div className={`${useMobileLayout ? 'flex flex-col gap-3' : 'flex gap-3 w-full'} flex-shrink-0`}>
                {!delivery && !isPickupMode ?
                  <div className={`${useMobileLayout ? 'flex flex-col gap-3 w-full' : 'min-w-0 grid grid-cols-[minmax(0,1.8fr)_minmax(11rem,1fr)_minmax(11rem,1fr)] gap-3 items-start w-full'}`}>
                    {useMobileLayout ?
                    <>
                        <div className="relative min-w-0 w-full">
                          <DeliveryPatientSearch
                          patientSearch={patientSearch} setPatientSearch={setPatientSearch}
                          selectedPatient={selectedPatient} filteredPatients={filteredPatients}
                          highlightedPatientIndex={highlightedPatientIndex} setHighlightedPatientIndex={setHighlightedPatientIndex}
                          selectedPatientIds={selectedPatientIds} setSelectedPatientIds={setSelectedPatientIds}
                          isMultiSelectMode={isMultiSelectMode} isSaving={isSaving} isScanning={isScanning}
                          formData={formData} stores={stores} currentUser={currentUser}
                          patientSearchInputRef={patientSearchInputRef} addPatientButtonRef={addPatientButtonRef}
                          onPatientSelect={handlePatientSelect} onAddSelectedPatients={handleAddSelectedPatients} onOpenExistingPatient={onOpenExistingPatient}
                          onStartCamera={() => {setShowCameraOverlay(true);startCamera();}}
                          onDuplicatePatient={handleDuplicatePatient} onNewAddressPatient={handleNewAddressPatient}
                          onTransferPatient={handleTransferPatient} otherStoresMode={otherStoresMode}
                          canOfferOtherStores={canOfferOtherStores} onUnlockOtherStores={onUnlockOtherStores}
                          otherStoreMatches={otherStoreMatches}
                          onCreatePatient={onCreatePatient} setIsPatientFormOpen={setIsPatientFormOpen}
                          handleSearchKeyDown={handleSearchKeyDown}
                          scheduledDriverMap={scheduledDriverMap}
                          allDeliveries={allDeliveries}
                          locked={patientSearch === '__locked__'}
                          onTabKey={() => codAmountInputRef?.current?.focus()} />
                        </div>

                        <div className="grid grid-cols-2 gap-3 w-full">
                          <div className="min-w-0 space-y-1 p-3 rounded-lg border border-surface" style={{ background: 'var(--bg-slate-50)' }}>
                            <Label className="text-sm font-semibold text-body">Delivery Date *</Label>
                            <Input type="date" value={formData.delivery_date} onChange={(e) => setFormData((prev) => ({ ...prev, delivery_date: e.target.value }))} disabled={isSaving} onClick={(e) => { try { e.currentTarget.showPicker?.(); } catch {} }} className="h-9" />
                          </div>

                          <div className={`min-w-0 space-y-1 p-3 rounded-lg border ${needsDriverPrompt ? 'border-red-400 ring-2 ring-red-300 bg-red-50 dark:bg-red-950' : ''}`} style={needsDriverPrompt ? { background: 'var(--form-error-bg, #fef2f2)', borderColor: '#f87171' } : { background: 'var(--bg-slate-50)', borderColor: 'rgba(148, 163, 184, 0.85)' }}>
                            <Label className="text-sm font-semibold text-body">Driver {delivery ? '*' : ''}</Label>
                            <Select open={forceOpenDriverSelect} onOpenChange={setForceOpenDriverSelect} value={formData.driver_id || 'all'} onValueChange={(driverId) => {
                            const newDriverId = driverId === 'all' ? '' : driverId;
                            const driver = driverId === 'all' ? null : allDrivers.find((d) => d.id === driverId);
                            const newDriverName = driver ? getDriverNameForStorage(driver) : '';
                            onDriverManuallyChanged?.();
                            setFormData((prev) => ({ ...prev, driver_id: newDriverId, driver_name: newDriverName }));
                            if (editingStagedId) {
                              setStagedDeliveries((prev) => prev.map((s) => s._tempId === editingStagedId ? { ...s, driver_id: newDriverId, driver_name: newDriverName } : s));
                              setHasChanges(true);
                            }
                            setForceOpenDriverSelect(false);
                            if (newDriverId && shouldAutoFocusFields) setTimeout(() => barcodeInputRef?.current?.focus(), 80);
                          }} disabled={isSaving}>
                              <SelectTrigger data-delivery-driver-select-trigger className="h-9"><SelectValue placeholder="Select driver" /></SelectTrigger>
                              <SelectContent className="z-[999999]" onCloseAutoFocus={(e) => e.preventDefault()}>
                                {!delivery && <SelectItem value="all">All Drivers</SelectItem>}
                                {allDrivers.map((driver) => <SelectItem key={driver.id} value={driver.id}>{getDriverDisplayName(driver)}</SelectItem>)}
                              </SelectContent>
                            </Select>
                          </div>
                        </div>
                      </> :

                    <>
                        <div className="relative min-w-0 self-stretch">
                          <DeliveryPatientSearch
                          patientSearch={patientSearch} setPatientSearch={setPatientSearch}
                          selectedPatient={selectedPatient} filteredPatients={filteredPatients}
                          highlightedPatientIndex={highlightedPatientIndex} setHighlightedPatientIndex={setHighlightedPatientIndex}
                          selectedPatientIds={selectedPatientIds} setSelectedPatientIds={setSelectedPatientIds}
                          isMultiSelectMode={isMultiSelectMode} isSaving={isSaving} isScanning={isScanning}
                          formData={formData} stores={stores} currentUser={currentUser}
                          patientSearchInputRef={patientSearchInputRef} addPatientButtonRef={addPatientButtonRef}
                          onPatientSelect={handlePatientSelect} onAddSelectedPatients={handleAddSelectedPatients} onOpenExistingPatient={onOpenExistingPatient}
                          onStartCamera={() => {setShowCameraOverlay(true);startCamera();}}
                          onDuplicatePatient={handleDuplicatePatient} onNewAddressPatient={handleNewAddressPatient}
                          onTransferPatient={handleTransferPatient} otherStoresMode={otherStoresMode}
                          canOfferOtherStores={canOfferOtherStores} onUnlockOtherStores={onUnlockOtherStores}
                          otherStoreMatches={otherStoreMatches}
                          onCreatePatient={onCreatePatient} setIsPatientFormOpen={setIsPatientFormOpen}
                          handleSearchKeyDown={handleSearchKeyDown}
                          scheduledDriverMap={scheduledDriverMap}
                          allDeliveries={allDeliveries}
                          locked={patientSearch === '__locked__'}
                          onTabKey={() => codAmountInputRef?.current?.focus()} />
                        </div>

                        <div className="min-w-0 h-[102px] flex flex-col justify-end space-y-1 p-3 rounded-lg border border-surface" style={{ background: 'var(--bg-slate-50)' }}>
                          <Label className="text-sm font-semibold text-body">Delivery Date *</Label>
                          <Input type="date" value={formData.delivery_date} onChange={(e) => setFormData((prev) => ({ ...prev, delivery_date: e.target.value }))} disabled={isSaving} onClick={(e) => { try { e.currentTarget.showPicker?.(); } catch {} }} className="h-9" />
                        </div>

                        <div className={`min-w-0 h-[102px] flex flex-col justify-end space-y-1 p-3 rounded-lg border ${needsDriverPrompt ? 'border-red-400 ring-2 ring-red-300 bg-red-50 dark:bg-red-950' : ''}`} style={needsDriverPrompt ? { background: 'var(--form-error-bg, #fef2f2)', borderColor: '#f87171' } : { background: 'var(--bg-slate-50)', borderColor: 'rgba(148, 163, 184, 0.85)' }}>
                          <Label className="text-sm font-semibold text-body">Driver {delivery ? '*' : ''}</Label>
                          <Select open={forceOpenDriverSelect} onOpenChange={setForceOpenDriverSelect} value={formData.driver_id || 'all'} onValueChange={(driverId) => {
                          const newDriverId = driverId === 'all' ? '' : driverId;
                          const driver = driverId === 'all' ? null : allDrivers.find((d) => d.id === driverId);
                          const newDriverName = driver ? getDriverNameForStorage(driver) : '';
                          onDriverManuallyChanged?.();
                          setFormData((prev) => ({ ...prev, driver_id: newDriverId, driver_name: newDriverName }));
                          if (editingStagedId) {
                            setStagedDeliveries((prev) => prev.map((s) => s._tempId === editingStagedId ? { ...s, driver_id: newDriverId, driver_name: newDriverName } : s));
                            setHasChanges(true);
                          }
                          setForceOpenDriverSelect(false);
                          if (newDriverId && shouldAutoFocusFields) setTimeout(() => barcodeInputRef?.current?.focus(), 80);
                        }} disabled={isSaving}>
                            <SelectTrigger data-delivery-driver-select-trigger className="h-9"><SelectValue placeholder="Select driver" /></SelectTrigger>
                            <SelectContent className="z-[999999]" onCloseAutoFocus={(e) => e.preventDefault()}>
                              {!delivery && <SelectItem value="all">All Drivers</SelectItem>}
                              {allDrivers.map((driver) => <SelectItem key={driver.id} value={driver.id}>{getDriverDisplayName(driver)}</SelectItem>)}
                            </SelectContent>
                          </Select>
                        </div>
                      </>
                    }
                  </div> :

                  /* OWNER SPEC (Nov 15 2026): on mobile the Date / Driver / Travel Mode row stays
                     static at the top while the rest of the form scrolls. It is sticky inside the
                     CardContent scroller, bled to the card edges (-mx-3) so scrolling content passes
                     underneath a solid bg-surface band rather than through it. */
                  <div data-sticky-header="" className={`${useMobileLayout ? 'flex flex-col gap-3 sticky -top-3 z-30 -mx-3 -mt-3 px-3 pt-3 pb-2 bg-surface' : 'flex gap-3 flex-row w-full'}`}>
                    <div className={`${useMobileLayout ? userHasRole(currentUser, 'driver') && (delivery || editingStagedId || isPickupMode || isInterStoreMode) ? 'flex gap-3' : 'grid grid-cols-2 gap-2 w-full' : 'flex gap-3 flex-row w-full'}`}>
                      <div className={`flex-1 space-y-1 rounded-lg border border-surface ${useMobileLayout ? 'p-3' : 'px-1 py-1'}`} style={{ background: 'var(--bg-slate-50)' }}>
                        <Label className="peer-disabled:cursor-not-allowed peer-disabled:opacity-70 text-sm font-semibold leading-tight text-body">Delivery Date *</Label>
                        <Input type="date" value={formData.delivery_date} onChange={(e) => setFormData((prev) => ({ ...prev, delivery_date: e.target.value }))} disabled={isSaving} onClick={(e) => { try { e.currentTarget.showPicker?.(); } catch {} }} className="px-3 py-1 text-base rounded-md flex w-full border shadow-sm transition-colors file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 md:text-sm h-9 [&::-webkit-calendar-picker-indicator]:mr-1 [&::-webkit-calendar-picker-indicator]:scale-100" />
                      </div>

                      <div className={`flex-1 space-y-1 rounded-lg border ${useMobileLayout ? 'p-3' : 'px-1 py-1'}`} style={needsDriverPrompt ? { background: 'var(--form-error-bg, #fef2f2)', borderColor: '#f87171' } : { background: 'var(--bg-slate-50)', borderColor: 'rgba(148, 163, 184, 0.85)' }}>
                        <Label className="peer-disabled:cursor-not-allowed peer-disabled:opacity-70 text-sm font-semibold leading-tight text-body">Driver {delivery ? '*' : ''}</Label>
                        <Select open={forceOpenDriverSelect} onOpenChange={setForceOpenDriverSelect} value={formData.driver_id || 'all'} onValueChange={(driverId) => {
                          const newDriverId = driverId === 'all' ? '' : driverId;
                          const driver = driverId === 'all' ? null : allDrivers.find((d) => d.id === driverId);
                          const newDriverName = driver ? getDriverNameForStorage(driver) : '';
                          onDriverManuallyChanged?.();
                          setFormData((prev) => ({ ...prev, driver_id: newDriverId, driver_name: newDriverName }));
                          if (editingStagedId) {
                            setStagedDeliveries((prev) => prev.map((s) => s._tempId === editingStagedId ? { ...s, driver_id: newDriverId, driver_name: newDriverName } : s));
                            setHasChanges(true);
                          }
                          setForceOpenDriverSelect(false);
                        }} disabled={isSaving}>
                          <SelectTrigger data-delivery-driver-select-trigger className={`${useMobileLayout ? 'h-8 text-xs px-2' : 'h-9'}`}><SelectValue placeholder="Select driver" /></SelectTrigger>
                          <SelectContent className="z-[999999]">
                            {!delivery && <SelectItem value="all">All Drivers</SelectItem>}
                            {allDrivers.map((driver) => <SelectItem key={driver.id} value={driver.id}>{getDriverDisplayName(driver)}</SelectItem>)}
                          </SelectContent>
                        </Select>
                      </div>

                      {userHasRole(currentUser, 'driver') && (delivery || editingStagedId || isPickupMode || isInterStoreMode) &&
                      /* OWNER SPEC (Nov 15 2026, revised): the Travel Mode panel shrinks to its buttons and
                         sits hard right; the Date and Driver panels share all the remaining space evenly
                         (minmax(0,1fr) each). justify-self-end keeps the buttons against the right edge of
                         the form while the other two panels stretch. */
                      <div className={`px-1 py-1 rounded-lg w-fit border flex flex-col items-start justify-start gap-1 border-surface`} style={{ background: 'var(--bg-slate-50)' }}>
                          {!useMobileLayout &&
                        <Label className="text-sm font-semibold text-body">Travel Mode</Label>
                        }
                          <TravelModeButtons
                          value={formData.transport_mode || formData.finished_leg_transport_mode || delivery?.transport_mode || delivery?.finished_leg_transport_mode || 'driving'}
                          onChange={async (mode) => {
                            setFormData((prev) => {
                              const updates = { transport_mode: mode, finished_leg_transport_mode: mode };
                              if (prev.is_cycling_marker || delivery?.is_cycling_marker) {
                                if (mode === 'driving') updates.delivery_notes = 'Cycling Route Start';else
                                if (mode === 'cycling') updates.delivery_notes = 'Cycling Route End';
                              } else if (delivery && String(delivery.status || '') !== 'pending') {
                                // OWNER RULE (Dec 14 2026): manual mode switch re-stamps the start
                                // (cycling = now, driving = active cycling end marker + 5, else now).
                                const stamped = resolveModeSwitchStart({
                                  toMode: mode,
                                  deliveries: allDeliveries || [],
                                  driverId: delivery.driver_id,
                                  deliveryDate: delivery.delivery_date,
                                });
                                if (stamped) {
                            updates.delivery_time_start = stamped;
                            // A mode-switch stamp is a generic clock value, never a
                            // promise (owner rule Dec 30 2026), so it must not gate.
                            updates.time_window_inferred = true;
                          }
                              }
                              return { ...prev, ...updates };
                            });
                          }}
                          currentUser={currentUser}
                          appUsers={appUsers}
                          useMobileLayout={useMobileLayout}
                          disabled={isSaving} />
                        </div>
                      }
                    </div>
                  </div>
                  }

              </div>
                }

              {!(isPickupMode && !isAppOwner(currentUser)) && !delivery?.is_cycling_marker && renderDeliveryIdentifiersSection({
                  delivery,
                  isAppOwner,
                  currentUser,
                  formData,
                  setFormData,
                  isSaving,
                  isPickupMode,
                  pidInputValue,
                  setPidInputValue,
                  pidLookupStatus,
                  setPidLookupStatus,
                  patients,
                  updatePatientLocal,
                  originalPidRef
                })}

              {/* Main scrollable body */}
              <div className={`flex gap-3 w-full items-stretch ${!delivery && !useMobileLayout && !isPickupMode ? 'flex-1 min-h-0 overflow-hidden' : useMobileLayout && !delivery && !isPickupMode ? 'flex-1 min-h-0 overflow-hidden' : ''}`} style={!delivery && !useMobileLayout && !isPickupMode ? { height: '100%' } : undefined}>
                <div className={`flex flex-col gap-3 min-w-0 flex-1 min-h-0 overflow-y-auto ${isFormDisabled ? 'opacity-40 pointer-events-none' : ''}`}>

                  {!isPickupMode ?
                    <div className={`${useMobileLayout && !delivery ? 'space-y-3' : useMobileLayout ? 'space-y-2' : 'grid grid-cols-[minmax(0,1.9fr)_minmax(15rem,0.64fr)] gap-3 min-h-full items-stretch'}`}>
                      <div className="min-w-0 space-y-3">

                        {/* Notes */}
                        <div className="px-3 rounded-lg border py-2 border-surface" style={{ background: 'var(--bg-slate-50)' }}>
                          <div className="flex gap-3">
                            <div className="flex-1 space-y-1">
                              <Label className="text-sm font-semibold text-body">Patient Notes</Label>
                              <Textarea value={formData.delivery_instructions ?? ''} onChange={(e) => setFormData((prev) => ({ ...prev, delivery_instructions: e.target.value }))} placeholder="Patient delivery instructions..." className="flex w-full rounded-md border border-input bg-transparent px-3 py-2 shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 md:text-sm text-sm resize-none min-h-[110px]" disabled={isSaving} />
                            </div>
                            <div className="flex-1 space-y-1">
                              <Label className="text-sm font-semibold text-body">Driver Notes</Label>
                              <Textarea value={formData.delivery_notes || ''} onChange={(e) => setFormData((prev) => ({ ...prev, delivery_notes: e.target.value }))} placeholder="Driver notes for this delivery..." className="flex w-full rounded-md border border-input bg-transparent px-3 py-2 shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 md:text-sm text-sm resize-none min-h-[110px]" disabled={isSaving} />
                            </div>
                          </div>
                        </div>

                        {/* Delivery Options & COD */}
                        {/* OWNER SPEC Nov 16 2026: this panel must be EXACTLY the same
                            height whether Care Pro's is checked or not, so the form
                            never jumps, and the four Delivery Options checkboxes
                            spread out to fill that height. min-h-[9.5rem] is taller
                            than the Care Pro Name + Envelope Count column, so the
                            floor holds in both states. */}
                        <div className="px-3 rounded-lg space-y-2 border py-2.5 border-surface flex flex-col min-h-[9.7rem]" style={{ background: 'var(--bg-slate-50)' }}>
                          <div className="grid grid-cols-[minmax(0,1fr)_minmax(9rem,0.9fr)] gap-3 items-stretch flex-1 min-h-0">
                            <div className="min-w-0 flex flex-col">
                              <Label className="text-sm font-semibold text-body shrink-0">Delivery Options</Label>
                              <div className="flex flex-col justify-between gap-2 flex-1 min-h-0 pt-2">
                                <CheckboxField id="fridge_item" label="Fridge Item" checked={formData.fridge_item} onChange={(c) => setFormData((p) => ({ ...p, fridge_item: c }))} disabled={isSaving} tooltip="For items that need refrigeration while in transit." />
                                <CheckboxField id="oversized" label="Oversized" checked={formData.oversized} onChange={(c) => setFormData((p) => ({ ...p, oversized: c }))} disabled={isSaving} tooltip="For items that are 4 or more boost boxes in size." />
                                <CheckboxField id="dmr_pickup" label="DMR Pickup" checked={formData.dmr_pickup} onChange={(c) => setFormData((p) => ({ ...p, dmr_pickup: c }))} disabled={isSaving} tooltip="Dead Meds Return: the driver collects unwanted prescriptions from the patient. Completing the stop offers to create a DMR return to the store." />
                                <CheckboxField id="signature_needed" label="Signature Needed" checked={formData.signature_needed} onChange={(c) => setFormData((p) => ({ ...p, signature_needed: c }))} disabled={isSaving} tooltip="For the yearly patient signature sheets attached to Rx bags." />
                                <CheckboxField id="no_charge" label="No Charge Delivery" checked={formData.no_charge} onChange={(c) => setFormData((p) => ({ ...p, no_charge: c }))} disabled={isSaving} tooltip="For when 2 or more deliveries are being delivered to the same exact address, excluding multiple deliveries to the same apartment building at different unit numbers. ie: Multiple family members at the same address." />
                              </div>
                            </div>
                            {/* OWNER SPEC (Nov 20 2026, re-applied after a manual save
                                overwrote it): this column must occupy the Care Pro height
                                in BOTH states. Both blocks are stacked in the same grid
                                cell and the inactive one is visibility:hidden, which keeps
                                its space but is not clickable, so ticking/unticking Care
                                Pro's never resizes the Delivery Options panel. */}
                            <div className="min-w-0 grid">
                              <div
                                className={`col-start-1 row-start-1 space-y-3 ${formData.care_pros ? '' : 'invisible'}`}
                                aria-hidden={!formData.care_pros}>
                                  <div className="space-y-3">
                                    <div className="space-y-1">
                                      <Label className="text-xs text-slate-500">Care Pro Name</Label>
                                      <Input type="text" value={formData.cp_name || ''} onChange={(e) => setFormData((p) => ({ ...p, cp_name: e.target.value }))} placeholder="Care Pro name" className="h-9 text-sm" disabled={isSaving} data-hotkey-add="true" />
                                    </div>
                                    <div className="space-y-1">
                                      <Label className="text-xs text-slate-500">Envelope Count</Label>
                                      <Input type="number" min="0" value={formData.cp_envelopes ?? 0} onChange={(e) => setFormData((p) => ({ ...p, cp_envelopes: e.target.value === '' ? 0 : parseInt(e.target.value) || 0 }))} placeholder="0" className="h-9 text-sm" disabled={isSaving} data-hotkey-add="true" />
                                    </div>
                                  </div>
                              </div>
                              <div
                                className={`col-start-1 row-start-1 flex flex-col ${formData.care_pros ? 'invisible' : ''}`}
                                aria-hidden={!!formData.care_pros}>
                                  <Label className="text-sm font-semibold text-body">COD</Label>
                                  <div className="space-y-3">
                                    <div className="flex items-center space-x-2">
                                      <Checkbox id="cod_enabled" checked={formData.cod_total_amount_required > 0} onCheckedChange={(checked) => {setFormData((p) => ({ ...p, cod_total_amount_required: 0, ...(checked ? { cod_card_spend_expected: true } : {}) }));if (checked && shouldAutoFocusFields) setTimeout(() => codAmountInputRef.current?.focus(), 100);}} disabled={isSaving} />
                                      <Label htmlFor="cod_enabled" className="text-sm font-medium">COD Required</Label>
                                      {/* ── SQUARE CARD BADGE (owner request Dec 24 2026) ──────────
                                          "on the Add To Route form and the Edit Delivery form I need a
                                          Square card image badge like on the Stores page cards. Place it
                                          next to the COD Required Checkbox and text. Clicking it will
                                          change it from green(Default) to red and back Red = Not Swiped
                                          Green = Card Spend (Defualt when COD is initailly checked"
                                          Same visual as StoreCard.jsx: the lucide CreditCard mark in a
                                          small Badge. Green (#16a34a) = Card Spend, red (#dc2626) = Not
                                          Swiped, and it only appears once a COD amount is on the stop,
                                          because a COD that does not exist has nothing to swipe.
                                          State lives on the delivery as cod_card_spend_expected, so a
                                          saved stop comes back with the same colour. */}
                                      {formData.cod_total_amount_required > 0 && (
                                        <CodCardSpendBadge
                                          storeId={formData.store_id || null}
                                          disabled={isSaving}
                                          cardSpend={formData.cod_card_spend_expected !== false}
                                          onToggle={(next) => {
                                            setFormData((p) => ({ ...p, cod_card_spend_expected: next }));
                                            // immediate app-wide effect + durable mark write
                                            if (delivery?.id) applyCodCardSpend(String(delivery.id), next, { by: currentUser?.id ?? null });
                                          }}
                                          disabled={isSaving}
                                          currentUserId={currentUser?.id ?? null}
                                        />
                                      )}
                                    </div>
                                    {formData.cod_total_amount_required >= 0 &&
                                  <div className="relative">
                                        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-400 text-sm">$</span>
                                        <Input ref={codAmountInputRef} type="text" value={formData.cod_total_amount_required > 0 ? (formData.cod_total_amount_required / 100).toFixed(2) : ''} onChange={(e) => {const digits = e.target.value.replace(/[^\d]/g, '');if (digits.length > 5) {setFormData((p) => ({ ...p, cod_total_amount_required: 0, _barcode_entry_input: digits, _barcode_focus_token: (p._barcode_focus_token || 0) + 1 }));return;}const cents = parseInt(digits) || 0;setFormData((p) => ({ ...p, cod_total_amount_required: cents }));}} placeholder="0.00" data-hotkey-add="true" className="w-full pl-6 h-9 text-sm" disabled={isSaving} />
                                      </div>
                                  }
                                  </div>
                              </div>
                            </div>
                          </div>
                        </div>

                        {!useMobileLayout &&
                        <>
                            <div className="pr-3 pl-3 rounded-lg space-y-2 border pb-3 border-surface" style={{ background: 'var(--bg-slate-50)' }}>
                          
                              <DeliveryStatusAndTiming
                              formData={formData} setFormData={setFormData}
                              delivery={delivery} isPickupMode={isPickupMode} isSaving={isSaving} showStoreBadge={isPickupMode}
                              isCompletionStatus={isCompletionStatus} completionTime={completionTime} setCompletionTime={setCompletionTime}
                              availableStores={availableStores} allDeliveries={allDeliveries} patientDistanceKm={effectivePatientDistanceKm}
                              currentUser={currentUser} setSelectedPickupOption={setSelectedPickupOption} mapPatient={selectedPatient}
                              isCyclingMarker={!!delivery?.is_cycling_marker} badgeStore={badgeStore}
                              showDistanceRefresh onDistanceUpdated={setRefreshedPatientKm} />
                          
                            </div>

                            <div className="px-3 rounded-lg space-y-2 border py-2 border-surface" style={{ background: 'var(--bg-slate-50)' }}>
                              <div className="flex gap-3">
                                <div className="flex-[65] space-y-1">
                                  <div className="flex items-center justify-between gap-1" style={{ height: '1.5rem' }}>
                                    <Label className="text-sm font-semibold text-body">Address</Label>
                                    <div className="flex items-center gap-1 shrink-0">
                                      <AddressActionBadges
                                      patient={selectedPatient} store={badgeStore} polylineDelivery={delivery}
                                      delivery={delivery ? { id: delivery.id, delivery_date: formData.delivery_date || delivery.delivery_date, paid_km_override: formData.paid_km_override } : null}
                                      currentUser={currentUser} disabled={isSaving} />
                                    
                                      {delivery && selectedPatient && handleNewAddressPatient && (() => {
                                      const isLocked = ['completed', 'failed', 'cancelled'].includes(formData.status);
                                      return isLocked ?
                                      <span title="The address is locked once a stop is completed, failed or cancelled" style={{ minHeight: 0 }} className="inline-flex items-center h-6 px-2 rounded-full text-xs font-medium bg-slate-100 dark:bg-slate-800 text-slate-400 dark:text-slate-400 border border-slate-200 dark:border-slate-700 cursor-not-allowed select-none opacity-60">
                                      Change
                                      </span> :

                                      <span
                                        role="button"
                                        tabIndex={0}
                                        onClick={() => handleNewAddressPatient(selectedPatient)}
                                        onKeyDown={(e) => e.key === 'Enter' && handleNewAddressPatient(selectedPatient)}
                                        title="Change the address on this stop and its patient record"
                                        className="cursor-pointer select-none" style={{ minHeight: 0, display: 'inline-flex' }}>
                                      <span style={{ minHeight: 0 }} className="inline-flex items-center h-6 px-2 rounded-full text-xs font-medium bg-emerald-100 text-emerald-700 hover:bg-emerald-200 border border-emerald-300 dark:bg-emerald-900/40 dark:text-emerald-300 dark:border-emerald-700 dark:hover:bg-emerald-900/70 transition-colors">
                                      Change
                                      </span>
                                      </span>;

                                    })()}
                                    </div>
                                  </div>
                                  <Input value={selectedPatient?.address || ''} disabled placeholder="Address from patient record" className="bg-white dark:bg-slate-900 h-9 text-sm" />
                                </div>

                                <div className="flex-[35] space-y-1">
                                  <div className="flex items-center justify-between" style={{ height: '1.5rem' }}>
                                    <Label className="text-sm font-semibold text-body">Unit #</Label>
                                    <button
                                    type="button"
                                    disabled={!formData.unit_number || isSaving}
                                    onClick={handleBuzzerOpen}
                                    style={{ minHeight: 0 }}
                                    className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium border transition-colors ${formData.unit_number ? 'bg-blue-100 text-blue-700 hover:bg-blue-200 border-blue-300 dark:bg-blue-900/40 dark:text-blue-300 dark:border-blue-700 dark:hover:bg-blue-900/60 cursor-pointer' : 'bg-slate-100 text-slate-400 border-slate-200 dark:bg-slate-800 dark:text-slate-500 dark:border-slate-700 cursor-not-allowed'}`}>
                                      + Buzzer #
                                    </button>
                                  </div>
                                  <Input value={formData.unit_number || ''} onChange={(e) => setFormData((p) => ({ ...p, unit_number: e.target.value }))} placeholder="Unit #" data-hotkey-add="true" disabled={isSaving} className="h-9 text-sm" />
                                </div>
                              </div>

                              <div className="flex gap-3">
                                <div className="flex-1 space-y-1">
                                  <Label className="text-sm font-semibold text-body">Name *</Label>
                                  <Input ref={patientNameInputRef} value={formData.patient_name || ''} onChange={(e) => setFormData((p) => ({ ...p, patient_name: e.target.value }))} placeholder="Patient name" data-hotkey-add="true" disabled={isSaving} className="h-9 text-sm" />
                                </div>
                                <div className="flex-1 space-y-1">
                                  <Label className="text-sm font-semibold text-body">Email</Label>
                                  <Input type="email" value={formData.patient_email || ''} onChange={(e) => setFormData((p) => ({ ...p, patient_email: e.target.value }))} placeholder="Email address" data-hotkey-add="true" disabled={isSaving} className="h-9 text-sm" />
                                </div>
                              </div>

                              {/* TEXT BADGES ON THE MOBILE FORM (owner report Dec 18 2026:
                                  "the 2 text badges are missing still on the Add to Route
                                  form", with the Prim. Phone and Alt. Phone fields circled).
                                  Only the desktop branch below carried the pair, so the
                                  compact mobile layout showed bare phone labels with no way
                                  to switch SMS on or off. Same 1.5rem label row as the
                                  Address / Unit # rows in this branch and the same TextBadge
                                  as the desktop branch, so all four rows line up. */}
                              <div className="flex gap-3">
                                <div className="flex-1 space-y-1">
                                  <div className="flex items-center justify-between gap-1" style={{ height: '1.5rem' }}>
                                    <Label className="text-sm font-semibold text-body">Prim. Phone</Label>
                                    <TextBadge patient={selectedPatient} which="primary" disabled={isSaving} />
                                  </div>
                                  <PhoneInput value={formData.patient_phone || ''} onChange={(v) => setFormData((p) => ({ ...p, patient_phone: v }))} data-hotkey-add="true" disabled={isSaving} className="h-9 text-sm" />
                                </div>
                                <div className="flex-1 space-y-1">
                                  <div className="flex items-center justify-between gap-1" style={{ height: '1.5rem' }}>
                                    <Label className="text-sm font-semibold text-body">Alt. Phone</Label>
                                    <TextBadge patient={selectedPatient} which="secondary" disabled={isSaving} />
                                  </div>
                                  <PhoneInput value={formData.patient_phone_secondary || ''} onChange={(v) => setFormData((p) => ({ ...p, patient_phone_secondary: v }))} data-hotkey-add="true" disabled={isSaving} className="h-9 text-sm" />
                                </div>
                              </div>
                            </div>
                          </>
                        }
                      </div>

                      {!useMobileLayout &&
                      <div className="min-w-0 min-h-0 pr-1 flex flex-col gap-3 h-full">
                          <div className="px-3 py-2 rounded-lg space-y-2 border border-surface shrink-0" style={{ background: 'var(--bg-slate-50)' }}>
                            <SmartBarcodeScanner
                            defaultCollapsed={useMobileLayout && isMobileDevice && ['in_transit', 'en_route', 'completed', 'failed', 'cancelled', 'returned'].includes(formData.status)}
                            receiptBarcodeValues={formData.receipt_barcode_values || []}
                            rxBarcodeValues={formData.barcode_values || []}
                            onReceiptChange={(vals) => setFormData((prev) => ({ ...prev, receipt_barcode_values: vals }))}
                            onRxChange={(vals) => setFormData((prev) => ({ ...prev, barcode_values: vals }))}
                            onSelectBarcode={(val) => setFormData((prev) => ({ ...prev, _preview_barcode: val }))}
                            manualInputOverride={formData._barcode_entry_input || ''}
                            focusTrigger={formData._barcode_focus_token || 0}
                            onManualInputOverrideApplied={() => setFormData((prev) => prev._barcode_entry_input ? { ...prev, _barcode_entry_input: '' } : prev)}
                            disabled={isSaving || !isMobileDevice && !delivery && !selectedPatient && !editingStagedId && !(formData?.patient_id || formData?.patient_name)}
                            barcodeInputRef={barcodeInputRef}
                            onTabForward={() => codAmountInputRef?.current?.focus()} />
                        

                          </div>

                          <div className="px-3 rounded-lg border flex flex-col py-3 min-h-[218px] flex-1 basis-0 border-surface" style={{ background: 'var(--bg-slate-50)' }}>
                            {/* desktop SmartBarcodeScanner barcodeInputRef is wired via shared ref */}
                            <Label className="text-sm font-semibold text-body shrink-0">Patient Preferences</Label>
                            {/* Owner spec Nov 12 2026: the six preference rows spread
                                out to fill whatever height the panel is given, and
                                the panel itself stretches to fill its share of the
                                column. justify-between distributes the spare space
                                between the rows; the inner scroll keeps a short
                                panel usable instead of clipping a row. */}
                            <div className="flex-1 min-h-0 flex flex-col justify-between gap-1 pt-2">
                              <CheckboxField id="care_pros" label="Care Pro's" checked={formData.care_pros} onChange={(c) => setFormData((p) => ({ ...p, care_pros: c }))} disabled={isSaving} />
                              <CheckboxField id="mailbox_ok" label="MailBox OK" checked={formData.mailbox_ok} onChange={(c) => setFormData((p) => ({ ...p, mailbox_ok: c }))} disabled={isSaving} />
                              <CheckboxField id="ring_bell" label="Ring Bell" checked={formData.ring_bell} onChange={(c) => setFormData((p) => ({ ...p, ring_bell: c }))} disabled={isSaving} />
                              <CheckboxField id="call_upon_arrival" label="Call Upon Arrival" checked={formData.call_upon_arrival} onChange={(c) => setFormData((p) => ({ ...p, call_upon_arrival: c }))} disabled={isSaving} />
                              <CheckboxField id="dont_ring_bell" label="Don't Ring Bell" checked={formData.dont_ring_bell} onChange={(c) => setFormData((p) => ({ ...p, dont_ring_bell: c }))} disabled={isSaving} />
                              <CheckboxField id="back_door" label="Back Door" checked={formData.back_door} onChange={(c) => setFormData((p) => ({ ...p, back_door: c }))} disabled={isSaving} />
                            </div>
                          </div>

                          <div className="px-3 py-2 rounded-lg border min-h-[218px] flex-1 basis-0 flex flex-col gap-2 border-surface" style={{ background: 'var(--bg-slate-50)' }}>
                            <Label className="text-sm font-semibold text-body shrink-0">Recurring</Label>
                            <DeliveryRecurringOptions
                            formData={formData} setFormData={setFormData} isSaving={isSaving}
                            currentFrequency={currentFrequency} weeklyLabel={weeklyLabel}
                            biWeeklyLabel={biWeeklyLabel} weeklyX4Label={weeklyX4Label}
                            showDayPopup={showDayPopup} setShowDayPopup={setShowDayPopup}
                            setActiveRecurringType={setActiveRecurringType}
                            handleRecurringChange={handleRecurringChange}
                            handleFrequencyChange={handleFrequencyChange}
                            handleWeeklyDaysDone={handleWeeklyDaysDone} />
                        
                          </div>
                        </div>
                      }
                    </div> :

                    <div className="px-3 py-2 rounded-lg space-y-2 border border-surface" style={{ background: 'var(--bg-slate-50)' }}>
                      {delivery?.is_cycling_marker ?
                      <div className="space-y-3">
                          <div className="space-y-1">
                            {/* OWNER SPEC (Nov 18 2026): the deviation-point editor opens from a
                                map badge that sits on the Cycling Point label row, far right — just
                                above the Cycling Route End button. */}
                            <div className="flex items-center justify-between gap-2">
                              <Label className="text-sm font-semibold text-body">Cycling Point</Label>
                              {isAppOwner(currentUser) &&
                              /* Same round green map badge as the Edit Delivery / Pickup /
                                 InterStore forms (AddressActionBadges): 24px chip, emerald
                                 tint, pin icon. Inline style neutralises the global 44px
                                 touch-target rule so it stays a chip. */
                              <button
                                type="button"
                                onClick={() => setShowCyclingDeviationMap(true)}
                                disabled={isSaving}
                                title="Polyline & Deviation Points"
                                aria-label="Show map"
                                style={{ minHeight: 0, minWidth: 0, padding: 0, height: 24, width: 24, flex: '0 0 auto' }}
                                className="inline-flex items-center justify-center shrink-0 rounded-full border transition-colors select-none bg-emerald-100 text-emerald-700 border-emerald-300 hover:bg-emerald-200 dark:bg-emerald-900/40 dark:text-emerald-300 dark:border-emerald-700 dark:hover:bg-emerald-900/70">
                                <MapPin className="w-3.5 h-3.5" />
                              </button>
                              }
                            </div>
                            <div className="flex gap-2">
                              {['Cycling Route Start', 'Cycling Route End'].map((label) => {
                              const isSelected = formData.delivery_notes === label;
                              return (
                                <button
                                  key={label}
                                  type="button"
                                  onClick={() => {
                                    const newNotes = isSelected ? '' : label;
                                    const autoMode = newNotes === 'Cycling Route Start' ? 'driving' : newNotes === 'Cycling Route End' ? 'cycling' : undefined;
                                    setFormData((prev) => ({ ...prev, delivery_notes: newNotes, ...(autoMode ? { transport_mode: autoMode, finished_leg_transport_mode: autoMode } : {}) }));
                                  }}
                                  disabled={isSaving}
                                  className={`flex-1 py-2 px-3 rounded-lg border text-sm font-medium transition-all ${isSelected ? 'bg-emerald-600 border-emerald-600 text-white' : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-600 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:bg-slate-800 dark:hover:bg-slate-800'}`}>
                                    {label}
                                  </button>);

                            })}
                            </div>
                          </div>
                          {/* OWNER REQUEST (Dec 31 2026): "On the edit cycling marker
                              panels I need to see time windows as well as the status
                              which include in transit and completed in the options
                              status." The Add Cycling Marker form already renders
                              DeliveryStatusAndTiming with isCyclingMarker — Cycling
                              Status (In Transit / Completed) plus Start Time and End
                              Time, and Arrival / Completed At once it is completed —
                              but the EDIT panel never showed it. It does now, right
                              under the Cycling Point buttons, and the save path
                              already carries status and completionTime. */}
                          <div className="space-y-1">
                            <DeliveryStatusAndTiming
                              formData={formData} setFormData={setFormData}
                              delivery={delivery} isPickupMode={false} isSaving={isSaving}
                              isCompletionStatus={isCompletionStatus}
                              completionTime={completionTime} setCompletionTime={setCompletionTime}
                              availableStores={availableStores} allDeliveries={allDeliveries}
                              patientDistanceKm={effectivePatientDistanceKm}
                              currentUser={currentUser} setSelectedPickupOption={setSelectedPickupOption}
                              isCyclingMarker={true} />
                          </div>
                          {/* Polyline & Deviation Points — same dialog the map badge opens on
                              the Edit Delivery / Pickup / InterStore forms. */}
                          <Dialog open={showCyclingDeviationMap && isAppOwner(currentUser)} onOpenChange={(o) => setShowCyclingDeviationMap(!!o)}>
                            <DialogContent className="z-[70600] max-h-[92vh] overflow-y-auto p-3 sm:p-4 max-w-2xl w-[96vw]">
                              <DialogHeader>
                                <DialogTitle className="text-sm">Polyline &amp; Deviation Points</DialogTitle>
                              </DialogHeader>
                              {delivery?.id &&
                              <React.Suspense fallback={<div className="py-10 text-center text-xs text-slate-500">Loading map…</div>}>
                                  <StopPolylineDeviationMap delivery={delivery} mapHeight={320} />
                                </React.Suspense>
                              }
                            </DialogContent>
                          </Dialog>
                          <div className="flex gap-3">
                            <div className="flex-1 space-y-1">
                              <Label className="text-sm font-semibold text-body">
                                Latitude {!isAdmin && delivery?.cycling_location_id ? <span className="text-xs font-normal text-slate-400 dark:text-slate-400 ml-1">(locked)</span> : isAdmin && delivery?.cycling_location_id ? <span className="text-xs font-normal text-emerald-600 ml-1">(updates shared library)</span> : null}
                              </Label>
                              <Input type="number" step="any" value={formData.cycling_latitude ?? ''} onChange={(e) => setFormData((prev) => ({ ...prev, cycling_latitude: e.target.value === '' ? null : parseFloat(e.target.value) }))} placeholder="e.g. 53.5461" disabled={isSaving || !isAdmin && !!delivery?.cycling_location_id} className="h-9" />
                            </div>
                            <div className="flex-1 space-y-1">
                              <Label className="text-sm font-semibold text-body">
                                Longitude {!isAdmin && delivery?.cycling_location_id ? <span className="text-xs font-normal text-slate-400 dark:text-slate-400 ml-1">(locked)</span> : isAdmin && delivery?.cycling_location_id ? <span className="text-xs font-normal text-emerald-600 ml-1">(updates shared library)</span> : null}
                              </Label>
                              <Input type="number" step="any" value={formData.cycling_longitude ?? ''} onChange={(e) => setFormData((prev) => ({ ...prev, cycling_longitude: e.target.value === '' ? null : parseFloat(e.target.value) }))} placeholder="e.g. -113.4938" disabled={isSaving || !isAdmin && !!delivery?.cycling_location_id} className="h-9" />
                            </div>
                          </div>
                        </div> :

                      <>
                      {/* OWNER REQUEST (Dec 31 2026): "Why are there 2 start and end time
                          windows for pickups. We should remove the top ones and move the
                          entire bottom section to above the notes section." The pickup's
                          store, status and window now sit directly above the notes, and the
                          duplicate Delivery Start/End pair that used to sit here is gone. */}
                      {/* EDIT only: the Add Pickup tab keeps its own store picker. */}
                      {isPickupMode && delivery &&
                      <div className="px-1 py-1 rounded-lg space-y-1 border border-surface" style={{ background: 'var(--bg-slate-50)' }}>
                        <DeliveryStatusAndTiming
                          formData={formData} setFormData={setFormData}
                          delivery={delivery} isPickupMode={isPickupMode} isSaving={isSaving}
                          showStoreBadge={isPickupMode}
                          isCompletionStatus={isCompletionStatus}
                          completionTime={completionTime} setCompletionTime={setCompletionTime}
                          availableStores={availableStores} allDeliveries={allDeliveries}
                          patientDistanceKm={effectivePatientDistanceKm}
                          currentUser={currentUser} setSelectedPickupOption={setSelectedPickupOption}
                          isCyclingMarker={!!delivery?.is_cycling_marker} />
                      </div>
                      }
                      <div className="space-y-1">
                          <Label className="text-sm font-semibold text-body">Pickup Notes</Label>
                          <Textarea value={formData.delivery_notes || ''} onChange={(e) => setFormData((prev) => ({ ...prev, delivery_notes: e.target.value }))} placeholder="Notes for this pickup..." className="flex w-full rounded-md border border-input bg-transparent px-3 py-2 shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 md:text-sm text-sm resize-none min-h-[85px]" disabled={isSaving} />
                        </div>
                      </>
                      }
                    </div>
                    }

                  {!isPickupMode ?
                    useMobileLayout ?
                    <>
                        {/* Barcode Scanner */}
                        <div className="space-y-2 p-3 rounded-lg border border-surface" style={{ background: 'var(--bg-slate-50)' }}>
                          <SmartBarcodeScanner
                          defaultCollapsed={useMobileLayout && isMobileDevice && ['in_transit', 'en_route', 'completed', 'failed', 'cancelled', 'returned'].includes(formData.status)}
                          receiptBarcodeValues={formData.receipt_barcode_values || []}
                          rxBarcodeValues={formData.barcode_values || []}
                          onReceiptChange={(vals) => setFormData((prev) => ({ ...prev, receipt_barcode_values: vals }))}
                          onRxChange={(vals) => setFormData((prev) => ({ ...prev, barcode_values: vals }))}
                          onSelectBarcode={(val) => setFormData((prev) => ({ ...prev, _preview_barcode: val }))}
                          manualInputOverride={formData._barcode_entry_input || ''}
                          focusTrigger={formData._barcode_focus_token || 0}
                          onManualInputOverrideApplied={() => setFormData((prev) => prev._barcode_entry_input ? { ...prev, _barcode_entry_input: '' } : prev)}
                          disabled={isSaving || !isMobileDevice && !delivery && !selectedPatient && !editingStagedId && !(formData?.patient_id || formData?.patient_name)}
                          barcodeInputRef={barcodeInputRef}
                          onTabForward={() => codAmountInputRef?.current?.focus()} />


                          </div>

                          <div className="space-y-2">
                          {/* Store / Status / Time */}
                          <div className={`space-y-2 p-3 rounded-lg border ${delivery && !userHasRole(currentUser, 'admin') && ['completed', 'failed', 'cancelled'].includes(formData.status) ? 'opacity-50 pointer-events-none' : ''} border-surface`} style={{ background: 'var(--bg-slate-50)' }}>
                            <DeliveryStatusAndTiming
                            formData={formData} setFormData={setFormData}
                            delivery={delivery} isPickupMode={isPickupMode} isSaving={isSaving} showStoreBadge={isPickupMode}
                            isCompletionStatus={isCompletionStatus} completionTime={completionTime} setCompletionTime={setCompletionTime}
                            availableStores={availableStores} allDeliveries={allDeliveries} patientDistanceKm={effectivePatientDistanceKm}
                            currentUser={currentUser} setSelectedPickupOption={setSelectedPickupOption} mapPatient={selectedPatient}
                            isCyclingMarker={!!delivery?.is_cycling_marker} badgeStore={badgeStore}
                            showDistanceRefresh onDistanceUpdated={setRefreshedPatientKm} />
                        
                          </div>

                          {/* Patient Name / Email / Phone / Address / Unit */}
                          <div className="space-y-2 p-3 rounded-lg border border-surface" style={{ background: 'var(--bg-slate-50)' }}>
                            <div className="flex gap-3">
                              <div className="flex-1 space-y-1">
                                <Label className="text-sm font-semibold text-body">Patient Name *</Label>
                                <Input ref={patientNameInputRef} value={formData.patient_name || ''} onChange={(e) => setFormData((p) => ({ ...p, patient_name: e.target.value }))} placeholder="Patient name" disabled={isSaving} className="h-9 text-sm" />
                              </div>
                              <div className="flex-1 space-y-1">
                                <Label className="text-sm font-semibold text-body">Email</Label>
                                <Input type="email" value={formData.patient_email || ''} onChange={(e) => setFormData((p) => ({ ...p, patient_email: e.target.value }))} placeholder="Email address" disabled={isSaving} className="h-9 text-sm" />
                              </div>
                            </div>
                            <div className="flex gap-3">
                              <div className="flex-1 space-y-1">
                                <div className="flex items-center justify-between gap-1" style={{ height: '1.5rem' }}>
                                  <Label className="text-sm font-semibold text-body">Pr Phone</Label>
                                  <TextBadge patient={selectedPatient} which="primary" disabled={isSaving} />
                                </div>
                                <PhoneInput value={formData.patient_phone || ''} onChange={(v) => setFormData((p) => ({ ...p, patient_phone: v }))} disabled={isSaving} className="h-9 text-sm" />
                              </div>
                              <div className="flex-1 space-y-1">
                                <div className="flex items-center justify-between gap-1" style={{ height: '1.5rem' }}>
                                  <Label className="text-sm font-semibold text-body">Alt Phone</Label>
                                  <TextBadge patient={selectedPatient} which="secondary" disabled={isSaving} />
                                </div>
                                <PhoneInput value={formData.patient_phone_secondary || ''} onChange={(v) => setFormData((p) => ({ ...p, patient_phone_secondary: v }))} disabled={isSaving} className="h-9 text-sm" />
                              </div>
                            </div>
                            <div className="flex gap-3">
                              <div className="flex-[65] space-y-1">
                                <div className="flex items-center justify-between gap-1" style={{ height: '1.5rem' }}>
                                  <Label className="text-sm font-semibold text-body">Patient Address</Label>
                                  <div className="flex items-center gap-1 shrink-0">
                                    <AddressActionBadges
                                    patient={selectedPatient} store={badgeStore} polylineDelivery={delivery}
                                    delivery={delivery ? { id: delivery.id, delivery_date: formData.delivery_date || delivery.delivery_date, paid_km_override: formData.paid_km_override } : null}
                                    currentUser={currentUser} disabled={isSaving} />
                                  
                                    {delivery && selectedPatient && handleNewAddressPatient && (() => {
                                    const isLocked = ['completed', 'failed', 'cancelled'].includes(formData.status);
                                    return isLocked ?
                                    <span title="The address is locked once a stop is completed, failed or cancelled" style={{ minHeight: 0 }} className="inline-flex items-center h-6 px-2 rounded-full text-xs font-medium bg-slate-100 dark:bg-slate-800 text-slate-400 dark:text-slate-400 border border-slate-200 dark:border-slate-700 cursor-not-allowed select-none opacity-60">
                                    Change
                                    </span> :

                                    <span
                                      role="button"
                                      tabIndex={0}
                                      onClick={() => handleNewAddressPatient(selectedPatient)}
                                      onKeyDown={(e) => e.key === 'Enter' && handleNewAddressPatient(selectedPatient)}
                                      title="Change the address on this stop and its patient record"
                                      className="cursor-pointer select-none" style={{ minHeight: 0, display: 'inline-flex' }}>
                                    <span style={{ minHeight: 0 }} className="inline-flex items-center h-6 px-2 rounded-full text-xs font-medium bg-emerald-100 text-emerald-700 hover:bg-emerald-200 border border-emerald-300 dark:bg-emerald-900/40 dark:text-emerald-300 dark:border-emerald-700 dark:hover:bg-emerald-900/70 transition-colors">
                                    Change
                                    </span>
                                    </span>;

                                  })()}
                                  </div>
                                </div>
                                <Input value={selectedPatient?.address || ''} disabled placeholder="Address from patient record" className="bg-white dark:bg-slate-900 h-9 text-sm" />
                              </div>

                              <div className="flex-[35] space-y-1">
                                 <div className="flex items-center justify-between" style={{ height: '1.5rem' }}>
                                   <Label className="text-sm font-semibold text-body">Unit #</Label>
                                   <button
                                  type="button"
                                  disabled={!formData.unit_number || isSaving}
                                  onClick={handleBuzzerOpen}
                                  style={{ minHeight: 0 }}
                                  className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium border transition-colors ${formData.unit_number ? 'bg-blue-100 text-blue-700 hover:bg-blue-200 border-blue-300 dark:bg-blue-900/40 dark:text-blue-300 dark:border-blue-700 dark:hover:bg-blue-900/60 cursor-pointer' : 'bg-slate-100 text-slate-400 border-slate-200 dark:bg-slate-800 dark:text-slate-500 dark:border-slate-700 cursor-not-allowed'}`}>
                                     Buzzer #
                                   </button>
                                 </div>
                                 <Input value={formData.unit_number || ''} onChange={(e) => setFormData((p) => ({ ...p, unit_number: e.target.value }))} placeholder="Unit #" disabled={isSaving} className="h-9 text-sm" />
                               </div>
                            </div>
                          </div>

                          <div className="grid grid-cols-2 gap-3 items-stretch">
                            <div className="flex flex-col space-y-2 p-3 rounded-lg border h-full border-surface" style={{ background: 'var(--bg-slate-50)' }}>
                              <Label className="text-sm font-semibold text-body">Patient Preferences</Label>
                              <div className={`flex-1 flex flex-col justify-between ${useMobileLayout ? 'gap-2.5' : 'gap-1.5'}`}>
                                <CheckboxField id="mailbox_ok" label="MailBox OK" checked={formData.mailbox_ok} onChange={(c) => setFormData((p) => ({ ...p, mailbox_ok: c }))} disabled={isSaving} />
                                <CheckboxField id="ring_bell" label="Ring Bell" checked={formData.ring_bell} onChange={(c) => setFormData((p) => ({ ...p, ring_bell: c }))} disabled={isSaving} />
                                <CheckboxField id="call_upon_arrival" label="Call Upon Arrival" checked={formData.call_upon_arrival} onChange={(c) => setFormData((p) => ({ ...p, call_upon_arrival: c }))} disabled={isSaving} />
                                <CheckboxField id="dont_ring_bell" label="Don't Ring Bell" checked={formData.dont_ring_bell} onChange={(c) => setFormData((p) => ({ ...p, dont_ring_bell: c }))} disabled={isSaving} />
                                <CheckboxField id="back_door" label="Back Door" checked={formData.back_door} onChange={(c) => setFormData((p) => ({ ...p, back_door: c }))} disabled={isSaving} />
                                <CheckboxField id="care_pros" label="Care Pro's" checked={formData.care_pros} onChange={(c) => setFormData((p) => ({ ...p, care_pros: c }))} disabled={isSaving} />
                              </div>
                            </div>

                            <div className="flex flex-col space-y-2 p-3 rounded-lg border h-full border-surface" style={{ background: 'var(--bg-slate-50)' }}>
                              <Label className="text-sm font-semibold text-body">Recurring</Label>
                              <DeliveryRecurringOptions
                              formData={formData} setFormData={setFormData} isSaving={isSaving}
                              currentFrequency={currentFrequency} weeklyLabel={weeklyLabel}
                              biWeeklyLabel={biWeeklyLabel} weeklyX4Label={weeklyX4Label}
                              showDayPopup={showDayPopup} setShowDayPopup={setShowDayPopup}
                              setActiveRecurringType={setActiveRecurringType}
                              handleRecurringChange={handleRecurringChange}
                              handleFrequencyChange={handleFrequencyChange}
                              handleWeeklyDaysDone={handleWeeklyDaysDone} />
                          
                            </div>
                          </div>
                        </div>
                      </> :
                    null :
                    /* Pickup mode renders its store/status/window above the notes
                       now, so this column would be the same block twice. */
                    !isPickupMode ?
                    <div className="px-1 py-1 rounded-lg space-y-1 border border-surface" style={{ background: 'var(--bg-slate-50)' }}>
                      <DeliveryStatusAndTiming
                        formData={formData} setFormData={setFormData}
                        delivery={delivery} isPickupMode={isPickupMode} isSaving={isSaving}
                        showStoreBadge={isPickupMode}
                        isCompletionStatus={isCompletionStatus}
                        completionTime={completionTime} setCompletionTime={setCompletionTime}
                        availableStores={availableStores} allDeliveries={allDeliveries}
                        patientDistanceKm={effectivePatientDistanceKm}
                        currentUser={currentUser} setSelectedPickupOption={setSelectedPickupOption}
                        isCyclingMarker={!!delivery?.is_cycling_marker} />
                    
                    </div> :
                    null}


                </div>

              </div>

              </div>

              {/* Desktop Staged Panel - hidden in pickup mode */}
              {/* Owner report Nov 12 2026: the Add To Route dialog grew to ~90% of
                  the viewport when the staged/pending list ran long, so the column
                  was capped at 34rem. That cap also stopped it reaching the bottom
                  of the form once the dialog got a fixed height. The dialog body is
                  now a bounded flex column, so the cap is gone: the column stretches
                  full height and the panel's own list scrolls inside it. */}
              {!delivery && !useMobileLayout && !isPickupMode &&
              <div className="w-[300px] min-w-[300px] h-full min-h-0 self-stretch flex overflow-hidden">
                  <div className="h-full min-h-0 w-full flex">
                    <DeliveryStagedPanelDesktop {...stagedPanelProps} />
                  </div>
                </div>
              }
            </div>}
            {/* end non-interstore/non-cycling content */}

            {/* Mobile Staged Panel - hidden in pickup mode */}
            {!delivery && useMobileLayout && !isPickupMode && !isInterStoreMode && !isCyclingMarkerMode && <DeliveryStagedPanelMobile {...stagedPanelProps} show={showStagedPanel} onClose={() => setShowStagedPanel(false)} />}
          </CardContent>

          {/* Footer */}
          <CardFooter className="px-3 py-1.5 flex items-center border-t flex-shrink-0 border-surface" style={{ background: 'var(--bg-slate-50)', ...(mobileFooterSafeBottom ? { paddingBottom: mobileFooterSafeBottom } : {}) }}>
            <div className="flex flex-wrap items-center w-full gap-2">
              <div className="flex flex-wrap items-center gap-3 min-w-0">
                {!delivery && useMobileLayout && !isPickupMode &&
                <Button type="button" variant="outline" size="sm" onClick={() => setShowStagedPanel(!showStagedPanel)} className="gap-2 text-body bg-surface" style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }}>
                    <Package className="w-4 h-4" />
                    Deliveries: (S: {stagedCount.new} P: {stagedCount.pending})
                  </Button>
                }
                {isPickupMode && !isInterStoreMode && !userHasRole(currentUser, 'dispatcher') && !delivery?.is_cycling_marker &&
                <div className="flex items-center">
                    <CheckboxField
                    id="after_hours_pickup_footer"
                    label="After Hours Pickup"
                    checked={Boolean(formData.after_hours_pickup)}
                    onChange={(c) => {
                      if (!userHasRole(currentUser, 'admin')) return;
                      setFormData((p) => ({ ...p, after_hours_pickup: c }));
                    }}
                    disabled={isSaving || !userHasRole(currentUser, 'admin')} />
                  
                  </div>
                }
                {delivery && !isPickupMode && !isInterStoreMode && !userHasRole(currentUser, 'dispatcher') && !delivery?.is_cycling_marker &&
                <div className="flex items-center" title={parentPickupHasAfterHours ? '' : 'Enabled only when the assigned pickup is marked After Hours'}>
                    <CheckboxField
                    id="after_hours_pickup_footer_delivery"
                    label="After Hours Delivery"
                    checked={Boolean(formData.after_hours_pickup)}
                    onChange={(c) => {
                      if (!userHasRole(currentUser, 'admin')) return;
                      setFormData((p) => ({ ...p, after_hours_pickup: c }));
                    }}
                    disabled={isSaving || !userHasRole(currentUser, 'admin') || !parentPickupHasAfterHours} />
                  
                  </div>
                }
              </div>
              <div className="flex gap-2 ml-auto">
                <Button type="button" variant="outline" size="sm" onClick={() => {
                  // Same defensive keyboard-space reset as runLockedAction — Clear/Cancel
                  // isn't routed through that wrapper, so it needs its own blur + reset.
                  try {document.activeElement?.blur?.();} catch (_) {}
                  setIsKeyboardLikelyOpen(false);
                  setInterStoreSearchClearTick((t) => t + 1);
                  const shouldClear = cancelButtonState === 'clear' || !!editingStagedId;
                  if (delivery) {handleCancelClick();return;}
                  if (isInterStoreMode) {
                    const hasAnyInterStoreInput = !!(formData._interstore_source_id || formData._interstore_dest_id || formData.driver_id || formData._interstore_notes);
                    if (hasAnyInterStoreInput) {
                      setFormData((prev) => ({ ...prev, _interstore_source_id: '', _interstore_source_name: '', _interstore_source_number: '', _interstore_dest_id: '', _interstore_dest_name: '', _interstore_dest_number: '', _interstore_notes: '', _interstore_distance_km: null, driver_id: '', driver_name: '' }));
                      return;
                    }
                  }
                  if (shouldClear) {
                    setFormData((prev) => ({ ...prev, barcode_values: [], receipt_barcode_values: [], _preview_barcode: null }));
                    handleClearForm();
                  } else {
                    handleCancelClick();
                  }
                }} disabled={isSaving || effectiveDeliveryActionBusy} style={{ borderColor: 'rgba(148, 163, 184, 0.85)' }} className="inline-flex min-h-11 min-w-20 items-center justify-center gap-2 whitespace-nowrap font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0 border border-input bg-background shadow-sm hover:bg-accent hover:text-accent-foreground h-8 rounded-md px-3 text-xs text-body bg-surface">
                 {(() => {
                    if (delivery) return 'Cancel';
                    if (isInterStoreMode) {
                      const hasAnyInterStoreInput = !!(formData._interstore_source_id || formData._interstore_dest_id || formData.driver_id || formData._interstore_notes);
                      if (hasAnyInterStoreInput) return 'Clear';
                    }
                    return cancelButtonState === 'clear' || editingStagedId ? 'Clear' : 'Cancel';
                  })()}
                </Button>

                {isCyclingMarkerMode && !delivery ?
                <Button type="button" size="sm" onClick={async (e) => {
                  e.preventDefault();e.stopPropagation();
                  if (isSaving || effectiveDeliveryActionBusy) return;
                  if (!formData.delivery_date || !formData.driver_id || !formData.delivery_notes) return;
                  await runLockedAction('add_cycling_marker', async () => {
                    const { base44 } = await import('@/api/base44Client');
                    const driver = allDrivers.find((d) => d.id === formData.driver_id);
                    const isStart = (formData.delivery_notes || '').toLowerCase().includes('start');
                    const startActualTime = completionTime && formData.status === 'completed' ?
                    `${formData.delivery_date}T${completionTime}:00` :
                    null;
                    const endActualTime = (() => {
                      if (!startActualTime) return null;
                      const d = new Date(startActualTime);
                      d.setHours(d.getHours() + 1);
                      return d.toISOString().slice(0, 19);
                    })();

                    // AM before 14:00 local time, PM from 14:00 onwards
                    const ampmNow = new Date().getHours() < 14 ? 'AM' : 'PM';
                    const basePayload = {
                      // IDENTITY (owner report Nov 14 2026): cycling markers were
                      // also born without a company_id.
                      company_id: resolveDeliveryCompanyId(),
                      delivery_date: formData.delivery_date,
                      driver_id: formData.driver_id,
                      driver_name: driver ? getDriverNameForStorage(driver) : formData.driver_name,
                      is_cycling_marker: true,
                      status: formData.status || 'in_transit',
                      delivery_id: formData.delivery_id || null,
                      ampm_deliveries: formData.ampm_deliveries || ampmNow,
                      ...(formData.arrival_time && { arrival_time: `${formData.delivery_date}T${formData.arrival_time}:00` }),
                      ...(formData.cycling_latitude != null && { cycling_latitude: formData.cycling_latitude }),
                      ...(formData.cycling_longitude != null && { cycling_longitude: formData.cycling_longitude }),
                      ...(formData._cycling_location_name?.trim() && { cycling_location_name: formData._cycling_location_name.trim() }),
                      ...(formData.cycling_location_id && { cycling_location_id: formData.cycling_location_id })
                    };

                    // ── Time windows ──────────────────────────────────────────
                    const startMarkerTimeStart = formData.delivery_time_start || null;
                    const startMarkerTimeEnd = (() => {
                      if (!startMarkerTimeStart) return null;
                      const [h, m] = startMarkerTimeStart.split(':').map(Number);
                      const total = h * 60 + m + 30;
                      return `${String(Math.floor(total / 60) % 24).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
                    })();
                    const endMarkerTimeStart = formData.delivery_time_end || null;
                    const endMarkerTimeEnd = (() => {
                      if (!endMarkerTimeStart) return null;
                      const [h, m] = endMarkerTimeStart.split(':').map(Number);
                      const total = h * 60 + m + 30;
                      return `${String(Math.floor(total / 60) % 24).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
                    })();

                    const startPayload = {
                      ...basePayload,
                      delivery_notes: formData.delivery_notes,
                      ...(startActualTime && { actual_delivery_time: startActualTime }),
                      ...(startMarkerTimeStart && { delivery_time_start: startMarkerTimeStart }),
                      ...(startMarkerTimeEnd && { delivery_time_end: startMarkerTimeEnd }),
                      transport_mode: 'driving',
                      isNextDelivery: true
                    };
                    const endPayload = isStart ? {
                      ...basePayload,
                      delivery_notes: 'Cycling Route End',
                      delivery_id: generateBikDeliveryId(
                        [...(allDeliveries || []).filter((d) => d?.delivery_id?.startsWith('BIK-')).map((d) => d.delivery_id),
                        ...(formData.delivery_id ? [formData.delivery_id] : [])]
                      ),
                      ...(endActualTime && { actual_delivery_time: endActualTime }),
                      ...(endMarkerTimeStart && { delivery_time_start: endMarkerTimeStart }),
                      ...(endMarkerTimeEnd && { delivery_time_end: endMarkerTimeEnd }),
                      transport_mode: 'cycling',
                      isNextDelivery: false
                    } : null;

                    // ── Step 1: Write both markers to local UI immediately ────
                    // Show them in the stop card list right away — no waiting for DB.
                    const { offlineDB: _odb } = await import('@/components/utils/offlineDatabase');
                    const now = new Date().toISOString();
                    const tempStart = { ...startPayload, id: `temp_delivery_${Date.now()}_start`, _isLocal: true, created_date: now, updated_date: now };
                    const tempEnd = endPayload ? { ...endPayload, id: `temp_delivery_${Date.now() + 1}_end`, _isLocal: true, created_date: now, updated_date: now } : null;
                    const tempRecords = [tempStart, tempEnd].filter(Boolean);
                    await _odb.bulkSave(_odb.STORES.DELIVERIES, tempRecords).catch(() => null);
                    applyDeliveryChangesLocally?.({ upserts: tempRecords, deleteIds: [] });

                    // ── Step 1b: Clear isNextDelivery on all other active stops for this driver/date ──
                    // The cycling start marker must be the only stop with isNextDelivery=true so
                    // any optimization (Accept All, manual, cycling dialog) locks it as the first stop.
                    const otherNextStops = (allDeliveries || []).
                    filter((d) => d && d.isNextDelivery === true &&
                    d.driver_id === formData.driver_id &&
                    d.delivery_date === formData.delivery_date &&
                    !d.is_cycling_marker).
                    map((d) => ({ ...d, isNextDelivery: false }));

                    if (otherNextStops.length > 0) {
                      await _odb.bulkSave(_odb.STORES.DELIVERIES, otherNextStops).catch(() => null);
                      applyDeliveryChangesLocally?.({ upserts: otherNextStops, deleteIds: [] });
                    }

                    // ── Step 2: Close form + open stop-selection dialog immediately ──
                    // Driver sees the dialog while DB writes happen in the background.
                    handleCancelClick();
                    if (isStart) {
                      const _today = edmontonTodayKey();
                      const _isHistorical = formData.delivery_date && formData.delivery_date < _today;
                      if (!_isHistorical) {
                        setTimeout(() => {
                          window.dispatchEvent(new CustomEvent('openCyclingModeDialog', {
                            detail: { driverId: formData.driver_id, deliveryDate: formData.delivery_date }
                          }));
                        }, 50);
                      }
                    }

                    // ── Step 3: Persist both markers to DB in parallel (background) ──
                    const payloadsToCreate = [startPayload, endPayload].filter(Boolean);
                    const createdMarkers = await Promise.all(
                      payloadsToCreate.map((p) =>
                      base44.entities.Delivery.create(p).catch(() => null)
                      )
                    );
                    const realStart = createdMarkers.find((m) => m && (m.delivery_notes || '').toLowerCase().includes('start')) || null;
                    const realEnd = createdMarkers.find((m) => m && (m.delivery_notes || '').toLowerCase().includes('end')) || null;
                    const realRecords = createdMarkers.filter(Boolean);

                    // Replace temp records in IDB with real records
                    const _deleteTempRecords = async () => {
                      const db = await _odb.openDatabase();
                      await Promise.all(tempRecords.map((t) => new Promise((res) => {
                        const tx = db.transaction([_odb.STORES.DELIVERIES], 'readwrite');
                        tx.objectStore(_odb.STORES.DELIVERIES).delete(t.id);
                        tx.oncomplete = res;tx.onerror = res;
                      })));
                    };
                    if (realRecords.length > 0) {
                      await _deleteTempRecords();
                      await _odb.bulkSave(_odb.STORES.DELIVERIES, realRecords);
                      applyDeliveryChangesLocally?.({ upserts: realRecords, deleteIds: tempRecords.map((t) => t.id) });
                    }
                    // A MARKER THAT NEVER REACHED THE SERVER MUST NOT LINGER (owner report
                    // Dec 30 2026: "I just created the cycling route loop from Collingwood
                    // and it's somehow created two cycling routes start markers"). Both
                    // creates are allowed to fail quietly, and the temp rows were only
                    // cleaned up when at least ONE real record came back. On a failed pair
                    // the temp start stayed in IDB as a real-looking stop: it rendered as a
                    // second Cycling Route Start, it entered the ordering (his log shows
                    // '[SeqParity] server order=temp_delivery_..._start' with 31 stops), and
                    // every write for it 404'd ('[ApiIssue] PUT entity:Delivery 404 ...
                    // temp_delivery_..._start' / '1/31 stop(s) NEVER committed after retry').
                    // Now any shortfall drops the temps and says so, so a ghost can never
                    // outlive the attempt.
                    if (realRecords.length !== payloadsToCreate.length) {
                      if (realRecords.length === 0) {
                        await _deleteTempRecords();
                        applyDeliveryChangesLocally?.({ upserts: [], deleteIds: tempRecords.map((t) => t.id) });
                      }
                      toast.error('The cycling marker could not be saved. Please add it again.');
                    }

                    // ── Step 3b: Clear isNextDelivery on other stops in backend (fire-and-forget) ──
                    // The start marker was created with isNextDelivery=true (Step 3 create call).
                    // Now clear any other stops that still have isNextDelivery=true in the backend
                    // so the server state matches local IDB.
                    if (otherNextStops.length > 0) {
                      base44.functions.invoke('bulkUpdateDeliveries', {
                        updates: otherNextStops.map((d) => ({ id: d.id, data: { isNextDelivery: false } }))
                      }).catch(() => null);
                    }

                    // ── Step 4: Library save / usage increment (fire-and-forget) ──
                    if (selectedCyclingLocation?.id) {
                      base44.entities.CyclingLocation.update(selectedCyclingLocation.id, {
                        usage_count: (selectedCyclingLocation.usage_count || 0) + 1
                      }).catch(() => null);
                    } else if (saveToLibrary && formData._cycling_location_name?.trim() && formData.cycling_latitude != null && formData.cycling_longitude != null) {
                      const driverAppUser = (appUsers || []).find((au) => au?.user_id === formData.driver_id);
                      const libCityId = driverAppUser?.city_id || driverAppUser?.city_ids?.[0] || null;
                      if (libCityId) {
                        base44.entities.CyclingLocation.create({
                          name: formData._cycling_location_name.trim(),
                          latitude: formData.cycling_latitude,
                          longitude: formData.cycling_longitude,
                          city_id: libCityId,
                          created_by_app_user_id: driverAppUser?.id || null,
                          usage_count: 1
                        }).then((newLoc) => {
                          if (realStart?.id && newLoc?.id) {
                            base44.entities.Delivery.update(realStart.id, { cycling_location_id: newLoc.id }).catch(() => null);
                          }
                        }).catch(() => null);
                      }
                    }
                  });
                }} className="inline-flex min-h-11 min-w-20 items-center justify-center whitespace-nowrap font-medium h-8 rounded-md px-3 text-xs !text-white bg-emerald-600 hover:bg-emerald-700 gap-2" disabled={isSaving || effectiveDeliveryActionBusy || !formData.delivery_date || !formData.driver_id || !formData.delivery_notes || !formData.status || formData.cycling_latitude == null || formData.cycling_longitude == null}>
                  {isSaving ? <><div className="animate-spin w-4 h-4 border-2 border-white border-t-transparent rounded-full" />Saving...</> : <><Plus className="w-4 h-4" />Add Marker</>}
                </Button> :
                effectiveButtonState === 'done' ?
                <Button type="button" size="sm" onClick={(e) => {
                  e.preventDefault();e.stopPropagation();
                  if (isInterStoreMode && interStoreReady) {
                    runLockedAction('add_interstore_transfer', async () => {await handleAddInterStoreTransfer();});
                  } else {
                    runLockedAction('batch_save', async () => {await handleBatchSave();fabControlEvents.resetToPhaseOneAfterDone(500);});
                  }
                }} className="inline-flex items-center justify-center whitespace-nowrap font-medium h-8 rounded-md px-3 text-xs !text-white bg-emerald-600 hover:bg-emerald-700 gap-2" disabled={isSaving || effectiveDeliveryActionBusy || pastDateAddBlocked || (isInterStoreMode ? hasInterStoreFormInput : openMode !== 'add_to_route' && !hasChanges && pickupsAddedCount === 0)}>
                    {isSaving ? <><div className="animate-spin w-4 h-4 border-2 border-white border-t-transparent rounded-full" />Saving...</> : <><CheckCircle className="w-4 h-4" />Done</>}
                  </Button> :
                effectiveButtonState === 'updateStaged' ?
                <Button type="button" size="sm" onClick={() => runLockedAction('update_staged_delivery', handleUpdateStaged)} className="inline-flex items-center justify-center whitespace-nowrap font-medium h-8 rounded-md px-3 text-xs !text-white bg-blue-600 hover:bg-blue-700 gap-2" disabled={isSaving || effectiveDeliveryActionBusy || !isFormValid || needsDriverPrompt}>
                    <Edit2 className="w-4 h-4" />Update
                  </Button> :
                effectiveButtonState === 'add' ?
                <Button type="button" size="sm" onClick={() => {
                  if (isInterStoreMode) {
                    runLockedAction('add_interstore_transfer', async () => {
                      await handleAddInterStoreTransfer();
                      // Reset InterStore fields so the form is ready for the next entry
                      setFormData((prev) => ({
                        ...prev,
                        _interstore_source_id: '', _interstore_source_name: '', _interstore_source_number: '',
                        _interstore_dest_id: '', _interstore_dest_name: '', _interstore_dest_number: '',
                        _interstore_stop_type: 'pickup',
                        _interstore_notes: '',
                        _interstore_distance_km: null,
                        driver_id: '', driver_name: '',
                        status: 'in_transit',
                        delivery_time_start: '', delivery_time_end: '',
                        arrival_time: '', actual_delivery_time: '',
                        fridge_item: false, oversized: false, dmr_pickup: false, signature_needed: false, no_charge: false
                      }));
                      // CRITICAL: Reset interStoreReady so the driver dropdown doesn't
                      // auto-open again after the form clears (the transition guard in the
                      // effect only fires on false→true, but prevRef must also be reset).
                      setInterStoreReady(false);
                      prevInterStoreReadyRef.current = false;
                      setForceOpenInterStoreDriverSelect(false);
                    });
                  } else {
                    runLockedAction('add_staged_delivery', async () => {
                      await handleAddPickupsMulti();
                      if (userHasRole(currentUser, 'admin') && !isPickupMode) {
                        setFormData((prev) => ({ ...prev, driver_id: '', driver_name: '' }));
                      }
                    });
                  }
                }} className="inline-flex min-h-11 min-w-20 items-center justify-center whitespace-nowrap font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0 text-primary-foreground shadow h-8 rounded-md px-3 text-xs bg-blue-600 hover:bg-blue-700 gap-2" disabled={isSaving || effectiveDeliveryActionBusy || (isInterStoreMode ? !interStoreReady || !formData.driver_id : !formData.driver_id || !isFormValid && selectedPickupStoreIds.size === 0 || needsDriverPrompt)} title={isInterStoreMode && (!interStoreReady || !formData.driver_id) ? !formData.driver_id ? 'Select a driver to continue' : 'Select both From and To stores to continue' : !formData.driver_id ? 'Select a driver before adding' : !isFormValid && selectedPickupStoreIds.size === 0 ? 'Complete the required pickup fields before adding' : needsDriverPrompt ? 'Select a driver to continue' : undefined}>
                    <Plus className="w-4 h-4" />{isInterStoreMode ? 'InterStore' : isPickupMode && selectedPickupStoreIds.size > 1 ? `Add (${selectedPickupStoreIds.size})` : 'Add'}
                  </Button> :

                <Button type="button" size="sm" onClick={async (e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  if (isSaving || effectiveDeliveryActionBusy) return;

                  // Snapshot all needed values before form closes
                  const _driverId = formData?.driver_id;
                  const _deliveryDate = formData?.delivery_date;
                  const _previousDriverId = delivery?.driver_id;
                  const _previousDeliveryDate = delivery?.delivery_date;
                  // Time-window edits on PENDING stops must NOT reoptimize the route (owner rule,
                  // Sep 24 2026): pending stops are not on the active route — their windows are
                  // consumed later by Accept All / Assign All / the manual re-optimize FAB.
                  const _pendingStaysPending = String(delivery?.status || '') === 'pending' && String(formData?.status || '') === 'pending';
                  const _shouldOptimizeInBackground = !_pendingStaysPending && ((delivery?.delivery_time_start || '') !== (formData?.delivery_time_start || '') || (delivery?.delivery_time_end || '') !== (formData?.delivery_time_end || ''));
                  const _travelModeOnly = !!delivery &&
                  !_shouldOptimizeInBackground &&
                  (formData?.transport_mode || formData?.finished_leg_transport_mode || '') !== (delivery?.transport_mode || delivery?.finished_leg_transport_mode || '') &&
                  (formData?.driver_id || '') === (delivery?.driver_id || '') &&
                  (formData?.delivery_date || '') === (delivery?.delivery_date || '');
                  const _formDataSnapshot = { ...formData };
                  const _deliverySnapshot = delivery ? { ...delivery } : null;
                  const _allDeliveriesSnapshot = [...(allDeliveries || [])];
                  const _wasPendingStaysPending = String(_deliverySnapshot?.status || "") === "pending" && String(_formDataSnapshot?.status || "") === "pending";
                  const _submitEvent = { preventDefault: () => {}, stopPropagation: () => {} };

                  // Admin: propagate coordinate changes back to the shared CyclingLocation record
                  if (
                  isAdmin &&
                  delivery?.is_cycling_marker &&
                  delivery?.cycling_location_id && (
                  formData.cycling_latitude !== delivery.cycling_latitude ||
                  formData.cycling_longitude !== delivery.cycling_longitude))
                  {
                    base44.entities.CyclingLocation.update(delivery.cycling_location_id, {
                      latitude: formData.cycling_latitude,
                      longitude: formData.cycling_longitude
                    }).catch(() => null);
                  }

                  // CLOSE IMMEDIATELY — synchronous, nothing can block this
                  handleCancelClick();
                  window.dispatchEvent(new CustomEvent('collapseSelectedStopCard'));

                  // Capture isInterStoreMode before form closes
                  const _isInterStore = isInterStoreMode;

                  // Fire-and-forget: all saves happen after form is gone
                  (async () => {
                    try {
                      const { smartRefreshManager } = await import('../utils/smartRefreshManager');
                      smartRefreshManager.pause();
                      try {
                        await handleSubmit(_submitEvent);
                      } finally {
                        smartRefreshManager.resume();
                      }

                      // NOTE: no Square reconcile here — DeliveryForm's handleSubmit already
                      // fires exactly ONE syncDeliverySquareCod per save (second concurrent
                      // reconcile raced it and created duplicate catalog items).

                      // Client-side stop_order + isNextDelivery repair (replaces backend setNextDeliveryFlag)
                      const routeDriverId = _formDataSnapshot.driver_id || _deliverySnapshot?.driver_id;
                      const routeDate = _formDataSnapshot.delivery_date || _deliverySnapshot?.delivery_date;
                      if (routeDriverId && routeDate) {
                        // Local IDB sort first (immediate UI response)
                        await recalculateAndUpdateStopOrders(routeDriverId, routeDate);
                        // Client-side computation + server write (includes cycling markers)
                        try {
                          const { computeNextDeliveryState } = await import('../utils/clientNextDelivery');
                          const { offlineDB } = await import('../utils/offlineDatabase');
                          const allDateDeliveries = await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, routeDate);
                          const driverDeliveries = (allDateDeliveries || []).filter((d) => d?.driver_id === routeDriverId);
                          const result = computeNextDeliveryState({
                            deliveries: driverDeliveries,
                            driverStatus: 'on_duty',
                            targetDeliveryId: null
                          });
                          if (result.changedDeliveries.length > 0) {
                            await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, result.changedDeliveries).catch(() => null);
                            for (const d of result.changedDeliveries) {
                              const update = {};
                              if (d.stop_order != null) update.stop_order = d.stop_order;
                              if (d.isNextDelivery !== undefined) update.isNextDelivery = d.isNextDelivery;
                              if (Object.keys(update).length > 0) base44.entities.Delivery.update(d.id, update).catch(() => null);
                            }
                          }
                        } catch (e) {
                          console.warn('[DeliveryForm] Client-side stopOrder repair failed:', e?.message);
                        }
                      }

                      if (_travelModeOnly) {
                        runPostDeliveryUpdateSync({ driverId: _driverId, deliveryDate: _deliveryDate, hasTimeWindowChanges: _shouldOptimizeInBackground, travelModeOnly: _travelModeOnly, currentUser, skipStatsRefresh: _wasPendingStaysPending });
                        return;
                      }

                      // Only resequence the PREVIOUS driver's route (current route already handled above)
                      if (_previousDriverId && _previousDeliveryDate) {
                        await recalculateAndUpdateStopOrders(_previousDriverId, _previousDeliveryDate);
                        try {
                          const { computeNextDeliveryState } = await import('../utils/clientNextDelivery');
                          const { offlineDB } = await import('../utils/offlineDatabase');
                          const prevDeliveries = await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, _previousDeliveryDate);
                          const prevDriverDeliveries = (prevDeliveries || []).filter((d) => d?.driver_id === _previousDriverId);
                          const prevResult = computeNextDeliveryState({
                            deliveries: prevDriverDeliveries,
                            driverStatus: 'on_duty',
                            targetDeliveryId: null
                          });
                          if (prevResult.changedDeliveries.length > 0) {
                            await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, prevResult.changedDeliveries).catch(() => null);
                            for (const d of prevResult.changedDeliveries) {
                              const update = {};
                              if (d.stop_order != null) update.stop_order = d.stop_order;
                              if (d.isNextDelivery !== undefined) update.isNextDelivery = d.isNextDelivery;
                              if (Object.keys(update).length > 0) base44.entities.Delivery.update(d.id, update).catch(() => null);
                            }
                          }
                        } catch (e) {
                          console.warn('[DeliveryForm] Client-side stopOrder repair (prev driver) failed:', e?.message);
                        }
                      }
                      runPostDeliveryUpdateSync({ driverId: _driverId, deliveryDate: _deliveryDate, hasTimeWindowChanges: _shouldOptimizeInBackground, travelModeOnly: _travelModeOnly, currentUser, skipStatsRefresh: _wasPendingStaysPending });
                    } catch (_) {}
                  })();
                }} className="bg-emerald-600 hover:bg-emerald-700 text-white gap-2" disabled={isSaving || effectiveDeliveryActionBusy || !isFormValid || isFormLockedByPayroll || needsDriverPrompt}>
                    {isSaving ? <><div className="animate-spin w-4 h-4 border-2 border-white border-t-transparent rounded-full" />Saving...</> : <><Save className="w-4 h-4" />{delivery?.is_cycling_marker ? 'Update Cycle' : isInterStoreMode ? 'Update InterStore' : isPickupMode ? 'Update Pickup' : 'Update Delivery'}</>}
                  </Button>
                }
              </div>
            </div>
          </CardFooter>
        </Card>
      </motion.div>

      {/* Buzzer # floating dialog */}
      {showBuzzerInput && buzzerAnchorRect &&
      <>
          <div className="fixed inset-0 z-[10030]" onClick={() => {setShowBuzzerInput(false);setBuzzerValue('');}} />
          <div
          className="fixed z-[10031] bg-white dark:bg-slate-900 rounded-lg shadow-xl border border-slate-200 dark:border-slate-700 p-3 w-52"
          style={{ top: buzzerAnchorRect.bottom + 6, left: Math.min(buzzerAnchorRect.right - 208, window.innerWidth - 216) }}>
            <p className="text-xs font-semibold text-slate-600 dark:text-slate-400 mb-2">Enter Buzzer #</p>
            <Input
            ref={buzzerInputRef}
            value={buzzerValue}
            onChange={(e) => setBuzzerValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {e.preventDefault();handleBuzzerConfirm();}
              if (e.key === 'Escape') {setShowBuzzerInput(false);setBuzzerValue('');}
            }}
            placeholder="e.g. 223"
            className="h-8 text-sm mb-2" />
            <div className="flex gap-2 justify-end">
              <button type="button" onClick={() => {setShowBuzzerInput(false);setBuzzerValue('');}} className="h-7 px-3 text-xs rounded border border-slate-300 dark:border-slate-600 text-slate-600 dark:text-slate-400 hover:bg-slate-50 dark:bg-slate-800 dark:hover:bg-slate-800">Cancel</button>
              <button type="button" onClick={handleBuzzerConfirm} className="h-7 px-3 text-xs rounded bg-blue-600 text-white hover:bg-blue-700">OK</button>
            </div>
          </div>
        </>
      }

      {/* Patient Match Popup */}
      {showMatchPopup &&
      <PatientMatchPopup isOpen={showMatchPopup} onClose={() => {setShowMatchPopup(false);setScanMatches([]);setExtractedData(null);}} matches={scanMatches} onSelectPatient={handleSelectMatchedPatient} extractedData={extractedData} stores={stores} />
      }

      {/* Camera Overlay — auto-capture with inline results */}
      <DeliveryCameraOverlay
        show={showCameraOverlay} videoRef={videoRef} canvasRef={canvasRef}
        isScanning={isScanning} error={error}
        onPatientSelect={handleSelectMatchedPatient}
        onCreatePatient={onCreatePatient}
        stores={stores}
        appUser={currentUser}
        onClose={() => {stopCamera();setShowCameraOverlay(false);setIsScanning(false);}} />
      

      {/* Delete Confirmation Dialog */}
      <DeliveryDeleteConfirmDialog
        deleteConfirmation={deleteConfirmation} setDeleteConfirmation={setDeleteConfirmation}
        isDeletingPending={isDeletingPending} sortedStagedDeliveries={sortedStagedDeliveries}
        stores={stores} stagedDeliveries={stagedDeliveries} allDeliveries={allDeliveries}
        onConfirmDelete={handleConfirmDelete} />
      
    </div>);

  // OWNER REPORT (Nov 15 2026, iPhone screenshot): on iOS the app's mobile header and
  // bottom nav painted over this form. Raising the overlay's z-index alone is not enough
  // - a page wrapper with transform/overflow-hidden can trap a fixed overlay in a lower
  // stacking context - so on a phone the overlay is portalled to document.body, where
  // z-[60000] genuinely sits above the mobile header (z-50) and the bottom nav (z-150).
  // Desktop/tablet render in place exactly as before.
  return (useMobileLayout && isMobileDevice && typeof document !== 'undefined')
    ? createPortal(overlayContent, document.body)
    : overlayContent;

}