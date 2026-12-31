import React, { useState, useEffect, useMemo, useRef, useCallback } from "react";
import RouteDatesDrawer from '@/components/dashboard/RouteDatesDrawer';
import { resolveExpansionConflict } from '@/components/dashboard/expansionExclusivity';
import { useCompanyStoreScope, filterDeliveriesByCompanyScope } from '@/components/utils/companyScope';
import { useDevice } from '@/components/utils/DeviceContext'; import { base44 } from "@/api/base44Client";
import { flushCodCardSpendWrites } from '@/components/square/codCardSpendStore';
import { useDashboardPolylineMaintenance } from "@/components/dashboard/useDashboardPolylineMaintenance";
import { format, startOfDay } from 'date-fns';
import { invalidate, loadPriorityDeliveriesForSelection } from "@/components/utils/dataManager";
import { offlineDB } from "@/components/utils/offlineDatabase";
import DashboardScreen from '@/features/dashboard/components/DashboardScreen';
import { getReplayState, replayFrame } from '@/components/simulator/replayStore';
import HorizontalStopCards from "@/components/dashboard/HorizontalStopCards";
import DeliveryForm from "@/components/deliveries/DeliveryForm";
import { setFormOverlayBlocked } from "@/components/utils/formOverlayLock";
import {
  updateDeliveryLocal,
  pauseOfflineMutations,
  resumeOfflineMutations } from "@/components/utils/offlineMutations";
import { pauseOfflineSync, resumeOfflineSync } from "@/components/utils/offlineSync";
import { locationTracker } from "@/components/utils/locationTracker";
import { getCurrentDevice } from '@/components/utils/deviceManager';
import { liveDistanceTracker } from "@/components/utils/liveDistanceTracker";
import { globalFilters } from "@/components/utils/globalFilters";
import { userHasRole, isAppOwner, canEditPatientRecords } from '@/components/utils/userRoles';
import { useUser } from '@/components/utils/UserContext';
import { useAppData } from '@/components/utils/AppDataContext';
import { optimizeRoute } from '@/components/utils/routeOptimizer';
import { determinePolylineSegment, fetchPolylineForSegment, decodeGooglePolyline } from "@/components/utils/dynamicPolylineManager";
import { createTurnPreviewController, bearingDeg, buildLegProfile, nearestOnLeg, winterApproachFactor, winterAdjustedTurnOptions } from "@/components/utils/turnAutoZoom";
import { setMapHeading } from "@/components/utils/mapHeading";
import { driverLocationPoller } from "@/components/utils/driverLocationPoller";

import { smartRefreshManager } from "@/components/utils/smartRefreshManager"; import { queueEntityRequest } from "@/components/utils/requestQueue";
import { recalculateAndUpdateStopOrders } from "@/components/utils/stopOrderManager";
import { loadUserSettings, saveSetting, getSetting } from "@/components/utils/userSettingsManager";
import useLiveBreadcrumbsSync from '@/components/dashboard/useLiveBreadcrumbsSync';
import { fabControlEvents } from "@/components/utils/fabControlEvents";
import { notifyDriverRetry } from "@/components/utils/deliveryMessaging";
import { driverActivityMonitor } from '@/components/utils/driverActivityMonitor';
import { toast } from 'sonner';
import { getPastDateAddGuard } from '@/components/utils/pastDateAddGuard';
import SkippedStopsDialog from '../components/dashboard/SkippedStopsDialog';
import { useLocalPerformanceStats } from "@/components/dashboard/useLocalPerformanceStats";
import { calculateDistance, populateTemporaryStartTimes, buildMapPadding } from "@/components/dashboard/DashboardHelpers";
import { getFabTargetDriverMapLocation, isDriverOffDuty } from "@/components/dashboard/mapViewPhaseHelpers";
import { getInterStoreLocationSync, isInterStoreDelivery } from "@/components/utils/interStoreDisplayName";
import { getDeliveryTypeFlags } from "@/components/utils/deliveryTypeUtils";
import { collectPhase3SingleDriverCoordinates } from "@/components/dashboard/phase3BoundsHelper";
import { getVisibleHomeMarkersForBounds } from "@/components/dashboard/dashboardMapMarkerHelpers";
import { loadDashboardOfflineDateData, mergeDeliveriesForDate, hasDeliveryDataForSelection, ensureTempLogsForDate } from '@/components/dashboard/dashboardInitialLoadHelpers';
import useRouteDeviationMonitor from '@/components/dashboard/useRouteDeviationMonitor';
import useDriverLocationSync from '@/components/dashboard/useDriverLocationSync';
import useImmersiveMode from '@/components/dashboard/useImmersiveMode';
import { getBoundsSpanKm, getPhaseBoundsMaxZoom } from '@/components/dashboard/mapCycleZoomHelpers';
import { handleNotesUpdate as _handleNotesUpdate, handleCODUpdate as _handleCODUpdate } from '@/components/dashboard/handleSimpleDeliveryUpdates';
import { handleCreateReturn as _handleCreateReturn } from '@/components/dashboard/handleCreateReturn';
// OFFLINE-CRITICAL HANDLERS (owner report Dec 27 2026): these were pulled in with
// `await import()` at the moment the user tapped Done / Start. With the data off
// that fetch has nothing to fall back on, so the save never ran at all - the owner
// got "Failed to save: Failed to fetch dynamically imported module:
// .../handleSaveDelivery-*.js" and nothing reached IndexedDB, so there was no
// pending mutation to replay either. Imported statically now, so the code that
// saves is already in the bundle the page booted with and an offline save works
// the way the offline queue always intended.
import { handleSaveDelivery as _handleSaveDeliveryStatic } from '@/components/dashboard/handleSaveDelivery';
import { handleStartDelivery as _handleStartDeliveryStatic } from '@/components/dashboard/handleStartDelivery';
import { handleQuickReorder as _handleQuickReorderStatic } from '@/components/dashboard/handleQuickReorder';
import { handleStatusUpdate as _handleStatusUpdateImpl } from '@/components/dashboard/handleStatusUpdate';
import { useFabControlEventHandler } from '@/components/dashboard/useFabControlEventHandler';
import { remoteLogger } from '@/components/utils/remoteLogger';
import { restartStatusForDelivery } from '@/components/utils/deliveryTypeUtils';
import { usePatientDeliveryPushes } from '@/components/utils/patientDeliveryPushes';
import { startPortalWatcherPolling } from '../components/utils/portalWatchers';
import { useStopCardsBaseHeight } from '@/components/dashboard/useStopCardsBaseHeight';
import { useStopCardCollapseTimer } from '@/components/utils/stopCardCollapseManager';import { useKittOptimizationMessages } from '@/components/dashboard/useKittOptimizationMessages';import { runAddDelay } from '@/components/dashboard/handleAddDelay';import { runDualDriverOptimization } from '@/components/dashboard/handleDualDriverOptimization';import { usePullToSyncDataReadyEffect } from '@/components/dashboard/usePullToSyncDataReadyEffect';import { useDataSourceChangedEffect } from '@/components/dashboard/useDataSourceChangedEffect';import { COMPLETED_ROUTE_RADIUS_KM, getCityRadiusBounds, resolveCompletedRouteCity } from '@/components/dashboard/completedRouteView';import { useDispatcherAutoPhaseController } from '@/components/dashboard/useDispatcherAutoPhaseController';

