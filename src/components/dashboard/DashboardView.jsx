import { useEffect, useMemo, useRef, useState, memo, useCallback } from "react";
import { remainingPolylineDistanceKm } from '@/components/utils/remainingPolylineDistance';
import { haversineKm } from '@/components/utils/geoUtils';
import { format } from 'date-fns';
import { base44 } from "@/api/base44Client";
import { fetchDriverDailyActivityCached } from '@/components/utils/driverDailyActivityCache';
import { isAppOwner, userHasRole } from '@/components/utils/userRoles';
import { useInterStoreLocation, useInterStoreDisplayName, isInterStoreDelivery } from '@/components/utils/interStoreDisplayName';
import { useCyclingLocationName } from '@/components/utils/cyclingLocationCache';
import SnapshotTimeline from "@/components/snapshot/SnapshotTimeline";
import WinterModeBanner from "@/components/dashboard/WinterModeBanner";
import DispatcherRefundBanner from "@/components/dashboard/DispatcherRefundBanner";
import { decideRefundBadgePlacement, setSidebarHostsRefundBadge } from "@/components/utils/refundBadgePlacement";
import PayrollConfirmBanner from "@/components/payroll/PayrollConfirmBanner";
import DashboardWeatherBar from "@/components/dashboard/DashboardWeatherBar";
import DashboardStatsPanel from "@/features/dashboard/components/DashboardStatsPanel";
import DashboardMapSection from "@/features/dashboard/components/DashboardMapSection";
import { useDriverOverlayLegend } from "@/components/dashboard/useDriverOverlayLegend";
import StopCardsSection from "@/components/dashboard/StopCardsSection";
import DashboardBulkEditControls from "@/components/dashboard/DashboardBulkEditControls";
import ApiUsageBadge from "@/components/dashboard/ApiUsageBadge";
import StopCardCheckboxToggle from "@/components/dashboard/StopCardCheckboxToggle";
import { statsPanelLayer } from './overlayLayers';
import FABControls from "@/components/dashboard/FABControls";
import { useHeyDoc } from "@/components/voice/useHeyDoc";
import HeyDocOverlay from "@/components/voice/HeyDocOverlay";
import LiveTempBadge from "@/components/dashboard/LiveTempBadge";
import { TEMP_MONITORING_DISABLED } from '@/components/utils/tempFeatureFlag';
import { ceilTo5Minutes, totalOnDutyMinutes } from '@/components/utils/driverDutyTime';
import { invalidateDriverDailyActivityCache } from '@/components/utils/driverDailyActivityCache';
import DashboardDialogs from "@/components/dashboard/DashboardDialogs";