const getEdmDate=()=>{const p=new Intl.DateTimeFormat('en-US',{timeZone:'America/Edmonton',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date());return`${p.find(x=>x.type==='year').value}-${p.find(x=>x.type==='month').value}-${p.find(x=>x.type==='day').value}`;};const centerNextDeliveryCard=()=>{window.dispatchEvent(new CustomEvent('centerNextDeliveryCard'));};
function Dashboard() {
  const { currentUser, isLoadingUser, refreshUser } = useUser();
  const currentUserId       = currentUser?.id ?? null;
  const currentUserRoles    = currentUser?.app_roles;    // array ref — stable while roles unchanged
  const currentUserStoreIds = currentUser?.store_ids;    // array ref — stable while stores unchanged
  const currentUserCityIds  = currentUser?.city_ids;
  const { deliveries, patients, stores, drivers, users, cities, appUsers, isDataLoaded, refreshData, updateDeliveriesLocally, updateAppUsersLocally, applyDeliveryChangesLocally, forceRefreshDriverDeliveries, setIsFormOverlayOpen, setIsEntityUpdating: _setIsEntityUpdatingCtx, dataReadyForSelectedDate, isSnapshotModeActive, setIsSnapshotModeActive, dataSource, initialFabPhase } = useAppData();
  const [isEntityUpdating, setIsEntityUpdating] = useState(false);
  const _setIsEntityUpdatingBoth = (v) => { setIsEntityUpdating(v); _setIsEntityUpdatingCtx?.(v); };
  const isDispatcher = currentUser ? userHasRole(currentUser, 'dispatcher') : false;
  // OWNER REQUEST (Dec 14 2026): store owners pick ONE driver from the Driver
  // legend (tap again for Show all), so the dashboard's store gate must treat
  // them like a dispatcher — Show all means every driver at THEIR stores, not
  // every store in the city.
  const isStoreOwnerViewer = currentUser ? (userHasRole(currentUser, 'store_owner') && !userHasRole(currentUser, 'admin')) : false;
  // ── Store-owner store list (owner request Dec 15 2026) ────────────────────
  // "store owners with multiple stores should have an option at the top of the
  // store list for 'All Stores'. All Stores will show drivers, map markers, Stop
  // Cards and StatsCard data for all stores for the Store Owner. Choosing a
  // store will display only data for that store for that owner."
  // 'all' is the default and reproduces today's behaviour (every store the owner
  // holds). A picked store narrows drivers, map markers, stop cards and the stats
  // card to that store only. The pick is remembered per user so a reload keeps it.
  // OWNER CORRECTION (Dec 15 2026): "that request was meant for the Store
  // selection filter on the side bar, not for the Driver legend." The picker
  // itself lives in AppSidebar and writes globalFilters.selectedStoreId, which is
  // already persisted per user; the dashboard only reads it here so the sidebar
  // control stays the single source of truth.
  const soStoreIdsKey = Array.isArray(currentUser?.store_ids) ? currentUser.store_ids.join(',') : '';
  const readSoStoreFilter = useCallback(() => {
    const raw = globalFilters.getSelectedStoreId?.();
    if (!raw || raw === 'all') return 'all';
    return (Array.isArray(currentUser?.store_ids) && currentUser.store_ids.includes(raw)) ? raw : 'all';
  }, [currentUser?.store_ids]);
  const [soStoreFilter, setSoStoreFilter] = useState(() => {
    const raw = globalFilters.getSelectedStoreId?.();
    return raw && raw !== 'all' ? raw : 'all';
  });
  // A Card Spend / Not Tapped tap made offline is queued durably; push anything
  // left over as soon as the dashboard boots, so the card math agrees even if the
  // app was closed before the write landed (owner Dec 24 2026).
  useEffect(() => { flushCodCardSpendWrites(); }, []);

  useEffect(() => {
    if (!currentUser?.id) return undefined;
    const sync = () => setSoStoreFilter(readSoStoreFilter());
    sync();
    let unsub = null;
    try { unsub = globalFilters.subscribe?.(sync); } catch { unsub = null; }
    window.addEventListener('storeFilterChanged', sync);
    return () => {
      try { unsub?.(); } catch { /* already gone */ }
      window.removeEventListener('storeFilterChanged', sync);
    };
  }, [currentUser?.id, soStoreIdsKey, readSoStoreFilter]);
  // null for anyone who is not a store owner: their scoping is untouched.
  // CRITICAL (freeze fix Dec 15 2026): this MUST keep a stable identity. Built as a
  // bare `[soStoreFilter]` it produced a brand-new array on every Dashboard render,
  // and because it is a dependency of the store-scoped driversList memo, the
  // filteredDeliveries memo and the stats card props, picking one store made every
  // one of those recompute on every render (deliveries + appUsers scans per tick).
  // That is the freeze a store owner hit the moment they selected a store. The memo
  // now only produces a new array when the pick or the owner's store list changes.
  const soStoreScopeIds = useMemo(() => {
    if (!isStoreOwnerViewer) return null;
    return soStoreFilter === 'all' ? (currentUser?.store_ids || []) : [soStoreFilter];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isStoreOwnerViewer, soStoreFilter, soStoreIdsKey]);
  const [selectedDate, setSelectedDate] = useState(() => { const urlParams = new URLSearchParams(window.location.search); const dateParam = urlParams.get('date'); if (dateParam) return new Date(dateParam + 'T00:00:00'); const saved = globalFilters.getSelectedDate(); const savedDate = typeof saved === 'string' && saved ? new Date(saved + 'T00:00:00') : null; return savedDate || new Date(); });
  const [selectedDriverId, setSelectedDriverId] = useState(() => new URLSearchParams(window.location.search).get('driver') || globalFilters.getSelectedDriverId() || 'all');

  // OWNER REQUEST (Dec 7 2026): the sidebar's Route Dates button opens a
  // right-side drawer hosting the Route Dates panel - the selected driver's
  // panel for admins, the store-only panel for dispatchers.
  const [routeDatesOpen, setRouteDatesOpen] = useState(false);
  useEffect(() => {
    const onOpen = (e) => { if (e && e.cancelable) e.preventDefault(); setRouteDatesOpen(true); };
    window.addEventListener('rx:open-route-dates', onOpen);
    return () => window.removeEventListener('rx:open-route-dates', onOpen);
  }, []);
  // Arriving from another page with ?routeDates=1 opens it once, then the flag is
  // stripped from the URL so a later reload does not reopen it.
  useEffect(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.get('routeDates') !== '1') return;
      setRouteDatesOpen(true);
      params.delete('routeDates');
      const qs = params.toString();
      window.history.replaceState({}, '', `${window.location.pathname}${qs ? `?${qs}` : ''}`);
    } catch { /* ignore */ }
  }, []);
  const [isExpanded, setIsExpanded] = useState(false);
  const _isDispatcherOnly = currentUser && userHasRole(currentUser, 'dispatcher') && !userHasRole(currentUser, 'admin') && !userHasRole(currentUser, 'driver');
  const [showRoutes, setShowRoutes] = useState(() => {
    // Dispatchers always have polylines visible
    if (_isDispatcherOnly) return true;
    const saved = localStorage.getItem('rxdeliver_show_routes');
    return saved !== null ? saved === 'true' : true;
  });
  const _effectiveShowRoutes = _isDispatcherOnly ? true : showRoutes;
  const [isCalendarOpen, setIsCalendarOpen] = useState(false);
  const [optimizationMessage, setOptimizationMessage] = useState(null);
  const [selectedCardId, setSelectedCardId] = useState(null);
  const [showDeliveryForm, setShowDeliveryForm] = useState(false);
  const [editingDelivery, setEditingDelivery] = useState(null);
  // InterStore Add-to-Route prefill — set when a dispatcher clicks an InterStore
  // map marker while the InterStore toggle is active. Opens the delivery form
  // pre-seeded with the From/To InterStore locations and direction.
  const [interstorePrefill, setInterstorePrefill] = useState(null);
  useEffect(() => {
    const handler = (e) => {
      setEditingDelivery(null);
      setInterstorePrefill(e.detail || null);
      setShowDeliveryForm(true);
    };
    window.addEventListener('openInterStoreAddRoute', handler);
    return () => window.removeEventListener('openInterStoreAddRoute', handler);
  }, []);
  // Route deviation / location tracking admin settings are ADMIN-ONLY to edit
  // but must apply to EVERY driver device (owner-reported bug, Sep 28 2026:
  // only the device that saved the setting picked it up — every other device
  // kept using the localStorage default forever). Pull the shared AppSettings
  // value into this device's localStorage cache on mount, then again whenever
  // an admin change broadcasts, so useRouteDeviationMonitor's synchronous
  // getDeviationSettings() reads reflect the true global value within seconds.
  useEffect(() => {
    let cancelled = false;
    let syncFn = null;
    import('@/components/utils/routeDeviationDetector').then(({ syncDeviationSettingsFromServer }) => {
      if (cancelled) return;
      syncFn = syncDeviationSettingsFromServer;
      syncFn(base44);
    }).catch(() => {});
    const onSettingsUpdated = () => { if (syncFn) syncFn(base44); };
    window.addEventListener('appSettingsUpdated', onSettingsUpdated);
    return () => { cancelled = true; window.removeEventListener('appSettingsUpdated', onSettingsUpdated); };
  }, []);
  useEffect(() => { if (!showDeliveryForm) setInterstorePrefill(null); }, [showDeliveryForm]);
  const [mapCenter, setMapCenter] = useState([53.5461, -113.4938]);
  const [mapZoom, setMapZoom] = useState(11);
  const [shouldFitBounds, setShouldFitBounds] = useState(null);
  const [mapMode, setMapMode] = useState('auto-follow');
  const [showOptimizationSettings, setShowOptimizationSettings] = useState(false);
  const [isAIEnabled, setIsAIEnabled] = useState(() => { const saved = localStorage.getItem('rxdeliver_ai_enabled'); return saved !== null ? saved === 'true' : true; });
  const [showAIAssistant, setShowAIAssistant] = useState(false);
  const [driverLocation, setDriverLocation] = useState(null);
  const [hasUnreadAIAlerts, setHasUnreadAIAlerts] = useState(false);
  const [showPatientForm, setShowPatientForm] = useState(false);
  const [editingPatient, setEditingPatient] = useState(null);
  const [patientFormCallback, setPatientFormCallback] = useState(null);
  const [patientFormMode, setPatientFormMode] = useState(null);
  const [calendarMonth, setCalendarMonth] = useState(selectedDate);
  const [mapViewPhase, setMapViewPhase] = useState(1);
  const [userSettingsLoaded, setUserSettingsLoaded] = useState(true);
  const [initialMapViewApplied, setInitialMapViewApplied] = useState(false);
  const [rsMapMarkersReady, setRsMapMarkersReady] = useState(false);
  const [rsFabPhaseReady, setRsFabPhaseReady] = useState(false);
  const rsStatsAndCardsRef    = useRef(false);
  const rsFabsRef             = useRef(false);
  const rsRouteLinesRef       = useRef(false);
  const rsDriverLiveLocRef    = useRef(false);
  const rsSharedLocationsRef  = useRef(false);
  const rsFullDeliveriesRef   = useRef(false);
  const renderSequence = useMemo(() => ({
    statsAndCards:       rsStatsAndCardsRef.current,
    fabs:                rsFabsRef.current,
    mapMarkers:          rsMapMarkersReady,
    routeLines:          rsRouteLinesRef.current,
    driverLiveLocation:  rsDriverLiveLocRef.current,
    sharedLocations:     rsSharedLocationsRef.current,
    fullDeliveriesLoaded: rsFullDeliveriesRef.current,
    fabPhaseReady:       rsFabPhaseReady,
  }), [rsMapMarkersReady, rsFabPhaseReady]);
  const setRenderSequence = useCallback((updater) => {
    const current = {
      statsAndCards:       rsStatsAndCardsRef.current,
      fabs:                rsFabsRef.current,
      mapMarkers:          rsMapMarkersReady,
      routeLines:          rsRouteLinesRef.current,
      driverLiveLocation:  rsDriverLiveLocRef.current,
      sharedLocations:     rsSharedLocationsRef.current,
      fullDeliveriesLoaded: rsFullDeliveriesRef.current,
      fabPhaseReady:       rsFabPhaseReady,
    };
    const next = typeof updater === 'function' ? updater(current) : updater;
    // Write non-stateful flags to refs (no re-render)
    rsStatsAndCardsRef.current   = next.statsAndCards   ?? current.statsAndCards;
    rsFabsRef.current            = next.fabs            ?? current.fabs;
    rsRouteLinesRef.current      = next.routeLines      ?? current.routeLines;
    rsDriverLiveLocRef.current   = next.driverLiveLocation ?? current.driverLiveLocation;
    rsSharedLocationsRef.current = next.sharedLocations ?? current.sharedLocations;
    rsFullDeliveriesRef.current  = next.fullDeliveriesLoaded ?? current.fullDeliveriesLoaded;
    // Only call state setters if the stateful flags actually changed
    if (next.mapMarkers !== undefined && next.mapMarkers !== rsMapMarkersReady) setRsMapMarkersReady(next.mapMarkers);
    if (next.fabPhaseReady !== undefined && next.fabPhaseReady !== rsFabPhaseReady) setRsFabPhaseReady(next.fabPhaseReady);
  }, [rsMapMarkersReady, rsFabPhaseReady]);
  const [allDriverLocations, setAllDriverLocations] = useState([]);
  const screenWidth = window.innerWidth;
  const cardWidth = 340;
  const [areCardsVisible, setAreCardsVisible] = useState(false);
  const [statsPanelOpacity, setStatsPanelOpacity] = useState(1);
  const statsPanelFadeTimeoutRef = useRef(null);
  const fadeTimeoutRef = useRef(null);
  const statsCardRef = useRef(null);
  const statsContainerRef = useRef(null);
  const [isMapViewLocked, setIsMapViewLocked] = useState(false);
  const retractClustersRef = useRef(null);
  const [showRouteSummary, setShowRouteSummary] = useState(false);
  const hasShownSummaryRef = useRef(new Set());
  const [summaryDriver, setSummaryDriver] = useState(null);
  const stopCardsContainerRef = useRef(null);
  const horizontalStopCardsRef = useRef(null);
  const mapLockTimeoutRef = useRef(null);
  const mapLockExpiresAtRef = useRef(null);
  const [driverRoutes, setDriverRoutes] = useState([]);
  const lastProximitySnapTimeRef = useRef(0);
  const lastUserInteractionRef = useRef(0);
  // Set to true when user manually pans/zooms while in phase 2/3 — prevents handleMapViewCycle
  // from immediately re-locking back to the phase. Cleared when driver taps FAB to cycle.
  const mapUserUnlockedRef = useRef(false);
  const [highlightedCardId, setHighlightedCardId] = useState(null);
  const [currentToNextPolyline, setCurrentToNextPolyline] = useState(null);
  const [hasRateLimitError, setHasRateLimitError] = useState(false);
  const [realTimeETAEnabled] = useState(true);
  const [isReoptimizing, setIsReoptimizing] = useState(false);
  const [showQuickAdjustments, setShowQuickAdjustments] = useState(false);
  const cardExpandedAtRef = useRef(null);
  const [showAllDriverMarkers, setShowAllDriverMarkers] = useState(false);
  // Publish Show All to the shared filter state (owner rule Dec 2 2026): the
  // sidebar COD's to Collect badge reports the fleet total in Show All mode and
  // must follow the LIVE value, not a cached UserSettings copy.
  useEffect(() => {
    globalFilters.setShowAllDriverMarkers(!!showAllDriverMarkers);
    window.dispatchEvent(new CustomEvent('showAllDriverMarkersChanged', { detail: { value: !!showAllDriverMarkers } }));
  }, [showAllDriverMarkers]);
  const [showBreadcrumbs, setShowBreadcrumbs] = useState(false); const [mapStyle, setMapStyle] = useState('explore');
  const preferredTravelMode = useMemo(() => {
    const targetId = selectedDriverId !== 'all' ? selectedDriverId : currentUser?.id;
    const appUser = appUsers.find((u) => u?.user_id === targetId);
    const mode = appUser?.preferred_travel_mode || 'driving';
    return ['driving', 'cycling', 'pedestrian'].includes(mode) ? mode : 'driving';
  }, [appUsers, selectedDriverId, currentUser?.id]);
  const [breadcrumbsData, setBreadcrumbsData] = useState({ historical: [], current: [] });
  const [performanceStats, setPerformanceStats] = useState(null);
  const [deliveryStats] = useState(null); const [liveDistance] = useState(0); const [liveTimeOnDuty] = useState(null);
  const [showEndOfDayStats, setShowEndOfDayStats] = useState(false);
  const [endOfDayDriver, setEndOfDayDriver] = useState(null);
  const shownEodKeysRef = useRef(new Set());
  const appUsersRef_eod = useRef(appUsers);
  const currentUserRef_eod = useRef(currentUser);
  useEffect(() => { appUsersRef_eod.current = appUsers; }, [appUsers]);
  useEffect(() => { currentUserRef_eod.current = currentUser; }, [currentUser]);
  useEffect(() => {
    const handler = (e) => {
      const { driverId, deliveryDate } = e?.detail || {};
      if (!driverId || !deliveryDate) return;
      const summaryKey = `${driverId}_${deliveryDate}`;
      if (shownEodKeysRef.current.has(summaryKey)) return;
      shownEodKeysRef.current.add(summaryKey);
      const driverAppUser = appUsersRef_eod.current.find((au) => au?.user_id === driverId);
      setEndOfDayDriver(driverAppUser || currentUserRef_eod.current);
      setShowEndOfDayStats(true);
    };
    window.addEventListener('showRouteSummary', handler);
    return () => window.removeEventListener('showRouteSummary', handler);
  }, []); // stable mount-once listener; uses refs for always-fresh appUsers/currentUser
  const [snapshotData, setSnapshotData] = useState(null);
  const [pullToSyncKey] = useState(0);
  const [skippedStopsDialogData, setSkippedStopsDialogData] = useState(null);
  const statusUpdateLockRef = useRef(new Set());
  const [cardsReadyForFAB, setCardsReadyForFAB] = useState(false);
  const [isLoadingPayrollStats, setIsLoadingPayrollStats] = useState(false);
  const [isPrimaryDevice, setIsPrimaryDevice] = useState(false);

  // Patient delivery pushes (owner spec Nov 24 2026): pending / picked up /
  // next / delayed. Primary device only, so one route never notifies a patient
  // from three devices at once.
  usePatientDeliveryPushes({ deliveries, patients, currentUser, enabled: isPrimaryDevice });
  const { isMobile } = useDevice();
  // Read once — this CSS variable is set at layout boot and never changes at runtime
  const bottomNavHeight = useMemo(() => { try { const val = window.getComputedStyle(document.documentElement).getPropertyValue('--bottom-nav-height').trim(); if (!val || val === '0px') return 0; const match = val.match(/(\d+)px/); return match ? parseInt(match[1], 10) : 0; } catch (_) { return 0; } }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const isDriver = useMemo(() => currentUser ? userHasRole(currentUser, 'driver') : false, [currentUserRoles]);
  const isAdmin = useMemo(() => currentUser ? userHasRole(currentUser, 'admin') : false, [currentUserRoles]);
  const [stopCardsBaseHeight, setStopCardsBaseHeight] = useState(0);
  const [statsCardBaseHeight, setStatsCardBaseHeight] = useState(0);
  const [statsContainerBaseHeight, setStatsContainerBaseHeight] = useState(0);
  const phaseBeforeBreakRef = useRef(null);
  const initialFabPhaseAppliedRef = useRef(null);
  const [routeNotification, setRouteNotification] = useState(null);
  const mapViewPhaseRef = useRef(1);
  const driverLocationRef = useRef(null);
  const nextStopCoordinatesRef = useRef(null);
  const deliveriesWithStopOrderRef = useRef([]);
  // Display-order lock: freezes stop-card order between an optimistic action
  // (Accept All / Start / Accept Single) and the optimizer's freshDeliveries.
  // Set via the 'routeDisplayOrderLock' window event; released on
  // routeOptimizationComplete or by the 95s TTL.
  const _routeOrderLockRef = useRef(null);
  const patientsRef = useRef([]);
  const storesRef = useRef([]);
  const allDriverLocationsRef = useRef([]);
  const appUsersRef = useRef([]);
  const deliveriesRef = useRef([]);
  const selectedDateRef = useRef(null);
  const showAllDriverMarkersRef = useRef(false);
  const selectedDriverIdRef = useRef(null);
  const citiesRef = useRef([]);
  const isPrimaryDeviceRef = useRef(false);
  const pendingPhaseRef = useRef(1);
  const isMapViewLockedRef = useRef(false);
  // True when every patient stop on the selected driver/date is finished — used to
  // drive the completed-route overview (30km city center fit + max-zoom lock).
  const isRouteCompleteRef = useRef(false);
  // CRITICAL: Ref mirror of immersiveHidden state — the mapViewTrigger effect below
  // only depends on [mapViewTrigger] and reads other live values via refs (same
  // pattern as mapViewPhaseRef, driverLocationRef, etc.) to avoid a stale closure.
  // Without this, toggling immersive mode without a fresh trigger firing at the
  // same moment would leave fitBounds computing padding as if the stats card and
  // stop cards were still visible, reserving unnecessary space around markers.
  const immersiveHiddenRef = useRef(false);
  const lastProgrammaticMapMoveRef = useRef(0);
  const [mapViewTrigger, setMapViewTrigger] = useState(0);
  const [previousMapState, setPreviousMapState] = useState(null);
  const hasSetInitialDriverDashboard = useRef(false);
  const hasAutoSelectedRef = useRef(false);
  // FILTERS-READY HANG FIX (owner report Oct 25 2026): this readiness check
  // used to be a one-shot useMemo with empty deps — if the city/date/driver
  // filters weren't set at the instant the Dashboard mounted (slow boot,
  // settings timeout), it memoized false FOREVER and the driver sat on
  // "Initializing filters..." with no recovery. Now: re-check on a short
  // poll until the filters are actually ready (they are module state set
  // during the boot flow), then flip the flag — all the effects depending
  // on isFiltersReady re-run exactly once when it turns true.
  const [filtersReadyTick, setFiltersReadyTick] = useState(0);
  useEffect(() => {
    if (globalFilters.isReadyForDataFetch()) return undefined;
    const _t = setInterval(() => {
      if (globalFilters.isReadyForDataFetch()) {
        clearInterval(_t);
        setFiltersReadyTick((x) => x + 1);
      }
    }, 250);
    return () => clearInterval(_t);
  }, []);
  const isFiltersReady = useMemo(() => globalFilters.isReadyForDataFetch(), [filtersReadyTick]);
  const isAllDriversMode = selectedDriverId === 'all';
  // forceRender removed — updateDeliveriesLocally already triggers context re-renders;
  //   the counter increments were redundant full-tree re-renders on top of that.
  useEffect(() => {
    driverLocationRef.current = driverLocation;
    patientsRef.current = patients;
    storesRef.current = stores;
    allDriverLocationsRef.current = allDriverLocations;
    appUsersRef.current = appUsers;
    deliveriesRef.current = deliveries;
    selectedDateRef.current = selectedDate;
    showAllDriverMarkersRef.current = showAllDriverMarkers;
    selectedDriverIdRef.current = selectedDriverId;
    citiesRef.current = cities;
    isPrimaryDeviceRef.current = isPrimaryDevice;
  }, [driverLocation, patients, stores, allDriverLocations, appUsers, deliveries, selectedDate, showAllDriverMarkers, selectedDriverId, cities, isPrimaryDevice]);

  useEffect(() => {
    if (!isDriver || !currentUser?.id) return;
    let cancelled = false;
    let retryTimer = null;
    const resolvePrimary = (attempt = 1) => {
      getCurrentDevice(currentUser.id).then((device) => {
        if (cancelled) return;
        if (device === null && attempt === 1) {
          // null on first attempt could be a stale cache hit — retry once after 5s
          console.log('📱 [Dashboard] isPrimaryDevice: null on attempt 1, retrying in 5s...');
          retryTimer = setTimeout(() => resolvePrimary(2), 5000);
          return;
        }
        // null  → no DB record → treat as primary (unregistered phone)
        // active + is_primary_tracker !== false → primary
        // inactive or explicit is_primary_tracker: false → non-primary
        const primary = device === null
          || (device.status !== 'inactive' && device.is_primary_tracker !== false);
        console.log(`📱 [Dashboard] isPrimaryDevice: ${primary} (device: ${device?.device_name || 'null'}, primary_tracker: ${device?.is_primary_tracker})`);
        setIsPrimaryDevice(primary);
        isPrimaryDeviceRef.current = primary;
        if (typeof window !== 'undefined') window.__isPrimaryDevice = primary;
      }).catch(() => {
        if (cancelled) return;
        // On error assume primary — safe default for immersive mode
        setIsPrimaryDevice(true);
        isPrimaryDeviceRef.current = true;
        if (typeof window !== 'undefined') window.__isPrimaryDevice = true;
      });
    };

    resolvePrimary(1);
    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [isDriver, currentUser?.id]);
  useEffect(() => { isMapViewLockedRef.current = isMapViewLocked; window.__fabIsLocked = isMapViewLocked; }, [isMapViewLocked]);
  // OWNER REQUEST (Nov 26 2026): the map's heads-up rotation must fall back to
  // north-up the moment the FAB leaves Phase 2 or is unlocked by a manual pan or
  // zoom, so DeliveryMap needs the live phase beside the lock flag it already reads.
  // Announce the phase so the immersive hook can gate AUTO activation to Phase 2
  // (owner rule Dec 3 2026) without prop plumbing through every dashboard layer.
  useEffect(() => {
    window.__fabPhase = mapViewPhase;
    try {
      window.dispatchEvent(new CustomEvent('mapViewPhaseChanged', { detail: { phase: mapViewPhase } }));
    } catch { /* never break the map cycle for an announcement */ }
  }, [mapViewPhase]);

  // ── Patient-portal watcher polling (owner spec Oct 23 2026) ─────────────────
  // One lightweight function call per minute per dashboard device; consumers
  // (FAB badge, stop-card eye, map rings) intersect the watcher list with the
  // deliveries they can already see (role scoping + "delivery that date" gate).
  useEffect(() => {
    startPortalWatcherPolling(format(selectedDate, 'yyyy-MM-dd'));
  }, [selectedDate]);

  const activeDriverIdsOnDate = useMemo(() => {
    const _ds = format(selectedDate, 'yyyy-MM-dd');
    const set = new Set();
    (deliveries || []).forEach((d) => { if (d && d.delivery_date === _ds && d.driver_id) set.add(d.driver_id); });
    return set;
  }, [deliveries, selectedDate]);

  const driversList = useMemo(() => {
    const _ds = format(selectedDate, 'yyyy-MM-dd');
    const src = (appUsers || [])
      .filter((au) => au && au.user_id && au.app_roles?.includes('driver') && au.status === 'active')
      .map((au) => ({ ...au, id: au.user_id }))
      .sort((a, b) => { const sa = a.sort_order ?? Infinity, sb = b.sort_order ?? Infinity; return sa !== sb ? sa - sb : (a.user_name || '').toLowerCase().localeCompare((b.user_name || '').toLowerCase()); });
    if (userHasRole(currentUser, 'admin') || userHasRole(currentUser, 'driver')) return src;
    if (userHasRole(currentUser, 'dispatcher')) {
      const sid = String((currentUser?.store_ids || [])[0] || '');
      const st = stores?.find((s) => s && String(s.id) === sid);
      const aids = new Set();
      if (st) {
        const di = new Date(_ds + 'T00:00:00').getDay();
        if (di === 6) { if (st.saturday_am_driver_id) aids.add(st.saturday_am_driver_id); if (st.saturday_pm_driver_id) aids.add(st.saturday_pm_driver_id); }
        else if (di === 0) { if (st.sunday_am_driver_id) aids.add(st.sunday_am_driver_id); if (st.sunday_pm_driver_id) aids.add(st.sunday_pm_driver_id); }
        else { if (st.weekday_am_driver_id) aids.add(st.weekday_am_driver_id); if (st.weekday_pm_driver_id) aids.add(st.weekday_pm_driver_id); }
      }
      (deliveries || []).filter((d) => d && d.delivery_date === _ds && String(d.store_id) === sid).forEach((d) => { if (d.driver_id) aids.add(d.driver_id); });
      (window.__dispatcherOverrideDriverIds?.[_ds] || []).forEach((id) => aids.add(id));
      return src.filter((d) => aids.has(d.id) || aids.has(d.user_id));
    }
    // OWNER REQUEST (Dec 15 2026): a store owner's stats card works like a
    // dispatcher's, so its driver list is every driver attached to ANY of their
    // stores for this date (store default drivers plus drivers carrying stops
    // there), never the whole company.
    const _soStoreIds = (currentUser?.app_roles || []).includes('store_owner')
      ? (soStoreScopeIds || currentUser?.store_ids || [])
      : [];
    if (_soStoreIds.length > 0) {
      const aids = new Set();
      const di = new Date(_ds + 'T00:00:00').getDay();
      const keys = di === 6
        ? ['saturday_am_driver_id', 'saturday_pm_driver_id']
        : di === 0
          ? ['sunday_am_driver_id', 'sunday_pm_driver_id']
          : ['weekday_am_driver_id', 'weekday_pm_driver_id'];
      _soStoreIds.forEach((sid) => {
        const st = stores?.find((s) => s && String(s.id) === String(sid));
        if (st) keys.forEach((k) => { if (st[k]) aids.add(st[k]); });
        (deliveries || []).filter((d) => d && d.delivery_date === _ds && String(d.store_id) === String(sid)).forEach((d) => { if (d.driver_id) aids.add(d.driver_id); });
      });
      (window.__dispatcherOverrideDriverIds?.[_ds] || []).forEach((id) => aids.add(id));
      return src.filter((d) => aids.has(d.id) || aids.has(d.user_id));
    }
    return src;
  }, [appUsers, currentUser, stores, deliveries, selectedDate, soStoreScopeIds]);

  // ── STORE PICK → DRIVER SELECTION (owner rule Dec 15 2026) ────────────────
  // "if a store owner selects a single store that if there is only 1 driver for
  // that store, that that driver is also selected, if there are multiple drivers
  // for that store then select All Drivers."
  // driversList is already the store-scoped list (this store's scheduled drivers
  // plus anyone carrying stops there that date), so one entry means the store runs
  // on a single driver: open straight onto their route. Two or more, or All
  // Stores, opens on All Drivers. The ref keeps this to once per store pick so a
  // driver the owner taps afterwards is never overridden.
  const _soStoreDriverPickRef = useRef(null);
  useEffect(() => {
    if (!isStoreOwnerViewer) return;
    const _key = soStoreFilter || 'all';
    if (_soStoreDriverPickRef.current === _key) return;
    if (_key === 'all') {
      _soStoreDriverPickRef.current = _key;
      setSelectedDriverId('all');
      return;
    }
    const _ids = Array.from(new Set((driversList || []).map((d) => d?.id || d?.user_id).filter(Boolean)));
    // Data not loaded yet (cold boot, IDB still warming): leave the ref unset so
    // the pick is applied as soon as the store's drivers arrive.
    if (_ids.length === 0) return;
    _soStoreDriverPickRef.current = _key;
    setSelectedDriverId(_ids.length === 1 ? _ids[0] : 'all');
  }, [isStoreOwnerViewer, soStoreFilter, driversList]);

  // Selected company's stores (app owner only; null = every company).
  const { storeIds: companyStoreIds, companyIds: activeCompanyIds } = useCompanyStoreScope();

  // ── STOP-DROP TRACE (owner report Dec 28 2026) ────────────────────────────
  // "I load the dashboard, then change the date or driver and all the stops for
  // the new date or driver appear instantly correctly but a split sec later they
  // all disappear except for the cycling markers... and they do not appear again
  // till the app is fully refreshed or I click the refresh spinner or another WS
  // trans arrives." Only two things can empty the list: the STATE lost the rows,
  // or one of the four gates below dropped them. This logs the count after every
  // gate the first time a painted list collapses, so the next occurrence names
  // the culprit instead of guessing. Silent otherwise (once per 3s at most).
  const _dropTraceRef = useRef({ at: 0, last: 0 });
  const _traceStopDrop = (stageCounts) => {
    const now = Date.now();
    const prev = _dropTraceRef.current.last;
    const nowCount = stageCounts.final;
    _dropTraceRef.current.last = nowCount;
    if (now - _dropTraceRef.current.at < 3000) return;
    const collapsed = prev > 0 && nowCount === 0;
    const halved = prev >= 4 && nowCount > 0 && nowCount <= Math.floor(prev / 2);
    if (!collapsed && !halved) return;
    _dropTraceRef.current.at = now;
    console.log(`🩸 [StopDrop] ${collapsed ? 'COLLAPSED' : 'HALVED'} ${prev} -> ${nowCount} | ` +
      `state=${stageCounts.state} date=${stageCounts.date} driver=${stageCounts.driver} ` +
      `gate=${stageCounts.gate} company=${stageCounts.company} | ` +
      `date=${stageCounts.dateStr} driver=${stageCounts.driverId} ` +
      `storeScope=${stageCounts.storeScope} companyScope=${stageCounts.companyScope}`);
  };

  const filteredDeliveries = useMemo(() => {
    if (isSnapshotModeActive && snapshotData?.deliveries) { const dateStr = format(selectedDate, 'yyyy-MM-dd'); let result = snapshotData.deliveries.filter((d) => d && d.delivery_date === dateStr); if (selectedDriverId && selectedDriverId !== 'all') { result = result.filter((d) => d.driver_id === selectedDriverId); } return filterDeliveriesByCompanyScope(result, companyStoreIds, activeCompanyIds); }
    if (!deliveries || !Array.isArray(deliveries)) return [];
    const dateStr = format(selectedDate, 'yyyy-MM-dd');
    const _stageState = Array.isArray(deliveries) ? deliveries.length : 0;
    let result = deliveries.filter((d) => { if (!d || d.delivery_date !== dateStr) return false; if (selectedDriverId && selectedDriverId !== 'all' && d.driver_id !== selectedDriverId) return false; return true; });
    const _stageDate = result.length;
    // OWNER REPORT (Dec 3 2026): "the dispatchers are not able to see the route
    // for the driver they click on. The map pans and zooms to show the drivers
    // route but no markers are showing." The legend deliberately lists every
    // active driver in the dispatcher's CITY, not only the ones carrying stops for
    // their own store, so a dispatcher can look in on anyone. This gate then threw
    // that route away: _allowedDriverIds is built from stops at the dispatcher's
    // OWN stores, so clicking a driver who is working a different store in the city
    // produced an empty set and filteredDeliveries returned [] — the map still flew
    // to the driver (their location marker is not driver-filtered) but there were
    // no stops and no polylines to draw. An explicit pick from the legend is the
    // dispatcher's own choice, so the store gate now applies to the All Drivers
    // view only.
    const _dispatcherPickedDriver = !!(selectedDriverId && selectedDriverId !== 'all');
    if ((isDispatcher || isStoreOwnerViewer) && !isAdmin && !_dispatcherPickedDriver) {
      // ALWAYS filter to only stops that belong to this dispatcher's stores
      // (a store owner's store list can narrow this to a single store).
      const _storeIds = new Set((isStoreOwnerViewer && soStoreScopeIds) ? soStoreScopeIds : (currentUser?.store_ids || []));
      const _allowedDriverIds = new Set(result.filter((x) => x && _storeIds.has(x.store_id)).map((x) => x.driver_id).filter(Boolean));
      // If no drivers have deliveries for this dispatcher's stores today, show nothing.
      // CRITICAL: do NOT gate this on driversList.length — drivers may exist globally
      // (assigned to other stores) but have zero stops for THIS dispatcher's stores.
      // In that case _allowedDriverIds will be empty and we must return [] immediately.
      if (_allowedDriverIds.size === 0) {
        _traceStopDrop({ final: 0, state: _stageState, date: _stageDate, driver: 0, gate: _stageDate, company: 0, dateStr, driverId: selectedDriverId, storeScope: 'dispatcher-empty', companyScope: 'n/a' });
        return [];
      }
      result = result.filter((d) => d && (d.is_cycling_marker || _allowedDriverIds.has(d.driver_id)));
    }
    const _stageGate = result.length;
    // COMPANY GATE (owner report Dec 15 2026): "the dashboard map and stops cards
    // should only be showing markers and cards for the selected company." Applied
    // here, on the list every stop card and marker derives from, so a row that
    // arrived through a realtime echo or a Show-All merge cannot slip past it.
    const _scoped = filterDeliveriesByCompanyScope(result, companyStoreIds, activeCompanyIds);
    _traceStopDrop({
      final: _scoped.length,
      state: _stageState,
      date: _stageDate,
      driver: _stageDate,
      gate: _stageGate,
      company: _scoped.length,
      dateStr,
      driverId: selectedDriverId || 'all',
      storeScope: companyStoreIds ? companyStoreIds.size : 'none',
      companyScope: activeCompanyIds ? activeCompanyIds.size : 'all',
    });
    return _scoped;
  }, [deliveries, selectedDate, selectedDriverId, isDispatcher, isStoreOwnerViewer, currentUser, isSnapshotModeActive, snapshotData, driversList, soStoreScopeIds, companyStoreIds, activeCompanyIds]);

  // ── Next-delivery flag self-heal (owner report Oct 30 2026) ────────────────
  // The owner's route lost its next stop after switching to another driver and
  // editing THEIR route. v15 fixed the optimizer write path; this guard makes the
  // symptom impossible regardless of which writer is at fault: whenever the viewed
  // route has NO next stop while it still has active work, the flag is restored
  // (accepted stop, non-pending, lowest stop_order). Throttled per driver+date so
  // it costs nothing on a healthy route, and it never touches a finished route.
  const _nextGuardRef = useRef(new Map());
  useEffect(() => {
    const _targetDriver = selectedDriverId && selectedDriverId !== 'all'
      ? selectedDriverId
      : currentUser?.id;
    if (!_targetDriver || !Array.isArray(deliveries) || deliveries.length === 0) return;
    // OWNER RULE (Nov 23 2026): a dispatcher (store) device never sets the next
    // stop, so it must not run the restoring guard either — that was the churn.
    if (!((currentUser?.app_roles || []).includes('driver') || (currentUser?.app_roles || []).includes('admin'))) return;
    const _guardDate = format(selectedDate, 'yyyy-MM-dd');
    const _guardKey = `${_targetDriver}:${_guardDate}`;
    const _lastRun = _nextGuardRef.current.get(_guardKey) || 0;
    if (Date.now() - _lastRun < 45000) return;
    _nextGuardRef.current.set(_guardKey, Date.now());
    import('@/components/utils/nextDeliveryGuard')
      .then(({ ensureRouteHasNextStop }) => ensureRouteHasNextStop({
        driverId: _targetDriver,
        deliveryDate: _guardDate,
        deliveries,
        source: 'dashboard',
      }))
      .catch(() => {});
  }, [deliveries, selectedDate, selectedDriverId, currentUser?.id, currentUser?.app_roles]);

  // Sort-key fingerprint cache — only re-sort when sort-relevant fields change.
  const _dwsoSortKeyRef   = useRef('');
  const _dwsoCachedResult = useRef([]);
  // Bumped when a routeDisplayOrderLock releases (routeOptimizationComplete or
  // 95s TTL) — forces the memo below to recompute. Without it the last render
  // that ran INSIDE the lock window caches the frozen card order, and because
  // the sort fingerprint is unchanged after release, the memo early-returns
  // and the clicking device keeps showing the pre-action order forever.
  const [_orderLockVersion, setOrderLockVersion] = useState(0);
  // OWNER REPORT (Dec 29 2026): a date switch painted the new date's stops and then
  // wiped them a second later, only recovering on a WS upsert or a manual refresh.
  // Both date-scoped full replacements below are built from the `deliveries` COPY
  // captured when their effect was registered; for a date the owner has just
  // switched TO, that copy does not contain the stops yet, so the replacement's
  // base was empty and a partial local read deleted them. Always merge against the
  // live state (AppDataContext mirrors it on window.__appDeliveries every render).
  const _liveDeliveriesForMerge = (captured) => {
    try {
      if (typeof window !== 'undefined' && Array.isArray(window.__appDeliveries) && window.__appDeliveries.length > 0) {
        return window.__appDeliveries;
      }
    } catch (_) { /* fall through to the captured copy */ }
    return captured;
  };

  const deliveriesWithStopOrder = useMemo(() => {
    if (!filteredDeliveries || filteredDeliveries.length === 0) {
      _dwsoSortKeyRef.current = '';
      _dwsoCachedResult.current = [];
      return [];
    }

    // Lightweight numeric hash of sort-relevant fields — avoids building a large
    // concatenated string on every memo recompute (O(n) string alloc + join).
    // Uses a simple djb2-style hash over the field values.
    // OWNER REPORT (Nov 25 2026, third time): pressing Start "only moves that stop
    // to the next position" and the rest keep their old order. Root cause found
    // here: the fingerprint used XOR, which is ORDER-INSENSITIVE. A re-optimize
    // hands the SAME set of stop_order numbers to a different set of stops, so the
    // XOR of every value is byte-identical, the memo below early-returns the
    // cached array, and the cards keep serving the pre-optimize order while the
    // map, polylines and ETAs all show the new one. The mix is now additive
    // (djb2), so position matters and any stop_order reassignment changes the key.
    let sortKey = 5381;
    const _mixKey = (v) => { sortKey = (((sortKey << 5) + sortKey) + (v | 0)) | 0; };
    for (let i = 0; i < filteredDeliveries.length; i++) {
      const d = filteredDeliveries[i];
      if (!d) { _mixKey(0); continue; }
      _mixKey(d.id?.length || 0);
      _mixKey(d.status?.charCodeAt(0) || 0);
      _mixKey(Number(d.stop_order) || 0);
      // The next flag decides which card the driver acts on, so it is part of
      // the order too (Start flips it without touching stop_order on a stop that
      // was already accepted).
      _mixKey(d.isNextDelivery ? 7919 : 0);
      _mixKey(d.actual_delivery_time?.length || 0);
      _mixKey(d.delivery_time_eta?.length || 0);
      _mixKey(d.delivery_time_start?.length || 0);
      _mixKey(d.is_cycling_marker ? 1 : 0);
    }
    // The fingerprint MUST include the row count: adding rows (a transfer that
    // moves a pickup and its stops onto the selected date) can hash identically
    // when the mix is XOR-based, and then the cards kept serving the old array
    // while the MAP (which reads filteredDeliveries directly) already showed the
    // new stops. Owner report Nov 11 2026: 4 transferred Kingsway rows drew on
    // the map but stayed absent from the pickup card until another stop was
    // added to the store.
    sortKey = `${String(sortKey)}|${filteredDeliveries.length}`;

    if (sortKey === _dwsoSortKeyRef.current) {
      // Sort order hasn't changed, but the delivery objects themselves may have
      // (e.g. a WebSocket update changed patient_name, COD, or other non-sort fields).
      // Returning the same cached array reference would prevent memoized children
      // (StopCardsSection, MapSection) from re-rendering with the updated data.
      // Instead, build a new array that preserves the cached sort order but swaps in
      // the fresh delivery objects from filteredDeliveries.
      const freshMap = new Map(filteredDeliveries.map(d => [d?.id, d]));
      const refreshed = _dwsoCachedResult.current.map(d =>
        freshMap.has(d?.id) ? { ...freshMap.get(d.id), display_stop_order: d.display_stop_order } : d
      );
      // NEVER drop a row that exists in filteredDeliveries but not in the cached
      // order (new / transferred stops). They are re-sorted by the caller, so
      // appending is safe and keeps every stop reachable from the cards.
      const seenIds = new Set(refreshed.map(d => d?.id));
      filteredDeliveries.forEach((d) => {
        if (d && !seenIds.has(d.id)) refreshed.push(d);
      });
      _dwsoCachedResult.current = refreshed;
      return refreshed;
    }
    _dwsoSortKeyRef.current = sortKey;

    const FINISHED = ['completed', 'failed', 'cancelled'];

    // Group by driver
    const groupedByDriver = {};
    filteredDeliveries.forEach((delivery) => {
      if (!delivery) return;
      const dId = delivery.driver_id || 'unassigned';
      if (!groupedByDriver[dId]) groupedByDriver[dId] = [];
      groupedByDriver[dId].push(delivery);
    });

    const result = [];

    Object.keys(groupedByDriver).forEach((dId) => {
      const stops = groupedByDriver[dId];

      // Partition finished vs incomplete
      const finished   = stops.filter(d => d && FINISHED.includes(d.status));
      const incomplete = stops.filter(d => d && !FINISHED.includes(d.status));

      // Finished: sort by actual_delivery_time ASC — cycling markers follow the same rule
      let sortedFinished = [...finished].sort((a, b) => {
        const ta = a.actual_delivery_time ? new Date(a.actual_delivery_time).getTime() : Number.MAX_SAFE_INTEGER;
        const tb = b.actual_delivery_time ? new Date(b.actual_delivery_time).getTime() : Number.MAX_SAFE_INTEGER;
        if (ta !== tb) return ta - tb;
        return (Number(a.stop_order) || 0) - (Number(b.stop_order) || 0);
      });

      // Incomplete: stop_order only (owner report Dec 23 2026).
      //
      // "even the start button is not resquencing the stop order numbers." The
      // Start button DID re-sequence the route — the client engine wrote 1..33 with
      // the started stop first — but the cards are ordered from THIS list, which
      // still floated every pending stop behind every accepted one before reading
      // stop_order. Each card prints its raw stop_order, so the strip read #1, #9,
      // #25 ... then #2, #3, #4: the numbers looked un-sequenced even when the route
      // was perfectly numbered. This is the same status-outranks-stop_order rule
      // removed from the renumber pass, the card sort and the save sort in w611 —
      // this copy feeds display_stop_order and the card order, so it was the one
      // actually on screen. Status never defines the sequence; the optimizer does.
      let sortedIncomplete = [...incomplete].sort((a, b) => {
        const ao = Number(a.stop_order), bo = Number(b.stop_order);
        const hao = Number.isFinite(ao) && ao > 0;
        const hbo = Number.isFinite(bo) && bo > 0;
        if (hao && hbo) return ao - bo;
        if (hao) return -1;
        if (hbo) return 1;
        // No stop_order: fall back to ETA string
        const ea = a.delivery_time_eta || a.delivery_time_start || '99:99';
        const eb = b.delivery_time_eta || b.delivery_time_start || '99:99';
        return ea.localeCompare(eb);
      });

      // ── Display-order lock: hold the pre-action card order until the optimizer lands ──
      let _lock = _routeOrderLockRef.current;
      // OWNER REPORT (Nov 17 2026): starting an InterStore stop rewrote its
      // stop_order (17 -> 16) but the cards stayed frozen at 15, 17, 16, 18
      // because this lock kept holding the pre-action order: the Start path
      // never emitted routeOptimizationComplete, so only the 95s TTL released it.
      // If any locked card's stop_order has changed, the order on screen is
      // stale — drop the lock immediately and let the fresh order through.
      if (_lock && _lock.orders && _lock.driverId === dId
          && stops.some((d) => d && _lock.orders.has(d.id)
            && _lock.orders.get(d.id) !== (Number(d.stop_order) || 0))) {
        _routeOrderLockRef.current = null;
        _lock = null;
      }
      if (_lock && _lock.until > Date.now() && _lock.driverId === dId
          && stops.some((d) => d?.delivery_date === _lock.deliveryDate)) {
        const _lockedIdx = (a, b) => ((_lock.idx.get(a?.id) ?? 1e9) - (_lock.idx.get(b?.id) ?? 1e9));
        sortedFinished = sortedFinished.slice().sort(_lockedIdx);
        sortedIncomplete = sortedIncomplete.slice().sort(_lockedIdx);
      }

      // Merge finished-first then incomplete; assign display_stop_order 1..N sequentially
      const ordered = [...sortedFinished, ...sortedIncomplete];
      let dc = 1;
      ordered.forEach((d) => {
        if (!d) return;
        // Every stop takes its position in the card order, pending included, so the
        // displayed number is always the stop_order the optimizer stamped (owner
        // report Dec 9 2026: pending stops used to skip a number and then fall back
        // to their raw stop_order, which is how a marker card and the card after it
        // both read #18). A pending card still renders no separate badge styling.
        result.push({ ...d, display_stop_order: dc++ });
      });
    });

    _dwsoCachedResult.current = result;
    return result;
  }, [filteredDeliveries, _orderLockVersion]);

  useEffect(() => {
    deliveriesWithStopOrderRef.current = deliveriesWithStopOrder;
  }, [deliveriesWithStopOrder]);

  // ── Route display-order lock listeners ─────────────────────────────────────
  // Actions that trigger an optimistic transition + background optimization
  // dispatch 'routeDisplayOrderLock' BEFORE their optimistic state writes.
  // We snapshot the current card order and hold it until the coordinator
  // reports completion (or TTL) — otherwise each intermediate local state
  // (pending→in_transit flips, ETA re-stamps, freshDeliveries merges) re-sorts
  // the cards 2-3 times before the KITT bar even shows.
  useEffect(() => {
    const lockHandler = (e) => {
      const { driverId, deliveryDate } = e?.detail || {};
      if (!driverId || !deliveryDate) return;
      const ids = (deliveriesWithStopOrderRef.current || [])
        .filter((d) => d && d.driver_id === driverId && d.delivery_date === deliveryDate)
        .map((d) => d.id);
      if (!ids.length) return;
      const idx = new Map();
      ids.forEach((id, i) => idx.set(id, i));
      // Snapshot the stop_order each card had when the lock was taken. The lock
      // exists to hide the 2-3 intermediate re-sorts while an action runs; the
      // moment the REAL stop_order values change it is stale and must release.
      const orders = new Map();
      (deliveriesWithStopOrderRef.current || []).forEach((d) => {
        if (d?.id) orders.set(d.id, Number(d.stop_order) || 0);
      });
      _routeOrderLockRef.current = { driverId, deliveryDate, idx, orders, until: Date.now() + 95000 };
      // TTL guard: if routeOptimizationComplete never fires (optimizer crash),
      // release the lock when it expires and force a fresh re-sort.
      setTimeout(() => {
        if (_routeOrderLockRef.current && _routeOrderLockRef.current.driverId === driverId && _routeOrderLockRef.current.deliveryDate === deliveryDate) {
          _routeOrderLockRef.current = null;
          setOrderLockVersion((v) => v + 1);
        }
      }, 96000);
    };
    const completeHandler = (e) => {
      const lock = _routeOrderLockRef.current;
      if (!lock) return;
      const { driverId } = e?.detail || {};
      if (!driverId || driverId === lock.driverId) {
        _routeOrderLockRef.current = null;
        // Force the sort memo to recompute now that the lock is gone — the
        // fingerprint cache may otherwise keep the frozen order on screen.
        _dwsoSortKeyRef.current = '';
        setOrderLockVersion((v) => v + 1);
      }
    };
    window.addEventListener('routeDisplayOrderLock', lockHandler);
    window.addEventListener('routeOptimizationComplete', completeHandler);
    return () => {
      window.removeEventListener('routeDisplayOrderLock', lockHandler);
      window.removeEventListener('routeOptimizationComplete', completeHandler);
    };
  }, []);

  const stats = useMemo(() => {
    let rd = filteredDeliveries || [];
    if ((isDispatcher || isStoreOwnerViewer) && !isAdmin && currentUser?.store_ids) { const ds = new Set((isStoreOwnerViewer && soStoreScopeIds) ? soStoreScopeIds : currentUser.store_ids); rd = rd.filter((d) => d && ds.has(d.store_id)); }
    // ISD/ISP detection goes through getDeliveryTypeFlags so an inter-store leg
    // whose delivery_id was rewritten still counts as a delivery, not a pickup.
    const isISD=(d)=>getDeliveryTypeFlags(d).isISD;
    const isISP=(d)=>getDeliveryTypeFlags(d).isISP;
    // sd = patient deliveries + ISD (count as deliveries); ap = store pickups + ISP (count as pickups)
    const sd=rd.filter((d)=>d&&!d.is_cycling_marker&&(d.patient_id||isISD(d))); const ap=rd.filter((d)=>d&&!d.is_cycling_marker&&!d.patient_id&&!isISD(d));
    if (!Array.isArray(sd)) return {total:0,inTransit:0,pending:0,enRoute:0,completed:0,failed:0,returned:0,totalDrivers:0,inTransitDrivers:0,completedDrivers:0,totalPickups:0,completedPickups:0};
    const pm=new Map((patients||[]).filter((p)=>p&&p.id).map((p)=>[p.id,p]));
    const isRtn=(d)=>d&&d.status==='completed'&&(pm.get(d.patient_id)?.address||'').toUpperCase().includes('(RTN)');
    // OWNER REPORT (Dec 14 2026): "total stops on the stats card shows 29 but the
    // number of stops I see for him on the driver legend shows 30 ... the stats on
    // the stats card is missing the canceled paid pickup at Lakeland ridge today."
    // An AFTER-HOURS store pickup is paid 1x base (owner rule Nov 7 2026) and the
    // driver legend already counts it, but the card's total only ever added ISP
    // pickups, so a cancelled after-hours pickup (no patient_id, not ISP/ISD) fell
    // through every bucket: not total, not completed, not failed. It now counts
    // exactly like an ISP pickup in every formula below, so the card and the legend
    // agree again.
    const isAH=(d)=>d&&!d.is_cycling_marker&&!d.patient_id&&!isISD(d)&&!isISP(d)&&d.after_hours_pickup===true;
    const total=sd.length+ap.filter((d)=>d&&isISP(d)&&!d.after_hours_pickup).length+ap.filter(isAH).length; /* AH pickups 1x, keep AH deliveries 1x */
    const inTransitIsdIsp=rd.filter((d)=>d&&!d.is_cycling_marker&&(isISD(d)||isISP(d))&&(d.status==='in_transit'||d.status==='en_route')).length;
    const completedIsdIsp=rd.filter((d)=>d&&!d.is_cycling_marker&&(isISD(d)||isISP(d))&&d.status==='completed').length;
    // Fix (Sep 18 2026): ISD stops are ALREADY inside sd (sd = patient_id || ISD), so the
    // old `sd.filter(in_transit) + inTransitIsdIsp` counted every active ISD TWICE (a
    // 4-stop route with one active ISD showed 5 In Progress). Active ISD is now counted
    // exactly once via sd (in_transit, plus the legacy en_route ISD write-bug case);
    // only active ISP is added separately (ISP lives in ap, not sd). The ISD/ISP
    // superscript annotation (inTransitIsdIsp) is unchanged — it's a display count,
    // not part of the arithmetic.
    const activeIsp=rd.filter((d)=>d&&!d.is_cycling_marker&&isISP(d)&&(d.status==='in_transit'||d.status==='en_route')).length;
    const inTransit=sd.filter((d)=>d&&d.status==='in_transit').length+sd.filter((d)=>d&&isISD(d)&&d.status==='en_route').length+activeIsp; const enRoute=ap.filter((d)=>d&&!isISP(d)&&d.status==='en_route').length;
    const completed=sd.filter((d)=>d&&d.status==='completed'&&!isRtn(d)).length+rd.filter((d)=>d&&!d.patient_id&&isISP(d)&&!d.after_hours_pickup&&(d.status==='completed'||d.status==='cancelled')).length+ap.filter((d)=>isAH(d)&&(d.status==='completed'||d.status==='cancelled')).length; /* AH pickups count like ISP */
    const returned=sd.filter(isRtn).length; const failed=sd.filter((d)=>d&&((d.status==='failed'&&!isRtn(d))||(d.status==='cancelled'&&!d.patient_id))).length+ap.filter((d)=>d&&isISP(d)&&d.status==='failed').length+ap.filter((d)=>isAH(d)&&d.status==='failed').length;
    const completedPickups=ap.filter((d)=>d&&!isISP(d)&&(d.status==='completed'||d.status==='cancelled')).length;
    const totalPickups=ap.filter((d)=>d&&!isISP(d)).length;
    const isdIspCount=rd.filter((d)=>d&&!d.is_cycling_marker&&(isISD(d)||isISP(d))).length;
    // OWNER REQUEST (Nov 27 2026): the stats row shows Active/Pending together, so
    // the card needs the pending count too. Same stop population as total: pending
    // patient deliveries (ISD included) plus pending ISP pickups, never cycling
    // markers, and AH pickups excluded the same way total excludes them.
    const pending=sd.filter((d)=>d&&d.status==='pending').length+rd.filter((d)=>d&&!d.is_cycling_marker&&isISP(d)&&d.status==='pending').length+ap.filter((d)=>isAH(d)&&d.status==='pending').length;
    let totalDrivers=0,inTransitDrivers=0,completedDrivers=0;
    if(isDispatcher||isAdmin){const aids=new Set(rd.map((d)=>d?.driver_id).filter(Boolean));totalDrivers=aids.size;inTransitDrivers=new Set(rd.filter((d)=>d&&(d.status==='in_transit'||d.status==='en_route')).map((d)=>d?.driver_id).filter(Boolean)).size;aids.forEach((did)=>{const ds=rd.filter((d)=>d?.driver_id===did);if(ds.some((d)=>d&&d.status==='completed')&&ds.every((d)=>d&&['completed','failed','cancelled'].includes(d.status)))completedDrivers++;});}
    return {total,inTransit,pending,enRoute,activePickupsEnRoute:enRoute,completed,failed,returned,totalDrivers,inTransitDrivers,completedDrivers,totalPickups,completedPickups,isdIspCount,inTransitIsdIsp,completedIsdIsp};
  }, [filteredDeliveries, patients, isDispatcher, currentUserStoreIds, isAdmin]);

  const isDateFinished = useMemo(() => { const tod = startOfDay(new Date()); const sel = startOfDay(selectedDate); if (sel >= tod) return false; return filteredDeliveries.length > 0 && filteredDeliveries.every((d) => d && ['completed','failed','cancelled'].includes(d.status)); }, [selectedDate, filteredDeliveries]);
  // O(1) patient lookup Map — replaces patients.find() in hot paths (isRouteComplete, nextStop, nextStopCoordinates)
  const patientById = useMemo(() => {
    const map = new Map();
    if (patients) for (const p of patients) if (p && p.id) map.set(p.id, p);
    return map;
  }, [patients]);

  const isRouteComplete = useMemo(() => {
    if (!filteredDeliveries || filteredDeliveries.length === 0) return false;
    // CRITICAL: A route is "complete" only when EVERY real stop on it (patient
    // deliveries, pickups, and inter-store ISP/ISD stops) is in a finished state.
    // Previously this only checked patient deliveries — a driver who had finished
    // all patient deliveries but still had an active pickup or inter-store stop
    // in transit was falsely treated as "complete", which engaged the 20km
    // completedRoute maxZoom lock mid-route and prevented zooming back in.
    const routeStops = filteredDeliveries.filter((d) => {
      if (!d) return false;
      if (d.is_cycling_marker) return false;
      if (String(d.delivery_id || '').startsWith('BIK-')) return false;
      return true;
    });
    const isRtn = (d) => !!(d.patient_id && (patientById.get(d.patient_id)?.address || '').toUpperCase().includes('(RTN)'));
    return routeStops.length > 0 && routeStops.every((d) => ['completed','failed','cancelled'].includes(d.status) || isRtn(d));
  }, [filteredDeliveries, patientById]);
  const completedRouteCity = useMemo(() => resolveCompletedRouteCity({ cities, currentUser, selectedCityId: globalFilters.getSelectedCityId() }), [cities, currentUser]);
  // activeDriverIdsOnDate and driversList are declared above filteredDeliveries
  const isDriverDropdownDisabled = useMemo(() => !currentUser || userHasRole(currentUser,'admin') ? false : userHasRole(currentUser,'dispatcher') ? false : !!userHasRole(currentUser,'driver'), [currentUserRoles]);
  const statsCardPositioning = useMemo(() => { const snapshotOffset = isSnapshotModeActive ? 'left-24' : 'left-2'; return (screenWidth / cardWidth) < 2 ? 'absolute top-2 left-1/2 -translate-x-1/2' : `absolute top-2 ${snapshotOffset}`; }, [screenWidth, cardWidth, isSnapshotModeActive]);
  const isStatsCardCentered = useMemo(() => (screenWidth / cardWidth) < 2, [screenWidth, cardWidth]);
  const nextStop = useMemo(() => { if (!isDriver || !currentUser || !filteredDeliveries || filteredDeliveries.length === 0) return null; if (isRouteComplete) return null; const next = filteredDeliveries.find((d) => d && d.isNextDelivery === true && d.driver_id === currentUser.id && d.status !== 'pending' && !['completed','failed','cancelled'].includes(d.status)); if (next) return next; const unf = filteredDeliveries.filter((d) => d && d.driver_id === currentUser.id && !['completed','failed','cancelled','pending'].includes(d.status)); if (!unf.length) return null; return [...unf].sort((a, b) => a.stop_order && b.stop_order ? a.stop_order - b.stop_order : (a.delivery_time_start || '').localeCompare(b.delivery_time_start || ''))[0]; }, [isDriver, filteredDeliveries, currentUserId, isRouteComplete]);
  const nextStopCoordinates = useMemo(() => { if (!nextStop) return null; if (nextStop.is_cycling_marker && nextStop.cycling_latitude && nextStop.cycling_longitude) return { lat: nextStop.cycling_latitude, lon: nextStop.cycling_longitude }; if (nextStop.patient_id) { const p = patientById.get(nextStop.patient_id); if (p?.latitude && p?.longitude) return { lat: p.latitude, lon: p.longitude }; } else if (isInterStoreDelivery(nextStop.delivery_id)) { const isl = getInterStoreLocationSync(nextStop.delivery_id); if (isl?.store_latitude && isl?.store_longitude) return { lat: isl.store_latitude, lon: isl.store_longitude }; const s = stores.find((s) => s && s.id === nextStop.store_id); if (s?.latitude && s?.longitude) return { lat: s.latitude, lon: s.longitude }; } else if (nextStop.store_id) { const s = stores.find((s) => s && s.id === nextStop.store_id); if (s?.latitude && s?.longitude) return { lat: s.latitude, lon: s.longitude }; } return null; }, [nextStop, patientById, stores]);
  useEffect(() => { nextStopCoordinatesRef.current = nextStopCoordinates; }, [nextStopCoordinates]);

  const {
    immersiveHidden,
    isDriverMoving,
    isOverrideActive: immersiveOverrideActive,
    forceShowUI,
  } = useImmersiveMode({
    isDriver,
    isMobile,
    driverLocation,
    nextStopLocation: nextStopCoordinates,
    // Primary device guard: immersive mode should only run on the driver's primary device.
    // isPrimaryDevice resolves to true when: (a) no DB record exists (unregistered = assume primary),
    // or (b) the DB record has is_primary_tracker !== false and status !== 'inactive'.
    // isAdmin must NOT be a disqualifier — admin-drivers must still get immersive mode.
    enabled: isDriver && isMobile && isPrimaryDevice,
  });

  useEffect(() => { immersiveHiddenRef.current = immersiveHidden; }, [immersiveHidden]);

  // Re-fit the map bounds whenever immersive mode activates or deactivates.
  // The padding changes significantly between modes (stats card + stop cards
  // appear/disappear), so markers would otherwise be off-center or hidden
  // behind UI that just slid in/out. We clear mapUserUnlockedRef so the
  // mapViewTrigger effect doesn't bail — this is an intentional programmatic
  // re-fit, not a passive one that should respect a prior manual pan/zoom.
  // The ref-sync effect above runs first (same commit cycle), so
  // immersiveHiddenRef.current is already updated by the time the trigger
  // effect reads it for padding calculation.
  const prevImmersiveForFitRef = useRef(immersiveHidden);
  useEffect(() => {
    if (prevImmersiveForFitRef.current === immersiveHidden) return;
    prevImmersiveForFitRef.current = immersiveHidden;
    // Don't re-fit if there's no map phase yet (initial mount).
    if (mapViewPhaseRef.current === 0) return;
    // Suppress immersive re-fit shortly after an explicit FAB tap (goPhase).
    // The immersive toggle debounce (3s in useImmersiveMode) may fire within
    // seconds of the FAB tap, which would trigger this effect and fire a
    // second fitBounds with immersive padding — the bounce bug. We still
    // update prevImmersiveForFitRef above so we acknowledge the state change;
    // the next GPS tick will naturally re-fit with the correct padding.
    if ((window._suppressMapRepositionUntil || 0) > Date.now()) return;
    // CRITICAL: If the user has manually unlocked the map by panning/zooming,
    // do NOT clear the free-pan flag and do NOT re-fit. The user has explicitly
    // taken control of the map — an immersive mode toggle (which happens on a
    // 3-second debounce from GPS motion detection) must not override that.
    // This fixes two bugs:
    //   1. Map re-locking after user pan/zoom (FAB shows unlocked but map snaps back)
    //   2. Padding changing to immersive after user tapped FAB while not in immersive mode
    if (mapUserUnlockedRef.current) return;
    mapUserUnlockedRef.current = false;
    // BUG FIX: Do NOT stamp _lastProgrammaticMapMove here — the actual map move
    // (setMapViewTrigger below) doesn't happen until 350ms later, and Leaflet's
    // fitBounds animation fires moveend ~900ms after THAT. Stamping now meant the
    // stableOnMapInteraction guard in MapSection.jsx (`timeSinceProgrammaticMove
    // < 1200`) could see 350+900=1250ms elapsed — just over the threshold — and
    // misclassify this programmatic re-fit as a real user pan/zoom, incorrectly
    // unlocking the map (mapUserUnlockedRef=true, isMapViewLocked=false) and
    // graying out the FAB even though the phase is still supposed to be locked.
    // The stamp must happen right before the actual trigger fires, same as every
    // other call site in this file (goPhase, REACTIVATE_FAB, etc.).
    // When ENTERING immersive mode, containers slide OUT (padding shrinks) — 350ms is
    // fine because even a partial transition gives us a smaller height, which is the
    // direction we want. When EXITING immersive mode, containers slide back IN
    // (padding grows) — we must wait for the full 500ms CSS transition to complete
    // plus a small buffer, otherwise getMapPadding reads stale/incomplete heights
    // and the map snaps to bounds that don't account for the reappeared containers.
    const isExitingImmersive = !immersiveHidden; // immersiveHidden just became false
    // Reduced from 600ms to 100ms: the stats card uses transform (doesn't affect
    // offsetHeight) and the stop cards use height: 0→undefined (instant, not a CSS
    // transition). The 600ms delay was causing a "double zoom" — the first animation
    // (from a GPS tick just before the immersive transition) would use immersive
    // padding, then the refit at 600ms would queue behind it and fire a second
    // animation with non-immersive padding. With cancelInFlight, the refit cancels
    // any in-flight animation and immediately starts the correct one.
    const delay = isExitingImmersive ? 100 : 350;
    const t = setTimeout(() => {
      lastProgrammaticMapMoveRef.current = Date.now();
      window._lastProgrammaticMapMove = Date.now();
      // Signal that the next shouldFitBounds should cancel any in-flight animation
      window._cancelInFlightNextFit = true;
      setMapViewTrigger((p) => p + 1);
    }, delay);
    return () => clearTimeout(t);
  }, [immersiveHidden]); // eslint-disable-line react-hooks/exhaustive-deps

  // CRITICAL: Read live DOM heights at call-time rather than trusting only the
  // React state set by the ResizeObserver in useStopCardsBaseHeight. The state
  // update is async and can lag behind the DOM by one or more render cycles —
  // if getMapPadding() is called (e.g. the very first fitBounds on page load)
  // before that state has caught up, it silently uses a stale/default height,
  // producing a visibly different (looser) padding than a moment later once
  // the state updates and something re-triggers the fit. Reading the DOM
  // directly here means the FIRST call already gets the real height.
  const getMapPadding = useCallback((isImmersiveModeOn = false) => {
    // Guard: immersive mode only exists on mobile. Even if immersiveHiddenRef
    // is somehow true on a non-mobile device (debounce race, stale ref, etc.),
    // never pass isImmersiveModeOn=true to buildMapPadding for desktop.
    const effectiveImmersive = isMobile && isImmersiveModeOn;
    const liveStatsHeight = statsContainerRef.current
      ? (statsContainerRef.current.offsetTop || 0) + (statsContainerRef.current.offsetHeight || 0)
      : 0;
    const liveStopCardsHeight = horizontalStopCardsRef.current?.offsetHeight || 0;
    return buildMapPadding({
      isMobile,
      isImmersiveModeOn: effectiveImmersive,
      statsCardHeight: liveStatsHeight || statsContainerBaseHeight || statsCardBaseHeight,
      stopCardsBaseHeight: liveStopCardsHeight || stopCardsBaseHeight,
    });
  }, [isMobile, stopCardsBaseHeight, statsCardBaseHeight, statsContainerBaseHeight]);
  const handleCardInteraction = useCallback((show) => { if (fadeTimeoutRef.current) { clearTimeout(fadeTimeoutRef.current); fadeTimeoutRef.current = null; } setAreCardsVisible(show); if (show && !isExpanded && !isRouteComplete) fadeTimeoutRef.current = setTimeout(() => setAreCardsVisible(false), 3000); }, [isExpanded, isRouteComplete]);
  // Stats card + driver legend stay fully opaque at all times — no auto fade-out.
  const handleStatsPanelInteraction = useCallback(() => {}, []);
  useEffect(() => { setStatsPanelOpacity(1); }, []);
  const handleReoptimizeRouteRef = useRef(null);
  useFabControlEventHandler({ mapViewPhaseRef, isMapViewLockedRef, pendingPhaseRef, mapLockTimeoutRef, mapLockExpiresAtRef, lastProgrammaticMapMoveRef, phaseBeforeBreakRef, mapUserUnlockedRef, lastUserInteractionRef, setMapViewPhase, setIsMapViewLocked, setMapViewTrigger, onOnDutyFromToggle: () => handleReoptimizeRouteRef.current?.() }); const _autoPhaseController = useDispatcherAutoPhaseController({ enabled: isDispatcher && !isAdmin && isDataLoaded && cardsReadyForFAB, currentUser, deliveries, appUsers, stores, selectedDate, selectedStoreId: (() => { const sid = globalFilters.getSelectedStoreId(); return sid && sid !== 'all' ? sid : (currentUser?.store_ids || [])[0]; })(), isFormOverlayOpen: !!(showDeliveryForm || showPatientForm || showOptimizationSettings || showAIAssistant), mapViewPhaseRef, isMapViewLockedRef, pendingPhaseRef, mapLockTimeoutRef, mapLockExpiresAtRef, lastProgrammaticMapMoveRef, mapUserUnlockedRef, setMapViewPhase, setIsMapViewLocked, setMapViewTrigger });
  useLocalPerformanceStats({ currentUser, isDataLoaded, isDispatcher, isAdmin, isDriver, selectedDriverId, filteredDeliveries, patients, appUsers, setPerformanceStats, setIsLoadingPayrollStats });
  const { dailyPolylineCount } = useDashboardPolylineMaintenance({ currentUser, selectedDate, deliveries, isDataLoaded, dataReadyForSelectedDate, isSnapshotModeActive, updateDeliveriesLocally });
  useLiveBreadcrumbsSync({ showBreadcrumbs, showAllDriverMarkers, selectedDriverId, currentUser, selectedDate, appUsers, setBreadcrumbsData });
  useDriverLocationSync({ isDriver, currentUser, appUsers, isMobile, isPrimaryDevice, deliveriesWithStopOrder, patients, stores, mapViewPhaseRef, isMapViewLockedRef, lastProgrammaticMapMoveRef, lastUserInteractionRef, lastProximitySnapTimeRef, stopCardsContainerRef, setMapViewTrigger, setDriverLocation, calculateDistance, locationTracker, pendingPhaseRef, driverLocationRef, selectedDriverId, setMapViewPhase, setIsMapViewLocked, mapUserUnlockedRef });
  useRouteDeviationMonitor({ isDriver, isPrimaryDevice, driverLocation, currentUser, appUsers, deliveries, patients, stores, selectedDate, updateDeliveriesLocally });
  useStopCardsBaseHeight({ horizontalStopCardsRef, selectedCardId, deliveriesWithStopOrder, stopCardsBaseHeight, setStopCardsBaseHeight, statsCardRef, setStatsCardBaseHeight, statsContainerRef, setStatsContainerBaseHeight });

  // Expose stop cards height as CSS variable for GuideAssistant positioning
  useEffect(() => {
    document.documentElement.style.setProperty('--stop-cards-height', `${stopCardsBaseHeight || 0}px`);
    return () => { document.documentElement.style.removeProperty('--stop-cards-height'); };
  }, [stopCardsBaseHeight]);

  // Refs mirror state for the 60s interval — prevents interval teardown on every WS update
  const _intervalDeliveriesRef = useRef(deliveries);
  const _intervalPatientsRef = useRef(patients);
  const _intervalStoresRef = useRef(stores);
  const _intervalCitiesRef = useRef(cities);
  const _intervalAppUsersRef = useRef(appUsers);
  const _intervalDriversRef = useRef(drivers);
  const _intervalShowAllDriverMarkersRef = useRef(showAllDriverMarkers);
  const _intervalShowFormsRef = useRef({ showDeliveryForm, showPatientForm, showOptimizationSettings, showAIAssistant });
  const _intervalSelectedDateRef = useRef(selectedDate);
  useEffect(() => {
    _intervalDeliveriesRef.current = deliveries;
    _intervalPatientsRef.current = patients;
    _intervalStoresRef.current = stores;
    _intervalCitiesRef.current = cities;
    _intervalAppUsersRef.current = appUsers;
    _intervalDriversRef.current = drivers;
    _intervalShowAllDriverMarkersRef.current = showAllDriverMarkers;
    _intervalShowFormsRef.current = { showDeliveryForm, showPatientForm, showOptimizationSettings, showAIAssistant };
    _intervalSelectedDateRef.current = selectedDate;
  });

  useEffect(() => {
    if (!isDataLoaded || !currentUser || !isFiltersReady) return;
    smartRefreshManager.setCurrentUser(currentUser);
    const runPeriodicSmartRefresh = async () => {
      const { showDeliveryForm: _sdf, showPatientForm: _spf, showOptimizationSettings: _sos, showAIAssistant: _sai } = _intervalShowFormsRef.current;
      if (smartRefreshManager.isPaused() || !hasTriggeredPrioritySyncRef.current || _sdf || _spf || _sos || _sai) return;
      const selectedDateStr = format(_intervalSelectedDateRef.current, 'yyyy-MM-dd');if (selectedDateStr !== getEdmDate()) return;const filters = { deliveryFilter: { delivery_date: selectedDateStr } };
      try {
        const updates = await smartRefreshManager.performSmartRefresh({ deliveries: _intervalDeliveriesRef.current, patients: _intervalPatientsRef.current, stores: _intervalStoresRef.current, cities: _intervalCitiesRef.current, appUsers: _intervalAppUsersRef.current, drivers: _intervalDriversRef.current }, filters, false, _intervalShowAllDriverMarkersRef.current, 'Dashboard', _intervalSelectedDateRef.current);
        if (Array.isArray(updates?.deliveries) && updates.deliveries.length > 0 && updateDeliveriesLocally) updateDeliveriesLocally(updates.deliveries, true);
        const appUsersToProcess = updates?.appUsers?.length ? updates.appUsers : appUsers;
        if (appUsersToProcess?.length) driverLocationPoller.processLocationData(currentUser, updates?.deliveries || _intervalDeliveriesRef.current, _intervalDriversRef.current, _intervalStoresRef.current, appUsersToProcess, _intervalSelectedDateRef.current, true, 'Dashboard', _intervalShowAllDriverMarkersRef.current);
      } catch (error) {
        if (error.response?.status === 429 || error.message?.includes('429') || error.message?.includes('Rate limit')) return;
        console.warn('⚠️ [Periodic Refresh] Error:', error.message);
      }
    };
    // ── DELIVERY CATCH-UP CYCLE (Oct 13 2026) ──────────────────────────────
    // The smart refresh never fetches deliveries (only appUsers/cities/stores),
    // so a failed boot priority pass left today's stops stale until a manual
    // pull. This catch-up runs on the same 60s heartbeat: loadPriorityData's
    // 5-min freshness guard makes it a NO-OP whenever data is fresh (including
    // when live WebSocket events are flowing — see the freshness listener
    // below), and a single delta attempt per tick when stale. On success the
    // merged IDB date slice is pushed to the UI.
    let _catchUpInFlight = false;
    const runBootDataCatchUp = async () => {
      try {
        const dateStr = format(_intervalSelectedDateRef.current, 'yyyy-MM-dd');
        if (dateStr !== getEdmDate()) return; // catch-up only guards TODAY's view
        const { showDeliveryForm: _cf, showPatientForm: _pf, showOptimizationSettings: _of, showAIAssistant: _af } = _intervalShowFormsRef.current;
        if (_cf || _pf || _of || _af) return; // never fight an open form for state
        if (smartRefreshManager.isPaused()) return; // actions own the sync plane while paused
        if (_catchUpInFlight) return;
        _catchUpInFlight = true;
        const { loadPriorityDataWithRetry, applyPrioritySyncResultToUI } = await import('@/components/utils/offlineSync');
        const { isSecondaryOwnerInstance } = await import('@/components/utils/deviceManager');
        const secondary = await isSecondaryOwnerInstance(currentUser).catch(() => false);
        const selectedCityId = globalFilters.getSelectedCityId();
        const cityIdForCatchUp = selectedCityId && selectedCityId !== 'all' && selectedCityId !== 'waiting-for-selection' ? selectedCityId : null;
        // maxAttempts 1: the 60s heartbeat IS the retry cadence. No tight loops.
        const res = await loadPriorityDataWithRetry(dateStr, cityIdForCatchUp, secondary ? { skipFutureDates: true } : {}, { maxAttempts: 1 });
        if (res?.success) await applyPrioritySyncResultToUI(dateStr, res, 'dashboardCatchUp');
      } catch (_) { /* next tick retries */ } finally { _catchUpInFlight = false; }
    };
    // Real-time WS delivery events for today = the UI is live: stamp the boot
    // priority data fresh so the catch-up cycle doesn't burn quota on redundant
    // delta pulls while WebSockets are healthy. Stamp ages out 5 min after the
    // last WS event, re-arming the delta catch-up (WS-gap self-heal).
    const handleRealtimeFreshnessStamp = (e) => {
      try {
        const d = e?.detail || {};
        if (d.fromRealtime !== true) return;
        const todayStr = getEdmDate();
        if (d.deliveryDate && d.deliveryDate === todayStr) {
          import('@/components/utils/offlineSync').then(({ markBootDataFresh }) => markBootDataFresh(todayStr)).catch(() => {});
        }
      } catch (_) {}
    };
    window.addEventListener('deliveriesUpdated', handleRealtimeFreshnessStamp);
    const initialDelay = setTimeout(() => {if (format(_intervalSelectedDateRef.current, 'yyyy-MM-dd') !== getEdmDate()) return;runPeriodicSmartRefresh();runBootDataCatchUp();if (smartRefreshManager?.checkHeartbeatAndSync) smartRefreshManager.checkHeartbeatAndSync();}, 90000);
    // 60s SmartRefresh heartbeat — the lightweight delta-poll that keeps the
    // dashboard fresh between WebSocket events. The heavy PullToSync
    // auto-dispatch was removed to stop redundant 7-call bursts that bypassed
    // the freshness guard and triggered 429 cascades. Manual pull-to-sync
    // remains available to the user via the pull gesture.
    const interval = setInterval(async () => {
      runPeriodicSmartRefresh();
      runBootDataCatchUp();
      if (smartRefreshManager?.checkHeartbeatAndSync) smartRefreshManager.checkHeartbeatAndSync();
    }, 60000);
    return () => {clearTimeout(initialDelay);clearInterval(interval);window.removeEventListener('deliveriesUpdated', handleRealtimeFreshnessStamp);};
  }, [isDataLoaded, currentUser?.id, isFiltersReady]);

  // driverLocationsUpdated — merge appUser location data and run the poller.
  // Map re-panning for phase 2/3 is exclusively owned by useDriverLocationSync
  // (syncMobileLocation) which already has the correct minInterval guard.
  // Removing setMapViewTrigger from here eliminates the double-bounce on FAB click.
  useEffect(() => {
    const handleDriverLocationUpdate = (event) => {
      const { appUsers: updatedAppUsers, fromPoller, mergeMode } = event.detail || {};
      if (fromPoller || !Array.isArray(updatedAppUsers) || updatedAppUsers.length === 0) return;
      let appUsersToProcess = updatedAppUsers;
      if (mergeMode === 'merge' && appUsers?.length) {
        const updatedMap = new Map(updatedAppUsers.filter((au) => au?.user_id).map((au) => [au.user_id, au]));
        appUsersToProcess = appUsers.map((au) => updatedMap.get(au?.user_id) || au);
        updatedAppUsers.forEach((au) => {if (au?.user_id && !appUsers.some((existing) => existing?.user_id === au.user_id)) appUsersToProcess.push(au);});
      }
      driverLocationPoller.processLocationData(currentUser, deliveries, drivers, stores, appUsersToProcess, selectedDate, true, 'Dashboard', showAllDriverMarkers || selectedDriverId === 'all');
    };
    window.addEventListener('driverLocationsUpdated', handleDriverLocationUpdate);
    return () => window.removeEventListener('driverLocationsUpdated', handleDriverLocationUpdate);
  }, [currentUserId, deliveries, drivers, stores, selectedDate, showAllDriverMarkers, appUsers, selectedDriverId]);

  // Track other drivers' locations via poller (for all-drivers mode or when checkbox is checked)
  // CRITICAL: Initialize poller once on mount
  useEffect(() => {
    if (!isDataLoaded || !currentUser) {
      return;
    }

    driverLocationPoller.start(() => {

      // Callback provided for future use
    }, currentUser);const unsubscribe = driverLocationPoller.subscribe((locations) => {if (!locations || !Array.isArray(locations)) return; // CRITICAL: On mobile with active GPS tracking, filter out self marker (blue dot shows instead)
        // On all other devices/scenarios, show the shared marker
        const shouldFilterSelf = isMobile && isDriver;const filteredLocations = shouldFilterSelf ? locations.filter((loc) => {if (loc._isSelf === true) {return false;}return true;}) : locations;setAllDriverLocations(filteredLocations);});

    return () => {
      unsubscribe();
      driverLocationPoller.stop();
    };
  }, [isDataLoaded, currentUser?.id, currentUser?.user_id, isMobile, isDriver]);

  const completedRouteNotificationsRef = useRef(new Set());
  useEffect(() => {
    const driverId = currentUser && (selectedDriverId !== 'all' ? selectedDriverId : currentUser.id),deliveryDate = format(selectedDate, 'yyyy-MM-dd'),key = `${driverId}:${deliveryDate}`;
    if (!currentUser || !isRouteComplete || !driverId || completedRouteNotificationsRef.current.has(key)) return;
    completedRouteNotificationsRef.current.add(key);
    window.dispatchEvent(new CustomEvent('routeShiftCompleted', { detail: { driverId, deliveryDate } }));
  }, [currentUser?.id, isRouteComplete, selectedDriverId, selectedDate]);

  // Completed route → overview: keep the FAB on Phase 1 (and lock the map to
  // the 30km overview) on load/refresh whenever the route is finished. Re-syncs
  // the ref so the Phase-1 case-of-mapViewTrigger can read the live value.
  useEffect(() => { isRouteCompleteRef.current = !!isRouteComplete; }, [isRouteComplete]);
  useEffect(() => {
    if (!isRouteComplete || !completedRouteCity) return;
    if (mapViewPhaseRef.current === 1 && !mapLockTimeoutRef.current) return;
    window.dispatchEvent(new CustomEvent('routeFinishedResetToPhase1'));
  }, [isRouteComplete, completedRouteCity]);
  useEffect(() => {
    if (!currentUser || !selectedDriverId) {
      setCurrentToNextPolyline(null);
      return;
    }
    const todayStr = getEdmDate();
    const selectedDateStr = format(selectedDate, 'yyyy-MM-dd');
    if (todayStr !== selectedDateStr) {
      setCurrentToNextPolyline(null);
      return;
    }
    const driverIdToFetch = selectedDriverId !== 'all' ? selectedDriverId : currentUser?.id;
    if (!driverIdToFetch) {
      setCurrentToNextPolyline(null);
      return;
    }

    const fetchPolyline = async () => {
      try {
        const driverDeliveries = filteredDeliveries.filter((d) => d && d.driver_id === driverIdToFetch);
        const driver = appUsers.find((u) => u && u.user_id === driverIdToFetch);

        // CRITICAL: Only fetch polyline if driver is on_duty with location tracking enabled
        // Hide polyline when driver is on break
        if (!driver || driver.driver_status === 'on_break' || driver.driver_status !== 'on_duty' || driver.location_tracking_enabled !== true) {
          setCurrentToNextPolyline(null);
          return;
        }

        const segment = determinePolylineSegment(driverDeliveries, driver, patients, stores);

        if (segment) {
          const polyline = await fetchPolylineForSegment(
            segment.originLat,
            segment.originLon,
            segment.destLat,
            segment.destLon
          );

          setCurrentToNextPolyline(Array.isArray(polyline) && polyline.length > 1 ? polyline : null);
        } else {
          setCurrentToNextPolyline(null);
        }
      } catch (error) {
        console.error('❌ [Polyline] Error:', error);
        setCurrentToNextPolyline(null);
      }
    };

    // Only set up periodic fetch if we actually have active deliveries
    const hasActiveDeliveries = filteredDeliveries.some((d) =>
    d && !['completed', 'failed', 'cancelled'].includes(d.status)
    );

    if (!hasActiveDeliveries) {
      setCurrentToNextPolyline(null);
      return; // Don't fetch polylines if no active deliveries
    }

    fetchPolyline();

    const handlePolylineUpdated = () => { fetchPolyline(); };
    // Also re-fetch when the selected driver goes on_duty (status change broadcasts this event)
    const handleDriverStatusChanged = (event) => {
      const { userId, newStatus } = event?.detail || {};
      if (newStatus !== 'on_duty') return;
      if (userId && userId !== driverIdToFetch) return;
      setTimeout(fetchPolyline, 1500);
    };
    window.addEventListener('routeReordered', handlePolylineUpdated);
    window.addEventListener('driverStatusChanged', handleDriverStatusChanged);

    return () => {
      window.removeEventListener('routeReordered', handlePolylineUpdated);
      window.removeEventListener('driverStatusChanged', handleDriverStatusChanged);
    };
  }, [currentUser?.id, selectedDriverId, selectedDate, filteredDeliveries, patients, stores, appUsers]);

  // ── Route finished: reset FAB to Phase 1 ──────────────────────────────────
  // When the driver completes/fails/cancels their final stop, switch the map
  // cycle FAB to Phase 1 (overview) so they see the full route instead of being
  // zoomed into a completed stop. Phase 1 is unlocked auto-follow mode.
  useEffect(() => {
    const onRouteFinished = () => {
      if (mapLockTimeoutRef.current) { clearTimeout(mapLockTimeoutRef.current); mapLockTimeoutRef.current = null; }
      mapLockExpiresAtRef.current = null;
      mapUserUnlockedRef.current = false;
      window._userMapControlUntil = 0;
      mapViewPhaseRef.current = 1;
      isMapViewLockedRef.current = true;
      pendingPhaseRef.current = 1;
      setMapViewPhase(1);
      setIsMapViewLocked(true);
      lastProgrammaticMapMoveRef.current = Date.now();
      window._lastProgrammaticMapMove = Date.now();
      window._cancelInFlightNextFit = true;
      window._suppressMapRepositionUntil = Date.now() + 1500;
      setMapViewTrigger((p) => p + 1);
      if (currentUser?.id && (!isAdmin || selectedDriverIdRef.current === currentUser.id)) saveSetting(currentUser.id, 'fab_map_cycle_phase', 1);
      // Unlock after 500ms so the overview fits bounds, then lets the driver pan freely
      const exp = Date.now() + 500;
      mapLockExpiresAtRef.current = exp;
      mapLockTimeoutRef.current = setTimeout(() => {
        if (mapLockExpiresAtRef.current === exp) {
          isMapViewLockedRef.current = false;
          setIsMapViewLocked(false);
          mapLockExpiresAtRef.current = null;
          mapLockTimeoutRef.current = null;
        }
      }, 500);
    };
    window.addEventListener('routeFinishedResetToPhase1', onRouteFinished);
    return () => window.removeEventListener('routeFinishedResetToPhase1', onRouteFinished);
  }, [currentUser?.id]);

  useEffect(() => {
    if (!currentUser || !userHasRole(currentUser, 'driver') || showAIAssistant || !isAIEnabled) {
      return;
    }

    const checkAlerts = async () => {
      try {
        if (!filteredDeliveries || !Array.isArray(filteredDeliveries)) {// Defensive check
          setHasUnreadAIAlerts(false);
          return;
        }

        const activeDeliveries = filteredDeliveries.filter((d) => {
          if (!d) return false; // Defensive check
          return !['completed', 'failed', 'cancelled'].includes(d.status);
        });

        if (activeDeliveries.length === 0) {
          setHasUnreadAIAlerts(false);
          return;
        }

        const now = new Date();
        const currentTime = format(now, 'HH:mm');

        const urgentCount = activeDeliveries.filter((d) => {
          if (!d || !d.delivery_time_end) return false; // Defensive check
          try {
            const [hours, minutes] = currentTime.split(':').map(Number);
            const [endHours, endMinutes] = d.delivery_time_end.split(':').map(Number);
            const currentTotalMinutes = hours * 60 + minutes;
            const endTotalMinutes = endHours * 60 + endMinutes;
            const remaining = endTotalMinutes - currentTotalMinutes;
            return remaining > 0 && remaining <= 45;
          } catch (error) {
            // Handle cases where delivery_time_end might be malformed
            console.warn("Invalid delivery_time_end for AI alert check:", d.delivery_time_end, error);
            return false;
          }
        }).length;

        if (urgentCount > 0) {
          setHasUnreadAIAlerts(true);
        } else {
          setHasUnreadAIAlerts(false);
        }
      } catch (error) {
        console.error('Error checking AI alerts:', error);
      }
    };

    checkAlerts();

    const interval = setInterval(checkAlerts, 10 * 60 * 1000);

    return () => clearInterval(interval);
  }, [currentUserId, filteredDeliveries, showAIAssistant, isAIEnabled]);

  useEffect(() => {
    if (showAIAssistant) {
      setHasUnreadAIAlerts(false);
    }
  }, [showAIAssistant]);

  useEffect(() => {
    const isAnyFormOpen = showDeliveryForm || showPatientForm || showOptimizationSettings || showAIAssistant;
    if (setIsFormOverlayOpen) {
      setIsFormOverlayOpen(isAnyFormOpen);
    }
    // Same instant, direct store: the map-cycle FAB hides and comes back with the
    // form itself (owner report Dec 3 2026).
    setFormOverlayBlocked(isAnyFormOpen);

    // CRITICAL: Pause smart refresh when ANY form/overlay is open
    if (isAnyFormOpen) {
      smartRefreshManager.pause();
    } else {
      smartRefreshManager.resume();
    }
  }, [showDeliveryForm, showPatientForm, showOptimizationSettings, showAIAssistant, setIsFormOverlayOpen]);

  /* Map Cycle FAB rules (condensed) */
  // CRITICAL: Read phase and lock state from REFS, not closure values.
  // ── handleMapViewCycle — the ONLY source of phase advancement ────────────
  const handleMapViewCycle = useCallback(() => {
    // OWNER REPORT (Dec 20 2026): "why is the MapCycleFAB not working for the
    // StoreOwner Account user. It is on phase 1 and nothing is happening when I
    // click it." This guard was driver/dispatcher/admin only, so a store owner's
    // click returned here and nothing moved, even though the FAB was painted,
    // enabled and blue. MapSection's immersive tap path already treated a store
    // owner as a legitimate cycler, so the FAB's own handler was the omission.
    // Store owners cycle phases 1/3 (and 2 once they pick a driver with a next
    // stop) like any other store-scoped viewer.
    if (!isDriver && !isDispatcher && !isAdmin && !isStoreOwnerViewer) return;
    if (isDispatcher && !isAdmin && _autoPhaseController) _autoPhaseController.setManualOverride();

    // OWNER REQUEST (Nov 26 2026): north-up must happen FIRST in the click, not on
    // the next 120ms tick after the phase change. Snap the bearing now so the map
    // is already north before this cycle does its pan/zoom work.
    try { if (typeof window.__resetMapNorth === 'function') window.__resetMapNorth(); } catch { /* no window */ }

    // Collapse any open stop card
    setIsExpanded(false);
    setSelectedCardId(null);
    cardExpandedAtRef.current = null;
    setAreCardsVisible(false);

    // CRITICAL: FAB was tapped intentionally — always clear free-pan mode so the
    // state machine below can advance/re-lock normally. goPhase() also clears it,
    // but we need it cleared BEFORE the isCurrentlyLocked checks run.
    mapUserUnlockedRef.current = false;

    const phase = mapViewPhaseRef.current;
    const lockExpired = !mapLockExpiresAtRef.current || mapLockExpiresAtRef.current <= Date.now();

    const goPhase = (nextPhase, shouldLock, unlockMs = null) => {
      if (mapLockTimeoutRef.current) { clearTimeout(mapLockTimeoutRef.current); mapLockTimeoutRef.current = null; }
      mapLockExpiresAtRef.current = null;
      // CRITICAL: Whenever goPhase fires for a real cycle advance, clear the free-pan flag.
      // This means the driver explicitly tapped the FAB — re-enable auto phase follow.
      mapUserUnlockedRef.current = false;
      // FAB click = explicit consent to reposition — clear the pan lock so fitBounds fires.
      window._userMapControlUntil = 0;
      if (nextPhase === 1) { lastUserInteractionRef.current = Date.now(); }
      mapViewPhaseRef.current = nextPhase;
      isMapViewLockedRef.current = shouldLock;
      pendingPhaseRef.current = nextPhase;
      setMapViewPhase(nextPhase);
      setIsMapViewLocked(shouldLock);
      lastProgrammaticMapMoveRef.current = Date.now();
      window._lastProgrammaticMapMove = Date.now();
      // FAB click = explicit user action — cancel any in-flight animation
      // so the new phase's fitBounds fires immediately instead of queuing
      window._cancelInFlightNextFit = true;
      // Unified suppression lock after a FAB tap: useDriverLocationSync GPS/WS/watchdog
      // handlers AND the immersive re-fit effect both guard on this flag, so the next GPS tick
      // or a pending immersive toggle can't fire a second fitBounds and bounce the view.
      window._suppressMapRepositionUntil = Date.now() + 1500;
      setMapViewTrigger((p) => p + 1);
      // OWNER SPEC (Dec 25 2026): "I need the FAB to be able to cycle like it would
      // if on a live route, using the simulated drivers marker as the live drivers
      // marker." The replay marker layer owns the camera in phases 2 and 3, so it is
      // told about the switch on the tap itself rather than waiting for a tick.
      try { window.__fabPhase = nextPhase; } catch { /* no window */ }
      try { window.dispatchEvent(new CustomEvent('fab-phase-changed', { detail: { phase: nextPhase } })); } catch { /* cosmetic */ }
      if (currentUser?.id && (!isAdmin || selectedDriverId === currentUser.id)) saveSetting(currentUser.id, 'fab_map_cycle_phase', nextPhase);
      setTimeout(() => { setAreCardsVisible(true); centerNextDeliveryCard(deliveriesWithStopOrder); }, 500);
      if (unlockMs != null) {
        const exp = Date.now() + unlockMs;
        mapLockExpiresAtRef.current = exp;
        mapLockTimeoutRef.current = setTimeout(() => {
          if (mapLockExpiresAtRef.current === exp) {
            isMapViewLockedRef.current = false; setIsMapViewLocked(false);
            mapLockExpiresAtRef.current = null; mapLockTimeoutRef.current = null;
          }
        }, unlockMs);
      }
    };

    // Phase availability checks — always read from refs/current values, never stale closures
    const tgtId = selectedDriverId !== 'all' ? selectedDriverId : (isDriver ? currentUser?.id : null);
    const tgtAppUser = tgtId ? appUsers.find((au) => au?.user_id === tgtId) : null;
    const tgtOffDuty = tgtAppUser ? tgtAppUser.driver_status === 'off_duty' : false;
    const p2HasStop = !tgtOffDuty && (tgtId
    ? deliveriesWithStopOrder.some((d) => d && d.driver_id === tgtId && d.isNextDelivery && !['completed', 'failed', 'cancelled', 'pending'].includes(d.status))
      : false);
    /**
     * OWNER REPORT (Dec 25 2026): "when I am in Route Replay all I can do is activate
     * MapCycleFAB Phase 1. I need the FAB to be able to cycle like it would if on a
     * live route, using the simulated drivers marker as the live drivers marker."
     *
     * w727 patched the wrong copy: createHandleMapViewCycle in
     * components/dashboard/handleMapViewCycle.jsx is imported by nothing, while THIS
     * inline handler is the one FABControls wires to the button. So the live rules
     * still decided everything: a replayed day is finished, so phase 2 found no
     * isNextDelivery stop plus live location, phase 3 found no unfinished stop, and
     * every tap fell straight back to phase 1.
     *
     * During a replay the replay supplies both: the interpolated dot IS the driver's
     * marker, so phase 2 is always reachable, and the stop at the replay clock is the
     * stop in play, so phase 3 is too. The marker layer then moves the camera for
     * them (follow / close follow), exactly as it would on a live route.
     */
    const replayNow = (() => {
      try {
        if (getReplayState().active !== true) return false;
        return replayFrame() != null;
      } catch { return false; }
    })();

    const p2Available = replayNow
      ? true
      : (p2HasStop && getFabTargetDriverMapLocation({ selectedDriverId, currentUser, isDriver, appUsers, driverLocation, allDriverLocations, isPrimaryDevice }));
    const _rd = tgtId ? deliveriesWithStopOrder.filter((d) => d && d.driver_id === tgtId) : deliveriesWithStopOrder;
    // Phase 3: any non-finished stop means the route is still active
    const p3Available = replayNow
      ? true
      : (_rd.length === 0 || _rd.some((d) => d && !['completed', 'failed', 'cancelled'].includes(d.status)));
    // Determine if the selected driver has any stops at all
    const _tgtDeliveries = tgtId
      ? deliveriesWithStopOrder.filter((d) => d && d.driver_id === tgtId)
      : deliveriesWithStopOrder;
    const hasAnyStops = _tgtDeliveries.length > 0;

    // Phase 1 lock: 250ms when driver has zero stops (fast unlock, city-center view),
    // 3s when p2 or p3 exist so cycling is meaningful
    const hasAnyPhase = p2Available || p3Available;
    const p1LockMs = (hasAnyPhase || hasAnyStops) ? 3000 : 250;

    // State machine: phases 2/3 re-lock current phase when unlocked; advance only when locked.
    const isCurrentlyLocked = isMapViewLockedRef.current;
    if (phase === 1 && lockExpired)  { goPhase(1, true, p1LockMs); return; }
    if (phase === 1 && !lockExpired) { goPhase(p2Available ? 2 : p3Available ? 3 : 1, true, hasAnyPhase ? null : p1LockMs); return; }
    if (phase === 2 && !isCurrentlyLocked) {
      goPhase(2, true); return; // re-activate (was unlocked by marker click or similar)
    }
    if (phase === 2 && isCurrentlyLocked)  { goPhase(p3Available ? 3 : 1, true, p3Available ? null : p1LockMs); return; }
    if (phase === 3 && !isCurrentlyLocked) {
      goPhase(3, true); return;
    }
    goPhase(1, true, p1LockMs);
  }, [isDriver, isDispatcher, isAdmin, isStoreOwnerViewer, currentUser, deliveriesWithStopOrder,
      selectedDriverId, appUsers, driverLocation, allDriverLocations, isPrimaryDevice]);

  const lastAppliedTriggerRef = useRef(0);

  // ── TURN AUTO-ZOOM controller (owner request Oct 28 2026) ──────────────────
  // One instance for the life of the dashboard: it remembers which corner is
  // being previewed and the decoded leg so Phase 2's per-GPS-tick fits don't
  // re-decode a long polyline every second.
  const turnPreviewRef = useRef(null);
  // Did the LAST phase-2 tick frame a turn? Used to give the zoom back out the
  // same glide as the zoom in (owner request Dec 1 2026).
  const turnPreviewWasActiveRef = useRef(false);
  if (!turnPreviewRef.current) turnPreviewRef.current = createTurnPreviewController();

  // Route deviation instantly disables the turn auto-zoom (owner report Oct 28
  // 2026): the deviation monitor dispatches this the moment the driver is
  // measured off the planned leg, so the map pins back to regular Phase 2 even
  // before the GPS distance gate would trip or the leg gets redrawn.
  useEffect(() => {
    const onDeviation = () => {
      turnPreviewRef.current?.disable('route_deviation');
      console.log('[TurnAutoZoom] disabled — route deviation detected');
    };
    window.addEventListener('routeDeviationDetected', onDeviation);
    return () => window.removeEventListener('routeDeviationDetected', onDeviation);
  }, []);

  useEffect(() => {
    const activePhase = pendingPhaseRef.current;

    // CRITICAL: Only run when mapViewTrigger changes - prevent re-runs from data updates
    if (mapViewTrigger === 0 || mapViewTrigger === lastAppliedTriggerRef.current) return;

    // OWNER SPEC (Dec 25 2026): during a Route Replay the day is finished, so
    // phases 2 and 3 have no live driver location and no incomplete stops to fit -
    // they used to bail out and the FAB could not leave phase 1. Phase 1 still fits
    // the day's route here; phases 2 and 3 hand the camera to the replay marker
    // layer (follow / close follow), so the switch below skips their live fits.
    const replayOn = (() => { try { return getReplayState().active === true; } catch { return false; } })();
    if (mapViewPhaseRef.current === 0) return;

    // Update last applied trigger FIRST
    lastAppliedTriggerRef.current = mapViewTrigger;

    // Check if this trigger should cancel any in-flight map animation
    // (set by the immersive-mode refit effect to avoid double-zoom)
    const _cancelInFlight = window._cancelInFlightNextFit === true;
    if (_cancelInFlight) window._cancelInFlightNextFit = false;

    // BUG FIX: Respect manual pan/zoom. mapUserUnlockedRef is set to true whenever
    // the user manually drags/pinches the map (see USER_MAP_INTERACTION handler),
    // but until now nothing here actually checked it — every passive trigger (GPS
    // ticks, WS driver-location updates, the phase-2/3 watchdog) still forced a
    // fitBounds call, silently snapping the view back seconds after a manual zoom.
    // All legitimate re-fits (FAB tap via goPhase, DONE/BREAK_END, Accept All
    // re-lock, proximity snap) already clear mapUserUnlockedRef.current = false
    // before bumping mapViewTrigger, so this guard only blocks the passive
    // background triggers that shouldn't override a manual pan/zoom.
    if (mapUserUnlockedRef.current) return;

    // CRITICAL: Only skip phase 2 (driver+next-stop) if not a driver or no location.
    // Phase 3 CAN run for dispatchers (shows incomplete stops for their stores).
    // MUST use refs here — this effect runs on every GPS tick via setMapViewTrigger,
    // and setDriverLocation/setAppUsers React state updates may not have committed yet
    // when the effect fires, causing stale driverLocation=null to falsely bail early.
    if (mapViewPhaseRef.current === 2 && !replayOn && !(isDispatcher && !isAdmin || isAdmin && selectedDriverIdRef.current === 'all') && !getFabTargetDriverMapLocation({ selectedDriverId: selectedDriverIdRef.current, currentUser, isDriver, appUsers: appUsersRef.current, driverLocation: driverLocationRef.current, allDriverLocations: allDriverLocationsRef.current, isPrimaryDevice: isPrimaryDeviceRef.current })) {
      return;
    }

    lastProgrammaticMapMoveRef.current = Date.now();
    window._lastProgrammaticMapMove = Date.now();

    // NOTE: Timer is now started in handleMapViewCycle, not here
    // This useEffect only handles map repositioning

    switch (activePhase) {
      case 1: { // "Show All Stops"
        // OWNER REPORT (Dec 26 2026): the phase-1 activation bounced, because this
        // live fit (which cannot see the replay dot or the driver's home) landed
        // first and the replay layer's frame landed second. During a replay the
        // replay layer owns all three phases, so stand the live fit down here the
        // same way phases 2 and 3 already do.
        if (replayOn) break;
        // Completed route → zoom OUT to the city-center overview instead of
        // fitting all (finished) markers. Drivers-only: AppOwners, admins, and
        // dispatchers fall through to the normal fit-all-markers Phase 1 below so
        // they can review completed stops up close, the same as an unfinished route.
        const completedRouteRadiusEligible = isDriver && !isAdmin && !isDispatcher && !isAppOwner(currentUser);
        if (isRouteCompleteRef.current && completedRouteCity && completedRouteRadiusEligible) {
          const radiusBounds = getCityRadiusBounds({ latitude: completedRouteCity.latitude, longitude: completedRouteCity.longitude, radiusKm: COMPLETED_ROUTE_RADIUS_KM });
          const padding = getMapPadding(immersiveHiddenRef.current);
          setShouldFitBounds({ bounds: radiusBounds, options: { ...padding, maxZoom: 18, animate: true } });
          setMapCenter(null);
          setMapZoom(null);
          break;
        }
        const allCoordinates = [];
        let hasStopMarkers = false;
        let hasDriverMarkers = false;
        const todayStr = getEdmDate();
        const selectedDateStr = format(selectedDateRef.current, 'yyyy-MM-dd');
        const isViewingToday = todayStr === selectedDateStr;

        // CRITICAL: Treat "Show All" mode same as "All Drivers" mode for map bounds
        const shouldShowAllMarkersForBounds = selectedDriverIdRef.current === 'all' || showAllDriverMarkersRef.current;

        // 1. DRIVER LOCATION: Include the SELECTED driver's location only if ON DUTY
        if (isViewingToday) {
          const tgtDriverId2 = selectedDriverIdRef.current !== 'all' ? selectedDriverIdRef.current : (isDriver ? currentUser?.id : null);
          const tgtAppUser2 = tgtDriverId2 ? appUsersRef.current.find((au) => au?.user_id === tgtDriverId2) : null;
          const tgtIsOnDuty2 = tgtAppUser2?.driver_status === 'on_duty';
          if (tgtIsOnDuty2) {
            const selectedDriverLoc = getFabTargetDriverMapLocation({ selectedDriverId: selectedDriverIdRef.current, currentUser, isDriver, appUsers: appUsersRef.current, driverLocation: driverLocationRef.current, allDriverLocations: allDriverLocationsRef.current, isPrimaryDevice: isPrimaryDeviceRef.current });
            if (selectedDriverLoc?.latitude && selectedDriverLoc?.longitude) {allCoordinates.push([selectedDriverLoc.latitude, selectedDriverLoc.longitude]);hasDriverMarkers = true;}
          }
        }
        const shouldIncludeBlueDot = isMobile && isDriver && isViewingToday && driverLocationRef.current?.latitude && driverLocationRef.current?.longitude && (selectedDriverId === currentUser?.id || selectedDriverIdRef.current === 'all');

        // 3. Add delivery/pickup markers based on mode FIRST so live-driver detection
        // only considers drivers with actual visible stops — hoisted ABOVE the shared
        // driver-location gate because that gate now needs to know whether OTHER
        // drivers' stops are actually visible in the current view (All Drivers / Show
        // All on a driver-own view still only has the driver's own stops in scope).
        // CRITICAL: When "Show All" is checked OR "All Drivers" selected, show ALL deliveries for date
        let deliveriesToMap = [];

        if (shouldShowAllMarkersForBounds) {
          let allDateDeliveries = deliveriesRef.current.filter((d) => d && d.delivery_date === selectedDateStr);

          if (isDispatcher && !isAdmin) {
            const dispatcherStoreIds = new Set(currentUser?.store_ids || []);
            const driversWithStoreDeliveries = new Set(
              allDateDeliveries
                .filter((d) => d && dispatcherStoreIds.has(d.store_id))
                .map((d) => d.driver_id)
                .filter(Boolean)
            );
            deliveriesToMap = allDateDeliveries.filter((d) => d && driversWithStoreDeliveries.has(d.driver_id));
          } else {
            deliveriesToMap = allDateDeliveries;
          }
        } else {
          deliveriesToMap = deliveriesWithStopOrderRef.current.length > 0 ? deliveriesWithStopOrderRef.current : deliveriesRef.current.filter((d) => d && d.delivery_date === selectedDateStr && (!selectedDriverId || selectedDriverIdRef.current === 'all' || d.driver_id === selectedDriverIdRef.current));
        }

        // 2. SHARED DRIVER LOCATIONS (owner directive, Sep 29 2026): every on-duty
        // driver's GPS dot may only enter Phase 1 bounds in All Drivers mode or Show
        // All mode — never in single-driver mode. The old gate ALSO included them for
        // admins/dispatchers whenever NO specific driver was selected (selectedDriverId
        // ''/null — the store-default state) and for driver-own views where
        // selectedDriverId defaults to 'all' (a driver's map is always their own route
        // even when the selector reads 'all', so the whole city's on-duty dots
        // stretched the fit). Multi-driver stop visibility is derived from
        // deliveriesToMap below — on a driver's own view only their stops are in
        // scope, so shared markers stay out of bounds there.
        const isSpecificDriverSelected = !!selectedDriverIdRef.current && selectedDriverIdRef.current !== 'all';
        const otherDriversHaveStopsInView = (deliveriesToMap || []).some((d) => d && d.driver_id && String(d.driver_id) !== String(currentUser?.id));
        const shouldIncludeSharedLocations =
          !isSpecificDriverSelected &&
          (isDispatcher || isAdmin) &&
          (selectedDriverIdRef.current === 'all' || showAllDriverMarkersRef.current) &&
          otherDriversHaveStopsInView;

        // CRITICAL: Also load from window.__mapDriverLocationMarkers (rendered on map)
        const mapDriverLocationMarkers = window.__mapDriverLocationMarkers || [];

        if (isViewingToday && shouldIncludeSharedLocations) {
          let addedCount = 0;

          // CRITICAL: For dispatchers viewing a single driver, prioritize AppUser data directly
          if (isDispatcher && selectedDriverIdRef.current && selectedDriverIdRef.current !== 'all') {
            const assignedDriverAppUser = appUsersRef.current?.find((au) => au?.user_id === selectedDriverIdRef.current);
            if (assignedDriverAppUser?.driver_status === 'on_duty' && assignedDriverAppUser?.current_latitude && assignedDriverAppUser?.current_longitude) {
              allCoordinates.push([assignedDriverAppUser.current_latitude, assignedDriverAppUser.current_longitude]);
              hasDriverMarkers = true;
              addedCount++;
            }
          }

          // Combine both sources for shared locations
          const allLocationSources = [...(allDriverLocationsRef.current || []), ...mapDriverLocationMarkers];

          // Deduplicate by driver_id
          const uniqueLocations = new Map();
          allLocationSources.forEach((loc) => {
            if (loc?.driver_id && !uniqueLocations.has(loc.driver_id)) {
              uniqueLocations.set(loc.driver_id, loc);
            }
          });

          Array.from(uniqueLocations.values()).forEach((location) => {
            if (!location?.latitude || !location?.longitude || !location?.driver_id) return;
            // CRITICAL: Skip current user's shared marker if live location is available (prioritize GPS)
            const hasLiveLocation = driverLocationRef.current?.latitude && driverLocationRef.current?.longitude && location.driver_id === currentUser?.id;
            if (hasLiveLocation) return;
            // CRITICAL: Skip current user on mobile (blue dot shows instead) - but NOT for dispatchers
            const isCurrentUserLocation = isMobile && !isDispatcher && isPrimaryDeviceRef.current && location.driver_id === currentUser?.id;
            if (isCurrentUserLocation) return;
            // CRITICAL: Skip if this is the assigned driver (already added above for dispatchers)
            if (isDispatcher && selectedDriverIdRef.current && selectedDriverIdRef.current !== 'all' && location.driver_id === selectedDriverIdRef.current) return;
            // CRITICAL: Only include driver location if they are specifically ON DUTY — ignore off_duty/on_break
            const driverAU = appUsersRef.current?.find((au) => au?.user_id === location.driver_id);
            if (driverAU?.driver_status !== 'on_duty') return;
            // CRITICAL: Phase 1 "Show All" mode - include rendered markers in bounds

            // Dispatcher filtering - only active deliveries in dispatcher's stores
            if (isDispatcher && !isAdmin) {
              const dispatcherStoreIds = new Set((currentUser?.store_ids || []).map((id) => String(id)));
              const _fin = ['completed', 'failed', 'cancelled'];
              const hasActive = deliveriesRef.current.some((d) =>
              d && d.delivery_date === selectedDateStr &&
              d.driver_id === location.driver_id &&
              dispatcherStoreIds.has(String(d.store_id)) && !_fin.includes(d.status)
              );
              if (!hasActive) {
                return;
              }
            }

            allCoordinates.push([location.latitude, location.longitude]);
            hasDriverMarkers = true;
            addedCount++;
          });
        }

        let coordsAdded = 0;
        // CRITICAL: Set hasStopMarkers from React state first — window.__mapDeliveryMarkers
        // is populated by the map component AFTER rendering, so it may be empty when this
        // effect fires immediately after a trigger. Reading from React state prevents the
        // ghost bounce to city/home centering caused by stale window globals.
        const stateHasStops = (deliveriesToMap || []).some((d) => {
          if (!d) return false;
          if (d.patient_id) return patientsRef.current?.some((p) => p?.id === d.patient_id && p.latitude && p.longitude);
          return storesRef.current?.some((s) => s?.id === d.store_id && s.latitude && s.longitude);
        });
        if (stateHasStops) hasStopMarkers = true;
        // Add coordinates from window markers (rendered positions) — supplemental
        const windowMarkers = [...(window.__mapDeliveryMarkers || []), ...(window.__mapPickupMarkers || [])];
        if (windowMarkers.length > 0) {
          windowMarkers.forEach((marker) => {
            if (!marker?.latitude || !marker?.longitude) return;
            allCoordinates.push([marker.latitude, marker.longitude]);
            hasStopMarkers = true;
            coordsAdded++;
          });
        } else if (stateHasStops) {
          // Window markers not yet rendered — build coords from React state as fallback
          (deliveriesToMap || []).forEach((d) => {
            if (!d) return;
            if (d.patient_id) {
              const p = patientsRef.current?.find((p) => p?.id === d.patient_id);
              if (p?.latitude && p?.longitude) { allCoordinates.push([p.latitude, p.longitude]); coordsAdded++; }
            } else if (d.store_id) {
              const s = storesRef.current?.find((s) => s?.id === d.store_id);
              if (s?.latitude && s?.longitude) { allCoordinates.push([s.latitude, s.longitude]); coordsAdded++; }
            }
          });
        }

        // 4. STORE (PICKUP ORIGIN) LOCATIONS: include stores that have an ACTUAL
        // store-pickup stop in the current view — i.e. deliveries with NO patient_id
        // that aren't an ISP/ISD interstore leg (getDeliveryTypeFlags().isStorePickup).
        //
        // BUG FIX (Sep 8 2026, Erin's Phase 1 bounds): previously this unioned
        // store_id from EVERY delivery in view, including normal patient deliveries
        // and ISP/ISD interstore legs that merely CARRY a store_id for backend
        // routing/billing (e.g. an ISP pickup's store_id is its destination store,
        // not a location the driver visits on this leg — the actual visible stop is
        // the ISP's own virtual-patient coordinates, added via appendStopCoordinates/
        // getVisibleHomeMarkersForBounds elsewhere). That destination store can be
        // anywhere in the city, so its coordinates silently entered the fitBounds
        // calculation with no corresponding rendered marker — the bounds box would
        // stretch toward it, pushing the driver's real, visible stop cluster off to
        // one side of the viewport with empty space (and the fixed map-center
        // crosshair) on the other. Only true store-pickup deliveries (no patient_id,
        // not ISP/ISD) actually place a rendered pickup pin at their store_id's
        // location, so only those should contribute a store coordinate to bounds.
        if (hasStopMarkers) {
          const storeIdsInView = new Set(
            (deliveriesToMap || [])
              .filter((d) => d && getDeliveryTypeFlags(d).isStorePickup)
              .map((d) => d?.store_id)
              .filter(Boolean)
          );
          storeIdsInView.forEach((storeId) => {
            const store = storesRef.current?.find((s) => s?.id === storeId);
            if (store?.latitude && store?.longitude) {
              allCoordinates.push([store.latitude, store.longitude]);
            }
          });
        }

        // 5. HOME LOCATIONS: only add home markers when there are actual stops visible.
        // If there are no stops for the selected driver, skip home markers entirely so
        // the "no stops" fallback (city-center view) triggers correctly below.
        const visibleDriverIdsForBounds = new Set((deliveriesToMap || []).map((d) => d?.driver_id).filter(Boolean));
        if (hasStopMarkers) {
          const mapDriverLocationMarkersForBounds = (window.__mapDriverLocationMarkers || []).filter((marker) => visibleDriverIdsForBounds.has(marker?.driver_id || marker?.driverId || marker?.user_id || marker?.id));
          // FIX (Sep 19, 2026): call the imported helper directly. The window.__dashboardMapMarkerHelpers
          // lookup always fell back to the raw (unfiltered) marker list because nothing ever imports
          // dashboardMapMarkerHelpers.jsx, so its module-level global registration never ran — every
          // driver's home pin entered the Phase 1 bounds even in single-driver mode.
          const mapHomeMarkers = getVisibleHomeMarkersForBounds({
            mapHomeMarkers: window.__mapHomeMarkers || [],
            mapDeliveryMarkers: (window.__mapDeliveryMarkers || []).filter((marker) => visibleDriverIdsForBounds.has(marker?.driver_id)),
            mapPickupMarkers: (window.__mapPickupMarkers || []).filter((marker) => visibleDriverIdsForBounds.has(marker?.driver_id)),
            currentUser,
            selectedDriverId: selectedDriverIdRef.current,
            showAllDriverMarkers: showAllDriverMarkersRef.current,
            userHasRole,
            hasDriverMarkers: mapDriverLocationMarkersForBounds.length > 0
          });
          // Only include a driver's home marker in Phase 1 bounds if that driver has NO finished
          // stops for the selected date. Once any stop is finished (started or completed route),
          // the home location is irrelevant to the delivery area and skews the zoom level.
          const FINISHED_STATUSES_HOME = ['completed', 'failed', 'cancelled'];
          mapHomeMarkers.forEach((home) => {
            if (!home.latitude || !home.longitude) return;
            const homeDriverId = home.driverId || home.driver_id || home.id;
            const driverHasFinishedStop = homeDriverId
              ? deliveriesRef.current.some((d) =>
                  d && d.delivery_date === selectedDateStr && d.driver_id === homeDriverId &&
                  FINISHED_STATUSES_HOME.includes(d.status)
                )
              : false;
            if (!driverHasFinishedStop) {
              allCoordinates.push([home.latitude, home.longitude]);
            }
          });
        }

        // 6. INTER-STORE CANDIDATE MARKERS: union any visible InterStore markers
        //    (dispatcher toggle on) so the phase-1 bounds fit shows them alongside
        //    the driver/stop markers — otherwise phase 1 fits only the selected
        //    driver's stops and clips the InterStore candidates off-screen.
        const interStoreWindowMarkers = window.__mapInterStoreMarkers || [];
        interStoreWindowMarkers.forEach((m) => {
          if (m?.latitude && m?.longitude) {
            allCoordinates.push([m.latitude, m.longitude]);
            hasStopMarkers = true;
          }
        });

        // Get current city center
        const selectedCityId = globalFilters.getSelectedCityId();
        const currentCity = cities?.find((c) => c && c.id === selectedCityId);

        // CASE 1: No stop markers and no driver markers → center on closest assigned city
        if (!hasStopMarkers && !hasDriverMarkers) {

          // Get user's reference location (current GPS > last known > home base)
          let userRefLat = null;
          let userRefLon = null;
          let locationSource = null;

          if (driverLocationRef.current?.latitude && driverLocationRef.current?.longitude) {
            userRefLat = driverLocationRef.current.latitude;
            userRefLon = driverLocationRef.current.longitude;
            locationSource = 'current_gps';
          } else if (currentUser?.current_latitude && currentUser?.current_longitude) {
            userRefLat = currentUser.current_latitude;
            userRefLon = currentUser.current_longitude;
            locationSource = 'last_known';
          } else if (currentUser?.home_latitude && currentUser?.home_longitude) {
            userRefLat = currentUser.home_latitude;
            userRefLon = currentUser.home_longitude;
            locationSource = 'home_base';
          }

          // Get user's assigned city IDs
          const userCityIds = currentUser?.city_ids || (currentUser?.city_id ? [currentUser.city_id] : []);
          const assignedCities = cities?.filter((c) => c && userCityIds.includes(c.id)) || [];

          let closestCity = null;

          if (userRefLat && userRefLon && assignedCities.length > 0) {
            // Find the closest assigned city to user's reference location
            const citiesWithDistance = assignedCities.
            filter((c) => c?.latitude && c?.longitude).
            map((city) => ({
              city,
              distance: calculateDistance(userRefLat, userRefLon, city.latitude, city.longitude)
            })).
            sort((a, b) => a.distance - b.distance);

            if (citiesWithDistance.length > 0) {
              closestCity = citiesWithDistance[0].city;
            }
          } else if (assignedCities.length > 0) {
            closestCity = assignedCities[0];
          } else if (currentCity?.latitude && currentCity?.longitude) {
            closestCity = currentCity;
          }

          // Center on the closest city
          if (closestCity?.latitude && closestCity?.longitude) {
            const targetRadiusKm = 16;
            const latDegPerKm = 1 / 111.32;
            const lonDegPerKm = 1 / (111.32 * Math.cos(closestCity.latitude * Math.PI / 180));

            const latOffset = targetRadiusKm * latDegPerKm;
            const lonOffset = targetRadiusKm * lonDegPerKm;

            const bounds = [
            [closestCity.latitude - latOffset, closestCity.longitude - lonOffset],
            [closestCity.latitude + latOffset, closestCity.longitude + lonOffset]];

            const padding = getMapPadding(immersiveHiddenRef.current);
            setShouldFitBounds({
              bounds,
              options: {
                ...padding,
                maxZoom: 17.5,
                animate: true
              }
            });
            setMapCenter(null);
            setMapZoom(null);
          }
        }

        // CASE 3: Normal case with stop markers
        else if (allCoordinates.length > 0) {

          const spanKm = getBoundsSpanKm(allCoordinates);
          const phase1MaxZoom = Math.min(18, getPhaseBoundsMaxZoom(spanKm) + (!isMobile ? 0.7 : 0));

          const padding = getMapPadding(immersiveHiddenRef.current);

          setShouldFitBounds({
            bounds: allCoordinates,
            options: {
              ...padding,
              maxZoom: phase1MaxZoom,
              animate: true
            }
          });
          setMapCenter(null);
          setMapZoom(null);
        }
        break; } // end case 1

      case 2: { // "Center on Driver & Next Stop" (drivers) OR "All active driver locations + next stops" (dispatchers)
        // A replay's follow camera is the marker layer's job (see replayOn above).
        if (replayOn) break;
        // CRITICAL: Do NOT stamp lastProgrammaticMapMoveRef here.
        // Stamping inside the switch effect resets the GPS interval clock on every pan
        // (including REACTIVATE_FAB-triggered ones), causing the very next GPS tick to
        // pass the minInterval guard immediately and fire a second setShouldFitBounds call.
        // The stamp belongs only in syncMobileLocation (GPS source) and explicit trigger sites.

        let _phase2Handled = false;
        if (isDispatcher && !isAdmin || isAdmin && selectedDriverIdRef.current === 'all') {
          const dispatcherStoreIds2 = new Set((currentUser?.store_ids || []).map((id) => String(id)));
          const selectedDateStr2 = format(selectedDateRef.current, 'yyyy-MM-dd');
          const allDateDeliveries2 = deliveriesRef.current.filter((d) => d && d.delivery_date === selectedDateStr2);
          const finishedStatuses2 = ['completed', 'failed', 'cancelled'];
          const activeDriverIds2 = new Set(
            allDateDeliveries2.filter((d) =>
            d && dispatcherStoreIds2.has(String(d.store_id)) && !finishedStatuses2.includes(d.status) && d.status !== 'pending'
            ).map((d) => d.driver_id).filter(Boolean)
          );
          const phase2DispatcherCoords = [];
          activeDriverIds2.forEach((driverId) => {
            const driverAppUser = appUsersRef.current?.find((au) => au?.user_id === driverId);
            if (driverAppUser?.driver_status === 'on_duty' && driverAppUser?.current_latitude && driverAppUser?.current_longitude) {
              phase2DispatcherCoords.push([driverAppUser.current_latitude, driverAppUser.current_longitude]);
            }
            const driverNextStop = allDateDeliveries2.find((d) => d && d.driver_id === driverId && d.isNextDelivery);
            if (driverNextStop) {
              if (driverNextStop.is_cycling_marker && driverNextStop.cycling_latitude && driverNextStop.cycling_longitude) { phase2DispatcherCoords.push([driverNextStop.cycling_latitude, driverNextStop.cycling_longitude]); }
              else if (driverNextStop.patient_id) { const patient = patientsRef.current.find((p) => p?.id === driverNextStop.patient_id); if (patient?.latitude && patient?.longitude) phase2DispatcherCoords.push([patient.latitude, patient.longitude]); }
              else if (isInterStoreDelivery(driverNextStop.delivery_id)) { const isl = getInterStoreLocationSync(driverNextStop.delivery_id); if (isl?.store_latitude && isl?.store_longitude) phase2DispatcherCoords.push([isl.store_latitude, isl.store_longitude]); else { const s = storesRef.current.find((x) => x && x.id === driverNextStop.store_id); if (s?.latitude && s?.longitude) phase2DispatcherCoords.push([s.latitude, s.longitude]); } }
              else if (driverNextStop.store_id) { const store = storesRef.current.find((s) => s?.id === driverNextStop.store_id); if (store?.latitude && store?.longitude) phase2DispatcherCoords.push([store.latitude, store.longitude]); }
            }
          });
          if (phase2DispatcherCoords.length > 0) {
            const padding = getMapPadding(immersiveHiddenRef.current);
            setShouldFitBounds({ bounds: phase2DispatcherCoords, options: { ...padding, maxZoom: 17.5, animate: true, duration: 0.5, easeLinearity: 0.15, edgeBufferZoom: 0.05 }, cancelInFlight: _cancelInFlight });
            setMapCenter(null);
            setMapZoom(null);
          }
          _phase2Handled = true;
        }

        if (!_phase2Handled) {
        let fabTargetDriverLocation = getFabTargetDriverMapLocation({ selectedDriverId: selectedDriverIdRef.current, currentUser, isDriver, appUsers: appUsersRef.current, driverLocation: driverLocationRef.current, allDriverLocations: allDriverLocationsRef.current, isPrimaryDevice: isPrimaryDeviceRef.current });
        // GLIDE HONOR (owner report Oct 5 2026): fit toward the INTERPOLATED
        // dot position when following SELF on the primary device — the dot
        // glides at ~20fps between 5s hardware fixes, and the old fit used the
        // stale real fix, so the map lagged 3-5 dot-moves behind. The glide
        // follower (useDriverLocationSync Effect 1c) fires this ~1s; here we
        // swap in the fresh glide coords so the pan tracks the dot exactly.
        const _selId2 = selectedDriverIdRef.current;
        if ((_selId2 === 'all' || _selId2 === currentUser?.id || !_selId2) && (isPrimaryDeviceRef.current || window.__isPrimaryDevice === true)) {
          const _disp = (window.__liveMarkerDisplay || {})[currentUser?.id];
          if (_disp && Date.now() - (_disp.ts || 0) < 2500 && Number.isFinite(_disp.lat) && Number.isFinite(_disp.lng)) {
            fabTargetDriverLocation = { ...(fabTargetDriverLocation || {}), latitude: _disp.lat, longitude: _disp.lng };
          }
        }
        console.log(`🗺️ [mapPos P2] immersiveHiddenRef=${immersiveHiddenRef.current} cancelInFlight=${_cancelInFlight} driverLoc=${fabTargetDriverLocation ? 'yes' : 'no'}`);

        // ── TURN AUTO-ZOOM (owner request Oct 28 2026) ────────────────────────
        // Plain Phase 2 frames driver + next stop, which is far too wide to read
        // a corner in. If the CURRENT LEG (the en_route/in_transit stop's stored
        // encoded_polyline) changes heading by >= 35 degrees within 150 m, and
        // the map is currently zoomed out below 16, this tick draws a tight
        // driver+turn view instead. It holds through the corner and releases
        // 30 m past it, at which point the very next GPS tick resumes the normal
        // Phase 2 framing (no timers, no map API calls of its own - it only
        // swaps the bounds that the existing fit pipeline already receives).
        // OWNER RULE (Dec 4 2026): the turn zoom and the heads-up rotation it
        // drives are LOCKED-Phase-2 behaviours. "When the map cycle FAB is in
        // Phase 2 but not locked it's still attempting to rotate and possibly
        // zoom at a turn; this is only supposed to run when it is locked."
        const _tpLocked = (() => { try { return window.__fabIsLocked === true; } catch { return false; } })();
        if (fabTargetDriverLocation?.latitude && fabTargetDriverLocation?.longitude &&
            _tpLocked &&
            localStorage.getItem('rxdeliver_turn_autozoom') !== 'off') {
          try {
            const _tpDriverId = selectedDriverIdRef.current !== 'all' ? selectedDriverIdRef.current : (isDriver ? currentUser?.id : null);
            const _tpDateStr = format(selectedDateRef.current, 'yyyy-MM-dd');
            let _tpStop = null;
            if (_tpDriverId) {
              const _tpToday = deliveriesRef.current.filter((d) =>
                d && d.delivery_date === _tpDateStr && d.driver_id === _tpDriverId && d.encoded_polyline && !['completed', 'failed', 'cancelled', 'pending'].includes(d.status)
              );
              // OWNER REPORT (Dec 1 2026): "I just came up to a right hand turn
              // and the map did not rotate and zoom in". The old pick was
              // `flagged || _tpToday[0]`, i.e. the LOWEST stop_order. With no
              // next flag set (today's route had none) that is an arbitrary leg
              // - Robert's was stop 34, whose leg ENDED 109 m away, so the
              // preview measured a leg he had already driven and reported
              // 'no_turn_in_range' while he was actually approaching a corner on
              // a different leg. Now: the flagged stop wins, otherwise the leg
              // the driver is physically ON and has not finished is used.
              _tpStop = _tpToday.find((d) => d.isNextDelivery === true) || null;
              if (!_tpStop && _tpToday.length > 1) {
                let _best = null;
                for (const _d of _tpToday) {
                  try {
                    const _pts = decodeGooglePolyline(_d.encoded_polyline);
                    if (!Array.isArray(_pts) || _pts.length < 2) continue;
                    const _prof = buildLegProfile(_pts);
                    const _near = nearestOnLeg(_prof, fabTargetDriverLocation.latitude, fabTargetDriverLocation.longitude);
                    if (!Number.isFinite(_near.distM) || _near.distM > 60) continue; // not on this leg
                    const _remaining = _prof.total - _near.cumM;
                    if (_remaining < 15) continue;                                    // already at its end
                    const _score = _near.distM + Math.min(_remaining, 2000) * 0.01;
                    if (!_best || _score < _best.score) _best = { d: _d, score: _score };
                  } catch (_) { /* skip an unreadable leg */ }
                }
                if (_best) _tpStop = _best.d;
              }
              if (!_tpStop) _tpStop = _tpToday[0] || null;
            }
            let _tpPoints = null;
            if (_tpStop?.encoded_polyline) {
              try { _tpPoints = decodeGooglePolyline(_tpStop.encoded_polyline); } catch (_) { _tpPoints = null; }
            }
            // OWNER REPORT (Dec 1 2026): the post-completion gate needs the
            // address of the stop the driver just finished. The current leg's
            // first point is NOT it - the leg is chained from the driver's live
            // GPS, so points[0] rides along with the driver and the gate tripped
            // for the first 250 m of every leg, eating the first corner after a
            // stop. A finished stop keeps its own leg, so its LAST point is that
            // address; only computed when the current leg starts on top of the
            // driver, which is the only case the gate can misfire.
            let _tpLastStopLat = null;
            let _tpLastStopLng = null;
            try {
              if (_tpStop && Array.isArray(_tpPoints) && _tpPoints.length) {
                const _o0 = _tpPoints[0];
                const _drvM = Math.hypot(
                  (_o0[0] - fabTargetDriverLocation.latitude) * 111132,
                  (_o0[1] - fabTargetDriverLocation.longitude) * 111320 * Math.cos((fabTargetDriverLocation.latitude * Math.PI) / 180)
                );
                if (_drvM < 300) {
                  const _done = deliveriesRef.current
                    .filter((d) => d && d.delivery_date === _tpDateStr && d.driver_id === _tpDriverId && d.status === 'completed' && d.encoded_polyline)
                    .sort((a, b) => (Number(b.stop_order) || 0) - (Number(a.stop_order) || 0));
                  if (_done.length) {
                    const _pts = decodeGooglePolyline(_done[0].encoded_polyline);
                    if (Array.isArray(_pts) && _pts.length) {
                      const _lastPt = _pts[_pts.length - 1];
                      _tpLastStopLat = Number(_lastPt[0]);
                      _tpLastStopLng = Number(_lastPt[1]);
                    }
                  }
                }
              }
            } catch (_) { /* fall back to the leg origin */ }
            const _tpRes = turnPreviewRef.current.evaluate({
              // Identity includes the polyline geometry: a deviation regen
              // redraws the SAME stop's leg, and without the fingerprint the
              // controller would keep measuring against the old corner.
              legKey: _tpStop ? `${_tpStop.id}:${_tpStop.status}:${_tpStop.encoded_polyline?.length || 0}:${(_tpStop.encoded_polyline || '').slice(0, 12)}` : null,
              encodedPoints: _tpPoints,
              driverLat: fabTargetDriverLocation.latitude,
              driverLng: fabTargetDriverLocation.longitude,
              currentZoom: Number(window.__currentMapZoom ?? window.__mapCurrentZoom),
              // STORED mode of the leg's own stop (never the winter walking
              // substitution): winter widens the turn window for driving and
              // cycling only, walking keeps the plain window.
              travelMode: _tpStop?.transport_mode || 'driving',
              phase: 2,
              locked: _tpLocked,
              userControlling: (window._userMapControlUntil || 0) > Date.now() || window._isUserTouchingMap === true,
              lastStopLat: _tpLastStopLat,
              lastStopLng: _tpLastStopLng,
            });
            if (_tpRes?.bounds) {
              // HEADS-UP TEST (owner request Nov 24 2026): point the map along the
              // approach so the driver's travel direction is up. The bearing is
              // driver -> turn vertex, i.e. the direction they are about to drive.
              try {
                const _t = _tpRes.turn;
                const _d = fabTargetDriverLocation;
                if (_t && Number.isFinite(_t.lat) && Number.isFinite(_t.lon) && _d) {
                  // The key is the corner being framed: the map rotates once when
                  // a new turn is picked up and then holds that bearing until the
                  // turn is passed (owner request Nov 24 2026).
                  setMapHeading(
                    bearingDeg(_d.latitude, _d.longitude, _t.lat, _t.lon),
                    `${_t.lat.toFixed(5)}:${_t.lon.toFixed(5)}`,
                  );
                }
              } catch (_) { /* rotation is cosmetic, never break the preview */ }
              console.log(`🎯 [TurnAutoZoom] ${_tpRes.reason} ahead=${Math.round(_tpRes.turn?.aheadM ?? 0)}m next=${_tpRes.nextTurnAheadM == null ? '-' : Math.round(_tpRes.nextTurnAheadM)}m angle=${Math.round(_tpRes.turn?.angleDeg ?? 0)}deg zoom=${window.__currentMapZoom}`);
              // OWNER REQUEST (Dec 1 2026): "can the zoom in and zoom back out on
              // turns be a little more animated instead of sudden and abrupt?" The
              // fit now FLIES (see the fly branch in DeliveryMap): Leaflet's normal
              // setView zoom is a 250 ms CSS snap that no duration can lengthen, so
              // the zoom jumped while the pan eased. 0.85 s is long enough to read
              // as a glide and short enough that the turn is still framed before
              // the driver gets to it.
              setShouldFitBounds({
                bounds: _tpRes.bounds,
                // OWNER REQUEST (Oct 29 2026): cap the direction-change auto
                // zoom-in at 16 — 17.5 was too far in to read the turn.
                options: {
                  ...getMapPadding(immersiveHiddenRef.current),
                  maxZoom: 16, animate: true, fly: true, duration: 0.85, easeLinearity: 0.25, edgeBufferZoom: 0.05,
                  // OWNER-APPROVED FIX (Dec 7 2026): the two endpoints of this
                  // framing, so DeliveryMap can hold the view while neither has
                  // actually moved instead of re-flying GPS noise every tick.
                  holdDriver: [fabTargetDriverLocation.latitude, fabTargetDriverLocation.longitude],
                  holdCorner: _tpRes.turn && Number.isFinite(_tpRes.turn.lat) && Number.isFinite(_tpRes.turn.lon)
                    ? [_tpRes.turn.lat, _tpRes.turn.lon]
                    : null,
                },
                cancelInFlight: _cancelInFlight,
              });
              turnPreviewWasActiveRef.current = true;
              setMapCenter(null);
              setMapZoom(null);
              break;
            }
            // ARRIVAL ROTATION (owner request Nov 27 2026): inside the last 90 m
            // of ROUTE distance the map faces the final approach into the stop so
            // the driver can see which side of the street it is on. The bearing
            // comes from the leg's own last stretch, so a left or right turn
            // earlier in the approach never points it the wrong way. The turn
            // preview wins whenever it is framing a corner (it returns above).
            if (_tpRes?.arrival && Number.isFinite(_tpRes.arrival.bearing)) {
              try {
                setMapHeading(
                  _tpRes.arrival.bearing,
                  `arr:${_tpStop?.id || 'leg'}:${_tpRes.arrival.key}`,
                );
              } catch (_) { /* rotation is cosmetic */ }
              console.log(`🎯 [ArrivalRotate] remaining=${Math.round(_tpRes.arrival.remainingM)}m bearing=${Math.round(_tpRes.arrival.bearing)}deg`);
            } else {
              // No turn preview and not on approach: release the heads-up
              // rotation so the map eases back to north-up.
              setMapHeading(null);
              // DIAGNOSTIC (owner report Dec 1 2026, "the map did not rotate and
              // zoom in to that turn"): console.log is stripped in production, so
              // the decline reason is emitted as a warn at most once every 5 min.
              try {
                const _nowL = Date.now();
                if (_nowL - Number(window.__tazLogAt || 0) > 300000) {
                  window.__tazLogAt = _nowL;
                  const _sh = _tpRes?.sharpest;
                  console.warn(`[TurnAutoZoom] idle reason=${_tpRes?.reason || 'none'} zoom=${Number(window.__currentMapZoom ?? window.__mapCurrentZoom)} stop=${_tpStop?.stop_order ?? '-'} legPts=${_tpPoints?.length ?? 0} offLeg=${Math.round(_tpRes?.nearestDistM ?? -1)}m sharpDeg=${_sh ? Math.round(_sh.angleDeg) : '-'} sharpM=${_sh ? Math.round(_sh.aheadM) : '-'} winterX=${winterApproachFactor(undefined, _tpStop?.transport_mode || 'driving').toFixed(2)} mode=${_tpStop?.transport_mode || 'driving'} approach=${winterAdjustedTurnOptions(undefined, undefined, _tpStop?.transport_mode || 'driving').approachMeters}m phase=${window.__fabPhase} locked=${window.__fabIsLocked} userCtl=${(window._userMapControlUntil || 0) > Date.now()}`);
                }
              } catch (_) { /* diagnostics never break the preview */ }
            }
          } catch (e) {
            setMapHeading(null);
            // Never let the preview break normal map behaviour.
            console.warn('[TurnAutoZoom] skipped:', e?.message);
          }
        }

        if (fabTargetDriverLocation?.latitude && fabTargetDriverLocation?.longitude) {
          const _p2TgtId2 = selectedDriverIdRef.current !== 'all' ? selectedDriverIdRef.current : (isDriver ? currentUser?.id : null); const _selectedDateStr2 = format(selectedDateRef.current, 'yyyy-MM-dd'); const _ns = _p2TgtId2 ? deliveriesRef.current.find((d) => d && d.delivery_date === _selectedDateStr2 && d.driver_id === _p2TgtId2 && d.isNextDelivery === true && d.status !== 'pending') : null;
          const _nc = _ns?.patient_id ? (() => { const p = patientsRef.current.find((x) => x && x.id === _ns.patient_id); return p?.latitude && p?.longitude ? { lat: p.latitude, lon: p.longitude } : null; })() : _ns && isInterStoreDelivery(_ns.delivery_id) ? (() => { const isl = getInterStoreLocationSync(_ns.delivery_id); if (isl?.store_latitude && isl?.store_longitude) return { lat: isl.store_latitude, lon: isl.store_longitude }; const s = storesRef.current.find((x) => x && x.id === _ns.store_id); return s?.latitude && s?.longitude ? { lat: s.latitude, lon: s.longitude } : null; })() : _ns?.store_id ? (() => { const s = storesRef.current.find((x) => x && x.id === _ns.store_id); return s?.latitude && s?.longitude ? { lat: s.latitude, lon: s.longitude } : null; })() : (selectedDriverId === currentUser?.id || !_p2TgtId2 ? nextStopCoordinatesRef.current : null);
          const bounds = [[fabTargetDriverLocation.latitude, fabTargetDriverLocation.longitude], ...(_nc?.lat && _nc?.lon ? [[_nc.lat, _nc.lon]] : [])];
          // OWNER REQUEST (Dec 1 2026): the ZOOM BACK OUT as the turn preview
          // releases is the same sudden snap as the zoom in, so the first Phase 2
          // re-fit after a turn flies as well. Only that first one: the ordinary
          // per-tick GPS follow stays on the cheap pan/zoom tiers.
          const _tpRelease = turnPreviewWasActiveRef.current === true;
          turnPreviewWasActiveRef.current = false;
          setShouldFitBounds({
            bounds,
            options: {
              ...getMapPadding(immersiveHiddenRef.current),
              maxZoom: 17.5,
              animate: true,
              duration: _tpRelease ? 0.85 : 0.5,
              easeLinearity: 0.15,
              edgeBufferZoom: 0.05,
              ...(_tpRelease ? { fly: true } : {}),
            },
            cancelInFlight: _cancelInFlight,
          });
          setMapCenter(null); setMapZoom(null);
        } } // end if (!_phase2Handled)
        break; } // end case 2

      case 3: { // "Center on Incomplete Stops Only + Their Drivers + Pending"
        // A replay's close follow is the marker layer's job (see replayOn above).
        if (replayOn) break;
        const allCoordinatesPhase3 = [];

        // Check if viewing today's date
        const todayStrPhase3 = getEdmDate();
        const selectedDateStrPhase3 = format(selectedDateRef.current, 'yyyy-MM-dd');
        const isViewingTodayPhase3 = todayStrPhase3 === selectedDateStrPhase3;

        // CRITICAL: Determine if "Show All" mode OR "All Drivers" mode is active
        const isShowAllOrAllDriversMode = showAllDriverMarkersRef.current || selectedDriverIdRef.current === 'all';

        const finishedStatuses = ['completed', 'failed', 'cancelled'];

        if (isShowAllOrAllDriversMode) {
          // MODE 1: Show All / All Drivers - include ALL incomplete + pending stops from ALL drivers
          let allDateDeliveries = deliveriesRef.current.filter((d) => d && d.delivery_date === selectedDateStrPhase3);

          // CRITICAL: Filter by dispatcher stores if applicable
          if (isDispatcher && !isAdmin && currentUser?.store_ids) {
            const dispatcherStoreIds = new Set(currentUser.store_ids);
            const driversWithStoreDeliveries = new Set(
              allDateDeliveries.
              filter((d) => d && dispatcherStoreIds.has(d.store_id)).
              map((d) => d.driver_id).
              filter(Boolean)
            );
            allDateDeliveries = allDateDeliveries.filter((d) => d && driversWithStoreDeliveries.has(d.driver_id));
          }

          // CRITICAL: Include BOTH incomplete AND pending stops
          const incompleteAndPendingAllDrivers = allDateDeliveries.filter((d) => {
            if (!d) return false;
            if (finishedStatuses.includes(d.status)) return false;
            return true; // Include both in_transit/en_route AND pending
          });

          // CRITICAL: Get unique driver IDs from incomplete + pending deliveries
          const driversWithIncompleteOrPendingStops = new Set(incompleteAndPendingAllDrivers.map((d) => d.driver_id).filter(Boolean));

          // Add incomplete + pending stop coordinates
          incompleteAndPendingAllDrivers.forEach((delivery) => {
            if (delivery.is_cycling_marker && delivery.cycling_latitude && delivery.cycling_longitude) {
              allCoordinatesPhase3.push([delivery.cycling_latitude, delivery.cycling_longitude]);
            } else if (delivery.patient_id) {
              const patient = patientsRef.current.find((p) => p?.id === delivery.patient_id);
              if (patient?.latitude && patient?.longitude) {
                allCoordinatesPhase3.push([patient.latitude, patient.longitude]);
              }
            } else if (delivery.store_id) {
              const store = storesRef.current.find((s) => s?.id === delivery.store_id);
              if (store?.latitude && store?.longitude) {
                allCoordinatesPhase3.push([store.latitude, store.longitude]);
              }
            }
          });

          // CRITICAL: Add driver markers ONLY for drivers with incomplete OR pending stops (only if viewing today)
          if (isViewingTodayPhase3) {
            driversWithIncompleteOrPendingStops.forEach((driverId) => {
              const driverAppUser = appUsersRef.current?.find((au) => au?.user_id === driverId);
              if (driverAppUser?.driver_status === 'on_duty' && driverAppUser?.current_latitude && driverAppUser?.current_longitude) {
                allCoordinatesPhase3.push([driverAppUser.current_latitude, driverAppUser.current_longitude]);
              }
            });
          }

        } else {
          // MODE 2: Single Driver - use selected driver only, never fall back to active user
          const targetDriverId = selectedDriverIdRef.current !== 'all' ? selectedDriverIdRef.current : null; if (!targetDriverId) break;
          allCoordinatesPhase3.push(
            ...collectPhase3SingleDriverCoordinates({
              deliveriesWithStopOrder: deliveriesWithStopOrderRef.current,
              selectedDateStr: selectedDateStrPhase3,
              patients: patientsRef.current,
              stores: storesRef.current,
              isViewingTodayPhase3,
              getFabTargetDriverMapLocation,
              targetDriverId,
              currentUser,
              isDriver,
              appUsers: appUsersRef.current,
              driverLocation: driverLocationRef.current,
              allDriverLocations: allDriverLocationsRef.current,
              isPrimaryDevice: isPrimaryDeviceRef.current,
            })
          );
        }

        // 3. Only fit bounds if we have actual markers to show (NO city center fallback)
        if (allCoordinatesPhase3.length > 0) {
          const padding = getMapPadding(immersiveHiddenRef.current);

          const spanKm = getBoundsSpanKm(allCoordinatesPhase3);
          const phase3MaxZoom = getPhaseBoundsMaxZoom(spanKm, 12.0);

          setShouldFitBounds({
            bounds: allCoordinatesPhase3,
            options: {
              ...padding,
              maxZoom: phase3MaxZoom,
              animate: true,
              duration: 0.5,
              easeLinearity: 0.15,
              edgeBufferZoom: 0.05
            }
          });
          setMapCenter(null);
          setMapZoom(null);
        }
        break; } // end case 3

      default:
        break;
    }
  // CRITICAL: mapViewTrigger is the ONLY dep that should run the effect body.
  // All data values (driverLocation, appUsers, etc.) are accessed via refs below
  // so the effect never re-fires on GPS updates or delivery changes — only on
  // an explicit trigger increment from goPhase() or a background re-pan.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mapViewTrigger]);

  // PHASE 1 ASPECT-CHANGE AUTO-REFIT (Sep 19, 2026): when the map container's
  // aspect ratio changes (rotation, window resize), re-fire the Phase 1 fit so
  // markers aren't left occluded behind the stats card / stop cards. Phases 2/3
  // already self-heal via GPS ticks + the useDriverLocationSync watchdog. Guards
  // mirror the watchdog: never override a manual pan, and respect touch /
  // suppression / immersive-transition grace windows.
  useEffect(() => {
    const handleMapAspectChanged = () => {
      if (mapViewPhaseRef.current !== 1) return;
      if (mapUserUnlockedRef.current) return;
      const now = Date.now();
      if ((window._isUserTouchingMap || false) === true) return;
      if ((window._userMapControlUntil || 0) > now) return;
      if ((window._suppressMapRepositionUntil || 0) > now) return;
      if ((window._lastImmersiveExitAt || 0) > now - 1500) return;
      if ((window._lastImmersiveEntryAt || 0) > now - 3500) return;
      pendingPhaseRef.current = 1;
      lastProgrammaticMapMoveRef.current = now;
      window._lastProgrammaticMapMove = now;
      setMapViewTrigger((p) => p + 1);
    };
    window.addEventListener('mapAspectChanged', handleMapAspectChanged);
    return () => window.removeEventListener('mapAspectChanged', handleMapAspectChanged);
  }, [setMapViewTrigger]);

  const hasLoadedOfflineDataRef = useRef(false);
  const lastOfflineLoadDateRef = useRef(''); // tracks date to re-run on date change
  useEffect(() => {
    if (!hasLoadedOfflineDataRef.current || !userSettingsLoaded) return;
    if (rsStatsAndCardsRef.current) return;
    const hasDeliveries = deliveriesWithStopOrder.length > 0;
    const statsCardMeasured = statsCardRef.current?.offsetHeight > 0;
    const stopCardsMeasured = hasDeliveries ? stopCardsBaseHeight > 0 : true;
    if (statsCardMeasured && stopCardsMeasured) {
      rsStatsAndCardsRef.current = true;
    }
  }, [hasLoadedOfflineDataRef.current, userSettingsLoaded, deliveriesWithStopOrder.length, stopCardsBaseHeight]); // eslint-disable-line react-hooks/exhaustive-deps

  // RENDER SEQUENCE EFFECT 2: FABs ready
  useEffect(() => {
    if (!rsStatsAndCardsRef.current) return;
    if (rsFabsRef.current) return;
    const timer = setTimeout(() => {
      rsFabsRef.current = true;
    }, 300);
    return () => clearTimeout(timer);
  }, [rsStatsAndCardsRef.current, rsFabsRef.current]);

  // RENDER SEQUENCE EFFECT 3: Map Markers ready (triggers re-render)
  // STAGGERED LOAD: Only activate map markers here. Route lines, driver location,
  // and shared locations are gated by subsequent effects with deliberate delays
  // so the main thread isn't blocked by all map layers rendering at once.
  useEffect(() => {
    if (!rsFabsRef.current) return;
    if (rsMapMarkersReady) return;
    const hasDeliveries = deliveriesWithStopOrder.length > 0;
    const hasPatients = patients.length > 0;
    const hasStores = stores.length > 0;
    const hasRequiredData = (hasDeliveries && hasPatients && hasStores) || (!hasDeliveries && hasStores);
    if (hasRequiredData) {
      setRsMapMarkersReady(true);
    }
  }, [rsFabsRef.current, rsMapMarkersReady, deliveriesWithStopOrder.length, patients.length, stores.length]);

  // RENDER SEQUENCE EFFECT 3b: Route lines ready (staggered — 200ms after markers)
  useEffect(() => {
    if (!rsMapMarkersReady) return;
    if (rsRouteLinesRef.current) return;
    const timer = setTimeout(() => {
      rsRouteLinesRef.current = true;
    }, 200);
    return () => clearTimeout(timer);
  }, [rsMapMarkersReady]);

  // RENDER SEQUENCE EFFECT 5: driverLiveLocation gate (staggered — 150ms after routeLines)
  useEffect(() => {
    if (!rsRouteLinesRef.current) return;
    if (rsDriverLiveLocRef.current) return;
    const hasLocation = driverLocation?.latitude && driverLocation?.longitude;
    if (!isDriver || hasLocation) {
      const timer = setTimeout(() => {
        rsDriverLiveLocRef.current = true;
      }, 150);
      return () => clearTimeout(timer);
    }
  }, [rsRouteLinesRef.current, rsDriverLiveLocRef.current, driverLocation, isDriver]);

  // RENDER SEQUENCE EFFECT 6: sharedLocations gate
  useEffect(() => {
    if (!rsDriverLiveLocRef.current) return;
    if (rsSharedLocationsRef.current) return;
    const mapDriverMarkers = window.__mapDriverLocationMarkers || [];
    const hasSharedLocations = allDriverLocations.length > 0 || mapDriverMarkers.length > 0;
    if (hasSharedLocations) {
      rsSharedLocationsRef.current = true;
      return;
    }
    const timer = setTimeout(() => { rsSharedLocationsRef.current = true; }, 500);
    return () => clearTimeout(timer);
  }, [rsDriverLiveLocRef.current, rsSharedLocationsRef.current, allDriverLocations.length, isDataLoaded]);

  // RENDER SEQUENCE EFFECT 7: fullDeliveriesLoaded gate
  useEffect(() => {
    if (!rsSharedLocationsRef.current) return;
    if (rsFullDeliveriesRef.current) return;
    const selectedDateStr = format(selectedDate, 'yyyy-MM-dd');
    const deliveriesToCheck = deliveries.filter((d) => d && d.delivery_date === selectedDateStr);
    if (deliveriesToCheck.length > 0 && patients.length > 0 && stores.length > 0) {
      rsFullDeliveriesRef.current = true;
      return;
    }
    const timer = setTimeout(() => { rsFullDeliveriesRef.current = true; }, 500);
    return () => clearTimeout(timer);
  // CRITICAL: deliveries intentionally NOT in deps — see original comment above.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rsSharedLocationsRef.current, rsFullDeliveriesRef.current, selectedDate, patients.length, stores.length]);

  // Save FAB phase when navigating away from Dashboard
  useEffect(() => {
    return () => {
      // Save current FAB phase to sessionStorage on unmount
      sessionStorage.setItem('rxdeliver_dashboard_fab_phase', JSON.stringify({
        phase: mapViewPhase,
        timestamp: Date.now()
      }));
    };
  }, [mapViewPhase]);

  // ── Initial FAB application after data sequence loads ────────────────────
  // Sets the saved phase on the FAB/refs first, then fires the map trigger in a
  // separate setTimeout so React has committed the phase state before the
  // mapViewTrigger effect (which reads pendingPhaseRef) runs.
  const _applyFabPhase = () => {
    const dateStr = format(selectedDate, 'yyyy-MM-dd');
    const hasData = deliveriesWithStopOrder.length > 0 ||
      hasDeliveryDataForSelection({ deliveries, selectedDateStr: dateStr, selectedDriverId });
    if (!hasData) return;
    // Completed route → always start the FAB on Phase 1 (overview) regardless of
    // the saved phase. Phase 2/3 are unavailable when every stop is finished, so
    // restoring a saved phase 2/3 would leave the FAB visually stuck.
    const routeDone = !!isRouteComplete && !!completedRouteCity;
    const _ownRoute = !!currentUser && (isAdmin ? selectedDriverId === currentUser.id : isDriver); const _ps = _ownRoute ? Number(getSetting('fab_map_cycle_phase')) : Number(initialFabPhase); const _sp = routeDone ? 1 : (([1,2,3].includes(_ps)) ? _ps : 1);
    if (mapLockTimeoutRef.current) { clearTimeout(mapLockTimeoutRef.current); mapLockTimeoutRef.current = null; }
    mapLockExpiresAtRef.current = null;
    // Phases 2 & 3: restore locked so map positions to saved phase and next FAB click cycles forward.
    // Phase 1: start unlocked so first click re-locks it (standard phase-1 entry behavior).
    const shouldLock = _sp > 1;
    mapViewPhaseRef.current = _sp; isMapViewLockedRef.current = shouldLock; pendingPhaseRef.current = _sp;
    setMapViewPhase(_sp); setIsMapViewLocked(shouldLock);
    setInitialMapViewApplied(true);
    setRsFabPhaseReady(true);
    lastProgrammaticMapMoveRef.current = Date.now();
    window._lastProgrammaticMapMove = Date.now();
    // CRITICAL: Fire the map trigger in a separate task so React has committed the
    // phase state (setMapViewPhase above) and the map's useEffect([mapViewTrigger])
    // is subscribed before it reads pendingPhaseRef. Without this separation the
    // trigger and the phase-set land in the same batch, the map effect fires before
    // pendingPhaseRef reflects the saved phase, and the map doesn't reposition.
    window._suppressMapRepositionUntil = Date.now() + 1500;
    setTimeout(() => {
      setMapViewTrigger((p) => p + 1);
    }, 150);
  };

// Fire FAB as soon as markers are rendered — no need to wait for route lines/locations
  useEffect(() => {
    if (!rsMapMarkersReady || rsFabPhaseReady) return;
    if (!cardsReadyForFAB) return;
    if (initialMapViewApplied) { setRsFabPhaseReady(true); return; }
    const currentDateDriverCombo = `${format(selectedDate, 'yyyy-MM-dd')}-${selectedDriverId}`;
    if (initialFabPhaseAppliedRef.current === currentDateDriverCombo) { setRsFabPhaseReady(true); return; }
    fabControlEvents.notifyDataReady();
    setTimeout(() => {
        _applyFabPhase();
        initialFabPhaseAppliedRef.current = currentDateDriverCombo;
        setTimeout(() => { window.dispatchEvent(new CustomEvent('centerNextDeliveryCard')); }, 600);
    }, 50);
  }, [rsMapMarkersReady, rsFabPhaseReady, initialMapViewApplied, cardsReadyForFAB]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { window._mapViewPhaseRef = mapViewPhaseRef; window._pendingPhaseRef = pendingPhaseRef; window._selectedDriverIdRef = selectedDriverIdRef; }, []);

  // Auto-collapse card after 2 minutes (or 500ms on terminal action / outside click)
  useStopCardCollapseTimer({ selectedCardId, cardExpandedAtRef, setSelectedCardId });


  // Unified initial driver selection per role rules
  useEffect(() => {
    const _isDispatcherInit = currentUser && userHasRole(currentUser, 'dispatcher') && !userHasRole(currentUser, 'admin');
    // Dispatchers can have zero drivers for their store on a given date — still need to init (to set '' selection).
    // All other roles wait for driversList to be populated before initializing.
    if (!currentUser || !isDataLoaded || (!driversList.length && !_isDispatcherInit) || !userSettingsLoaded || !isFiltersReady) return;
    if (hasSetInitialDriverDashboard.current) return;

    const isAdmin = userHasRole(currentUser, 'admin');
    const isDispatcherRole = userHasRole(currentUser, 'dispatcher');
    const isDriverRole = userHasRole(currentUser, 'driver');

    const driverExists = (id) => !!id && driversList.some((d) => d && (d.id === id || d.user_id === id));

    const saved = globalFilters.getSelectedDriverId();
    // OWNER REPORT (Dec 13 2026): "we need to fix the driver selection when the app
    // loads. It seems it is almost always selecting All Drivers on every cold start.
    // It is like the AppUser data is not loaded yet when the last selected driver is
    // checked." Correct: the saved id used to be validated against driversList and
    // appUsers, which at boot can still be a partial snapshot, so a perfectly good
    // pick was thrown away, the fallback 'all' was written to localStorage AND the
    // server setting, and every later cold start restored that 'all' — a
    // self-reinforcing loop. The last REAL pick on this device is recorded in
    // rx_selected_driver_explicit by handleDriverChange only, so it is never written
    // by boot logic and is the authoritative source here. A saved id is no longer
    // required to be present in the (possibly incomplete) user lists.
    let explicitPick = '';
    try { explicitPick = String(localStorage.getItem('rx_selected_driver_explicit') || ''); } catch (_) {explicitPick = '';}
    const candidate = explicitPick ? explicitPick : saved && saved !== 'all' ? String(saved) : 'all';

    let selection = 'all';

    // OWNER REPORT (Dec 13 2026): an admin who also drives must never be defaulted
    // to their OWN route when nothing was saved — that fallback wrote the admin's id
    // into selected_driver_id, and every later boot restored it, so the dashboard
    // "always defaults back to me as the driver". Admins and the app owner restore
    // their last pick, and 'all' when there is none; only a driver-only account
    // defaults to itself (below).
    if (isDriverRole && !isAdmin && !isDispatcherRole) { selection = driverExists(currentUser.id) ? currentUser.id : 'all'; }
    else if (isAdmin) { selection = candidate; }
    else if (isDispatcherRole) { selection = candidate; }
    else { selection = 'all'; }
    // Same guard as the boot restore: an admin's own id that no real pick ever
    // recorded is the retired self-default, so open on 'all' instead of their route.
    if (isAdmin && String(selection) === String(currentUser.id)) {
      let explicit = '';
      try { explicit = String(localStorage.getItem('rx_selected_driver_explicit') || ''); } catch (_) {}
      if (explicit !== String(currentUser.id)) selection = 'all';
    }
    if (!isDispatcherRole || isAdmin) { setSelectedDriverId(selection); globalFilters.setSelectedDriverId(selection); hasSetInitialDriverDashboard.current = true; return; }
    // DISPATCHER: single store — existing pickup driver → schedule override → store default driver → ''
    hasSetInitialDriverDashboard.current = true;
    {const _ds=format(selectedDate,'yyyy-MM-dd'),_dayIdx=new Date(_ds+'T00:00:00').getDay(),_isSat=_dayIdx===6,_isSun=_dayIdx===0;const _storeId=String((currentUser?.store_ids||[])[0]||'');const _store=(stores||[]).find((s)=>s&&String(s.id)===_storeId);const _driverInAppUsers=(id)=>!!id&&appUsers.some((au)=>au?.user_id===id&&au?.app_roles?.includes('driver'));
    // Only use the store's default driver if they actually have deliveries for this store today.
    // If the store has no deliveries at all for this date, default to '' (no driver) — never
    // fall back to a schedule-configured driver who belongs to a different store's route.
    const _storeHasDeliveries=(id)=>!!id&&(deliveries||[]).some((d)=>d&&d.delivery_date===_ds&&String(d.store_id)===_storeId&&d.driver_id===id);
    const _storeDefault=()=>{if(!_store)return'';const _defId=_isSat?(_store.saturday_am_driver_id||_store.saturday_pm_driver_id||''):_isSun?(_store.sunday_am_driver_id||_store.sunday_pm_driver_id||''):(_store.weekday_am_driver_id||_store.weekday_pm_driver_id||'');return _storeHasDeliveries(_defId)?_defId:'';};const _apply=(_f)=>{setSelectedDriverId(_f);globalFilters.setSelectedDriverId(_f);};if(!_storeId){_apply('');return;}// Priority 1: driver who already has a pickup for this store on this date
    const _pickupDriver=(deliveries||[]).find((d)=>d&&d.delivery_date===_ds&&d.store_id===_storeId&&!d.patient_id&&d.driver_id&&!['cancelled','failed'].includes(d.status))?.driver_id||'';if(_pickupDriver&&_driverInAppUsers(_pickupDriver)){_apply(_pickupDriver);return;}base44.entities.DriverScheduleOverride.filter({date:_ds,store_id:_storeId}).then((_ov)=>{const _ovId=(_ov||[]).find((o)=>o&&String(o.store_id)===_storeId)?.driver_id||'';if(!window.__dispatcherOverrideDriverIds)window.__dispatcherOverrideDriverIds={};window.__dispatcherOverrideDriverIds[_ds]=_ovId?[_ovId]:[];_apply(_ovId&&_driverInAppUsers(_ovId)?_ovId:_storeDefault());}).catch(()=>{_apply(_storeDefault());});}
  }, [currentUser?.id, isDataLoaded, userSettingsLoaded, isFiltersReady, driversList, stores, selectedDate]);

  // Deferred validation of the restored driver (owner report Dec 13 2026). A saved
  // driver that no longer exists anywhere is the only reason to drop to All Drivers,
  // and that check may not run until the user lists are genuinely populated: waiting
  // ten seconds and requiring both lists to be non-empty means an unfinished cold
  // start can never clear a good pick the way the old synchronous check did.
  const validatedSavedDriverRef = useRef(false);
  useEffect(() => {
    if (validatedSavedDriverRef.current) return;
    if (!isDataLoaded || !hasSetInitialDriverDashboard.current) return;
    if (!(appUsers || []).length || !(users || []).length) return;
    if (!selectedDriverId || selectedDriverId === 'all') { validatedSavedDriverRef.current = true; return; }
    if (String(selectedDriverId) === String(currentUser?.id || '')) { validatedSavedDriverRef.current = true; return; }
    const timer = setTimeout(() => {
      if (validatedSavedDriverRef.current) return;
      validatedSavedDriverRef.current = true;
      const id = String(selectedDriverId);
      const known = (appUsers || []).some((u) => u && (String(u.user_id || '') === id || String(u.id || '') === id)) ||
        (users || []).some((u) => u && (String(u.id || '') === id || String(u.user_id || '') === id));
      if (known) return;
      console.warn('[Dashboard] restored driver no longer exists — opening All Drivers:', id);
      try { localStorage.removeItem('rx_selected_driver_explicit'); } catch (_) {}
      setSelectedDriverId('all');
      globalFilters.setSelectedDriverId('all', currentUser?.id);
    }, 10000);
    return () => clearTimeout(timer);
  }, [isDataLoaded, appUsers, users, selectedDriverId, currentUser?.id]);

  // On driver/date change: reset all ref-flags and both stateful flags
  useEffect(() => {
    setCardsReadyForFAB(false);
    initialFabPhaseAppliedRef.current = null;
    // Reset all ref-flags (non-stateful)
    rsStatsAndCardsRef.current   = false;
    rsFabsRef.current            = false;
    rsRouteLinesRef.current      = false;
    rsDriverLiveLocRef.current   = false;
    rsSharedLocationsRef.current = false;
    rsFullDeliveriesRef.current  = false;
    // Reset stateful flags (triggers re-render once — not 7 times)
    setRsMapMarkersReady(false);
    setRsFabPhaseReady(false);
  }, [selectedDriverId, selectedDate]);

  // ── FAB RE-ACTIVATION ON DATE/DRIVER CHANGE (Sep 16, 2026) ─────────────────
  // handleDateChange/handleDriverChange only trigger the FAB/map reposition
  // AFTER the full server sync completes (~10s on production). The markers for
  // the new selection render from IDB/current state long before that. Fire the
  // same phase-1 reactivation the handlers use as soon as the new selection's
  // markers have rendered — the later sync-completion trigger is idempotent
  // (same phase-1 fit) and just refits with the final server data.
  const pendingFabReactivationComboRef = useRef(null);
  const lastFabComboRef = useRef(null);
  const fabReactivationTimerRef = useRef(null);
  // OWNER SPEC (Oct 19 2026): FAB-phase reactivation after a selection change.
  // Admins returning to their OWN route reactivate their SAVED phase (the
  // admin's most recent own-route phase, held in the fab_map_cycle_phase user
  // setting) instead of always resetting to 1. While viewing another driver's
  // route, phase changes stay session-only (the save guards in goPhase /
  // handleStatusUpdate skip them), so switching back must restore this value.
  // Availability is re-checked: phase 2 needs an active isNextDelivery stop on
  // the admin's own route, phase 3 needs an in_transit/en_route stop; anything
  // unavailable (or a saved phase of 1) falls back to the overview.
  // OVERRIDES (owner report Oct 20 2026, saved Phase 2 never restored on switch-back):
  // async callers inside handleDriverChange evaluate this LONG after the click, and
  // their closure captures selectedDriverId/deliveriesWithStopOrder from the render
  // BEFORE the switch — so "am I on my own route?" read the PREVIOUS driver and the
  // availability check read the previous route's data. Overrides let those callers
  // pass the TARGET driverId and the freshly-loaded deliveries explicitly.
  const getFabReactivationPhase = useCallback((overrides = null) => {
    const _selDriver = overrides?.driverId ?? selectedDriverId;
    const _list = overrides?.deliveries ?? deliveriesWithStopOrder;
    if (isAdmin && _selDriver === currentUser?.id) {
      const saved = Number(getSetting('fab_map_cycle_phase')) || 1;
      if (saved === 2 || saved === 3) {
        const own = (_list || []).filter((d) => d && d.driver_id === currentUser.id);
        if (saved === 2 && own.some((d) => d.isNextDelivery && !['completed', 'failed', 'cancelled'].includes(d.status))) return 2;
        if (saved === 3 && own.some((d) => d.status === 'in_transit' || d.status === 'en_route')) return 3;
      }
    }
    return 1;
  }, [isAdmin, selectedDriverId, currentUser?.id, deliveriesWithStopOrder]);

  const runFabPhase1Reactivation = useCallback((targetPhaseOverride) => {
    // Date/driver change is a deliberate selection change — always refit, even if
    // the user had free-panned before (mirrors REACTIVATE_FAB's explicit-activation
    // clearing of mapUserUnlockedRef; without this the trigger effect bails out).
    const targetPhase = Math.min(3, Math.max(1, Number(targetPhaseOverride) || 1));
    if (mapUserUnlockedRef) mapUserUnlockedRef.current = false;
    if (mapLockTimeoutRef.current) { clearTimeout(mapLockTimeoutRef.current); mapLockTimeoutRef.current = null; }
    mapLockExpiresAtRef.current = null;
    mapViewPhaseRef.current = targetPhase; isMapViewLockedRef.current = true; pendingPhaseRef.current = targetPhase;
    setMapViewPhase(targetPhase); setIsMapViewLocked(true);
    lastProgrammaticMapMoveRef.current = Date.now();
    if (typeof window !== 'undefined') window._lastProgrammaticMapMove = Date.now();
    setMapViewTrigger((p) => p + 1);
    window.dispatchEvent(new CustomEvent('centerNextDeliveryCard'));
    fabControlEvents.notifyDataReady();
    // PHASE-STOMP FIX (owner report Oct 20 2026): do NOT notifyDoneButtonClicked
    // here — its handler forces setFabPhase(1, true), stomping a just-restored
    // phase 2/3 back to phase 1 (then its 250ms unlock left phase 1 UNLOCKED —
    // exactly the 'phase 1 flashes half a second then unlocks' symptom). This
    // function already manages its own lock/unlock timer below.
    const _exp = Date.now() + 250;
    mapLockExpiresAtRef.current = _exp;
    mapLockTimeoutRef.current = setTimeout(() => {
      if (mapLockExpiresAtRef.current === _exp) { isMapViewLockedRef.current = false; setIsMapViewLocked(false); mapLockExpiresAtRef.current = null; mapLockTimeoutRef.current = null; }
    }, 250);
  }, []); // refs + stable setters only
  // STALE-CLOSURE FIX (owner report Oct 20 2026): both reactivation timers used
  // to call getFabReactivationPhase() from the CLOSURE CAPTURED AT ARM TIME. When
  // the admin switches back to their own route, the closure still held the
  // PREVIOUS selection's deliveriesWithStopOrder (the new selection's data hadn't
  // committed yet), so the saved-phase restore check — own.some(isNextDelivery) —
  // read the OTHER driver's data, failed, and fell back to Phase 1. The saved
  // Phase 2 lock was never restored (owner: 'I'm not even seeing the phase 2
  // activation and lock'). Timers now read the LATEST phase-getter through this
  // ref, and when the own-route saved phase is 2/3 but this selection's own
  // deliveries haven't committed yet, they RETRY (up to ~2.4s) instead of settling
  // for Phase 1.
  const getFabReactivationPhaseRef = useRef(getFabReactivationPhase);
  getFabReactivationPhaseRef.current = getFabReactivationPhase;
  const runFabPhase1ReactivationWithRestore = useCallback(() => {
    const _saved = Number(getSetting('fab_map_cycle_phase')) || 1;
    const _ownRoute = isAdmin && selectedDriverId === currentUser?.id;
    const _evaluate = (attempt) => {
      const target = getFabReactivationPhaseRef.current();
    try { remoteLogger.info(`[FabPhaseRestore] comboTimer | selDriver=${selectedDriverId} | saved=${Number(getSetting('fab_map_cycle_phase')) || 1} | target=${target} | dwsoN=${(deliveriesWithStopOrderRef.current || []).length}`); } catch (_) {}
      const ownCommitted = (deliveriesWithStopOrderRef.current || []).some((d) => d && d.driver_id === currentUser?.id);
      if (target === 1 && _ownRoute && (_saved === 2 || _saved === 3) && !ownCommitted && attempt < 6) {
        // Saved 2/3 but the own-route deliveries for this selection haven't
        // committed — wait and re-evaluate with fresh data.
        fabReactivationTimerRef.current = setTimeout(() => {
          fabReactivationTimerRef.current = null;
          _evaluate(attempt + 1);
        }, 400);
        return;
      }
      runFabPhase1Reactivation(target);
    };
    _evaluate(0);
  }, [isAdmin, selectedDriverId, currentUser?.id, runFabPhase1Reactivation]);


  // Arm on combo change — post-boot only (the boot chain owns the first activation)
  useEffect(() => {
    const combo = `${format(selectedDate, 'yyyy-MM-dd')}-${selectedDriverId}`;
    const prevCombo = lastFabComboRef.current;
    lastFabComboRef.current = combo;
    if (!initialMapViewApplied) return;       // boot not finished — staggered chain handles it
    if (!prevCombo || prevCombo === combo) return;
    pendingFabReactivationComboRef.current = combo;
    // Fallback: empty selection (no markers will ever render) — still reactivate
    const t = setTimeout(() => {
      if (pendingFabReactivationComboRef.current === combo) {
        pendingFabReactivationComboRef.current = null;
        runFabPhase1ReactivationWithRestore();
      }
    }, 2500);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedDate, selectedDriverId, initialMapViewApplied, runFabPhase1ReactivationWithRestore]);

  // Fire once the new selection's markers have rendered (deliveriesWithStopOrder committed).
  // CRITICAL: NO cleanup here. This effect re-runs on every state update during the
  // date-change sync (deliveriesWithStopOrder identity changes several times:
  // IDB snapshot → lock → fresh server data → apply). A returned cleanup would cancel
  // the armed 250ms timer before it ever fired, and since pending was already cleared
  // the reactivation was lost entirely — the "FAB never activates after markers
  // render" bug. The timer ref guards against double-arming and self-clears.
  useEffect(() => {
    const combo = `${format(selectedDate, 'yyyy-MM-dd')}-${selectedDriverId}`;
    if (pendingFabReactivationComboRef.current !== combo) return;
    if (!deliveriesWithStopOrder || deliveriesWithStopOrder.length === 0) return;
    if (fabReactivationTimerRef.current) return; // already armed
    // Markers committed in this render — give Leaflet a moment to paint the layers
    fabReactivationTimerRef.current = setTimeout(() => {
      fabReactivationTimerRef.current = null;
      if (pendingFabReactivationComboRef.current !== combo) return; // superseded by a newer combo
      pendingFabReactivationComboRef.current = null;
      runFabPhase1ReactivationWithRestore();
    }, 250);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deliveriesWithStopOrder, selectedDate, selectedDriverId, runFabPhase1ReactivationWithRestore]);

  // CRITICAL: Enable FAB repositioning once stop cards are measured
  useEffect(() => {
    if (stopCardsBaseHeight > 0 && !cardsReadyForFAB) {
      setCardsReadyForFAB(true);
    } else if (deliveriesWithStopOrder.length === 0 && !cardsReadyForFAB) {
      // No cards to render - enable immediately
      setCardsReadyForFAB(true);
    } else if (isAllDriversMode && !isDispatcher && !cardsReadyForFAB) {
      // All Drivers mode (non-dispatcher) - cards are hidden, FABs stay at bottom
      setCardsReadyForFAB(true);
    }
  }, [stopCardsBaseHeight, deliveriesWithStopOrder.length, cardsReadyForFAB, isAllDriversMode, isDispatcher]);

  const handleDateChange = useCallback(async (date) => {
    setIsExpanded(false);setSelectedCardId(null);cardExpandedAtRef.current = null;setAreCardsVisible(false);setCurrentToNextPolyline(null);setDriverRoutes([]);
    hasShownSummaryRef.current.clear();setIsCalendarOpen(false);
    setSelectedDate(date);
    globalFilters.setSelectedDate(date, currentUser?.id);
    const dateStr = format(date, 'yyyy-MM-dd');
    setIsEntityUpdating(true);
    smartRefreshManager.clearPendingUpdates();
    try {
      // Delegate to Layout's triggerFullDataLoad — runs the full 4-step UI-safe sync
      // (globalFilters.setSelectedDate above already invalidated the 5-min cooldown)
      // (offline snapshot → lock UI → fetch fresh data → unlock + apply)
      await refreshData(true);
      // Refresh driver location markers with new date context
      const _aus = await offlineDB.getAll(offlineDB.STORES.APP_USERS).catch(() => appUsers);
      const _ap = (_aus?.length > 0 ? _aus : appUsers);
      if (_ap?.length > 0) {
        driverLocationPoller.processLocationData(currentUser, (deliveries||[]).filter((d)=>d?.delivery_date===dateStr), drivers, stores, _ap, new Date(dateStr+'T00:00:00'), true, 'Dashboard', showAllDriverMarkers||selectedDriverId==='all');
        window.dispatchEvent(new CustomEvent('driverLocationsUpdated', { detail: { appUsers: _ap, forceAll: true } }));
      }
      // Dispatcher: existing pickup driver → schedule override → store default driver
      if (isDispatcher && !isAdmin) { const _dayIdx=new Date(dateStr+'T00:00:00').getDay(),_isSat=_dayIdx===6,_isSun=_dayIdx===0;const _storeId=String((currentUser?.store_ids||[])[0]||'');const _store=(stores||[]).find((s)=>s&&String(s.id)===_storeId);const _driverInAU=(id)=>!!id&&appUsers.some((au)=>au?.user_id===id&&au?.app_roles?.includes('driver'));const _def=()=>{if(!_store)return'';if(_isSat)return _store.saturday_am_driver_id||_store.saturday_pm_driver_id||'';if(_isSun)return _store.sunday_am_driver_id||_store.sunday_pm_driver_id||'';return _store.weekday_am_driver_id||_store.weekday_pm_driver_id||'';};let _f='';if(_storeId){// Priority 1: driver with existing store pickup for this date
      const _pd=(deliveries||[]).find((d)=>d&&d.delivery_date===dateStr&&d.store_id===_storeId&&!d.patient_id&&d.driver_id&&!['cancelled','failed'].includes(d.status))?.driver_id||'';if(_pd&&_driverInAU(_pd)){_f=_pd;}else{try{const _ov=await base44.entities.DriverScheduleOverride.filter({date:dateStr,store_id:_storeId});const _ovId=(_ov||[]).find((o)=>o&&String(o.store_id)===_storeId)?.driver_id||'';if(!window.__dispatcherOverrideDriverIds)window.__dispatcherOverrideDriverIds={};window.__dispatcherOverrideDriverIds[dateStr]=_ovId?[_ovId]:[];_f=_ovId&&_driverInAU(_ovId)?_ovId:'';if(!_f)_f=_def();}catch(_){_f=_def();}}}setSelectedDriverId(_f);globalFilters.setSelectedDriverId(_f); }
      window.dispatchEvent(new CustomEvent('refreshDeliveryStats'));
      await new Promise((r) => setTimeout(r, 200));
      if (mapLockTimeoutRef.current) { clearTimeout(mapLockTimeoutRef.current); mapLockTimeoutRef.current = null; }
      mapLockExpiresAtRef.current = null;
      mapViewPhaseRef.current = 1; isMapViewLockedRef.current = true; pendingPhaseRef.current = 1;
      setMapViewPhase(1); setIsMapViewLocked(true);
      lastProgrammaticMapMoveRef.current = Date.now();window._lastProgrammaticMapMove = Date.now();
      setMapViewTrigger((prev) => prev + 1);
      centerNextDeliveryCard(deliveriesWithStopOrder);
      fabControlEvents.notifyDataReady();
      fabControlEvents.notifyDoneButtonClicked(250);
      const _dcExp = Date.now() + 250; mapLockExpiresAtRef.current = _dcExp;
      mapLockTimeoutRef.current = setTimeout(() => { if (mapLockExpiresAtRef.current === _dcExp) { isMapViewLockedRef.current = false; setIsMapViewLocked(false); mapLockExpiresAtRef.current = null; mapLockTimeoutRef.current = null; } }, 250);
    } catch (error) {
      console.error('❌ [Dashboard] Date change failed:', error);
    } finally {
      setIsEntityUpdating(false);
    }
    }, [currentUserId, selectedDate, refreshData, setIsEntityUpdating, appUsers]);

  const handleDriverChange = useCallback(async (driverId) => {
    const reqId = Date.now();
    driverChangeRequestIdRef.current = reqId;
    driverChangeInProgressRef.current = true;
    hasShownSummaryRef.current.clear();
    const nextTrigger = mapViewTrigger + 1;
    // OWNER REPORT (Dec 13 2026): remember that a REAL pick was made, so the boot
    // restore can tell a deliberate choice (including picking yourself) from the old
    // fallback that wrote the admin's own id with no user action.
    try { localStorage.setItem('rx_selected_driver_explicit', String(driverId || 'all')); } catch (_) {}
    setSelectedDriverId(driverId);globalFilters.setSelectedDriverId(driverId, currentUser?.id);
    try {
      setIsExpanded(false);setSelectedCardId(null);cardExpandedAtRef.current = null;setAreCardsVisible(false);setCurrentToNextPolyline(null);setDriverRoutes([]);window.dispatchEvent(new CustomEvent('clearRoutePolylines'));
      setIsEntityUpdating(true);

      // CRITICAL: Uncheck "Show All" when switching to "All Drivers" mode to prevent duplicate markers
      if (driverId === 'all' && showAllDriverMarkers) {
        setShowAllDriverMarkers(false);
        if (currentUser?.id) {
          saveSetting(currentUser.id, 'show_all_driver_markers', false);
        }
        window.dispatchEvent(new CustomEvent('showAllDriverMarkersChanged', { detail: { value: false } }));
      }

      if (currentUser?.id) {
        saveSetting(currentUser.id, 'selected_driver_id', driverId);
      }

      const dateStr = format(selectedDate, 'yyyy-MM-dd');

      // Load ALL drivers for the selected date so dashboard state stays complete
      // IDB-FIRST (owner report Nov 6 2026): a driver change re-pulled the whole
      // date from the server. forceRefresh=false reads the offline slice that is
      // already on the device and lets the background sync catch up.
      const freshDeliveries = await loadPriorityDeliveriesForSelection(dateStr, 'all', false);

      if (driverChangeRequestIdRef.current !== reqId) return;
      if (driverId && driverId !== 'all') {
        smartRefreshManager.clearPendingUpdatesForDriver(driverId, dateStr);
      } else {
        smartRefreshManager.clearPendingUpdates();
      }

      if (updateDeliveriesLocally) {
        updateDeliveriesLocally(mergeDeliveriesForDate({ deliveries: _liveDeliveriesForMerge(deliveries), selectedDateStr: dateStr, freshDeliveries }), true);
      }

      // CRITICAL: Wait for markers to render BEFORE dispatching event or triggering map
      await new Promise((resolve) => setTimeout(resolve, 650));
      if (driverChangeRequestIdRef.current !== reqId) return;

      if (typeof window.__fabFlashUpdate === 'function') window.__fabFlashUpdate('route_change');
      window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
        detail: { driverId, deliveryDate: dateStr, triggeredBy: 'driverChange' }
      }));

      // CRITICAL: Force stats refresh immediately after driver change
      window.dispatchEvent(new CustomEvent('refreshDeliveryStats'));

      // CRITICAL: Trigger FAB/map only after priority load + render is complete
      if (mapLockTimeoutRef.current) {
        clearTimeout(mapLockTimeoutRef.current);
        mapLockTimeoutRef.current = null;
      }
      mapLockExpiresAtRef.current = null;

      // OWNER SPEC (Oct 19 2026, follow-up): this hard reset to phase 1 was
      // overriding the saved-phase reactivation when an admin switched BACK to
      // their own route — the owner saw phase 1 even though the saved setting
      // said 2/3. The driver-change reset now honors the same rule as the
      // combo-reactivation effects: admins returning to their OWN route
      // reactivate their saved fab_map_cycle_phase (availability-checked);
      // every other case (other drivers' routes, date changes) keeps phase 1.
      const _reactPhase = getFabReactivationPhase({ driverId, deliveries: freshDeliveries });
      try { remoteLogger.info(`[FabPhaseRestore] driverChangeTail | target=${driverId} | own=${driverId === currentUser?.id} | saved=${Number(getSetting('fab_map_cycle_phase')) || 1} | react=${_reactPhase} | freshN=${(freshDeliveries || []).length}`); } catch (_) {}
      mapViewPhaseRef.current = _reactPhase; isMapViewLockedRef.current = true; pendingPhaseRef.current = _reactPhase;
      setMapViewPhase(_reactPhase); setIsMapViewLocked(true);
      lastProgrammaticMapMoveRef.current = Date.now(); window._lastProgrammaticMapMove = Date.now();
      setMapViewTrigger(nextTrigger); centerNextDeliveryCard(deliveriesWithStopOrder);
      // PHASE-STOMP FIX (owner report Oct 20 2026): notifyDoneButtonClicked's handler
      // forces setFabPhase(1, true). Called unconditionally it stomped the restored
      // phase 2/3 to phase 1, and the _reactPhase>1 branch below then killed the 250ms
      // unlock timer the handler had armed — the FAB ended up locked PERMANENTLY in
      // phase 1 at the end of the driver change. Only send it for the phase-1 case,
      // where setFabPhase(1, true) is a harmless no-op.
      if (_reactPhase === 1) fabControlEvents.notifyDoneButtonClicked(250);
      if (mapLockTimeoutRef.current) { clearTimeout(mapLockTimeoutRef.current); mapLockTimeoutRef.current = null; }
      // Phase 2/3 stay LOCKED after the switch (boot-chain parity: shouldLock = phase > 1);
      // phase 1 keeps the brief lock-unlock so the user can pan the overview.
      if (_reactPhase > 1) {
        mapLockExpiresAtRef.current = null; mapLockTimeoutRef.current = null;
      } else {
        const _exp = Date.now() + 250; mapLockExpiresAtRef.current = _exp;
        mapLockTimeoutRef.current = setTimeout(() => { if (mapLockExpiresAtRef.current === _exp) { isMapViewLockedRef.current = false; setIsMapViewLocked(false); mapLockExpiresAtRef.current = null; mapLockTimeoutRef.current = null; } }, 250);
      }
    } catch (error) {
      console.error('❌ [Dashboard] Driver change failed:', error);
    } finally {
      if (driverChangeRequestIdRef.current === reqId) {
        setIsEntityUpdating(false);
        driverChangeInProgressRef.current = false;
      }
    }
  }, [currentUserId, selectedDate, refreshData, setIsEntityUpdating, appUsers, showAllDriverMarkers, mapViewTrigger, getFabReactivationPhase]);

  // KITT bar phased optimization messages — extracted to useKittOptimizationMessages
  useKittOptimizationMessages(setOptimizationMessage);

  useEffect(() => {
    const dateStr = format(selectedDate, 'yyyy-MM-dd');
    window.__currentDashboardContext = {
      driverId: selectedDriverId === 'all' ? null : selectedDriverId,
      deliveryDate: dateStr,
    };
    window.dispatchEvent(new CustomEvent('dashboardContextChanged', { detail: window.__currentDashboardContext }));
    return () => {
      window.__currentDashboardContext = null;
      window.dispatchEvent(new CustomEvent('dashboardContextChanged', { detail: null }));
    };
  }, [selectedDriverId, selectedDate]);

  const handleAIToggle = useCallback(() => {
    const newValue = !isAIEnabled;
    setIsAIEnabled(newValue);
    localStorage.setItem('rxdeliver_ai_enabled', String(newValue));

    if (!newValue) {
      setShowAIAssistant(false);
      setHasUnreadAIAlerts(false);
    }
  }, [isAIEnabled]);

  const handleMarkerClick = useCallback((delivery) => {
    // Minimize any expanded stop card when tapping on a map marker
    setSelectedCardId(null);

    // CRITICAL: Clear timers and unlock FAB
    if (mapLockTimeoutRef.current) {
      clearTimeout(mapLockTimeoutRef.current);
      mapLockTimeoutRef.current = null;
    }
    mapLockExpiresAtRef.current = null;
    setIsMapViewLocked(false);
    lastUserInteractionRef.current = Date.now();

    const cardElement = document.getElementById(`stop-card-${delivery.id}`);
    if (cardElement) {
      cardElement.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
    }

    // Auto-open Patient History panel for dispatchers clicking patient markers (any status)
    if (
      delivery.patient_id &&
      isDispatcher &&
      (!currentUserStoreIds?.length || currentUserStoreIds.includes(delivery.store_id))
    ) {
      setTimeout(() => {
        const patient = patients.find((p) => p && p.id === delivery.patient_id);
        window.dispatchEvent(new CustomEvent('openPatientHistoryPanel', {
          detail: { patientId: delivery.patient_id, patient }
        }));
      }, 400);
    }
  }, [isDispatcher, isAdmin, currentUserStoreIds, patients]);

  // Collapse expanded stop card when Patient History panel is closed
  useEffect(() => {
    const handlePatientHistoryPanelClosed = () => {
      setSelectedCardId(null);
      setHighlightedCardId(null);
      cardExpandedAtRef.current = null;
      // Programmatic collapse — do NOT restore map view
      setPreviousMapState(null);
    };
    window.addEventListener('patientHistoryPanelClosed', handlePatientHistoryPanelClosed);
    return () => window.removeEventListener('patientHistoryPanelClosed', handlePatientHistoryPanelClosed);
  }, [previousMapState]);

  // BUG FIX: collapseExpandedStopCardsForDriver()/collapseAllStopCards() only ever reached
  // HorizontalStopCards.jsx's local handler, which forwards to the onSelectionChange prop
  // (DashboardView.jsx's handleStopCardSelectionChange — the BULK CHECKBOX selection map,
  // which no-ops on a null id) instead of ever touching Dashboard's own `selectedCardId`.
  // So any caller relying purely on that event (e.g. the COD Save/Save & Complete flow,
  // which never goes through handleStatusUpdate.jsx's direct setSelectedCardId(null) call)
  // never actually collapsed the card — it looked like a timing issue but the event simply
  // never reached the real state. Listen for it here too so the event is a real, authoritative
  // collapse regardless of which flow dispatches it.
  useEffect(() => {
    const handleCollapseAllStopCardsEvent = (event) => {
      if (!selectedCardId) return;
      const targetDriverId = event?.detail?.driverId;
      if (targetDriverId) {
        const selectedDelivery = (deliveries || []).find((d) => d?.id === selectedCardId);
        if (selectedDelivery?.driver_id && selectedDelivery.driver_id !== targetDriverId) return;
      }
      setSelectedCardId(null);
      setHighlightedCardId(null);
      cardExpandedAtRef.current = null;
      // Programmatic collapse — do NOT restore map view
      setPreviousMapState(null);
    };
    window.addEventListener('collapseAllStopCards', handleCollapseAllStopCardsEvent);
    return () => window.removeEventListener('collapseAllStopCards', handleCollapseAllStopCardsEvent);
  }, [selectedCardId, deliveries, previousMapState]);

  // OWNER RULE (Dec 20 2026): "if a stop card is expanded and the user expands the
  // stats card to stop card should contract and vice versa ...". The stats card and
  // an expanded stop card are mutually exclusive; the one opened LAST wins. This one
  // effect owns the rule for every path (chevron, card click, marker, COD flows),
  // so no single caller can leave both open. expansionOwnerRef records which side
  // most recently went closed -> open, because the effects alone cannot tell order.
  const expansionOwnerRef = useRef(null);
  const prevCardOpenRef = useRef(false);
  const prevStatsOpenRef = useRef(false);
  useEffect(() => {
    const cardOpen = !!selectedCardId;
    const statsOpen = !!isExpanded;
    if (cardOpen && !prevCardOpenRef.current) expansionOwnerRef.current = 'card';
    if (statsOpen && !prevStatsOpenRef.current) expansionOwnerRef.current = 'stats';
    prevCardOpenRef.current = cardOpen;
    prevStatsOpenRef.current = statsOpen;

    const { collapseCard, collapseStats } = resolveExpansionConflict({
      cardOpen, statsOpen, lastExpanded: expansionOwnerRef.current,
    });
    if (collapseStats) setIsExpanded(false);
    if (collapseCard) {
      setSelectedCardId(null);
      setHighlightedCardId(null);
      cardExpandedAtRef.current = null;
      // Programmatic collapse — do NOT restore map view
      setPreviousMapState(null);
    }
  }, [selectedCardId, isExpanded]);

  // The stats card's chevron dispatches `collapseSelectedStopCard` before it opens.
  // That event only ever reached HorizontalStopCards' local handler, which forwards
  // to DashboardView's bulk-checkbox `onSelectionChange` and NO-OPS on a null id —
  // so expanding the stats card never actually collapsed the open stop card. Same
  // bug class the `collapseAllStopCards` listener above was added for; listen here
  // so the event is authoritative.
  useEffect(() => {
    const handleCollapseSelectedStopCardEvent = () => {
      if (!selectedCardId) return;
      setSelectedCardId(null);
      setHighlightedCardId(null);
      cardExpandedAtRef.current = null;
      // Programmatic collapse — do NOT restore map view
      setPreviousMapState(null);
    };
    window.addEventListener('collapseSelectedStopCard', handleCollapseSelectedStopCardEvent);
    return () => window.removeEventListener('collapseSelectedStopCard', handleCollapseSelectedStopCardEvent);
  }, [selectedCardId, previousMapState]);

  // ── GuideAssistant: open add-delivery form directly from Dashboard ──────────
  useEffect(() => {
    const handleOpenAddDelivery = () => {
      // PAST-DATE ADD GATE (owner spec Oct 28 2026) — same rule set as the +
      // button: drivers/dispatchers are refused on a past date, an admin must
      // confirm what the add will do to that past route.
      const guard = getPastDateAddGuard({ selectedDate, deliveries: filteredDeliveries, currentUser });
      if (guard.blocked) {
        toast.error(guard.message);
        return;
      }
      if (guard.needsConfirm && !window.confirm(guard.message)) return;
      setEditingDelivery(null);
      setShowDeliveryForm(true);
    };
    window.addEventListener('rxdeliver_open_add_to_route', handleOpenAddDelivery);
    return () => window.removeEventListener('rxdeliver_open_add_to_route', handleOpenAddDelivery);
  }, [setEditingDelivery, setShowDeliveryForm, selectedDate, filteredDeliveries, currentUser]);

  const handleCardClick = useCallback((delivery) => {
    if (!delivery || !delivery.id) {
      return;
    }

    // CRITICAL: Disable proximity snap for 5 minutes when card is clicked
    lastUserInteractionRef.current = Date.now();

    if (selectedCardId === delivery.id) {
      // Collapsing: clear card state — NO map update (no panning/zooming on card expand/collapse)
      setSelectedCardId(null); setHighlightedCardId(null); cardExpandedAtRef.current = null;
      setPreviousMapState(null);
      window.dispatchEvent(new CustomEvent('collapseStatsCard'));
      return;
    } else {
      // Card is being expanded
      if (isDispatcher && currentUser?.store_ids && !currentUser.store_ids.includes(delivery.store_id)) {
        if (selectedCardId) { setSelectedCardId(null); setHighlightedCardId(null); cardExpandedAtRef.current = null; }
      }
      // Collapse the stats card when a stop card expands or collapses (mutual exclusion)
      if (isExpanded) setIsExpanded(false);
      window.dispatchEvent(new CustomEvent('collapseStatsCard'));
      setSelectedCardId(delivery.id);
      setHighlightedCardId(delivery.id);
      cardExpandedAtRef.current = Date.now();

      // Card expand — do not touch the FAB lock state. The MAP does follow the
      // card again (owner request Dec 1 2026): on a phone it centres that
      // stop's marker exactly like a marker tap, and on wider screens it fits
      // the stop AND its originating store into the map area left visible above
      // the expanded card. Delayed so the card has finished growing and
      // getMapPadding() reads the EXPANDED height, not the collapsed strip.
      try {
        const _stopPatient = delivery.patient_id
          ? patients.find((p) => p && p.id === delivery.patient_id)
          : null;
        const _stopStore = delivery.store_id
          ? stores.find((st) => st && st.id === delivery.store_id)
          : null;
        const _stopLat = Number(_stopPatient?.latitude ?? _stopStore?.latitude);
        const _stopLng = Number(_stopPatient?.longitude ?? _stopStore?.longitude);
        const _hasStop = Number.isFinite(_stopLat) && Number.isFinite(_stopLng) && (_stopLat !== 0 || _stopLng !== 0);
        const _originLat = Number(_stopStore?.latitude);
        const _originLng = Number(_stopStore?.longitude);
        const _hasOrigin = Number.isFinite(_originLat) && Number.isFinite(_originLng)
          && (_originLat !== 0 || _originLng !== 0)
          && !(Math.abs(_originLat - _stopLat) < 1e-6 && Math.abs(_originLng - _stopLng) < 1e-6);
        if (_hasStop) {
          setTimeout(() => {
            if (isMobile || !_hasOrigin) {
              // PHONE (and any card with no separate store): behave exactly like
              // a marker tap — the shared pan helper keeps it clear of the
              // expanded card and zooms to the same floor a tap uses.
              window.__rxPanToStopPoint?.(_stopLat, _stopLng);
              return;
            }
            // WIDER SCREENS: stop marker + originating store, inside the map
            // area the expanded card leaves visible.
            const _padding = typeof getMapPadding === 'function' ? getMapPadding(false) : {};
            setShouldFitBounds({
              bounds: [[_stopLat, _stopLng], [_originLat, _originLng]],
              options: { ...(_padding || {}), maxZoom: 17.5, animate: true, duration: 0.35 }
            });
            setMapCenter(null); setMapZoom(null);
          }, 360);
        }
      } catch (_cardMapErr) { /* card expand must never break the click */ }

      // CRITICAL: Auto-center card in horizontal scroll - increased delay for reliability
      setTimeout(() => {
        const cardElement = document.getElementById(`stop-card-${delivery.id}`);
        if (cardElement) {
          cardElement.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
        }
      }, 300);
    }
    }, [selectedCardId, previousMapState, isMobile, patients, stores, getMapPadding, setShouldFitBounds, setMapCenter, setMapZoom]);

  const handleSaveDeliveryRef = useRef(null);
  const handleSaveDelivery = useCallback(async (deliveryData) => {
    const _doSave = _handleSaveDeliveryStatic; // static: must work with no signal
    return _doSave(deliveryData, { editingDelivery, drivers, deliveries, patients, stores, currentUser, selectedDate, updateDeliveriesLocally, applyDeliveryChangesLocally, refreshData, setShowDeliveryForm, setEditingDelivery, hasAutoSelectedRef, setIsEntityUpdating, smartRefreshManager, handleDualDriverOptimization });
  }, [editingDelivery, drivers, deliveries, patients, stores, currentUserId, selectedDate, updateDeliveriesLocally, applyDeliveryChangesLocally, refreshData, setIsEntityUpdating]);
  handleSaveDeliveryRef.current = handleSaveDelivery;

  const handleReoptimizeRoute = async () => {
    handleReoptimizeRouteRef.current = handleReoptimizeRoute;
    const mod = await import('@/components/dashboard/handleReoptimizeRoute');
    // CRITICAL: Use the selected driver ID (not currentUser.id) so admins viewing
    // a specific driver's route optimize that driver — not themselves.
    const targetDriverId = selectedDriverId && selectedDriverId !== 'all' ? selectedDriverId : currentUser.id;
    return mod.handleReoptimizeRoute({
      currentUser, selectedDate, appUsers, format,
      driverId: targetDriverId,
      setIsReoptimizing, setOptimizationMessage, setIsEntityUpdating, setSkippedStopsDialogData,
      refreshData, isMapViewLockedRef, setIsMapViewLocked, setMapViewTrigger,
      // Pass local in-memory data to the client-side route engine
      deliveries: deliveriesRef.current, patients: patientsRef.current, stores: storesRef.current,
    });
  };

  const handleDualDriverOptimization = (originalDriverId, newDriverId, deliveryDate, originalDeliveryDate) =>
    runDualDriverOptimization({ originalDriverId, newDriverId, deliveryDate, originalDeliveryDate, patients, stores, appUsers });

  const handleEditDelivery = useCallback((delivery) => {
    // Pause any pending debounced optimization for this driver+date
    // so we don't fire mid-edit if the user is chaining edits quickly.
    if (delivery?.driver_id && delivery?.delivery_date) {
      import('@/components/utils/optimizationDebouncer').then(({ pauseDeferredOptimization }) => {
        pauseDeferredOptimization(delivery.driver_id, delivery.delivery_date);
      }).catch(() => {});
    }
    setEditingDelivery(delivery || null);
    setShowDeliveryForm(true);
  }, []);

  const handleEditPatient = useCallback((patient) => {
    // OWNER DIRECTIVE (Dec 15 2026): "only the Dispatchers and App Owner should
    // have access to edit patient records." The stop card menu item is already
    // limited to that set; this refuses the opener itself.
    if (!canEditPatientRecords(currentUser)) return;
    setEditingPatient(patient);
    setPatientFormCallback(null);
    setShowPatientForm(true);
  }, [currentUser]);

  // The store Add to Route has resolved for the stop being added. Held here so the Add
  // New Patient dialog can adopt it even when it resolves after the dialog opened.
  const [newPatientDefaultStoreId, setNewPatientDefaultStoreId] = useState(null);
  const handleDeliveryDefaultStoreChange = useCallback((storeId) => {
    setNewPatientDefaultStoreId(storeId || null);
  }, []);

  const handleCreatePatientFromDelivery = useCallback((callback, initialData = null, mode = null) => {
    setEditingPatient(initialData);
    setPatientFormCallback(() => callback);
    setPatientFormMode(mode); // 'duplicate' | 'newAddress' | null
    setShowPatientForm(true);
  }, []);

  const handleSavePatient = useCallback(async (patientData) => {
    setShowPatientForm(false);

    if (patientFormCallback && patientData) {
      patientFormCallback(patientData);
    }

    setEditingPatient(null);
    setPatientFormCallback(null);
    setPatientFormMode(null);
  }, [patientFormCallback]);

  const triggerPostDeleteOperations = async (driverId, deliveryDate, wasNextDelivery, deletedDeliveryId = null, deletedStop = null) => {
    try {
      setIsEntityUpdating(true); pauseOfflineSync(); await new Promise((r) => setTimeout(r, 100));

      // Check if any active stops remain for this driver/date after deletion.
      // Terminal statuses don't count as "active" for routing purposes.
      // CRITICAL: Filter out the just-deleted delivery ID so the optimizer never sees it.
      const TERMINAL_STATUSES = ['completed', 'failed', 'cancelled'];
      const driverDeliveries = (deliveriesRef.current || []).filter(
        (d) => d && d.driver_id === driverId && d.delivery_date === deliveryDate
          && d.id !== deletedDeliveryId
      );
      const remainingActiveStops = driverDeliveries.filter(
        (d) => !TERMINAL_STATUSES.includes(String(d.status || ''))
      );

      if (remainingActiveStops.length === 0) {
        console.log('[DELETE] No active stops remaining — skipping optimization, stop reorder & polylines');
        // Still dispatch the event so UI updates (clears next-delivery badge etc.)
        window.dispatchEvent(new CustomEvent('deliveriesUpdated', { detail: { driverId, deliveryDate, triggeredBy: 'deleteDelivery', alreadyOptimized: true } }));
        // Still run the duty check — driver should be toggled off duty with no stops
        try {
          const { checkAndToggleOffDutyAfterDelete } = await import('../components/utils/postDeleteDutyCheck');
          await checkAndToggleOffDutyAfterDelete({
            driverId,
            deliveryDate,
            remainingDeliveries: driverDeliveries,
            appUsers,
            base44,
          });
        } catch (dutyErr) {
          console.warn('⚠️ [DELETE] Post-delete duty check failed:', dutyErr?.message || dutyErr);
        }
        return;
      }

      await recalculateStopOrders(driverId, deliveryDate);

      const { performRouteOptimization } = await import('@/components/utils/routeOptimizationCoordinator');
      const driverAppUser = appUsers.find((au) => au?.user_id === driverId);
      const currentLocation = driverAppUser?.current_latitude && driverAppUser?.current_longitude
        ? { lat: driverAppUser.current_latitude, lon: driverAppUser.current_longitude }
        : null;

      const result = await performRouteOptimization({
        driverId,
        deliveryDate,
        currentLocation,
        deliveries: driverDeliveries,
        patients: patientsRef.current,
        stores: storesRef.current,
        appUsers,
        source: 'delete_delivery',
        // Oct 9 2026 delete-path fix:
        // (a) ALWAYS run the engine after an active-stop delete. The old
        //     skipOptimize: !wasNextDelivery skipped the engine entirely for
        //     non-next deletes, so the remaining legs' polylines stayed chained
        //     THROUGH the deleted stop (stale route lines) and ETAs went stale.
        //     preserveExistingOrder keeps the compacted order for non-next
        //     deletes: polylines/ETAs regenerate along the correct chain, no
        //     re-sequencing.
        // (b) If the deleted stop WAS isNextDelivery, pass clearNextDeliveryLock
        //     so the engine re-elects the first active stop of the re-optimized
        //     route as next. Previously the engine stamped isNextDelivery=false
        //     on EVERY remaining stop (explicit flag deleted + route already
        //     in progress → nextStopId null) and nothing ever re-established
        //     the flag: no pulsating marker, no next-delivery badge.
        preserveExistingOrder: !wasNextDelivery,
        clearNextDeliveryLock: wasNextDelivery,
      });

      if (result.success && Array.isArray(result.freshDeliveries) && result.freshDeliveries.length > 0) {
        updateDeliveriesLocally?.(result.freshDeliveries, false);
      } else {
        invalidate('Delivery'); await refreshData();
      }

      // OWNER REPORT (Dec 9 2026): deleting the stop that held the isNextDelivery
      // flag lost the deviation points the driver recorded while driving toward
      // it — the engine can only transfer points it can still see, and this stop
      // is gone before it runs. The re-optimized route's new next stop now takes
      // them, and its current leg is redrawn through them.
      if (wasNextDelivery && deletedStop) {
        try {
          const { transferDeviationsAfterDelete } = await import('@/components/utils/deviationTransferOnDelete');
          await transferDeviationsAfterDelete({
            deletedStop,
            driverId,
            deliveryDate,
            freshDeliveries: result?.freshDeliveries || null,
            deliveries: driverDeliveries,
            currentLocation,
            patients: patientsRef.current || null,
            stores: storesRef.current || null,
            appUsers,
            source: 'dashboard_delete',
          });
        } catch (transferErr) {
          console.warn('⚠️ [DELETE] Deviation transfer failed (non-blocking):', transferErr?.message || transferErr);
        }
      }
      window.dispatchEvent(new CustomEvent('deliveriesUpdated', { detail: { driverId, deliveryDate, triggeredBy: 'deleteDelivery', alreadyOptimized: true } }));

      // After post-delete ops, check if the driver has zero active/pending stops remaining.
      // If so, toggle them off duty and close the open DriverDailyActivity segment
      // with end_time = last completed stop's actual_delivery_time.
      try {
        const { checkAndToggleOffDutyAfterDelete } = await import('../components/utils/postDeleteDutyCheck');
        const remainingDriverDeliveries = (deliveriesRef.current || []).filter(
          (d) => d && d.driver_id === driverId && d.delivery_date === deliveryDate
            && d.id !== deletedDeliveryId
        );
        await checkAndToggleOffDutyAfterDelete({
          driverId,
          deliveryDate,
          remainingDeliveries: remainingDriverDeliveries,
          appUsers,
          base44,
        });
      } catch (dutyErr) {
        console.warn('⚠️ [DELETE] Post-delete duty check failed:', dutyErr?.message || dutyErr);
      }
    } catch (e) { console.error('❌ [DELETE] Background ops failed:', e); } finally { resumeOfflineSync(); setIsEntityUpdating(false); }
  };

  const handleDeleteDelivery = useCallback(async (deliveryId) => {
    const targetDelivery = deliveriesWithStopOrder.find((d) => d && d.id === deliveryId);
    if (!targetDelivery) { console.error('❌ [DELETE] Not found'); throw new Error('Delivery not found'); }
    const { driverId: _did, delivery_date: _dd, patient_id: _pid, stop_id: _sid, status: _st, cod_total_amount_required: _cod, isNextDelivery: _isNext } = { driverId: targetDelivery.driver_id, ...targetDelivery };
    // Only trigger full re-optimization if this was an active (non-pending) stop
    const _isActive = _st && !['pending', 'completed', 'failed', 'cancelled'].includes(_st);
    const _wasNext = _isActive && !!_isNext;
    if (!_pid && _sid) {
      const pending = deliveriesWithStopOrder.filter((d) => d && d.puid === _sid && d.status === 'pending' && d.patient_id);
      if (pending.length) { const { deleteDeliveryLocal: ddl } = await import('../components/utils/offlineMutations'); for (const p of pending) await ddl(p.id); }
    }
    // Square COD cleanup is now handled inside deleteDeliveryLocal — no need for conditional delete here.
    const { deleteDeliveryLocal } = await import('../components/utils/offlineMutations');
    // CRITICAL: Await the delete so IDB + backend are both committed before
    // triggerPostDeleteOperations runs. Otherwise the optimizer reads stale
    // deliveriesRef.current that still contains the deleted delivery, generates
    // polylines for it, and re-inserts it into the UI via freshDeliveries.
    await deleteDeliveryLocal(deliveryId);
    // OWNER REQUEST (Dec 30 2026): a deleted RETURN stop hands its failed
    // deliveries back to the failed-deliveries list (buttons live again, badge
    // recounts). Runs on the record we just deleted, which is the only copy of
    // the patient names + failure dates + store.
    {
      const { reopenFailedOriginalsForReturn } = await import('../components/utils/returnReopenOnDelete');
      await reopenFailedOriginalsForReturn(targetDelivery).catch(() => null);
    }
    if (selectedCardId === deliveryId) setSelectedCardId(null);
    if (_isActive) {
      triggerPostDeleteOperations(_did, _dd, _wasNext, deliveryId, targetDelivery);
    } else if (_did && _dd) {
      // OWNER RULE (Robert Dec 8 2026): deleting a PENDING stop never ran the
      // post-delete duty check, because triggerPostDeleteOperations only fires for
      // active stops. A driver whose last remaining work was pending therefore
      // stayed on duty (or on break) with an empty route. A pending delete needs no
      // optimization, but it does need the duty check.
      // The AppUser is resolved inside the helper from the server, so this does not
      // depend on the (possibly stale) appUsers captured by this callback.
      try {
        const remainingAfterDelete = (deliveriesRef.current || []).filter(
          (d) => d && d.driver_id === _did && d.delivery_date === _dd && d.id !== deliveryId
        );
        // Cheap local test first: a pending delete usually leaves work behind, and
        // the helper resolves the AppUser from the server when appUsers is absent.
        // Only pay that read when the route actually looks empty.
        const stillHasWork = remainingAfterDelete.some(
          (d) => !['completed', 'failed', 'cancelled'].includes(String(d?.status || ''))
        );
        if (!stillHasWork) {
          const { checkAndToggleOffDutyAfterDelete } = await import('../components/utils/postDeleteDutyCheck');
          await checkAndToggleOffDutyAfterDelete({
            driverId: _did,
            deliveryDate: _dd,
            remainingDeliveries: remainingAfterDelete,
            appUsers: appUsersRef.current || [],
            base44,
          });
        }
      } catch (dutyErr) {
        console.warn('⚠️ [DELETE] Pending-stop duty check failed:', dutyErr?.message || dutyErr);
      }
    }
     }, [deliveriesWithStopOrder, selectedCardId, triggerPostDeleteOperations]);

  const recalculateStopOrders = async (driverId, deliveryDate) => recalculateAndUpdateStopOrders(driverId, deliveryDate);

  const handleRestartDelivery = useCallback(async (deliveryId) => {
    try {
      setIsEntityUpdating(true); pauseOfflineMutations(); pauseOfflineSync(); smartRefreshManager.pause();
      await new Promise((r) => setTimeout(r, 100));
      const d = deliveriesWithStopOrder.find((x) => x && x.id === deliveryId);
      if (!d) throw new Error('Delivery not found');
      // OWNER BUG (Nov 20 2026): this path decided the status with
      // `!patient_id ? 'en_route' : 'in_transit'`, so restarting an INTER-STORE
      // stop (no patient_id) wrote 'en_route' — a status ISD/ISP never carry.
      // restartStatusForDelivery keeps en_route for a real store pickup only.
      // It also never re-flagged the restarted stop, so the stop came back
      // active but NOT next and could not be acted on: the restart is only
      // complete when this stop holds the flag and every other stop lost it.
      const _restartOthers = (deliveriesWithStopOrder || []).filter((x) =>
        x && x.id !== deliveryId && x.driver_id === d.driver_id &&
        x.delivery_date === d.delivery_date && x.isNextDelivery === true);
      await updateDeliveryLocal(deliveryId, {
        status: restartStatusForDelivery(d),
        isNextDelivery: true,
        actual_delivery_time: null,
        delivery_notes: '',
      });
      await Promise.all(_restartOthers.map((x) =>
        updateDeliveryLocal(x.id, { isNextDelivery: false }, { skipSmartRefresh: true }).catch(() => null)));
      notifyDriverRetry({ driver: currentUser, patientName: d?.patient_name || 'Unknown', delivery: d, store: stores.find((s) => s?.id === d?.store_id), appUsers }).catch((e) => console.warn('⚠️ notify failed:', e));
      await recalculateStopOrders(d.driver_id, d.delivery_date);
      invalidate('Delivery');
      // DEMO MODE (Dec 22 2026): same rule — a demo route is a DemoRoute row.
      const { isDemoModeActiveSync: _isDemoNow } = await import('@/components/utils/demoModeFlag');
      const _deliveryEntity = base44.entities.Delivery;
      const _isDemoDelivery = _isDemoNow();
      const fresh = await (_isDemoDelivery
        ? _deliveryEntity.filter({ driver_id: d.driver_id, delivery_date: d.delivery_date })
        : _deliveryEntity.filter({ driver_id: d.driver_id, delivery_date: d.delivery_date }, null, null, null, 'id,driver_id,delivery_date,status,stop_order,isNextDelivery,patient_id,patient_name,store_id,store_name,actual_delivery_time,delivery_time_eta,delivery_time_start,encoded_polyline,travel_dist,puid,delivery_notes,cycling_latitude,cycling_longitude'));
      await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, fresh);
      fresh.forEach((x) => { if (x?.id) smartRefreshManager.registerPendingUpdate(x.id, d.driver_id, d.delivery_date); });
      await refreshData();
    } catch (e) { console.error('Error restarting delivery:', e); alert('Failed to restart delivery. Please try again.'); }
    finally { await new Promise((r) => setTimeout(r, 1000)); resumeOfflineMutations(); resumeOfflineSync(); smartRefreshManager.resume(); setIsEntityUpdating(false); }
  }, [deliveriesWithStopOrder, currentUser, stores, appUsers, setIsEntityUpdating, refreshData]);

  const handleStatusUpdate = useCallback(async (deliveryId, newStatus, extraData = {}, skipAutoCenter = false) => {
    return _handleStatusUpdateImpl(deliveryId, newStatus, extraData, skipAutoCenter, {
      statusUpdateLockRef, deliveriesWithStopOrder, mapViewPhase, isMapViewLocked,
      mapLockTimeoutRef, mapLockExpiresAtRef, isMapViewLockedRef, mapViewPhaseRef, pendingPhaseRef,
      setIsMapViewLocked, setIsEntityUpdating, setSelectedCardId, setHighlightedCardId,
      cardExpandedAtRef, showBreadcrumbs, selectedDriverId, setBreadcrumbsData,
      stopCardsBaseHeight, horizontalStopCardsRef, setStopCardsBaseHeight,
      setMapViewPhase, setMapViewTrigger, lastProgrammaticMapMoveRef,
      updateDeliveriesLocally, currentUser, patients, stores, appUsers, drivers,
      isDispatcher, isAdmin, saveSetting, setEndOfDayDriver, setShowEndOfDayStats,
      hasShownSummaryRef, refreshData,
    });
  }, [deliveriesWithStopOrder, mapViewPhase, isMapViewLocked, showBreadcrumbs, selectedDriverId, stopCardsBaseHeight, currentUser, patients, stores, appUsers, drivers, isDispatcher, isAdmin, updateDeliveriesLocally, refreshData]);

  const handleNotesUpdate = useCallback((deliveryId, notes) => _handleNotesUpdate(deliveryId, notes, { refreshData }), [refreshData]);
  const handleCODUpdate = useCallback((deliveryId, codPayments) => _handleCODUpdate(deliveryId, codPayments, { deliveriesWithStopOrder, updateDeliveriesLocally, setIsEntityUpdating }), [deliveriesWithStopOrder, updateDeliveriesLocally, setIsEntityUpdating]);

  const handleCreateReturn = useCallback((args) => _handleCreateReturn(args, { currentUser, deliveries, patients, appUsers, stores, setIsEntityUpdating, forceRefreshDriverDeliveries, updateDeliveriesLocally }), [currentUser, deliveries, patients, appUsers, stores, setIsEntityUpdating, forceRefreshDriverDeliveries, updateDeliveriesLocally]);

  const handleStartDelivery = useCallback(async (deliveryId) => {
    const _doStart = _handleStartDeliveryStatic; // static: must work with no signal
    return _doStart({ deliveryId, deliveriesWithStopOrder, deliveries, users, patients, stores, appUsers, currentUser, driverLocation, updateDeliveriesLocally, setIsEntityUpdating, setCurrentToNextPolyline });
  }, [deliveriesWithStopOrder, deliveries, patients, stores, appUsers, currentUserId, driverLocation, updateDeliveriesLocally, setIsEntityUpdating]);

  const handleAcceptAIOptimization = useCallback(async (updates) => {
    try {
      '🤖 [AI Optimization] Accepting AI route suggestions:', updates;

      for (const update of updates) {
        await updateDeliveryLocal(update.id, {
          stop_order: update.stop_order
        });
      }

      invalidate('Delivery');
      await refreshData();

    } catch (error) {
      console.error('❌ [AI Optimization] Error applying optimization:', error);
      throw error;
    }
  }, [refreshData]);

  const handleQuickReorder = useCallback(async (reorderUpdates) => {
    try {
      setIsEntityUpdating(true);
      pauseOfflineMutations();
      pauseOfflineSync();
      const _doQuickReorder = _handleQuickReorderStatic; // static: must work with no signal
      await _doQuickReorder(reorderUpdates, selectedDate, currentUser, updateDeliveryLocal, { appUsers });
      setShowQuickAdjustments(false);
    } catch (error) {
      console.error('❌ [Quick Reorder] Error:', error);
      alert('Failed to reorder stops. Please try again.');
    } finally {
      resumeOfflineMutations();
      resumeOfflineSync();
      setIsEntityUpdating(false);
    }
  }, [selectedDate, currentUserId, appUsers, setIsEntityUpdating, setShowQuickAdjustments]);

  const handleAddDelay = useCallback((deliveryId, delayMinutes) =>
    runAddDelay({ deliveryId, delayMinutes, selectedDate, currentUser, setIsEntityUpdating, refreshData, invalidate, deliveriesWithStopOrder }),
    [deliveriesWithStopOrder, selectedDate, currentUserId, setIsEntityUpdating, refreshData]);

  useEffect(() => {
    const handleClickOutside = (event) => {
      if (isExpanded && statsCardRef.current && !statsCardRef.current.contains(event.target)) {
        setIsExpanded(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isExpanded]);

  // Re-enable auto-fade when card collapses (unless route is complete)
  useEffect(() => {
    if (!isExpanded && areCardsVisible && !isRouteComplete) {
      if (fadeTimeoutRef.current) {
        clearTimeout(fadeTimeoutRef.current);
      }
      fadeTimeoutRef.current = setTimeout(() => {
        setAreCardsVisible(false);
      }, 3000);
    }
  }, [isExpanded, areCardsVisible, isRouteComplete]);

  // Force UI refresh when data for selected date becomes available
  const selectedDateStr = format(selectedDate, 'yyyy-MM-dd');

  // Listen for pullToSyncDataReady events - full update regardless of current state
  usePullToSyncDataReadyEffect({ selectedDate, updateDeliveriesLocally, updateAppUsersLocally, deliveries, drivers, stores, showAllDriverMarkers, selectedDriverId, currentUser, currentUserId, setCurrentToNextPolyline, setDriverRoutes });

  // Listen for data source changes and reload deliveries for ALL drivers
  useDataSourceChangedEffect({ selectedDate, deliveries, updateDeliveriesLocally, setIsEntityUpdating });

  // CRITICAL: STEP 0 - ALWAYS fetch fresh AppUser data on app load
  const hasPreRenderSyncRef = useRef(false);

  useEffect(() => {
    if (!currentUser || !isFiltersReady) return;
    if (hasPreRenderSyncRef.current) return;

    hasPreRenderSyncRef.current = true;

    const preRenderSync = async () => {
      try {
        // DEMO MODE (owner request Dec 23 2026: "the entire app should be only showing
        // the demo data and not the real world data when in Demo mode"). Resolve the
        // demo flag FIRST: the answer is cached in sessionStorage for five minutes and
        // an unknown flag reads as regular, which is how a demo boot could hydrate the
        // real staff, real home pins and real routes before anything noticed.
        try {
          const { refreshDemoModeState } = await import('@/components/utils/dataManagerDemoMode');
          await refreshDemoModeState();
        } catch (_) { /* the flag falls back to regular mode */ }
        const existing = await offlineDB.getAll(offlineDB.STORES.APP_USERS);
        const valid = (existing || []).filter((u) => u?.user_id && u.user_id !== 'undefined');
        if (valid.length !== (existing || []).length) {
          await offlineDB.clearStore(offlineDB.STORES.APP_USERS);
          if (valid.length > 0) await offlineDB.bulkSave(offlineDB.STORES.APP_USERS, valid);
        }
        const cache = await offlineDB.getCacheValidation('AppUser', { scopeKey: 'global', maxAgeMs: 10 * 60 * 1000, minRecordCount: 1 });
        if (cache.isValid) return;
        // DEMO MODE (owner request Dec 22 2026): the driver list the dashboard, the
        // FAB and the optimizer all read comes from here. In demo mode it must be the
        // generated DemoAppUser drivers, not the real staff — otherwise a demo route
        // belongs to drivers nobody can select and the FAB has nothing to sequence.
        const { isDemoModeActiveSync } = await import('@/components/utils/demoModeFlag');
        const _appUserEntity = base44.entities.AppUser;
        const _isDemoAppUsers = isDemoModeActiveSync();
        const freshAppUsers = await queueEntityRequest(
          () => (_isDemoAppUsers
            ? _appUserEntity.list()
            : _appUserEntity.list(null, null, null, 'id,user_id,user_name,app_roles,status,driver_status,driver_id,driver_name,store_ids,city_id,city_ids,home_latitude,home_longitude,current_latitude,current_longitude,location_tracking_enabled,location_updated_at,preferred_travel_mode,sort_order,role,full_name,created_date,updated_date')),
          'Dashboard STEP 0 AppUser list'
        );
        await offlineDB.bulkSave(offlineDB.STORES.APP_USERS, freshAppUsers);
        await offlineDB.updateCacheSnapshot('AppUser', freshAppUsers || [], { scopeKey: 'global', syncType: 'startup_full' });
      } catch (error) {console.error('❌ [STEP 0] Pre-render sync failed:', error);}
    };

    preRenderSync();
  }, [currentUser?.id, isFiltersReady]);

  // STEP 1 - Load offline DB FIRST for instant UI (refs declared before render sequence effects above)
  useEffect(() => {
    if (!currentUser || !isFiltersReady || !userSettingsLoaded) return;
    if (!hasPreRenderSyncRef.current) return;
    // Re-run if date changed (e.g. user settings loaded a different date)
    if (hasLoadedOfflineDataRef.current && lastOfflineLoadDateRef.current === selectedDateStr) return;
    hasLoadedOfflineDataRef.current = true;
    lastOfflineLoadDateRef.current = selectedDateStr;

    const loadOfflineDataFirst = async () => {
      try {
        await loadDashboardOfflineDateData({
          selectedDateStr,
          deliveries,
          appUsers,
          updateDeliveriesLocally,
          currentUser,
          drivers,
          stores,
          selectedDate,
          driverLocationPoller,
          showAllDriverMarkers,
        });
        // Ensure temp logs exist in IDB for the selected date — fetches from server if missing
        ensureTempLogsForDate({ selectedDateStr, currentUser }).catch(() => {});
      } catch (error) {
        console.warn('⚠️ [STEP 1] Offline DB load failed:', error.message);
      }
    };
    loadOfflineDataFirst();
  }, [currentUser?.id, isDataLoaded, isFiltersReady, userSettingsLoaded, selectedDateStr, hasPreRenderSyncRef.current]);

  const hasTriggeredPrioritySyncRef = useRef('');
  useEffect(() => {
    if (!currentUser || !isDataLoaded || !isFiltersReady || !userSettingsLoaded || !hasPreRenderSyncRef.current || !hasLoadedOfflineDataRef.current || hasTriggeredPrioritySyncRef.current === selectedDateStr) return;
    hasTriggeredPrioritySyncRef.current = selectedDateStr;
    const backgroundPrioritySync = async () => {
      try {
        const today = selectedDateStr === getEdmDate();
        // OWNER REPORT (Dec 9 2026): a "valid" cache snapshot can itself have
        // been written from a partial read, and then it skips the server fetch
        // forever — the route stays short until a manual refresh. If the local
        // read is smaller than what is already in memory for this date, the
        // snapshot cannot be trusted, so go to the server regardless.
        const _memForDate = (deliveries || []).filter((d) => d && d.delivery_date === selectedDateStr).length;
        let localRows = (await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, selectedDateStr)) || [];
        const _looksPartial = localRows.length < _memForDate;
        if (_looksPartial) {
          console.warn(`[Dashboard] local date read looks partial — ${localRows.length} local vs ${_memForDate} in memory for ${selectedDateStr}, forcing a server sync`);
        } else if ((await offlineDB.getCacheValidation('Delivery', { scopeKey: `date:${selectedDateStr}`, maxAgeMs: today ? 60 * 1000 : 10 * 60 * 1000, allowEmpty: true })).isValid) return;
        if (today) { const { performPrioritySyncBeforeRefresh } = await import('@/components/utils/offlineSync');await performPrioritySyncBeforeRefresh(selectedDateStr, globalFilters.getSelectedCityId(), smartRefreshManager); }
        const freshDeliveries = today ? await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, selectedDateStr) : localRows;
        // Never record a snapshot from an empty or shrunken read: that is how a
        // bad local answer becomes a "valid" cache that keeps skipping the server.
        if ((freshDeliveries || []).length >= Math.max(1, _memForDate)) {
          await offlineDB.updateCacheSnapshot('Delivery', freshDeliveries || [], { scopeKey: `date:${selectedDateStr}`, syncType: 'startup_full' });
        }
        if (updateDeliveriesLocally) {updateDeliveriesLocally(mergeDeliveriesForDate({ deliveries: _liveDeliveriesForMerge(deliveries), selectedDateStr, freshDeliveries }), true);}
        // OWNER REPORT (Dec 9 2026): "every time I load Robert Dec 8 there is only 2
        // stops loaded ... then Dec 9 and only 11 stops load ... It is like the IDB
        // only has a partial data set and never updates with the Refresh spinner or
        // offline DB sync button or the background syncs." The local store can sit
        // permanently short for a date while the full route exists in memory, so every
        // load paints the short set first and only the memory copy is ever complete.
        // Compare the store against what is actually loaded and rewrite it when short,
        // so the short paint cannot survive the next load.
        try {
          const _memSlice = (typeof window !== 'undefined' && Array.isArray(window.__appDeliveries) ? window.__appDeliveries : [])
            .filter((d) => d && d.delivery_date === selectedDateStr);
          if (_memSlice.length > localRows.length) {
            const heal = await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, _memSlice);
            console.warn(`[OfflineDB] date ${selectedDateStr} was short in the store — ${localRows.length} stored vs ${_memSlice.length} loaded; rewrite ${heal?.success ? 'OK ' + (heal.count || 0) : 'FAILED ' + (heal?.error || 'unknown')}`);
          }
        } catch (healError) {
          console.warn('[OfflineDB] short-date rewrite failed:', healError?.message || healError);
        }
        window.dispatchEvent(new CustomEvent('deliveriesUpdated', { detail: { deliveryDate: selectedDateStr, triggeredBy: 'backgroundSyncComplete' } }));
        const isTodaySelected = selectedDateStr === getEdmDate(),m = await offlineDB.getSyncMetadata('Delivery'),t = new Date(m?.last_sync_time || m?.last_sync_date || m?.last_synced_timestamp || 0).getTime();
        const active = (freshDeliveries || []).some((d) => d && !['completed', 'failed', 'cancelled'].includes(d.status));
        if (isTodaySelected && (!t || Date.now() - t >= (active ? 180000 : 600000))) setTimeout(() => window.dispatchEvent(new CustomEvent('triggerPullToSync', { detail: { silent: true, reason: active ? 'initial_load_today_active_routes' : 'initial_load_today_completed_routes' } })), 2000);
      } catch (error) {
        if (error.response?.status === 429 || error.message?.includes('429')) return;
        console.warn('⚠️ [Dashboard Mount - STEP 2] Background sync failed:', error.message);
      }
    };
    backgroundPrioritySync();
  }, [currentUserId, selectedDateStr, isDataLoaded, isFiltersReady, userSettingsLoaded]);

  const driverChangeRequestIdRef = useRef(null);
  const driverChangeInProgressRef = useRef(false);

  const dashboardProps = {
    currentUser, selectedDate, selectedDateStr, selectedDriverId, deliveriesWithStopOrder, filteredDeliveries,
    soStoreScopeIds,
    deliveries, patients, stores, drivers, driversList, users, appUsers, cities, stats,
    isDataLoaded, isEntityUpdating, isDateFinished, isRouteComplete, completedRouteCity, isDriver, isAdmin,
    isDispatcher, isDriverDropdownDisabled, isAllDriversMode, mapCenter, mapZoom,
    shouldFitBounds, mapViewPhase, mapViewTrigger, isMapViewLocked, mapStyle, mapMode, setMapMode,
    showRoutes: _effectiveShowRoutes, showBreadcrumbs, showAllDriverMarkers, breadcrumbsData, driverLocation, allDriverLocations,
    currentToNextPolyline, driverRoutes, selectedCardId, highlightedCardId, isExpanded,
    areCardsVisible, statsPanelOpacity, stopCardsBaseHeight, statsCardBaseHeight, statsContainerBaseHeight, cardsReadyForFAB, isReoptimizing,
    optimizationMessage, showDeliveryForm, editingDelivery, interstorePrefill, showPatientForm, editingPatient,
    patientFormMode, setPatientFormMode, patientFormCallback, setPatientFormCallback,
    showOptimizationSettings, showAIAssistant, isAIEnabled, hasUnreadAIAlerts,
    showQuickAdjustments, showEndOfDayStats, endOfDayDriver, skippedStopsDialogData,
    routeNotification, performanceStats, deliveryStats, liveDistance, liveTimeOnDuty,
    isLoadingPayrollStats, preferredTravelMode, dailyPolylineCount,
    nextStop, nextStopCoordinates, renderSequence, statsCardRef, statsContainerRef, stopCardsContainerRef,
    horizontalStopCardsRef, mapLockTimeoutRef, mapLockExpiresAtRef, mapViewPhaseRef,
    isMapViewLockedRef, pendingPhaseRef, lastProgrammaticMapMoveRef, isCalendarOpen,
    calendarMonth, isPrimaryDevice, showRouteSummary, summaryDriver, snapshotData,
    isSnapshotModeActive, statsCardPositioning, isStatsCardCentered, bottomNavHeight,
    screenWidth, cardWidth, isFiltersReady, userSettingsLoaded,
    isMobile, realTimeETAEnabled,
    immersiveHidden, isDriverMoving, immersiveOverrideActive, onImmersiveMapTap: forceShowUI,
    googleApiKey: null, onTravelModeChange: () => {},
    setMapStyle, setMapCenter, setMapZoom, setShouldFitBounds, setMapViewPhase,
    setMapViewTrigger, setIsMapViewLocked, setSelectedDate, setSelectedDriverId,
    setIsExpanded, setAreCardsVisible, setStatsPanelOpacity, setShowRoutes,
    setShowBreadcrumbs, setShowAllDriverMarkers, setSelectedCardId, setHighlightedCardId,
    setStopCardsBaseHeight, setCardsReadyForFAB, setIsReoptimizing, setOptimizationMessage,
    setShowDeliveryForm, setEditingDelivery, setShowPatientForm, setEditingPatient,
    setShowOptimizationSettings, setShowAIAssistant, setIsAIEnabled, setHasUnreadAIAlerts,
    setShowQuickAdjustments, setShowEndOfDayStats, setEndOfDayDriver, setSkippedStopsDialogData,
    setRouteNotification, setIsCalendarOpen, setCalendarMonth, setShowRouteSummary,
    setSummaryDriver, setSnapshotData, setIsSnapshotModeActive, setRenderSequence,
    setDriverRoutes, setBreadcrumbsData, setCurrentToNextPolyline,
    handleStatsPanelInteraction, handleCardInteraction, retractClustersRef,
    setIsEntityUpdating, handleDateChange, handleDriverChange, handleMapViewCycle,
    handleCardClick, handleMarkerClick, handleStatusUpdate, handleStartDelivery,
    handleSaveDelivery, handleEditDelivery, handleDeleteDelivery, handleRestartDelivery,
    handleCreateReturn, handleNotesUpdate, handleCODUpdate, handleReoptimizeRoute,
    handleAIToggle, handleAcceptAIOptimization, handleQuickReorder, handleAddDelay,
    handleSavePatient, handleEditPatient, handleCreatePatientFromDelivery, getMapPadding,
    newPatientDefaultStoreId, handleDeliveryDefaultStoreChange,
    refreshData, refreshUser, updateDeliveriesLocally, updateAppUsersLocally, dataSource,
  };

  return (
    <>
      <DashboardScreen {...dashboardProps} />
      <RouteDatesDrawer
        open={routeDatesOpen}
        onClose={() => setRouteDatesOpen(false)}
        currentUser={currentUser}
        selectedDriverId={selectedDriverId}
        selectedDate={selectedDate}
        stores={stores}
        patients={patients}
        onDateSelect={handleDateChange}
      />
    </>
  );
}

export default Dashboard;