function DashboardView({
  // User & roles
  currentUser, isDriver, isAdmin, isDispatcher, isMobile, isPrimaryDevice, screenWidth,
  // Data
  deliveries, patients, stores, drivers, appUsers, cities,
  filteredDeliveries, deliveriesWithStopOrder, stats, driversList,
  soStoreScopeIds = null,
  // Date & driver selection
  selectedDate, selectedDateStr, selectedDriverId, calendarMonth, setCalendarMonth,
  isCalendarOpen, setIsCalendarOpen, handleDateChange, handleDriverChange,
  isDriverDropdownDisabled, isAllDriversMode, isDateFinished, isRouteComplete, completedRouteCity,
  // Map state
  mapCenter, mapZoom, shouldFitBounds, setShouldFitBounds, setMapCenter, setMapZoom,
  mapMode, setMapMode, mapViewPhase, setMapViewPhase, isMapViewLocked, setIsMapViewLocked,
  driverLocation, allDriverLocations, currentToNextPolyline, driverRoutes, setDriverRoutes,
  showRoutes, setShowRoutes, showAllDriverMarkers, setShowAllDriverMarkers,
  showBreadcrumbs, setShowBreadcrumbs, breadcrumbsData, setBreadcrumbsData,
  highlightedCardId, retractClustersRef, googleApiKey, renderSequence, setRenderSequence,
  stopCardsBaseHeight, statsCardBaseHeight, statsContainerBaseHeight, statsCardRef, statsContainerRef, cardsReadyForFAB,
  mapLockTimeoutRef, mapLockExpiresAtRef, lastProgrammaticMapMoveRef,
  // FAB
  handleMapViewCycle, mapViewTrigger, setMapViewTrigger, getMapPadding,
  // Immersive mode
  immersiveHidden, isDriverMoving, immersiveOverrideActive, onImmersiveMapTap,
  // Stats panel
  statsPanelOpacity, isExpanded, setIsExpanded, areCardsVisible,
  handleStatsPanelInteraction, handleCardInteraction, isStatsCardCentered,
  statsCardPositioning, pullToSyncKey, stopCardsContainerRef, horizontalStopCardsRef,
  // Optimization
  optimizationMessage, setOptimizationMessage, isOptimizing, isReoptimizing, setIsReoptimizing,
  setIsEntityUpdating, hasRateLimitError, updateDeliveriesLocally, updateAppUsersLocally,
  // Cards
  selectedCardId, handleCardClick, handleMarkerClick,
  // Forms
  showDeliveryForm, setShowDeliveryForm, editingDelivery, setEditingDelivery, interstorePrefill,
  showPatientForm, setShowPatientForm, editingPatient, setEditingPatient,
  patientFormCallback, setPatientFormCallback, patientFormMode, setPatientFormMode,
  showOptimizationSettings, setShowOptimizationSettings,
  showQuickAdjustments, setShowQuickAdjustments,
  showSmartPrioritization, setShowSmartPrioritization,
  // Handlers
  handleSaveDelivery, handleSavePatient, handleEditDelivery, handleEditPatient,
  handleDeleteDelivery, handleRestartDelivery, handleStatusUpdate, handleNotesUpdate,
  handleCODUpdate, handleCreateReturn, handleStartDelivery,
  handleCreatePatientFromDelivery, handleQuickReorder, handleAddDelay, handleAcceptAIOptimization,
  newPatientDefaultStoreId, handleDeliveryDefaultStoreChange,
  // Modals
  showRouteSummary, setShowRouteSummary, summaryDriver, setSummaryDriver,
  showEndOfDayStats, setShowEndOfDayStats, endOfDayDriver, setEndOfDayDriver,
  routeNotification, setRouteNotification,
  // Snapshot
  isSnapshotModeActive, setIsSnapshotModeActive, snapshotData, setSnapshotData,
  // Performance
  performanceStats, deliveryStats, liveDistance, liveTimeOnDuty, isLoadingPayrollStats,
  dailyPolylineCount,
  // AI
  isAIEnabled, showAIAssistant,
  preferredTravelMode, onTravelModeChange,
  mapStyle, setMapStyle,
  // Live ETA
  realTimeETAEnabled,
  // Misc
  refreshUser, refreshData, dataSource,
}) {
  // OWNER REQUEST (Dec 15 2026): "i need the Store owners Stats Card to function
  // just like the Dispatchers Stats cards." A store-owner-only viewer (never the
  // pinned app owner, who also carries store_owner) drives the stats card through
  // the same dispatcher path: locked-open card, driver select, store-scoped
  // calendar flags, store-default-driver ordering. Their data is already scoped
  // to their own stores.
  const isStoreOwnerViewer = !!currentUser && userHasRole(currentUser, 'store_owner') && !isAdmin;
  const mapAreaRef = useRef(null);

  // OWNER REQUEST (Dec 19 2026): with the sidebar still showing, the map is too
  // narrow to hold the stats card, the refund pill AND (for the App Owner on a
  // finished route) the Show Polylines / Breadcrumbs panel, so they overlapped.
  // The map's REAL width is measured (it already excludes the sidebar) and the
  // sidebar is "visible" only under the desktop chrome, where it is a permanent
  // column; phones and portrait tablets use a slide-over drawer instead.
  const [mapAreaWidth, setMapAreaWidth] = useState(0);
  const [sidebarColumnVisible, setSidebarColumnVisible] = useState(false);
  useEffect(() => {
    let ro = null;
    let raf = 0;
    let tries = 0;
    let read = null;
    // The map area is always mounted, but Layout paints the dashboard on a later
    // pass than this component, so the first frame can still see a null ref. Poll
    // a bounded number of frames instead of silently measuring nothing forever
    // (a 0 width falls back to 'corner', i.e. the overlap the owner reported).
    const attach = () => {
      const el = mapAreaRef.current;
      if (!el) {
        if (tries++ < 240) raf = requestAnimationFrame(attach);
        return;
      }
      read = () => {
        setMapAreaWidth(Math.round(el.getBoundingClientRect().width));
        const host = el.closest('.app-container');
        // Layout puts BOTH 'desktop-device' and 'chrome-desktop' on a desktop
        // container; accept either so a class rename cannot quietly disable the
        // sidebar home.
        setSidebarColumnVisible(!!host && (host.classList.contains('chrome-desktop') ||
          host.classList.contains('desktop-device')));
      };
      read();
      if (typeof ResizeObserver !== 'undefined') {
        ro = new ResizeObserver(read);
        ro.observe(el);
      }
      window.addEventListener('resize', read);
    };
    attach();
    return () => {
      if (raf) cancelAnimationFrame(raf);
      if (ro) ro.disconnect();
      if (read) window.removeEventListener('resize', read);
    };
  }, [isMobile]);
  const heyDoc = useHeyDoc({
    currentUser, filteredDeliveries, patients, stores, appUsers,
    enabled: isDriver && isMobile,
  });

  // Driver-legend overlay state machine (active-only ↔ overlay ↔ Full Show All) for non-admin drivers.
  // Admins/dispatchers keep the legacy click → handleDriverChange behavior.
  const { overlayDriverId, setOverlayDriverId, handleDriverLegendClick } = useDriverOverlayLegend({
    currentUser, isAdmin, isDispatcher, selectedDriverId, selectedDate, dataSource,
    deliveries, appUsers, drivers, stores,
    updateDeliveriesLocally, setIsEntityUpdating, handleDriverChange,
    showAllDriverMarkers, setShowAllDriverMarkers,
  });

  // Push the live selected + overlay driver to realtimeSync so the role-gated
  // DeliveryBreadcrumbs WebSocket handler can filter admin pings to the selected
  // driver. Kept here (not in globalFilters) because overlayDriverId is local
  // DashboardView state owned by useDriverOverlayLegend.
  useEffect(() => {
    let cancelled = false;
    import('@/components/utils/realtimeSync').then(({ setSelectedDriver, setOverlayDriver }) => {
      if (cancelled) return;
      setSelectedDriver(selectedDriverId);
      setOverlayDriver(overlayDriverId);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [selectedDriverId, overlayDriverId]);

  // Block map pan/zoom whenever the stats card or a stop card is expanded
  const prevPanZoomBlockedRef = useRef(false);
  useEffect(() => {
    const blocked = isExpanded || !!selectedCardId;
    if (blocked === prevPanZoomBlockedRef.current) return; // no change — skip dispatch
    prevPanZoomBlockedRef.current = blocked;
    window._panZoomBlocked = blocked;
    window.dispatchEvent(new CustomEvent(blocked ? 'mapPanZoomBlock' : 'mapPanZoomUnblock'));
  }, [isExpanded, selectedCardId]);

  const handleSnapshotSelect = (snapshot) => {
    if (!snapshot) return;
    setSnapshotData({
      deliveries: snapshot.snapshot_data?.deliveries || [],
      driverLocations: snapshot.snapshot_data?.driverLocations || []
    });
  };

  // Failsafe: once deliveries + patients + stores are ready on initial load, trigger a unified UI refresh
  // ALSO: re-trigger FAB map positioning if initial FAB fired with 0 deliveries but now we have data
  const initialDataReadyRef = useRef(null);
  const [finalizedDutyTime, setFinalizedDutyTime] = useState(null);
  // OWNER REPORT (Jan 1 2027): "as I edit the Driver activity it does not seem to
  // be updating to the dashboard." A DriverDailyActivity row that changes (the
  // Activity page save, the duty toggle, a WS broadcast from another device) must
  // re-run the freeze below, so it carries a version and drops the cached copy.
  const [driverActivityVersion, setDriverActivityVersion] = useState(0);
  const [immersiveLiveDriverLocation, setImmersiveLiveDriverLocation] = useState(null);
  const [showStopCardCheckboxes, setShowStopCardCheckboxes] = useState(false);
  const [selectedDeliveryIds, setSelectedDeliveryIds] = useState({});
  const initialFabRetriggeredRef = useRef(false);

  const handleStopCardSelectionChange = useCallback((deliveryId, selected) => {
    setSelectedDeliveryIds((current) => {
      const next = { ...current };
      if (!deliveryId) return next;
      if (selected) next[deliveryId] = true;
      else delete next[deliveryId];
      return next;
    });
  }, []);

  // Clear all selections when bulk edit mode is turned off
  useEffect(() => {
    if (!showStopCardCheckboxes) {
      setSelectedDeliveryIds({});
    }
  }, [showStopCardCheckboxes]);
  useEffect(() => {
    const dateStr = format(selectedDate, 'yyyy-MM-dd');
    const hasDeliveriesForDate = Array.isArray(deliveries) && deliveries.some(d => d && d.delivery_date === dateStr);
    const hasPatients = Array.isArray(patients) && patients.length > 0;
    const hasStores = Array.isArray(stores) && stores.length > 0;

    if (hasDeliveriesForDate && hasPatients && hasStores && initialDataReadyRef.current !== dateStr) {
      initialDataReadyRef.current = dateStr;
      setTimeout(() => {
        window.dispatchEvent(new CustomEvent('deliveriesUpdated', { detail: { triggeredBy: 'initialDataReady', deliveryDate: dateStr, fullReplacement: false, preserveLocalState: true, freshDeliveries: deliveries.filter(d => d && d.delivery_date === dateStr) } }));
        window.dispatchEvent(new CustomEvent('refreshDeliveryStats'));
        window.dispatchEvent(new CustomEvent('refreshPayrollStatsAfterSync'));
      }, 0);
    }

    // CRITICAL: Re-trigger FAB map positioning whenever deliveriesWithStopOrder gains items
    // after the FAB already fired with 0. This handles the common race condition where:
    // 1. FAB fires before offline DB loads complete (deliveriesWithStopOrder=0)
    // 2. Data arrives later via sync/WebSocket/settings-load
    // IMPORTANT: Do NOT override mapViewPhase — just re-trigger the CURRENT phase
    const filteredCount = Array.isArray(deliveriesWithStopOrder) ? deliveriesWithStopOrder.length : 0;
    if (renderSequence.fabPhaseReady && filteredCount > 0 && cardsReadyForFAB && !initialFabRetriggeredRef.current) {
      initialFabRetriggeredRef.current = true;
      setTimeout(() => {
        // CRITICAL: Do NOT call setMapViewPhase here — respect the saved/current phase
        // CRITICAL: Do NOT lock the FAB here. The re-trigger's purpose is to reposition
        // the map with correct padding after data arrives — NOT to engage a FAB lock.
        // Setting setIsMapViewLocked(true) + mapLockExpiresAtRef here creates a visual/
        // functional desync: the FAB's isTemporarilyDeactivated state (from the 500ms
        // DATA_READY timeout) keeps the FAB visually gray, but the internal lock state
        // treats it as locked. Clicking the FAB then advances to Phase 3 instead of
        // re-locking Phase 1.
        lastProgrammaticMapMoveRef.current = Date.now();
        window._lastProgrammaticMapMove = Date.now();
        setMapViewTrigger(prev => prev + 1);
      }, 500);
    }
  }, [deliveries, patients, stores, selectedDate, deliveriesWithStopOrder, renderSequence.fabPhaseReady]);

  // Re-run the frozen duty chip whenever a DriverDailyActivity row changes. The
  // editor writes IDB first and then dispatches this event, so dropping the
  // memory copy is enough — the next read is the record that was just saved.
  useEffect(() => {
    const handler = (event) => {
      const rec = event?.detail?.record;
      try {
        invalidateDriverDailyActivityCache(rec?.driver_id || currentUser?.id, rec?.activity_date);
      } catch (_) { /* cache is best-effort */ }
      setDriverActivityVersion((v) => v + 1);
    };
    window.addEventListener('driverActivityUpdated', handler);
    return () => window.removeEventListener('driverActivityUpdated', handler);
  }, [currentUser?.id]);

  // Freeze and display finalized Time on Duty after off-duty or when day is finished
  // OWNER REPORT (Jan 1 2027): "For Dec 31 2026 Sharuk has 8hr 30min on the
  // Driver Activity page but the PWA shows 24hrs and the editor shows 15hrs
  // 15min", and editing the activity never reached the dashboard.
  // This chip had its OWN duty math: it read the record through the NON-forced
  // (IDB-first, 5-minute TTL) cache, ran any OPEN segment against Date.now() and
  // capped the total at 1440. So one stale local copy holding an unclosed 09:00
  // leg printed 15h15 (09:00 -> the instant the card froze) or a capped 24h,
  // while the record the Activity page edits holds a CLOSED 09:00-17:30 leg
  // (8h30). It also never re-ran when that record was saved.
  // Now it uses the SAME shared math as the Activity page (owner directive
  // Oct 27 2026: one definition, no drift) and, because this chip only paints a
  // FINISHED day, an unclosed leg is never live (owner rule Oct 28 2026: a
  // finished/off-duty shift never keeps counting), so it contributes nothing.
  useEffect(() => {
    if (!currentUser || !isDriver) return;
    const selectedDateStr = format(selectedDate, 'yyyy-MM-dd');
    if (!(isDateFinished || (currentUser.driver_status === 'off_duty'))) return;

    const completed = (deliveriesWithStopOrder || []).filter(d =>
      d && d.driver_id === currentUser.id && d.delivery_date === selectedDateStr && d.status === 'completed' && d.actual_delivery_time
    );
    if (completed.length === 0) return;

    const times = completed.map(d => new Date(d.actual_delivery_time));
    const firstTime = new Date(Math.min(...times));
    const lastTime = new Date(Math.max(...times));
    const baseMinutes = Math.max(0, Math.round((lastTime - firstTime) / 60000));

    (async () => {
      try {
        const dailyRec = await fetchDriverDailyActivityCached(currentUser.id, selectedDateStr);
        const segments = dailyRec?.activity_segments;
        let total = baseMinutes; // fallback: span of first→last stop
        if (Array.isArray(segments) && segments.length > 0) {
          total = totalOnDutyMinutes(dailyRec, Date.now(), { liveOpenSegment: false });
        }
        // Sanity cap only — with the open-leg rule above a real shift never hits it.
        total = Math.min(total, 1440);
        // OWNER REPORT (Dec 1 2026): this frozen value OVERRIDES the live clock
        // on the card, and it was showing the exact off-duty minute (8h32) while
        // the stored DriverDailyActivity record - which rounds a closing boundary
        // UP to the next 5 minutes - holds 8h35. A reload showed the right number
        // because it read the record. Round the finalized total the same way so
        // the card matches the record the moment the shift ends.
        const finalTotal = ceilTo5Minutes(total);
        const hh = String(Math.floor(finalTotal / 60)).padStart(2, '0');
        const mm = String(finalTotal % 60).padStart(2, '0');
        setFinalizedDutyTime(`${hh}:${mm}`);
      } catch (_) {
        const fallback = ceilTo5Minutes(baseMinutes);
        const hh = String(Math.floor(fallback / 60)).padStart(2, '0');
        const mm = String(fallback % 60).padStart(2, '0');
        setFinalizedDutyTime(`${hh}:${mm}`);
      }
    })();
  }, [isDateFinished, currentUser?.driver_status, deliveriesWithStopOrder, selectedDate, currentUser?.id, isDriver, driverActivityVersion]);

  useEffect(() => {
    const handleImmersiveLiveLocation = (event) => {
      const detail = event?.detail;
      if (!detail?.latitude || !detail?.longitude) return;
      setImmersiveLiveDriverLocation({
        latitude: Number(detail.latitude),
        longitude: Number(detail.longitude),
        location_updated_at: detail.location_updated_at || null
      });
    };

    window.addEventListener('driverSharedSelfLocationUpdated', handleImmersiveLiveLocation);
    return () => window.removeEventListener('driverSharedSelfLocationUpdated', handleImmersiveLiveLocation);
  }, []);

  const immersiveOverlayDelivery = useMemo(() => {
    if (!immersiveHidden) return null;
    return deliveriesWithStopOrder.find((d) => d && d.isNextDelivery === true) || null;
  }, [deliveriesWithStopOrder, immersiveHidden]);

  const immersiveOverlayPatient = useMemo(() => {
    if (!immersiveOverlayDelivery?.patient_id) return null;
    return patients.find((p) => p && (p.id === immersiveOverlayDelivery.patient_id || p.patient_id === immersiveOverlayDelivery.patient_id)) || null;
  }, [immersiveOverlayDelivery, patients]);

  const immersiveOverlayStore = useMemo(() => {
    if (!immersiveOverlayDelivery?.store_id) return null;
    return stores.find((s) => s && s.id === immersiveOverlayDelivery.store_id) || null;
  }, [immersiveOverlayDelivery, stores]);

  // Detect ISP/ISD inter-store deliveries and look up their location record
  const immersiveIsInterStore = !!immersiveOverlayDelivery && isInterStoreDelivery(immersiveOverlayDelivery.delivery_id);
  // Use the async hooks so they resolve from cache or fetch if needed
  const immersiveInterStoreLocation = useInterStoreLocation(immersiveIsInterStore ? immersiveOverlayDelivery?.delivery_id : null);
  // Same hook the StopCard uses — keeps the panel name in parity with the card
  // (e.g. "Kingsway(ISP)" instead of the bare location name "Kingsway").
  const immersiveIspDisplayName = useInterStoreDisplayName(immersiveIsInterStore ? immersiveOverlayDelivery?.delivery_id : null);
  const immersiveInterStoreType = (() => {
    const id = String(immersiveOverlayDelivery?.delivery_id || '').toUpperCase();
    if (id.startsWith('ISP-')) return 'ISP';
    if (id.startsWith('ISD-')) return 'ISD';
    return null;
  })();

  const immersiveOverlayIsPickup = !!immersiveOverlayDelivery && !immersiveOverlayDelivery.patient_id && !!immersiveOverlayDelivery.store_id;
  const immersiveOverlayStoreColor = immersiveOverlayStore?.color || '#10B981';

  // Cycling marker detection for immersive overlay
  const immersiveIsCyclingMarker = !!immersiveOverlayDelivery?.is_cycling_marker;
  const immersiveCyclingType = (() => {
    const notes = (immersiveOverlayDelivery?.delivery_notes || '').trim().toLowerCase();
    return notes.includes('end') ? 'end' : 'start';
  })();

  // ── CAREPROS NAMING (owner rule Dec 16 2026) ─────────────────────────────
  // "the immersive mode panel at the top of the screen that shows the patient's
  // name and address we need to make sure that it also follows the same CarePros
  // naming rules, the CP name rules."
  // The StopCard (useDeliveryDisplayInfo) and the map balloon both name a Care
  // Pro delivery "CP <cp_name>" instead of the stored "CP Home NN" patient name,
  // but this panel read patient.full_name and showed the home label. Same test
  // as the card: care_pros on the patient or the delivery (or envelopes on the
  // delivery), and a cp_name to show. Never applies to a pickup, an interstore
  // stop or a cycling marker, which are named by store/location instead.
  const immersiveOverlayCareProsName = (() => {
    if (!immersiveOverlayDelivery) return null;
    if (immersiveOverlayIsPickup || immersiveIsInterStore || immersiveIsCyclingMarker) return null;
    const d = immersiveOverlayDelivery;
    const p = immersiveOverlayPatient;
    const isCarePros = !!(p?.care_pros || d?.care_pros || Number(d?.cp_envelopes || 0) > 0);
    const cpName = String(p?.cp_name || d?.cp_name || '').trim();
    if (!isCarePros || !cpName) return null;
    return `CP ${cpName}`;
  })();

  // Name parity with the StopCard (useDeliveryDisplayInfo finalDisplayName):
  // ISP → "{Store}(ISP)", ISD → "InterStore DropOff", then the existing
  // cycling / pickup / CarePro / patient chain.
  const immersiveOverlayDisplayName = immersiveIsInterStore
    ? (immersiveInterStoreType === 'ISD'
        ? 'InterStore DropOff'
        : (immersiveIspDisplayName || (immersiveInterStoreLocation?.store_name ? `${immersiveInterStoreLocation.store_name}(ISP)` : null) || immersiveOverlayDelivery?.patient_name || 'Inter-Store Stop'))
    : immersiveIsCyclingMarker
      ? (immersiveOverlayDelivery?.cycling_location_name || (immersiveCyclingType === 'end' ? 'Cycling End' : 'Cycling Start'))
      : immersiveOverlayIsPickup
        ? `${immersiveOverlayStore?.name || 'Store'} Pickup`
        : immersiveOverlayCareProsName || immersiveOverlayPatient?.full_name || immersiveOverlayDelivery?.patient_name || 'Next stop';

  // OWNER REPORT (Dec 4 2026): "instead of showing the GPS coordinates for the
  // cycling start and the cycling end route markers it shows the name of the
  // cycling marker location. For example this one should show Callingwood Flo."
  // The sub-line now names the saved CyclingLocation the marker sits on, and the
  // coordinates survive only as a last resort when no spot matches.
  const immersiveCyclingLocationName = useCyclingLocationName(immersiveIsCyclingMarker ? immersiveOverlayDelivery : null);
  const immersiveCyclingGpsLabel = (() => {
    if (!immersiveIsCyclingMarker) return null;
    if (immersiveCyclingLocationName) return immersiveCyclingLocationName;
    const lat = immersiveOverlayDelivery?.cycling_latitude;
    const lng = immersiveOverlayDelivery?.cycling_longitude;
    if (lat == null || lng == null) return null;
    const latStr = `${Math.abs(Number(lat)).toFixed(4)}°${Number(lat) >= 0 ? 'N' : 'S'}`;
    const lngStr = `${Math.abs(Number(lng)).toFixed(4)}°${Number(lng) >= 0 ? 'E' : 'W'}`;
    return `${latStr}, ${lngStr}`;
  })();

  const immersiveOverlayRemainingDistanceKm = useMemo(() => {
    if (!immersiveOverlayDelivery || !selectedDriverId || selectedDriverId === 'all') return null;

    const selectedDriverLocation = selectedDriverId === currentUser?.id && immersiveLiveDriverLocation
      ? immersiveLiveDriverLocation
      : allDriverLocations.find((location) =>
          location?.user_id === selectedDriverId ||
          location?.id === selectedDriverId ||
          location?.driver_id === selectedDriverId
        ) || (selectedDriverId === currentUser?.id ? driverLocation : null);

    const driverLat = Number(
      selectedDriverLocation?.current_latitude ??
      selectedDriverLocation?.latitude ??
      selectedDriverLocation?.lat
    );
    const driverLon = Number(
      selectedDriverLocation?.current_longitude ??
      selectedDriverLocation?.longitude ??
      selectedDriverLocation?.lon
    );
    if (!Number.isFinite(driverLat) || !Number.isFinite(driverLon)) return null;

    // Cycling markers carry their own coords (cycling_latitude/longitude) and
    // have no patient/store to resolve — use them so the panel shows the REAL
    // distance to the marker instead of an unresolved null (owner report Oct 20).
    const _isCyclingMarker = !!immersiveOverlayDelivery?.is_cycling_marker;
    const stopLat = Number(_isCyclingMarker ? immersiveOverlayDelivery.cycling_latitude : immersiveIsInterStore ? (immersiveInterStoreLocation?.store_latitude ?? immersiveOverlayStore?.latitude) : immersiveOverlayIsPickup ? immersiveOverlayStore?.latitude : immersiveOverlayPatient?.latitude);
    const stopLon = Number(_isCyclingMarker ? immersiveOverlayDelivery.cycling_longitude : immersiveIsInterStore ? (immersiveInterStoreLocation?.store_longitude ?? immersiveOverlayStore?.longitude) : immersiveOverlayIsPickup ? immersiveOverlayStore?.longitude : immersiveOverlayPatient?.longitude);
    if (!Number.isFinite(stopLat) || !Number.isFinite(stopLon)) return null;

    // Consolidated into geoUtils — identical math, single source of truth.
    const _crowFliesKm = haversineKm(driverLat, driverLon, stopLat, stopLon);
    // OWNER REQUEST (Nov 5 2026): the badge must read ROAD distance, not a
    // straight line — heading along a road away from the target made the number
    // grow while the driver was actually closing in ("nav says 15 km, badge says
    // 10 km"). The stop's own leg polyline is already cached, so this is a local
    // projection + segment sum: no API call, nothing to recalculate on a timer.
    return remainingPolylineDistanceKm(immersiveOverlayDelivery, driverLat, driverLon, _crowFliesKm);
  }, [immersiveOverlayDelivery, immersiveOverlayIsPickup, immersiveOverlayPatient, immersiveOverlayStore, immersiveIsInterStore, immersiveInterStoreLocation, immersiveLiveDriverLocation, allDriverLocations, driverLocation, selectedDriverId, currentUser?.id]);

  // OWNER REQUEST Dec 2 2026: on non-mobile / wider screens the winter and
  // payroll notices float over the map beside the stats card, so the map is no
  // longer pushed down. Phones and narrow centred layouts keep them in flow.
  const bannersOverlayOnMap = !isMobile && !isStatsCardCentered;

  // Mirrors MapSection's own test for CompletedRouteControls, so the two cannot
  // disagree: App Owner only, non-mobile, one driver picked, and that driver's
  // route finished. Only then does the Show Polylines / Breadcrumbs panel sit in
  // the map's top right and take width.
  const routeControlsShown = !isMobile && isAppOwner(currentUser) &&
    !!selectedDriverId && selectedDriverId !== 'all' && !!isRouteComplete;

  // Where the red refund pill lives (owner request Dec 19 2026). 'corner' keeps
  // today's behaviour; 'sidebar' and 'legend' are the two new homes used only when
  // the map cannot hold the stats card, the pill and the route-controls panel
  // side by side. Phones keep their own FAB-row path, so this is non-mobile only.
  const refundPlacement = isMobile
    ? 'corner'
    : decideRefundBadgePlacement({
        mapWidth: mapAreaWidth,
        sidebarVisible: sidebarColumnVisible,
        // On a screen under twice the card width the card is centred and the pill
        // rides the in-flow strip above the map, so there is nothing to overlap.
        overlayOnMap: bannersOverlayOnMap,
        routeControlsShown,
      });
  const refundInSidebar = !isMobile && refundPlacement === 'sidebar';
  const refundUnderLegend = !isMobile && refundPlacement === 'legend';
  useEffect(() => {
    setSidebarHostsRefundBadge(refundInSidebar);
    return () => setSidebarHostsRefundBadge(false);
  }, [refundInSidebar]);

  return (
    <div className="h-full w-full flex flex-col overflow-hidden" style={{ background: 'var(--bg-slate-50)' }}>

      {/* OWNER REQUEST Dec 2 2026: on non-mobile / wider screens both notices
          float OVER the map beside the stats card (same width as the stats card
          panel) instead of sitting in the flex column and pushing the map down.
          Phones and narrow centred layouts keep the in-flow strip exactly as
          before. Rendered inside the map area so the map keeps its full height. */}
      {!bannersOverlayOnMap &&
      <>
        {/* Winter Mode — padded ETAs + wider GPS-drift tolerances while enabled */}
        <WinterModeBanner currentUser={currentUser} />

        {/* Payroll confirmation — persistent until the driver confirms, the paid
            amount reaches the amount owed, or an admin finalizes (owner Dec 1 2026) */}
        <PayrollConfirmBanner currentUser={currentUser} />

        {/* Failed COD refunds — OWNER REQUEST Dec 15 2026: on a phone the badge
            moved out of this in-flow strip and onto the map-cycle FAB's row
            (FABControls), so it no longer pushes the map down. Wide screens keep
            it in the centred column over the map below. */}
        {/* OWNER REQUEST (Dec 19 2026): "I need them to show up on the Dashboard
            ... of non mobile devices or wider screened mobile/tablet for me the
            App Owner." bannersOverlayOnMap is off whenever the screen is under
            twice the stats card width (most tablets and narrow desktop windows
            centre the card), and the phone path is the FAB row only, so the
            badge rendered NOWHERE on those screens. Non-mobile keeps it in this
            in-flow strip; phones still ride the FAB row. */}
        {!isMobile && !refundInSidebar && !refundUnderLegend &&
        <div style={{ display: 'flex', justifyContent: 'center' }}>
          <DispatcherRefundBanner currentUser={currentUser} isDispatcher={isDispatcher} isAdmin={isAdmin} fluid />
        </div>
        }
      </>
      }

      {isSnapshotModeActive && isAppOwner(currentUser) &&
        <div className="absolute left-0 top-0 bottom-0 z-[250]">
          <SnapshotTimeline
            selectedDate={selectedDate}
            selectedDriverId={selectedDriverId}
            onSnapshotSelect={handleSnapshotSelect}
            onClose={() => { setIsSnapshotModeActive(false); setSnapshotData(null); }}
          />
        </div>
      }



      {/* data-map-area: the map FAB row measures its bottom edge — the FABs are
          absolute INSIDE this box, so offsets must not assume the viewport edge. */}
      <div ref={mapAreaRef} data-map-area="true" className="flex-1 w-full relative min-h-0 overflow-hidden">
        <div
          data-stats-panel="true"
          className="absolute top-0 left-0 right-0 transition-transform duration-500 ease-in-out"
          style={{
            /* OWNER RULE (Dec 20 2026): "if we expand the stats card it's z level
               must make sure it is above the stop cards". Expanded lifts this
               wrapper from 230 to 10095, over the stop-cards band at 10090; an
               expanded stop card then outranks it again at 10098. See
               overlayLayers.js for why the wrapper, not the card, owns the layer. */
            zIndex: statsPanelLayer({ isExpanded }),
            /* OWNER REQUEST Nov 18 2026: whole stats panel sits 5px higher (pairs with
               the stats card being 5px taller, so the top edge rises without the
               card growing downward over the map). */
            top: '-5px',
            transform: immersiveHidden ? 'translateY(calc(-100% - 1rem))' : 'translateY(0)',
            opacity: immersiveHidden ? 0 : 1,
            pointerEvents: immersiveHidden ? 'none' : 'auto'
          }}
        >
        <DashboardStatsPanel
          currentUser={currentUser} isDriver={isDriver} isAdmin={isAdmin} isDispatcher={isDispatcher || isStoreOwnerViewer}
          heyDocAvailable={heyDoc.available} heyDocArmed={heyDoc.armed} onToggleHeyDoc={heyDoc.toggle}
          deliveries={deliveries} filteredDeliveries={filteredDeliveries} drivers={drivers} stores={stores} appUsers={appUsers} driversList={driversList}
          storeScopeIds={soStoreScopeIds}
          selectedDate={selectedDate} selectedDateStr={selectedDateStr} selectedDriverId={selectedDriverId}
          calendarMonth={calendarMonth} setCalendarMonth={setCalendarMonth}
          isCalendarOpen={isCalendarOpen} setIsCalendarOpen={setIsCalendarOpen}
          handleDateChange={handleDateChange} handleDriverChange={handleDriverChange}
          isDriverDropdownDisabled={isDriverDropdownDisabled} isAllDriversMode={isAllDriversMode} isDateFinished={isDateFinished}
          showAllDriverMarkers={showAllDriverMarkers} setShowAllDriverMarkers={setShowAllDriverMarkers}
          overlayDriverId={overlayDriverId} setOverlayDriverId={setOverlayDriverId} handleDriverLegendClick={handleDriverLegendClick}
          showBreadcrumbs={showBreadcrumbs} setShowBreadcrumbs={setShowBreadcrumbs} setBreadcrumbsData={setBreadcrumbsData}
          showRoutes={showRoutes} setShowRoutes={setShowRoutes} driverRoutes={driverRoutes}
          statsCardRef={statsCardRef} statsContainerRef={statsContainerRef} retractClustersRef={retractClustersRef}
          mapLockTimeoutRef={mapLockTimeoutRef} mapLockExpiresAtRef={mapLockExpiresAtRef} lastProgrammaticMapMoveRef={lastProgrammaticMapMoveRef}
          setMapViewPhase={setMapViewPhase} setIsMapViewLocked={setIsMapViewLocked} setMapViewTrigger={setMapViewTrigger}
          preferredTravelMode={preferredTravelMode} onTravelModeChange={onTravelModeChange}
          statsPanelOpacity={statsPanelOpacity} isExpanded={isExpanded} setIsExpanded={setIsExpanded} areCardsVisible={areCardsVisible}
          handleStatsPanelInteraction={handleStatsPanelInteraction} handleCardInteraction={handleCardInteraction} isStatsCardCentered={isStatsCardCentered}
          refundUnderLegend={refundUnderLegend}
          statsCardPositioning={statsCardPositioning} pullToSyncKey={pullToSyncKey}
          setIsEntityUpdating={setIsEntityUpdating} hasRateLimitError={hasRateLimitError} updateDeliveriesLocally={updateDeliveriesLocally}
          setEditingDelivery={setEditingDelivery} setShowDeliveryForm={setShowDeliveryForm}
          setShowOptimizationSettings={setShowOptimizationSettings}
          setShowQuickAdjustments={setShowQuickAdjustments} setShowSmartPrioritization={setShowSmartPrioritization}
          deliveryStats={deliveryStats} performanceStats={performanceStats} liveDistance={liveDistance} liveTimeOnDuty={liveTimeOnDuty}
          isLoadingPayrollStats={isLoadingPayrollStats} dailyPolylineCount={dailyPolylineCount} stats={stats}
          finalizedDutyTime={finalizedDutyTime}
          setShowEndOfDayStats={setShowEndOfDayStats} setEndOfDayDriver={setEndOfDayDriver}
          refreshUser={refreshUser} dataSource={dataSource}
          isMobile={isMobile}
          mapStyle={mapStyle}
          setMapStyle={setMapStyle}
        />
        </div>

        {/* Minimal semi-transparent weather thermometer — far-left edge,
            between the stats panel and the bulk-edit checkbox strip.
            Anchored on BASE heights so panel/card expansion never moves it.
            Data: shared AppSettings 'dashboard_weather' record, pushed by the
            5-minute dashboardWeatherPoll workflow via the AppSettings WS. */}
        {bannersOverlayOnMap &&
        <div
          data-map-banner-overlay="true"
          className="absolute z-[240] flex flex-col items-stretch gap-2"
          style={{
            /* OWNER REQUEST Dec 2 2026: centred and aligned to the same top edge
               as the stats card container (panel wrapper sits at -5px, card at
               top-2, so the card's top edge is 3px into the map area). */
            top: '3px',
            left: '50%',
            transform: 'translateX(-50%)',
            /* Column stays at the stats-card width; the confirm strip is allowed
               to grow past it (alignSelf centre) so its text stays on one line. */
            width: '385px',
            pointerEvents: 'none'
          }}
        >
          <div style={{ pointerEvents: 'auto', display: 'flex', justifyContent: 'center' }}><WinterModeBanner currentUser={currentUser} fluid /></div>
          <div style={{ pointerEvents: 'auto', display: 'flex', justifyContent: 'center' }}><PayrollConfirmBanner currentUser={currentUser} fluid /></div>
          {/* OWNER REQUEST Dec 14 2026: the red failed-COD refund badge, centred
              at the top of the map for the dispatcher (and store owner). */}
          {!refundInSidebar && !refundUnderLegend &&
          <div style={{ pointerEvents: 'auto', display: 'flex', justifyContent: 'center', alignSelf: 'center' }}>
            <DispatcherRefundBanner
              currentUser={currentUser}
              isDispatcher={isDispatcher}
              isAdmin={isAdmin}
              fluid />
          </div>
          }
        </div>
        }

        <DashboardWeatherBar
          currentUser={currentUser}
          statsContainerBaseHeight={statsContainerBaseHeight}
          stopCardsBaseHeight={stopCardsBaseHeight}
          immersiveHidden={immersiveHidden}
          statsContainerRef={statsContainerRef}
          horizontalStopCardsRef={horizontalStopCardsRef}
          mapAreaRef={mapAreaRef}
        />
        <DashboardMapSection
          getMapPadding={getMapPadding}
          currentUser={currentUser} isDriver={isDriver} isDispatcher={isDispatcher} isMobile={isMobile}
          deliveries={deliveries} patients={patients} stores={stores} drivers={drivers} appUsers={appUsers} cities={cities}
          filteredDeliveries={filteredDeliveries} deliveriesWithStopOrder={deliveriesWithStopOrder}
          selectedDate={selectedDate} selectedDateStr={selectedDateStr} selectedDriverId={selectedDriverId}
          overlayDriverId={overlayDriverId}
          mapCenter={mapCenter} mapZoom={mapZoom} shouldFitBounds={shouldFitBounds}
          setShouldFitBounds={setShouldFitBounds} setMapCenter={setMapCenter} setMapZoom={setMapZoom}
          mapMode={mapMode} setMapMode={setMapMode}
          driverLocation={driverLocation} allDriverLocations={allDriverLocations} currentToNextPolyline={currentToNextPolyline}
          showRoutes={showRoutes} showAllDriverMarkers={showAllDriverMarkers}
          showBreadcrumbs={showBreadcrumbs} breadcrumbsData={breadcrumbsData} setShowRoutes={setShowRoutes} setShowBreadcrumbs={setShowBreadcrumbs} setBreadcrumbsData={setBreadcrumbsData}
          highlightedCardId={highlightedCardId} retractClustersRef={retractClustersRef} googleApiKey={googleApiKey}
          setDriverRoutes={setDriverRoutes} renderSequence={renderSequence} setRenderSequence={setRenderSequence}
          stopCardsBaseHeight={stopCardsBaseHeight} handleMarkerClick={handleMarkerClick}
          handleCardInteraction={handleCardInteraction} areCardsVisible={areCardsVisible}
          handleMapViewCycle={handleMapViewCycle} isStatsCardCentered={isStatsCardCentered}
          dailyPolylineCount={dailyPolylineCount} isExpanded={isExpanded}
          statsContainerBaseHeight={statsContainerBaseHeight}
          statsOverlayElRef={statsContainerRef}
          realTimeETAEnabled={realTimeETAEnabled}
          showDeliveryForm={showDeliveryForm} showPatientForm={showPatientForm} showOptimizationSettings={showOptimizationSettings}
          immersiveHidden={immersiveHidden}
          isDriverMoving={isDriverMoving}
          immersiveOverrideActive={immersiveOverrideActive}
          onImmersiveMapTap={onImmersiveMapTap}
          immersiveOverlayDelivery={immersiveOverlayDelivery}
          immersiveOverlayStore={immersiveOverlayStore}
          immersiveOverlayPatient={immersiveOverlayPatient}
          immersiveOverlayIsPickup={immersiveOverlayIsPickup}
          immersiveOverlayStoreColor={immersiveOverlayStoreColor}
          immersiveOverlayDisplayName={immersiveOverlayDisplayName}
          immersiveOverlayRemainingDistanceKm={immersiveOverlayRemainingDistanceKm}
          immersiveOverlayAddress={immersiveIsInterStore ? (immersiveInterStoreLocation?.store_address || immersiveOverlayStore?.address || null) : immersiveIsCyclingMarker ? immersiveCyclingGpsLabel : null}
          mapViewPhase={mapViewPhase}
          isMapViewLocked={isMapViewLocked}
          mapStyle={mapStyle}
          isRouteComplete={isRouteComplete}
          completedRouteCity={completedRouteCity}
        />

        <div
          className="absolute inset-x-0 bottom-0 z-[700]"
          style={{
            height: immersiveHidden ? 0 : undefined,
            overflow: immersiveHidden ? 'hidden' : 'visible',
            pointerEvents: immersiveHidden ? 'none' : 'auto'
          }}
        >
          <DashboardBulkEditControls
            deliveriesWithStopOrder={deliveriesWithStopOrder}
            drivers={drivers}
            stores={stores}
            allDeliveries={deliveries}
            currentUser={currentUser}
            isMobile={isMobile}
            stopCardsBaseHeight={stopCardsBaseHeight}
            immersiveHidden={immersiveHidden}
            refreshData={refreshData}
            selectedDeliveryIds={selectedDeliveryIds}
            onSelectionChange={handleStopCardSelectionChange}
            onBulkDeleteComplete={() => setShowStopCardCheckboxes(false)}
            onBulkApplyComplete={() => setShowStopCardCheckboxes(false)}
          />
          <StopCardsSection
            currentUser={currentUser} isDriver={isDriver} isAdmin={isAdmin} isDispatcher={isDispatcher} isMobile={isMobile}
            deliveries={deliveries} patients={patients} stores={stores} drivers={drivers} deliveriesWithStopOrder={deliveriesWithStopOrder}
            selectedDate={selectedDate} isAllDriversMode={isAllDriversMode} isSnapshotModeActive={isSnapshotModeActive}
            mapViewPhase={mapViewPhase} isMapViewLocked={isMapViewLocked} setIsMapViewLocked={setIsMapViewLocked} setMapViewPhase={setMapViewPhase}
            setShouldFitBounds={setShouldFitBounds} setMapCenter={setMapCenter} setMapZoom={setMapZoom} getMapPadding={getMapPadding}
            mapLockTimeoutRef={mapLockTimeoutRef} mapLockExpiresAtRef={mapLockExpiresAtRef}
            stopCardsContainerRef={stopCardsContainerRef} horizontalStopCardsRef={horizontalStopCardsRef} retractClustersRef={retractClustersRef}
            selectedCardId={selectedCardId} handleCardClick={handleCardClick}
            immersiveHidden={immersiveHidden}
            handleEditDelivery={handleEditDelivery} handleEditPatient={handleEditPatient} handleDeleteDelivery={handleDeleteDelivery}
            handleRestartDelivery={handleRestartDelivery} handleStatusUpdate={handleStatusUpdate} handleNotesUpdate={handleNotesUpdate}
            handleCODUpdate={handleCODUpdate} handleCreateReturn={handleCreateReturn} handleStartDelivery={handleStartDelivery}
            refreshUser={refreshUser}
            showStopCardCheckboxes={showStopCardCheckboxes}
            selectedDeliveryIds={selectedDeliveryIds}
            onSelectionChange={handleStopCardSelectionChange}
          />
        </div>

        {optimizationMessage && (
          <div
            className="pointer-events-none absolute inset-x-0 z-[640] flex justify-center px-4"
            style={{ bottom: `calc(${stopCardsBaseHeight}px + 0.5rem)` }}
          >
            {/* KITT-style dark pill with green bouncing orb */}
            <div
              className="relative overflow-hidden flex items-center justify-center"
              style={{
                background: 'rgba(0,0,0,0.82)',
                border: '1px solid rgba(52,211,153,0.35)',
                borderRadius: 10,
                height: 36,
                minWidth: 280,
                maxWidth: 560,
                width: 'min(560px, 48vw)',
                boxShadow: '0 4px 24px rgba(0,0,0,0.45)',
              }}
            >
              {/* Green bouncing orb */}
              <div
                style={{
                  position: 'absolute',
                  top: 0,
                  bottom: 0,
                  width: 52,
                  background: 'radial-gradient(ellipse at center, rgba(52,211,153,1) 0%, rgba(16,185,129,0.55) 55%, transparent 100%)',
                  animation: 'kitt-scan 1.2s ease-in-out infinite alternate',
                  borderRadius: '50%',
                  filter: 'blur(3px)',
                  opacity: 0.9,
                }}
              />
              <span
                className="relative z-10 text-xs font-bold uppercase"
                style={{
                  color: '#34d399',
                  textShadow: '0 0 8px rgba(52,211,153,0.9), 0 0 2px rgba(52,211,153,0.6)',
                  letterSpacing: '0.12em',
                }}
              >
                {optimizationMessage}
              </span>
            </div>
          </div>
        )}

      </div>

      <HeyDocOverlay
        chip={heyDoc.chip}
        awaitingCommand={heyDoc.awaitingCommand}
        onDismiss={heyDoc.dismissChip}
        immersiveHidden={immersiveHidden}
      />

      <StopCardCheckboxToggle
        checked={showStopCardCheckboxes}
        onCheckedChange={(checked) => setShowStopCardCheckboxes(!!checked)}
        stopCardsHeight={stopCardsBaseHeight}
        hasVisibleCards={deliveriesWithStopOrder.length > 0}
        immersiveHidden={immersiveHidden}
        hideCheckbox={isDispatcher}
      >
        <ApiUsageBadge currentUser={currentUser} stopCardsHeight={immersiveHidden ? 0 : stopCardsBaseHeight} setShowRoutes={setShowRoutes} setShowBreadcrumbs={setShowBreadcrumbs} showBreadcrumbs={showBreadcrumbs} showRoutes={showRoutes} />
      </StopCardCheckboxToggle>

      {currentUser &&
        <FABControls
          currentUser={currentUser} isDriver={isDriver} isDispatcher={isDispatcher}
          showMobileRefundBadge={isMobile && Number(screenWidth) >= 700}
          isExpanded={isExpanded}
          patients={patients} stores={stores} deliveriesWithStopOrder={deliveriesWithStopOrder} filteredDeliveries={filteredDeliveries}
          selectedDate={selectedDate} selectedDriverId={selectedDriverId} isDateFinished={isDateFinished}
          mapViewPhase={mapViewPhase} isMapViewLocked={isMapViewLocked} setIsMapViewLocked={setIsMapViewLocked}
          driverLocation={driverLocation} cardsReadyForFAB={cardsReadyForFAB} stopCardsBaseHeight={stopCardsBaseHeight}
          mapLockTimeoutRef={mapLockTimeoutRef} mapLockExpiresAtRef={mapLockExpiresAtRef}
          handleMapViewCycle={handleMapViewCycle} mapViewTrigger={mapViewTrigger} setMapViewTrigger={setMapViewTrigger} getMapPadding={getMapPadding}
          setShouldFitBounds={setShouldFitBounds} setMapCenter={setMapCenter} setMapZoom={setMapZoom}
          isReoptimizing={isReoptimizing} setIsReoptimizing={setIsReoptimizing}
          optimizationMessage={optimizationMessage} setOptimizationMessage={setOptimizationMessage}
          setIsEntityUpdating={setIsEntityUpdating}
          isAIEnabled={isAIEnabled} showAIAssistant={showAIAssistant} isPrimaryDevice={isPrimaryDevice}
          refreshData={refreshData}
          immersiveHidden={immersiveHidden}
          topOverlayHeight={immersiveHidden ? 0 : statsCardBaseHeight}
          immersiveOverlayPatient={immersiveOverlayPatient}
          immersiveOverlayDelivery={immersiveOverlayDelivery}
          immersiveOverlayIsPickup={immersiveOverlayIsPickup}
          immersiveOverlayStore={immersiveOverlayStore}
          immersiveIsInterStore={immersiveIsInterStore}
          immersiveInterStoreLocation={immersiveInterStoreLocation}
          immersiveIsCyclingMarker={immersiveIsCyclingMarker}
        />
      }

      {/* TEMP MONITORING KILL SWITCH (Oct 19 2026): badge not rendered while
          disabled — also removes the only Inkbird BLE auto-connect owner. */}
      {(isDriver || isAdmin) && !TEMP_MONITORING_DISABLED && (
        <LiveTempBadge
          currentUser={currentUser}
          selectedDriverId={selectedDriverId}
          selectedDate={selectedDateStr}
          immersiveHidden={immersiveHidden}
          immersiveTopOffset={statsCardBaseHeight}
          fabPosition="absolute"
          hasVisibleCards={deliveriesWithStopOrder.length > 0 && cardsReadyForFAB}
          stopCardsHeight={stopCardsBaseHeight}
        />
      )}

      <DashboardDialogs
        currentUser={currentUser} isDriver={isDriver} isDispatcher={isDispatcher}
        deliveries={deliveries} patients={patients} stores={stores} drivers={drivers} appUsers={appUsers}
        filteredDeliveries={filteredDeliveries} deliveriesWithStopOrder={deliveriesWithStopOrder}
        selectedDate={selectedDate} selectedDateStr={selectedDateStr} selectedDriverId={selectedDriverId}
        driverLocation={driverLocation}
        showDeliveryForm={showDeliveryForm} setShowDeliveryForm={setShowDeliveryForm}
        editingDelivery={editingDelivery} setEditingDelivery={setEditingDelivery}
        interstorePrefill={interstorePrefill}
        showPatientForm={showPatientForm} setShowPatientForm={setShowPatientForm}
        editingPatient={editingPatient} setEditingPatient={setEditingPatient}
        patientFormCallback={patientFormCallback} setPatientFormCallback={setPatientFormCallback}
        patientFormMode={patientFormMode} setPatientFormMode={setPatientFormMode}
        showOptimizationSettings={showOptimizationSettings} setShowOptimizationSettings={setShowOptimizationSettings}
        showQuickAdjustments={showQuickAdjustments} setShowQuickAdjustments={setShowQuickAdjustments}
        showSmartPrioritization={showSmartPrioritization} setShowSmartPrioritization={setShowSmartPrioritization}
        handleSaveDelivery={handleSaveDelivery} handleSavePatient={handleSavePatient}
        handleCreatePatientFromDelivery={handleCreatePatientFromDelivery}
        newPatientDefaultStoreId={newPatientDefaultStoreId}
        handleDeliveryDefaultStoreChange={handleDeliveryDefaultStoreChange}
        handleQuickReorder={handleQuickReorder} handleAddDelay={handleAddDelay} handleStartDelivery={handleStartDelivery}
        showRouteSummary={showRouteSummary} setShowRouteSummary={setShowRouteSummary}
        summaryDriver={summaryDriver} setSummaryDriver={setSummaryDriver}
        showEndOfDayStats={showEndOfDayStats} setShowEndOfDayStats={setShowEndOfDayStats}
        endOfDayDriver={endOfDayDriver} setEndOfDayDriver={setEndOfDayDriver}
        routeNotification={routeNotification} setRouteNotification={setRouteNotification}
        performanceStats={performanceStats}
        localStats={stats}
        isAIEnabled={isAIEnabled}
        refreshUser={refreshUser}
        setPreferredTravelMode={onTravelModeChange}
      />
    </div>
  );
}

export default memo(DashboardView);