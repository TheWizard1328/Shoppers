import { setImmersiveUiBlocker, clearImmersiveUiBlocker } from './immersiveUiBlockers';
import { useCompanyStoreScope } from '@/components/utils/companyScope';
import { motion, AnimatePresence } from "framer-motion";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Calendar } from "@/components/ui/calendar";
import { Select, SelectTrigger, SelectContent, SelectItem, SelectValue } from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { Calendar as CalendarIcon, Clock, Truck, Plus, ChevronUp, ChevronDown, Settings, Binoculars, Map as MapIcon, Store, ArrowUp, ArrowDown } from "lucide-react";
import FailedDeliveriesDialog from "@/components/dashboard/FailedDeliveriesDialog";
import { useFailedDeliveryList } from "@/components/dashboard/useFailedDeliveryList";
import { Link } from "react-router-dom";
import { Badge } from "@/components/ui/badge";

import { toast } from "sonner";
import TravelModeControl, { TravelModeDialog } from '@/components/dashboard/TravelModeControl';
import { getNearbyModeStops, getCurrentDriverLocation } from '@/components/dashboard/modeButtonHelpers';
import { updatePreferredTravelMode } from '@/components/dashboard/travelModeHelpers';
import { useEffect, useState, useMemo, useRef } from "react";
import { base44 } from "@/api/base44Client";
import { format, addDays } from 'date-fns';
import { globalFilters } from "@/components/utils/globalFilters";
import { offlineDB } from "@/components/utils/offlineDatabase";
import { fetchBookedOffOverridesCached, onBookedOffOverridesRefreshed, mirrorScheduleOverrideEvent, mirrorScheduleOverrideDelete } from '@/components/utils/scheduleOverrideCache';
import { driverLocationPoller } from "@/components/utils/driverLocationPoller";
import { smartRefreshManager } from "@/components/utils/smartRefreshManager";
import SmartRefreshIndicator from "@/components/layout/SmartRefreshIndicator";
import ConnectionIndicator from "@/components/dashboard/ConnectionIndicator";
import IssueBalloon from "@/components/dashboard/IssueBalloon";
import ErrorFlagIndicator from "@/components/dashboard/ErrorFlagIndicator";
import HeyDocToggleButton from "@/components/voice/HeyDocToggleButton";
import DashboardOfflineSync from '@/components/dashboard/DashboardOfflineSync';
import { getWinterModeSettings } from '@/components/utils/winterModeSettings';
import ActivePayStats from '@/components/dashboard/ActivePayStats';
import PullToSync from '@/components/dashboard/PullToSync';
import ExportRouteButton from '@/components/deliveries/ExportRouteButton';
import LocationTrackingToggle from "@/components/layout/LocationTrackingToggle";
import { saveSetting } from "@/components/utils/userSettingsManager";
import { getDriverColor } from "@/components/utils/driverUtils";
import { loadBreadcrumbsForDriver } from "@/components/utils/breadcrumbsManager";
import { sortUsers } from "@/components/utils/sorting";
import { countLegendStops } from "@/components/dashboard/legendStopCounter";
import DispatcherRefundBanner from "@/components/dashboard/DispatcherRefundBanner";
import RouteLockBanner from "@/components/dashboard/RouteLockBanner";
import { getInterStoreMode, subscribeInterStore, setInterStoreMode, setInterStorePickup, setInterStoreDropoff } from "@/components/dashboard/interStoreToggleStore";
import { isAppOwner, userHasRole } from "@/components/utils/userRoles";
import { getPastDateAddGuard } from "@/components/utils/pastDateAddGuard";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle
} from "@/components/ui/alert-dialog";

export default function StatsPanel({
  currentUser, isDriver, isAdmin, isDispatcher,
  deliveries, filteredDeliveries, patients, drivers, stores, appUsers, driversList,
  storeScopeIds = null,
  driverLocation,
  selectedDate, selectedDateStr, selectedDriverId, calendarMonth, setCalendarMonth,
  isCalendarOpen, setIsCalendarOpen, handleDateChange, handleDriverChange,
  heyDocAvailable, heyDocArmed, onToggleHeyDoc,
  isDriverDropdownDisabled, isAllDriversMode, isDateFinished,
  showAllDriverMarkers, setShowAllDriverMarkers, overlayDriverId, setOverlayDriverId, handleDriverLegendClick,
  showBreadcrumbs, setShowBreadcrumbs, setBreadcrumbsData,
  showRoutes, setShowRoutes, driverRoutes,
  statsCardRef, statsContainerRef, retractClustersRef,
  mapLockTimeoutRef, mapLockExpiresAtRef, lastProgrammaticMapMoveRef,
  setMapViewPhase, setIsMapViewLocked, setMapViewTrigger,
  statsPanelOpacity, isExpanded, setIsExpanded, areCardsVisible,
  handleStatsPanelInteraction, handleCardInteraction, isStatsCardCentered, refundUnderLegend,
  statsCardPositioning, pullToSyncKey,
  setIsEntityUpdating, hasRateLimitError, updateDeliveriesLocally,
  setEditingDelivery, setShowDeliveryForm, setShowOptimizationSettings,
  setShowQuickAdjustments,
  deliveryStats, performanceStats, liveDistance, liveTimeOnDuty, isLoadingPayrollStats,
  dailyPolylineCount, stats, finalizedDutyTime,
  setShowEndOfDayStats, setEndOfDayDriver,
  refreshUser, dataSource,
  isMobile,
  preferredTravelMode,
  onTravelModeChange,
  mapStyle,
  setMapStyle
}) {
  // OWNER REQUEST (Dec 14 2026): "store owners should also be able to click the
  // driver names on the Driver legend and should not see the store legend."
  // A store-owner-only viewer gets the admin/dispatcher legend click — one
  // driver at a time, tapping the same driver again (or nothing selected) is
  // Show all — and never the app owner's store online-status legend.
  const isStoreOwnerViewer = !!currentUser && userHasRole(currentUser, 'store_owner') && !isAdmin;
  const [legendDeliveries, setLegendDeliveries] = useState([]);
  // Emergency impact flag (owner request Nov 14 2026): while a detected hit is
  // in its stillness window the driver legend fills red and an "Impact detected"
  // line appears under it. Fed by the EmergencyController's window event.
  const [emergencyImpactActive, setEmergencyImpactActive] = useState(false);
  // 0 → 1 fill of the impact-detection window; drives the progressive red fill.
  const [emergencyImpactProgress, setEmergencyImpactProgress] = useState(0);
  const [emergencyImpactLabel, setEmergencyImpactLabel] = useState('Impact detected');
  const [isDemoModeActive, setIsDemoModeActive] = useState(false);
  useEffect(() => {
    const onImpact = (event) => {
      const detail = event?.detail || {};
      setEmergencyImpactActive(!!detail.active);
      const pct = Number(detail.progress);
      setEmergencyImpactProgress(Number.isFinite(pct) ? Math.max(0, Math.min(1, pct)) : (detail.active ? 1 : 0));
      setEmergencyImpactLabel(String(detail.label || 'Impact detected'));
    };
    window.addEventListener('rx-emergency-impact', onImpact);
    return () => window.removeEventListener('rx-emergency-impact', onImpact);
  }, []);

  // CALENDAR DOTS (owner report Oct 23 2026): after the v1.9.26 IDB-first lazy
  // boot, in-memory deliveries only hold the SELECTED date's slice, so the
  // calendar's per-date complete/fail dots vanished for every other day. Load
  // per-date flags straight from the offline DB for the visible month (single
  // index-cursor pass over just that month's records) whenever the popover
  // opens, the visible month changes, or the driver filter changes.
  const [calendarFlags, setCalendarFlags] = useState({});
  // Which driver/store scope the flags in state belong to. Switching driver must
  // not leave the previous driver's dots on screen while the new month loads
  // (owner report Dec 22 2026: dots must belong to the selected driver).
  const calendarScopeKeyRef = useRef(null);
  const [bookedOffOverrides, setBookedOffOverrides] = useState([]);

  // InterStore markers toggle (dispatchers only). Pure dispatcher accounts
  // replace the legacy Show/Hide polylines button with this segmented toggle.
  // 'pickup'  (red, up arrow)   → click a marker to add a pickup FROM that store.
  // 'dropoff' (green, down arrow) → click a marker to add a dropoff TO that store.
  // Both halves begin neutral; the active half is colored, clicking it again turns off.
  const isPureDispatcher = isDispatcher && !isAdmin;
  // STORE FILTER IN PLACE OF THE INTERSTORE BUTTON (owner request Dec 15 2026):
  // "for Store owners, lets remove the InterStore button on the StatsCard and
  // move the Stores filter to the StatsCard where the InterStore button was."
  // A store owner never gets the InterStore pickup/dropoff pair; a store owner
  // holding more than one store gets the Stores filter there instead, All Stores
  // first and then each store with its colour dot. It writes the same shared
  // globalFilters.selectedStoreId the dashboard already reads, so drivers, map
  // markers, stop cards and this card all follow the pick.
  const showInterStoreToggle = isPureDispatcher && !isStoreOwnerViewer;
  const storeOwnerStores = useMemo(() => {
    if (!isStoreOwnerViewer) return [];
    const mine = new Set((currentUser?.store_ids || []).map(String));
    return (stores || [])
      .filter((st) => st && mine.has(String(st.id)))
      .map((st) => ({ id: String(st.id), label: st.name || st.abbreviation || 'Store', color: st.color || '#64748b' }))
      .sort((a, b) => String(a.label).localeCompare(String(b.label)));
  }, [isStoreOwnerViewer, stores, (currentUser?.store_ids || []).join(',')]);
  const [soStoreValue, setSoStoreValue] = useState(() => {
    const raw = globalFilters.getSelectedStoreId?.();
    return raw && raw !== 'all' ? String(raw) : 'all';
  });
  useEffect(() => {
    if (!isStoreOwnerViewer) return undefined;
    const sync = () => {
      const raw = globalFilters.getSelectedStoreId?.();
      setSoStoreValue(raw && raw !== 'all' ? String(raw) : 'all');
    };
    sync();
    window.addEventListener('storeFilterChanged', sync);
    let unsub = null;
    try { unsub = globalFilters.subscribe?.(sync); } catch { unsub = null; }
    return () => {
      window.removeEventListener('storeFilterChanged', sync);
      try { unsub?.(); } catch { /* already gone */ }
    };
  }, [isStoreOwnerViewer]);
  const soStoreSelected = storeOwnerStores.find((st) => st.id === String(soStoreValue));
  const soStoreTriggerValue = soStoreSelected ? soStoreSelected.id : 'all';
  // A store owner no longer has the InterStore buttons, so an InterStore mode left
  // on by an earlier session (it is persisted) must not keep drawing markers they
  // cannot switch off.
  useEffect(() => {
    if (!isStoreOwnerViewer) return;
    if (getInterStoreMode() !== 'none') setInterStoreMode('none');
  }, [isStoreOwnerViewer]);
  const handleSoStoreChange = (v) => {
    const next = v || 'all';
    setSoStoreValue(next);
    globalFilters.setSelectedStoreId?.(next);
    window.dispatchEvent(new CustomEvent('storeFilterChanged', { detail: { storeId: next } }));
  };
  const [interStoreMode, setInterStoreModeLocal] = useState(getInterStoreMode());
  useEffect(() => {
    if (!isCalendarOpen || !calendarMonth) return;
    let alive = true;
    const scopeKey = `${isDispatcher ? (currentUser?.store_ids || []).join(',') : ''}|${selectedDriverId || ''}`;
    if (calendarScopeKeyRef.current !== scopeKey) {
      calendarScopeKeyRef.current = scopeKey;
      setCalendarFlags({});
    }
    (async () => {
      try {
        const y = calendarMonth.getFullYear(), m = calendarMonth.getMonth();
        const p = (n) => String(n).padStart(2, '0');
        const fromStr = `${y}-${p(m + 1)}-01`;
        const toStr = `${y}-${p(m + 1)}-${new Date(y, m + 1, 0).getDate()}`;
        // DISPATCHER SCOPING (owner directive Oct 23 2026): a dispatcher's
        // calendar dots reflect THEIR OWN STORES' deliveries (any driver),
        // NOT the store-assigned/selected driver's deliveries across other stores.
        const driverFilter = !isDispatcher && selectedDriverId && selectedDriverId !== 'all' ? selectedDriverId : null;
        const storeFilter = isDispatcher ? (currentUser?.store_ids || []) : null;
        // OWNER REPORT (Dec 19 2026): dots went missing on some devices because
        // they are painted from IndexedDB only, and the historical walk skipped a
        // date whenever its COUNTS matched — one stale row plus one missing real
        // row has equal counts, so the gap never closed. loadCalendarFlagsHealed
        // reads the same month from the server once, writes the rows the cache is
        // missing, prunes real orphans, and paints the dots from the server status.
        const { loadCalendarFlagsHealed } = await import('@/components/utils/calendarFlagsSync');
        const { flags } = await loadCalendarFlagsHealed({ fromStr, toStr, driverId: driverFilter, storeIds: storeFilter, allowUnscoped: Boolean(isAdmin) });
        if (alive) setCalendarFlags(flags || {});
      } catch {
        if (alive) setCalendarFlags({});
      }
    })();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isCalendarOpen, calendarMonth ? `${calendarMonth.getFullYear()}-${calendarMonth.getMonth()}` : '', selectedDriverId, isDispatcher, (currentUser?.store_ids || []).join(',')]);

  useEffect(() => {
    const unsubscribe = subscribeInterStore(setInterStoreModeLocal);
    return unsubscribe;
  }, []);

  useEffect(() => {
    if (!currentUser) return;
    // IDB-FIRST (owner directive Oct 25 2026): boot must not burn entity_list
    // reads on the dashboard mount — render the IDB mirror instantly, ONE
    // throttled background server refresh pushes fresh rows via listener.
    fetchBookedOffOverridesCached().then((rows) => {
      if (Array.isArray(rows) && rows.length) setBookedOffOverrides(rows);
    }).catch(() => {});
    const unsubRefresh = onBookedOffOverridesRefreshed((rows) => {
      if (Array.isArray(rows)) setBookedOffOverrides(rows);
    });
    const unsubscribe = base44.entities.DriverScheduleOverride.subscribe((event) => {
      if (event.type === 'delete') {
        mirrorScheduleOverrideDelete(event.id);
        setBookedOffOverrides((prev) => prev.filter((o) => o.id !== event.id));
      } else {
        const o = event.data;
        if (!o) return;
        if (o.driver_id === '__booked_off__') mirrorScheduleOverrideEvent(o);
        setBookedOffOverrides((prev) => {
          if (o.driver_id === '__booked_off__') {
            const idx = prev.findIndex((x) => x.id === o.id);
            if (idx >= 0) return prev.map((x) => x.id === o.id ? { ...x, ...o } : x);
            return [...prev, o];
          }
          return prev.filter((x) => x.id !== o.id);
        });
      }
    });
    return () => { try { unsubscribe?.(); } catch (_) {} try { unsubRefresh?.(); } catch (_) {} };
  }, [currentUser?.id]);

  const bookedOffCount = useMemo(() => {
    const today = new Date();
    const year = today.getFullYear();
    const month = today.getMonth();
    const daysLeft = new Date(year, month + 1, 0).getDate() - today.getDate();
    const includeNext = daysLeft < 7;
    return bookedOffOverrides.filter((o) => {
      if (!o.date) return false;
      const d = new Date(o.date + 'T00:00:00');
      if (d < today) return false;
      const sameMonth = d.getFullYear() === year && d.getMonth() === month;
      const nextMonth = d.getFullYear() === (month === 11 ? year + 1 : year) && d.getMonth() === (month + 1) % 12;
      return sameMonth || includeNext && nextMonth;
    }).length;
  }, [bookedOffOverrides]);
  const [showMapStyleOptions, setShowMapStyleOptions] = useState(false);
  // PAST-DATE ADD GATE (owner spec Oct 28 2026): drivers + dispatchers cannot
  // add to a past date at all; an admin always gets an explicit popup naming
  // what the add will do (reopen a completed past route / create stops on an
  // empty past date / join an unfinished past route).
  const [pastDateAddPrompt, setPastDateAddPrompt] = useState(null);
  const pastDateAddGuard = useMemo(() => getPastDateAddGuard({
    selectedDate,
    deliveries: (filteredDeliveries && filteredDeliveries.length ? filteredDeliveries : deliveries),
    currentUser,
  }), [selectedDate, filteredDeliveries, deliveries, currentUser]);

  const openAddDeliveryGuarded = () => {
    if (currentUser?.status === 'inactive' && isDriver && !isAdmin) return;
    if (pastDateAddGuard.blocked) {
      toast.error(pastDateAddGuard.message);
      return;
    }
    if (pastDateAddGuard.needsConfirm) {
      setPastDateAddPrompt(pastDateAddGuard);
      return;
    }
    setEditingDelivery(null);
    setShowDeliveryForm(true);
  };

  // ── FAILED-DELIVERIES PANEL (owner feature, Dec 29 2026) ────────────────────
  // The last 7 days of failures with no matching retry or return. The green plus
  // keeps its tap (add delivery); holding it opens the panel. Drivers see only
  // their own list, the App Owner sees every driver - the hook decides.
  const failedList = useFailedDeliveryList(currentUser);
  const [failedPanelOpen, setFailedPanelOpen] = useState(false);
  const failedHoldRef = useRef({ timer: null, fired: false });
  const FAILED_HOLD_MS = 650;
  const startFailedHold = () => {
    if (!failedList.count) return;
    failedHoldRef.current.fired = false;
    clearTimeout(failedHoldRef.current.timer);
    failedHoldRef.current.timer = setTimeout(() => {
      failedHoldRef.current.fired = true;
      setFailedPanelOpen(true);
    }, FAILED_HOLD_MS);
  };
  const cancelFailedHold = () => {
    clearTimeout(failedHoldRef.current.timer);
    failedHoldRef.current.timer = null;
  };

  const [travelModeDialogOpen, setTravelModeDialogOpen] = useState(false);
  const [cyclingSelectedStopIds, setCyclingSelectedStopIds] = useState([]);
  const [isOptimizingCyclingMode, setIsOptimizingCyclingMode] = useState(false);

  const handleCyclingModeConfirm = async () => {
    // When triggered from the "Add Cycling Marker" form, markers are already created.
    // This handler only updates the travel mode preference and closes the dialog.
    if (!currentUser?.id) return;
    setIsOptimizingCyclingMode(true);
    try {
      await updatePreferredTravelMode(appUsers, currentUser.id, 'cycling');
      onTravelModeChange?.('cycling');

      setTravelModeDialogOpen(false);
      setCyclingSelectedStopIds([]);
    } finally {
      setIsOptimizingCyclingMode(false);
    }
  };

  useEffect(() => {
    let active = true;

    const loadDemoModeState = async () => {
      try {
        const me = await base44.auth.me();
        const rows = await base44.entities.DemoSettings.filter({ user_id: me.id });
        if (active) {
          setIsDemoModeActive(rows?.[0]?.is_demo_mode_active === true);
        }
      } catch {
        if (active) {
          setIsDemoModeActive(false);
        }
      }
    };

    loadDemoModeState();
    window.addEventListener('demoModeChanged', loadDemoModeState);

    return () => {
      active = false;
      window.removeEventListener('demoModeChanged', loadDemoModeState);
    };
  }, []);

  useEffect(() => {
    let active = true;

    const loadLegendDeliveries = async () => {
      const selectedCityId = globalFilters.getSelectedCityId();
      const cityStoreIds = new Set(
        (stores || []).filter((store) => store?.city_id === selectedCityId).map((store) => store.id)
      );
      // A store owner's store list can narrow the scope to ONE store (owner
      // request Dec 15 2026); storeScopeIds is null for every other role.
      const scopedStoreIds = (isStoreOwnerViewer && Array.isArray(storeScopeIds) && storeScopeIds.length)
        ? storeScopeIds
        : (currentUser?.store_ids || []);
      const dispatcherStoreIds = new Set((isDispatcher || isStoreOwnerViewer) ? scopedStoreIds : []);

      const offlineDateDeliveries = await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, selectedDateStr).catch(() => []);
      // LEGEND COUNT FIX (owner report Dec 13 2026): "it is also not properly
      // showing the correct stop counts on the driver legend ... on past dates".
      // This preferred the offline copy whenever it held ANY row for the date, so a
      // partial offline slice (older dates keep only the rows touched locally) made
      // the legend count fewer stops than the map was showing. The two sources are
      // now UNIONED by id: whichever holds a stop, it counts, so the legend can never
      // undercount what the dashboard is displaying.
      const _legendById = new Map();
      for (const row of (deliveries || [])) { if (row?.id) _legendById.set(row.id, row); }
      for (const row of (offlineDateDeliveries || [])) { if (row?.id) _legendById.set(row.id, row); }
      const sourceDeliveries = Array.from(_legendById.values());
      const nextLegendDeliveries = sourceDeliveries.filter((delivery) => {
        if (!delivery || delivery.delivery_date !== selectedDateStr || !delivery.driver_id) return false;
        if (isDispatcher || isStoreOwnerViewer) return dispatcherStoreIds.has(delivery.store_id);
        return cityStoreIds.size === 0 || cityStoreIds.has(delivery.store_id);
      });

      if (active) {
        setLegendDeliveries(nextLegendDeliveries);
      }
    };

    loadLegendDeliveries();
    // Consolidated: all 3 events trigger the same handler — single add/remove batch
    const legendEvents = ['smartRefreshComplete', 'deliveriesUpdated', 'deliveriesImported'];
    legendEvents.forEach((evt) => window.addEventListener(evt, loadLegendDeliveries));

    return () => {
      active = false;
      legendEvents.forEach((evt) => window.removeEventListener(evt, loadLegendDeliveries));
    };
  }, [selectedDateStr, stores, deliveries, isDispatcher, isStoreOwnerViewer, (currentUser?.store_ids || []).join(','), (storeScopeIds || []).join(',')]);

  const legendData = (() => {
    const routeMap = new Map((driverRoutes || []).map((route) => [route.driverId, route]));
    const driverIdsWithStops = new Set(legendDeliveries.map((delivery) => delivery.driver_id));

    // OWNER REQUEST (Dec 2 2026): a dispatcher needs every ACTIVE driver in
    // their city on the legend, not just the ones who happen to have a stop on
    // this store today — that is how they pick someone for after-hours work,
    // extra deliveries or an interstore run. Those extra drivers show a count
    // of 0 for this store and stay clickable.
    let cityDriverIds = [];
    // OWNER RULE (Dec 14 2026, kept through the Dec 15 dispatcher-parity change):
    // a store owner's legend only lists drivers tied to THEIR stores. The
    // city-wide "any active driver" expansion below is a dispatcher tool for
    // after-hours work and must never widen a store owner's view to other stores.
    if (isDispatcher && !isStoreOwnerViewer) {
      const selectedCityId = globalFilters.getSelectedCityId();
      const dispatcherStoreIds = new Set(currentUser?.store_ids || []);
      cityDriverIds = (appUsers || [])
        .filter((au) => au?.user_id && !driverIdsWithStops.has(au.user_id))
        .filter((au) => {
          // Owner report Dec 2 2026: dispatchers were seeing inactive drivers,
          // administrators and other dispatchers on the legend. Every account
          // carries a driver_status (dispatchers sit at 'online'), so that flag
          // proved nothing — the account must actually hold the driver role and
          // be active, and admin/dispatcher accounts are excluded unless they
          // really are driving (that case still comes in through driverIdsWithStops).
          if (String(au.status || '').toLowerCase() !== 'active') return false;
          const roles = au.app_roles || [];
          if (!roles.includes('driver')) return false;
          if (roles.includes('admin') || roles.includes('dispatcher')) return false;
          const cityMatch = selectedCityId
            ? (au.city_id === selectedCityId || (au.city_ids || []).includes(selectedCityId))
            : false;
          const storeMatch = (au.store_ids || []).some((id) => dispatcherStoreIds.has(id));
          return cityMatch || storeMatch;
        })
        .map((au) => au.user_id);
    }

    const allDriverIds = Array.from(new Set([...driverIdsWithStops, ...cityDriverIds]));

    return sortUsers(allDriverIds.map((driverId) => {
      const route = routeMap.get(driverId);
      const driverDeliveries = legendDeliveries.filter((delivery) => delivery.driver_id === driverId);
      const driverAppUser = (appUsers || []).find((appUser) => appUser?.user_id === driverId);
      const driverListUser = driversList.find((driver) => driver?.id === driverId);
      const driverName = route?.driverName || driverAppUser?.user_name || driverListUser?.user_name || driverListUser?.full_name || 'Unknown';
      // Owner rule Nov 7 2026: after-hours pickups ARE deliveries (paid 1x base),
      // so they count in the legend and the per-driver cards like everything else.
      const totalStops = countLegendStops(driverDeliveries);
      const status = driverAppUser?.driver_status || 'offline';
      const heartbeatAgeMs = driverAppUser?.location_updated_at ? Date.now() - new Date(driverAppUser.location_updated_at).getTime() : Infinity;
      const hasHeartbeat = heartbeatAgeMs <= 120000;

      return {
        driverId,
        driverName,
        totalStops,
        color: route?.color || getDriverColor({ id: driverId, user_name: driverName }),
        driverStatus: status,
        hasHeartbeat,
        id: driverId,
        user_id: driverId,
        user_name: driverAppUser?.user_name || driverListUser?.user_name || driverListUser?.full_name || driverName,
        sort_order: driverAppUser?.sort_order ?? driverListUser?.sort_order
      };
    }));
  })();

  // ── DISPATCHER LEGEND BEHAVIOUR (owner spec Dec 2 2026) ──────────────────
  // Clicking a driver switches the map to that driver's route (dispatchers never
  // get the driver-side overlay). Two extra rules keep the view useful:
  //   1) the "default driver" is the one carrying the most stops for this store;
  //   2) sitting on a driver with NO stops for this store is a look, not a
  //      decision — after DISPATCHER_IDLE_REVERT_MS the view returns to the
  //      default driver by itself.
  //   3) when several drivers share the store, finishing a stop rotates the
  //      view to whoever just finished, so the dispatcher sees the freed driver.
  // Owner correction Dec 2 2026: 20 s was too short to actually do anything with
  // the driver they picked — 90 s keeps the view on that driver long enough to
  // read their route and still falls back on its own.
  const DISPATCHER_IDLE_REVERT_MS = 90000;

  // OWNER RULE (Dec 2 2026): the legend always opens with the STORE'S DEFAULT
  // driver for the selected date, then everyone who actually has a stop for
  // that store that day, then the remaining active drivers — each group in the
  // normal driver sort order (sortUsers). Default driver comes from the store's
  // own schedule for the date's day-of-week (PM slot, else AM slot).
  const storeDefaultDriverId = useMemo(() => {
    if (!isDispatcher || !currentUser || !Array.isArray(stores) || stores.length === 0) return null;
    const baseDate = selectedDateStr || selectedDate;
    let dow = new Date().getDay();
    if (baseDate) {
      const d = baseDate instanceof Date ? baseDate : new Date(`${baseDate}T00:00:00`);
      if (!Number.isNaN(d.getTime())) dow = d.getDay();
    }
    const prefix = dow === 0 ? 'sunday' : dow === 6 ? 'saturday' : 'weekday';
    // A store owner who picked one store must get THAT store's scheduled driver as
    // the default, not the first store they happen to hold.
    const storeIds = (Array.isArray(storeScopeIds) && storeScopeIds.length)
      ? storeScopeIds
      : (currentUser.store_ids || []);
    const store = stores.find((st) => st && storeIds.includes(st.id)) || stores[0];
    if (!store) return null;
    return store[`${prefix}_pm_driver_id`] || store[`${prefix}_am_driver_id`] || null;
  }, [isDispatcher, currentUser, stores, selectedDate, selectedDateStr, (storeScopeIds || []).join(',')]);
  const defaultDispatcherDriverId = useMemo(() => {
    if (!isDispatcher || legendData.length === 0) return null;
    // The store's own default driver wins; the busiest driver is the fallback
    // for stores with no schedule set.
    if (storeDefaultDriverId && legendData.some((r) => r.driverId === storeDefaultDriverId)) {
      return storeDefaultDriverId;
    }
    const ranked = [...legendData].sort((a, b) => (b.totalStops || 0) - (a.totalStops || 0));
    return ranked[0]?.totalStops > 0 ? ranked[0].driverId : null;
  }, [isPureDispatcher, legendData, storeDefaultDriverId]);

  // Default driver first, then drivers with stops for this store today, then
  // the rest — sortUsers order preserved inside each group.
  // DISPATCHER ONLY (owner report Dec 3 2026: "I am seeing Shrek listed first for
  // my screen when it should be me first even though I've got no deliveries yet,
  // it's only on the dispatcher side that it gets sorted with that new sort; for
  // everyone else it uses the driver sort order"). The stops-first ordering was
  // applied to every legend, so a driver or admin whose own account has no stops
  // yet was pushed below whoever did have stops. legendData is already
  // sortUsers()-ordered, so everyone else — admins included, since the owner's own
  // screen must keep his driver sort position — gets exactly that. Only a PURE
  // dispatcher (dispatcher role without admin) sees the stops-first ordering.
  const legendDataOrdered = useMemo(() => {
    if (!isPureDispatcher) return legendData;
    const withStops = legendData.filter((r) => (r.totalStops || 0) > 0);
    const withoutStops = legendData.filter((r) => !(r.totalStops || 0));
    const ordered = [...withStops, ...withoutStops];
    if (!storeDefaultDriverId) return ordered;
    const idx = ordered.findIndex((r) => r.driverId === storeDefaultDriverId);
    if (idx <= 0) return ordered;
    return [ordered[idx], ...ordered.slice(0, idx), ...ordered.slice(idx + 1)];
  }, [isDispatcher, legendData, storeDefaultDriverId]);

  // A primitive, not the row object: legendData is rebuilt on every render, so
  // depending on the row itself would restart the timer on each GPS tick and it
  // would never fire.
  const selectedLegendStops = (() => {
    const row = legendData.find((r) => r.driverId === selectedDriverId);
    return row ? (row.totalStops || 0) : null;
  })();

  useEffect(() => {
    if (!isDispatcher || isAdmin) return;
    if (!selectedDriverId || selectedDriverId === 'all') return;
    if (selectedLegendStops === null) return;
    if (selectedLegendStops > 0) return;
    if (!defaultDispatcherDriverId || defaultDispatcherDriverId === selectedDriverId) return;
    const timer = setTimeout(() => {
      handleDriverChange?.(defaultDispatcherDriverId);
    }, DISPATCHER_IDLE_REVERT_MS);
    return () => clearTimeout(timer);
  }, [isDispatcher, isAdmin, selectedDriverId, selectedLegendStops, defaultDispatcherDriverId, handleDriverChange]);

  const prevDeliveryStatusRef = useRef(new Map());
  useEffect(() => {
    if (!isDispatcher || isAdmin) return;
    const prev = prevDeliveryStatusRef.current;
    const next = new Map();
    let justFinished = null;
    (legendDeliveries || []).forEach((delivery) => {
      if (!delivery?.id) return;
      next.set(delivery.id, delivery.status);
      const was = prev.get(delivery.id);
      if (was === undefined || was === delivery.status) return;
      const statusNow = String(delivery.status || '').toLowerCase();
      if (!['completed', 'failed', 'cancelled'].includes(statusNow)) return;
      if (delivery.driver_id) justFinished = delivery;
    });
    prevDeliveryStatusRef.current = next;
    if (!justFinished) return;
    const dispatcherStoreIds = new Set(currentUser?.store_ids || []);
    if (dispatcherStoreIds.size > 0 && !dispatcherStoreIds.has(justFinished.store_id)) return;
    // Only rotate when more than one driver is carrying stops for that store —
    // with a single driver the view is already on them.
    const driversForStore = new Set(
      legendDeliveries.filter((d) => d.store_id === justFinished.store_id).map((d) => d.driver_id)
    );
    if (driversForStore.size < 2) return;
    if (selectedDriverId === justFinished.driver_id) return;
    handleDriverChange?.(justFinished.driver_id);
  }, [isDispatcher, isAdmin, legendDeliveries, currentUser, selectedDriverId, handleDriverChange]);

  const getStatusColor = (status) => {
    if (status === 'on_duty' || status === 'online') return '#16a34a';
    // Blue matches the driver marker on the map (owner decision Dec 12 2026):
    // orange is the stale-heartbeat colour there, so break would misread.
    if (status === 'on_break') return '#2563EB';
    return '#dc2626';
  };

  // Driver → AppUser lookup so the driver-filter dropdown can show a live
  // status dot (off-duty / on-duty / on-break) next to each name.
  const appUserByDriverId = useMemo(() => {
    const map = new Map();
    (appUsers || []).forEach((au) => {
      if (au?.user_id) map.set(au.user_id, au);
    });
    return map;
  }, [appUsers]);

  // Dispatcher store online-status dots — App Owner only, non-mobile only.
  // UNIFIED with Layout.jsx sidebar logic: primary online signal is heartbeat activity
  // (location_updated_at within 5 min), NOT driver_status. The driver_status field can
  // lag behind the actual heartbeat — the server-side monitor updates it asynchronously.
  // Green = at least one dispatcher with a fresh heartbeat; orange = dispatcher marked
  // 'online' but heartbeat is stale/missing; grey = no sign of activity.
  const showStoreStatusRow = !isMobile && isAppOwner(currentUser) && !isStoreOwnerViewer;
  // OWNER REPORT (Dec 19 2026): "something is still causing the app to load All
  // Companies when a single company is selected. I am seeing the MS (My Store) test
  // store for Wizard Worxx company."
  //
  // This legend was the leak. AppDataContext loads `stores` BY CITY
  // (Store.filter({ city_id })), and both companies sit inside Edmonton, so a city
  // filter can never separate Wizard Worxx's one store from RGistics' fourteen. The
  // row then filtered on status alone and printed every active store in the city:
  // the owner's screenshot showed exactly 13 chips, which is RGistics' 12 active
  // stores plus MS. Deliveries were already gated by filterDeliveriesByCompanyScope,
  // which is why the stop cards and map were right and only this strip leaked.
  //
  // The gate uses the same company store set the rest of the app uses
  // (ensureCompanyStoreScope: the company's own store_ids plus stores carrying its
  // company_id). It falls back to the company_id stamp if that set is empty, and
  // shows everything only when nothing resolves, so a failed resolve can never blank
  // the row. All Companies picked (no scope) is unchanged.
  const { storeIds: companyStoreIds, companyIds: companyIds } = useCompanyStoreScope();
  const companyScopedStores = useMemo(() => {
    const list = (stores || []).filter(Boolean);
    const scopedIds = companyStoreIds && companyStoreIds.size ? companyStoreIds : null;
    const hasCompanyScope = !!(scopedIds || (companyIds && companyIds.size));
    if (!hasCompanyScope) return list;
    if (scopedIds) {
      const narrowed = list.filter((st) => scopedIds.has(String(st.id)));
      if (narrowed.length) return narrowed;
    }
    if (companyIds && companyIds.size) {
      const stamped = list.filter((st) => st.company_id && companyIds.has(String(st.company_id)));
      if (stamped.length) return stamped;
    }
    return list;
  }, [stores, companyStoreIds, companyIds]);
  const ONLINE_THRESHOLD_MS = 5 * 60 * 1000;
  const storeStatusData = showStoreStatusRow ?
  companyScopedStores
    .filter((s) => s && s.status === 'active')
    .map((store) => {
      const storeDispatchers = (appUsers || []).filter(
        (au) => au?.app_roles?.includes('dispatcher') &&
        au.store_ids?.includes(store.id)
      );
      const now = Date.now();
      // Primary: fresh heartbeat = online (matches sidebar onlineStoresCount logic)
      const hasFreshHeartbeat = storeDispatchers.some((au) => {
        if (!au?.location_updated_at) return false;
        return (now - new Date(au.location_updated_at).getTime()) < ONLINE_THRESHOLD_MS;
      });
      // Secondary: driver_status still 'online' but no fresh heartbeat = stale (orange)
      const hasStaleOnlineStatus = !hasFreshHeartbeat && storeDispatchers.some(
        (au) => au?.driver_status === 'online'
      );

      let color = '#cbd5e1'; // grey — offline
      if (hasFreshHeartbeat) {
        color = '#10b981'; // green — active heartbeat
      } else if (hasStaleOnlineStatus) {
        color = '#f97316'; // orange — marked online but heartbeat stale
      }
      return {
        id: store.id,
        abbreviation: store.abbreviation || store.name,
        color,
        sort_order: store.sort_order ?? Infinity
      };
    })
    .sort((a, b) => (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity)) :
  [];

  const isDispatcherLockedExpanded = isDispatcher;
  // OWNER DIRECTIVE (Dec 14 2026): "dispatchers and store owners should not have
  // access to the route optimization settings or its button on the expanded
  // section of the stats card." Dispatchers were already covered (their expanded
  // row is locked and the gear hidden); store owners were not, and they inherited
  // the admin gear. Admins keep it.
  const hideOptimizationSettingsButton = isDispatcherLockedExpanded || isStoreOwnerViewer;
  const showExpandedContent = isDispatcherLockedExpanded || isExpanded;

  // OWNER REQUEST Dec 2 2026: while winter mode is on the stats card carries a
  // blue border so the padded ETAs are obvious at a glance.
  const [winterModeOn, setWinterModeOn] = useState(false);
  useEffect(() => {
    let alive = true;
    const apply = (w) => { if (alive) setWinterModeOn(!!w?.enabled); };
    getWinterModeSettings({ force: false }).then(apply).catch(() => {});
    const onSettings = () => getWinterModeSettings({ force: true }).then(apply).catch(() => {});
    window.addEventListener('appSettingsUpdated', onSettings);
    return () => { alive = false; window.removeEventListener('appSettingsUpdated', onSettings); };
  }, []);

  useEffect(() => {
    if (!showExpandedContent) {
      setShowMapStyleOptions(false);
    }
  }, [showExpandedContent]);

  // IMMERSIVE GATE (owner rule Dec 3 2026): immersive mode stays off while the
  // stats card is expanded, and may return 5 s after it collapses.
  useEffect(() => {
    setImmersiveUiBlocker('stats-card', isExpanded);
    return () => clearImmersiveUiBlocker('stats-card');
  }, [isExpanded]);

  // Collapse when a stop card is expanded/collapsed (mutual exclusion)
  useEffect(() => {
    const handleCollapse = () => {if (isExpanded) setIsExpanded(false);};
    window.addEventListener('collapseStatsCard', handleCollapse);
    return () => window.removeEventListener('collapseStatsCard', handleCollapse);
  }, [isExpanded, setIsExpanded]);

  // Auto-lock to polylines mode when route is finished
  useEffect(() => {
    if (isDateFinished && isDriver && !isAllDriversMode) {
      setShowBreadcrumbs(false);
      setBreadcrumbsData({ historical: [], current: [] });
      setShowRoutes(true);
    }
  }, [isDateFinished, isDriver, isAllDriversMode]);

  // AppOwner-only zoom badge: shows the current map zoom level for ~3s
  // whenever it changes, in the top-right corner of the stats card.
  const [zoomBadge, setZoomBadge] = useState(null);
  const zoomBadgeTimer = useRef(null);
  useEffect(() => {
    const handleZoomChange = (e) => {
      const z = e.detail?.zoom;
      if (typeof z !== 'number') return;
      setZoomBadge(Math.round(z * 10) / 10);
      if (zoomBadgeTimer.current) clearTimeout(zoomBadgeTimer.current);
      zoomBadgeTimer.current = setTimeout(() => setZoomBadge(null), 3000);
    };
    window.addEventListener('mapZoomLevelChanged', handleZoomChange);
    return () => {
      window.removeEventListener('mapZoomLevelChanged', handleZoomChange);
      if (zoomBadgeTimer.current) clearTimeout(zoomBadgeTimer.current);
    };
  }, []);

  const StatsCardMinWidth = 385;
  // One width for the stats column. The route-lock banner below the legend uses
  // the SAME width as the card, because this container is absolutely positioned
  // and shrink-to-fit: a wider child (the banner's long sentence on one line)
  // would widen the container and shift the centred card on narrow screens.
  const statsColumnWidth = isMobile
    ? (window.innerWidth < 625 ? `${Math.round(window.innerWidth * 0.95)}px` : '370px')
    : `${StatsCardMinWidth}px`;

  // BLUE CALENDAR HINT (owner report Nov 3 2026): the date-selector calendar
  // icon must turn blue whenever a route is already set up for the NEXT date.
  // The old check scanned the in-memory `deliveries` array, but after the
  // v1.9.26 IDB-first lazy boot that array only holds the SELECTED date, so the
  // badge never lit even though the popover dots (which read the offline DB)
  // showed the next date had stops. Now the badge reads the SAME source as the
  // calendar dots: per-date flags straight from IndexedDB for the next date.
  const nextDateStr = useMemo(
    () => (selectedDate ? format(addDays(selectedDate, 1), 'yyyy-MM-dd') : null),
    [selectedDate]
  );
  const [nextDateFlags, setNextDateFlags] = useState(null);
  const [nextDateFlagsTick, setNextDateFlagsTick] = useState(0);

  // Re-read when deliveries change for any date (route created/transferred in).
  useEffect(() => {
    const bump = () => setNextDateFlagsTick((t) => t + 1);
    const events = ['deliveriesUpdated', 'deliveriesImported', 'smartRefreshComplete', 'routeCommitted'];
    events.forEach((ev) => window.addEventListener(ev, bump));
    return () => events.forEach((ev) => window.removeEventListener(ev, bump));
  }, []);

  useEffect(() => {
    if (!nextDateStr) { setNextDateFlags(null); return; }
    let alive = true;
    (async () => {
      try {
        const driverFilter = !isDispatcher && selectedDriverId && selectedDriverId !== 'all' ? selectedDriverId : null;
        const storeFilter = isDispatcher ? (currentUser?.store_ids || []) : null;
        const flags = await offlineDB.getDeliveryCalendarFlags(nextDateStr, nextDateStr, driverFilter, storeFilter);
        if (alive) setNextDateFlags(flags?.[nextDateStr] || null);
      } catch {
        if (alive) setNextDateFlags(null);
      }
    })();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nextDateStr, selectedDriverId, isDispatcher, (currentUser?.store_ids || []).join(','), nextDateFlagsTick]);

  const hasPendingNextDate = useMemo(() => {
    const inMemory = (deliveries || []).some((d) =>
      d && d.delivery_date === nextDateStr && d.status === 'pending' &&
      (selectedDriverId === 'all' || d.driver_id === selectedDriverId)
    );
    if (inMemory) return true;
    // IDB fallback — identical rule to the calendar's blue dot: the next date
    // has stops and none of them are finished yet (route set up, not driven).
    return !!nextDateFlags?.hasAny && !nextDateFlags?.hasCompleted && !nextDateFlags?.hasFailed;
  }, [deliveries, nextDateStr, selectedDriverId, nextDateFlags]);

  return (
    <div ref={statsContainerRef} data-dashboard-stats-container className={statsCardPositioning} style={{ zIndex: isMobile && isExpanded ? 20 : isMobile ? 20 : 40, position: 'absolute', pointerEvents: 'none', visibility: statsPanelOpacity < 0.1 ? 'hidden' : 'visible', transition: 'visibility 0s linear 0.5s' }}>
      {/* OWNER REQUEST Dec 2 2026: the Offline DB notification control now always
          lives inside the stats card container's expanded section, on every
          device. The old absolutely-positioned copy beside the card is gone (that
          space is now used by the floating winter / payroll notices). */}
      <div ref={statsCardRef} className="flex flex-col items-start gap-1 relative"
      style={{ opacity: statsPanelOpacity, transition: 'opacity 0.5s ease-in-out', pointerEvents: statsPanelOpacity < 0.1 ? 'none' : 'auto', width: isMobile ? window.innerWidth < 625 ? `${Math.round(window.innerWidth * 0.95)}px` : '370px' : `${StatsCardMinWidth}px`, minWidth: isMobile ? undefined : `${StatsCardMinWidth}px`, maxWidth: isMobile ? undefined : `${StatsCardMinWidth}px` }}
      onMouseEnter={() => handleStatsPanelInteraction(true)}
      onMouseLeave={() => handleStatsPanelInteraction(false)}>

        {/* AppOwner-only: current map zoom level, shown ~3s on every change */}
        <AnimatePresence>
          {isAppOwner(currentUser) && zoomBadge != null && (
            <motion.div
              key="zoom-badge"
              initial={{ opacity: 0, y: -4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0 }}
              className="absolute top-1 left-1 z-50 rounded-md bg-popover/95 text-popover-foreground border border-border text-[11px] font-mono font-semibold px-2 py-0.5 shadow-md pointer-events-none"
            >
              {zoomBadge.toFixed(1)}x
            </motion.div>
          )}
        </AnimatePresence>

        <PullToSync
          key={pullToSyncKey}
          selectedDate={selectedDate}
          selectedCityId={globalFilters.getSelectedCityId()}
          selectedDriverId={selectedDriverId}
          showAllDriverMarkers={showAllDriverMarkers}
          statsCardRef={statsCardRef}
          onSyncComplete={async (freshDeliveries, freshPatients, freshAppUsers) => {
            const syncedDeliveries = Array.isArray(freshDeliveries) ? freshDeliveries.filter(Boolean) : [];
            try {
              window.__selectedDashboardDate = selectedDateStr;
              window.__selectedDashboardDriverId = selectedDriverId;
            } catch (e) {}
            if (updateDeliveriesLocally && syncedDeliveries.length > 0) {
              const otherDateDeliveries = deliveries.filter((d) => d?.delivery_date !== selectedDateStr);
              updateDeliveriesLocally([...otherDateDeliveries, ...syncedDeliveries], true);
            }
            const appUsersToProcess = freshAppUsers && freshAppUsers.length > 0 ? freshAppUsers : appUsers;
            if (appUsersToProcess && appUsersToProcess.length > 0) {
              driverLocationPoller.processLocationData(currentUser, syncedDeliveries, drivers, stores, appUsersToProcess, selectedDate, true, 'Dashboard', showAllDriverMarkers);
            }
            window.dispatchEvent(new CustomEvent('driverLocationsUpdated', { detail: { appUsers: appUsersToProcess, forceAll: true } }));
            window.dispatchEvent(new CustomEvent('deliveriesUpdated', { detail: { deliveryDate: selectedDateStr, triggeredBy: 'pullToSyncComplete', allDrivers: true, freshDeliveries: syncedDeliveries, preserveLocalState: true } }));
            // INTENTIONALLY no setMapViewTrigger here.
            // Pull-to-sync only refreshes data — map repositioning is exclusively
            // owned by FAB click, GPS updates, and date/driver changes.
            window.dispatchEvent(new CustomEvent('refreshDeliveryStats'));
            window.dispatchEvent(new CustomEvent('refreshPayrollStatsAfterSync'));
          }} />

        <div className="flex flex-col items-stretch gap-1" style={{ pointerEvents: 'auto', width: '100%' }}>
        <motion.div
            data-stats-card="true"
            initial={{ opacity: 0, y: -20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.3 }}
            onMouseEnter={() => handleCardInteraction(true)}
            onMouseLeave={() => handleCardInteraction(false)}
            onClick={(e) => {e.stopPropagation();handleCardInteraction(true);if (retractClustersRef.current) retractClustersRef.current();}} className="px-2 py-0.5 rounded-2xl shadow-xl border cursor-pointer w-full bg-surface border-surface" style={{ pointerEvents: 'auto', touchAction: 'none', position: 'relative', ...(winterModeOn ? { borderColor: '#3b82f6', borderWidth: '2px', boxShadow: '0 0 0 2px rgba(59,130,246,0.35), 0 20px 25px -5px rgba(0,0,0,0.15)' } : {}) }}>

          <div className="mb-0 flex items-center mt-0.25">
            {/* Left: title + status indicators — tapping anywhere here triggers manual refresh */}
            <div
                className="flex items-center gap-1 flex-shrink-0 cursor-pointer"
                onClick={(e) => {
                  // Avoid double-trigger when user taps the sync button itself
                  if (e.target.closest('[data-offline-sync-button]')) return;
                  // Mic toggle has its own handler — never a manual refresh
                  if (e.target.closest('[data-heydoc-toggle]')) return;
                  const syncButton = document.querySelector('[data-stats-card] [data-offline-sync-button]') || document.querySelector('[data-offline-sync-button]');
                  if (syncButton) syncButton.click();
                }}>
              <h2 className="pl-2 text-lg font-bold text-body">Dashboard</h2>

              {/* OWNER REPORT (Nov 27 2026): this used to pass onManualRefresh
                  that re-clicked the SAME sync button, so handleManualRefresh
                  returned immediately — the pill flashed green for ~0.4s and
                  nothing refreshed. No custom handler now: the indicator's own
                  pull-to-sync path does the real refresh. */}
              {currentUser && <SmartRefreshIndicator inline={true} />}

              {currentUser && <div className="flex items-center gap-1.5 ml-0">
                <ConnectionIndicator />
                <IssueBalloon currentUser={currentUser} />
                <ErrorFlagIndicator />
                {heyDocAvailable && <HeyDocToggleButton armed={heyDocArmed} onToggle={onToggleHeyDoc} />}
              </div>}
            </div>

            {/* Center: booked-off badge (mobile only) */}
            {isMobile && (isAdmin || isDriver) && bookedOffCount > 0 &&
              <div className="flex-1 flex justify-center">
                <Link
                  to="/DriverScheduleCalendar"
                  onClick={(e) => e.stopPropagation()}
                  style={{ textDecoration: 'none' }}>
                  <Badge variant="secondary" className="px-2 rounded-[10px]" style={{ background: '#fff7ed', color: '#c2410c' }}>
                    🚫 {bookedOffCount}
                  </Badge>
                </Link>
              </div>
              }
            {/* Spacer when no badge so right side stays pushed right */}
            {!(isMobile && (isAdmin || isDriver) && bookedOffCount > 0) && <div className="flex-1" />}

            <div className="flex items-center gap-2 flex-shrink-0">
              <Popover open={isCalendarOpen} onOpenChange={(open) => {setIsCalendarOpen(open);if (open) setCalendarMonth(selectedDate);}} modal={true}>
                <PopoverTrigger asChild>
                  <Button variant="outline" size="sm" className="bg-transparent px-3 text-xs font-medium rounded-md inline-flex items-center justify-center whitespace-nowrap transition-colors shadow-sm gap-2 h-8 text-body bg-surface border-surface" style={{ pointerEvents: 'auto', touchAction: 'manipulation' }}>
                    {hasPendingNextDate ? (
                      <span className="inline-flex items-center justify-center w-3.5 h-3.5 rounded-[3px]" style={{ backgroundColor: '#2563eb' }} title="Pending stops scheduled for the next date">
                        <CalendarIcon className="w-2.5 h-2.5" style={{ color: '#ffffff' }} strokeWidth={2.5} />
                      </span>
                    ) : (
                      <CalendarIcon className="w-3.5 h-3.5" />
                    )}
                    <span className="text-sm">{format(selectedDate, 'EEE MMM dd')}</span>
                  </Button>
                </PopoverTrigger>
                <PopoverContent
                  className="w-auto p-0 z-[10001] text-body bg-surface"
                  align="end"
                  /* Owner request Nov 8 2026: same visible edge as the settings popup —
                     1px slate border plus a matching outline, which survives the portal. */
                  style={{
                    pointerEvents: 'auto',
                    borderWidth: '1px',
                    borderStyle: 'solid',
                    borderColor: 'rgba(148, 163, 184, 0.9)',
                    outline: '1px solid rgba(148, 163, 184, 0.95)',
                    outlineOffset: '-1px',
                  }}>
                 {(() => {
                      const todayStr = format(new Date(), 'yyyy-MM-dd');
                      // Build per-date info: has any delivery, has failed delivery, has active delivery
                      const dateInfo = {};
                      const dispatcherCalStoreIds = isDispatcher ? new Set(currentUser?.store_ids || []) : null;
                      (deliveries || []).forEach((d) => {
                        if (!d?.delivery_date || !d.driver_id) return;
                        // DISPATCHER SCOPING (owner directive Oct 23 2026): own stores' deliveries, not the assigned driver's.
                        if (dispatcherCalStoreIds) { if (!dispatcherCalStoreIds.has(d.store_id)) return; }
                        else if (selectedDriverId && selectedDriverId !== 'all' && d.driver_id !== selectedDriverId) return;
                        const ds = d.delivery_date;
                        if (!dateInfo[ds]) dateInfo[ds] = { hasAny: false, hasFailed: false, hasCompleted: false };
                        dateInfo[ds].hasAny = true;
                        if (d.status === 'failed') dateInfo[ds].hasFailed = true;
                        if (d.status === 'completed') dateInfo[ds].hasCompleted = true;
                      });
                      // Merge IDB-loaded flags for all OTHER dates of the visible
                      // month (v1.9.26 lazy boot keeps only the selected date in
                      // memory). In-memory (selected date) wins — it is freshest.
                      Object.keys(calendarFlags).forEach((ds) => {
                        if (!dateInfo[ds]) dateInfo[ds] = { ...calendarFlags[ds] };
                      });
                      const DayContent = ({ date }) => {
                        const dateStr = format(date, 'yyyy-MM-dd');
                        const info = dateInfo[dateStr];
                        if (!info?.hasAny) return <span>{date.getDate()}</span>;
                        const isPast = dateStr <= todayStr;
                        const hasFinishedStops = info.hasCompleted || info.hasFailed;
                        // Future/today with no finished stops yet: just blue dot
                        // Past or dates with finished stops: green dot + optional red dot
                        const showBlue = !hasFinishedStops;
                        const showGreen = hasFinishedStops && info.hasCompleted;
                        const showRed = hasFinishedStops && info.hasFailed;
                        return (
                          <div className="flex flex-col items-center justify-center gap-0.5">
                         <span>{date.getDate()}</span>
                         <span className="flex gap-px">
                           {showBlue && <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: '#3b82f6' }} />}
                           {showGreen && <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: '#16a34a' }} />}
                           {showRed && <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: '#ef4444' }} />}
                         </span>
                       </div>);

                      };
                      return (
                        <Calendar
                          mode="single"
                          selected={selectedDate}
                          onSelect={(date) => {
                            if (!date) return;
                            if (format(date, 'yyyy-MM-dd') === format(selectedDate, 'yyyy-MM-dd')) {setIsCalendarOpen(false);return;}
                            handleDateChange(date);
                          }}
                          month={calendarMonth}
                          onMonthChange={setCalendarMonth}
                          components={{ DayContent }}
                          footer={
                          <div className="px-3 pb-0 pt-1 border-t border-surface">
                        <TooltipProvider><Tooltip>
                          <TooltipTrigger asChild>
                            <button type="button" onClick={() => {const d = new Date();setCalendarMonth(d);handleDateChange(d);}}
                                  className="w-full flex items-center justify-center gap-1 p-1.5 rounded text-xs text-label"
                                  onMouseEnter={(e) => {e.currentTarget.style.background = 'var(--bg-slate-100)';e.currentTarget.style.color = 'var(--text-slate-800)';}}
                                  onMouseLeave={(e) => {e.currentTarget.style.background = 'transparent';e.currentTarget.style.color = 'var(--text-slate-600)';}}>
                              <Clock className="w-3 h-3" />Today
                            </button>
                          </TooltipTrigger>
                          <TooltipContent><p>Go to today</p></TooltipContent>
                        </Tooltip></TooltipProvider>
                      </div>
                          }
                          className="rdp p-3 pb-2 text-body" />);

                    })()}
                </PopoverContent>
              </Popover>

              <Button
                  onClick={() => { if (failedHoldRef.current.fired) { failedHoldRef.current.fired = false; return; } openAddDeliveryGuarded(); }}
                  onPointerDown={startFailedHold}
                  onPointerUp={cancelFailedHold}
                  onPointerLeave={cancelFailedHold}
                  onPointerCancel={cancelFailedHold}
                  onContextMenu={(e) => { if (failedList.count) e.preventDefault(); }}
                  size="sm"
                  className={`relative h-8 w-8 p-0 transition-colors ${pastDateAddGuard.blocked || currentUser?.status === 'inactive' && isDriver && !isAdmin ? 'bg-slate-300 cursor-not-allowed' : hasRateLimitError ? 'bg-red-500 hover:bg-red-600' : isDemoModeActive ? 'bg-blue-500 hover:bg-blue-600' : 'bg-emerald-500 hover:bg-emerald-600'}`}
                  disabled={pastDateAddGuard.blocked || (isDateFinished && !isAdmin) || currentUser?.status === 'inactive' && isDriver && !isAdmin}
                  title={pastDateAddGuard.blocked ? pastDateAddGuard.message : currentUser?.status === 'inactive' && isDriver && !isAdmin ? 'Inactive drivers cannot add deliveries' : isDateFinished && !isAdmin ? 'This past route is finished' : hasRateLimitError ? 'Rate limit detected - please wait' : isDemoModeActive ? 'Add demo delivery' : 'Add delivery'}>
                <Plus className="w-4 h-4" />
                {failedList.count > 0 &&
                  <span
                    title={`${failedList.count} failed deliver${failedList.count === 1 ? 'y' : 'ies'} with no retry or return — hold for the list`}
                    // OWNER REQUEST (Dec 29 2026): "can we pull the F badge fully
                    // inside the top corner of the FAB." It used to hang off the
                    // corner (-left-1 -top-1); it now sits inside the button's own
                    // top-left corner, hugging the rounded edge.
                    // OWNER REQUEST (Dec 29 2026, later): "now change the Red F
                    // badge to a red Number badge for the number of failed
                    // deliveries that need retries or returns on the + FAB." So
                    // the badge carries the count itself instead of a letter; the
                    // same count the panel and the title already use, tabular so
                    // 1 and 11 sit centred, and 99+ past two digits so a long list
                    // can never push the pill off the corner.
                    className="absolute left-0 top-0 flex h-3.5 min-w-[14px] items-center justify-center rounded-full bg-red-600 px-1 text-[9px] font-bold leading-none tabular-nums text-white ring-1 ring-white dark:ring-slate-900">
                    {failedList.count > 99 ? '99+' : failedList.count}
                  </span>
                  }
                {isDemoModeActive && !hasRateLimitError &&
                  <span className="absolute -right-0.5 -top-0.5 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-white dark:bg-slate-900 text-[8px] font-bold leading-none text-blue-600">
                    D
                  </span>
                  }
              </Button>
            </div>
          </div>

          {/* data-stats-base-end: marks the last ALWAYS-VISIBLE row of the
              stats card — everything below (the AnimatePresence expanded
              content) grows below it. DashboardWeatherBar anchors its top to
              THIS row's bottom so the temp bar's height/position never change
              when the stats card expands (owner request, Sep 28 2026). */}
          {/* OWNER REQUEST Nov 18 2026: the card grew 5px, so that 5px is added
              ABOVE the bottom block (the two stats rows + the chevron) instead of
              under it. The rows and chevron therefore sit the same distance from
              the card's bottom edge as before, just 5px lower. */}
          <div aria-hidden="true" style={{ height: '5px', flex: '0 0 5px', pointerEvents: 'none' }} />
          <div data-stats-base-end="true" className="flex items-center justify-between gap-1.5">
            <ActivePayStats
                deliveryStats={deliveryStats}
                localStats={stats}
                isDispatcher={isDispatcher}
                isDriver={isDriver}
                isAdmin={isAdmin}
                performanceStats={performanceStats}
                liveDistance={liveDistance}
                liveTimeOnDuty={finalizedDutyTime ?? liveTimeOnDuty}
                isLoadingPayrollStats={isLoadingPayrollStats}
                onStatsClick={(isDriver || isAdmin) && !isDispatcher && setShowEndOfDayStats ? () => {
                  setEndOfDayDriver?.(null);
                  setShowEndOfDayStats(true);
                } : undefined} />
                
            <Button variant="ghost" size="sm"
              aria-label={isExpanded ? "Collapse stats panel" : "Expand stats panel"}
              onClick={isDispatcherLockedExpanded ? undefined : (e) => {e.stopPropagation();if (!isExpanded) window.dispatchEvent(new CustomEvent('collapseSelectedStopCard'));setIsExpanded(!isExpanded);}}
              disabled={isDispatcherLockedExpanded || currentUser?.status === 'inactive' && isDriver && !isAdmin}
              className={`h-8 w-8 p-0 flex-shrink-0 ${isDispatcherLockedExpanded ? 'opacity-0 cursor-default' : currentUser?.status === 'inactive' && isDriver && !isAdmin ? 'opacity-50 cursor-not-allowed' : ''}`}>
                {!isDispatcherLockedExpanded && (isExpanded ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />)}
              </Button>
          </div>

          <AnimatePresence>
            {showExpandedContent && <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.2 }} className="overflow-hidden">
              <div className="pt-1 pb-1 border-t flex items-center gap-2 border-surface">
                <Select value={selectedDriverId || 'all'} onValueChange={handleDriverChange} disabled={isDriverDropdownDisabled}>
                  <SelectTrigger className="flex h-8 w-full items-center justify-between rounded-md border px-3 py-2 text-sm flex-1 text-body bg-surface" style={{ pointerEvents: 'auto', touchAction: 'manipulation', borderColor: 'var(--border-slate-300)' }}>
                    <SelectValue placeholder="All Drivers">{
                        (() => {
                          // Dispatchers: "All Drivers" only makes sense with >1 driver assigned
                          // to the selected date. With 0 → "No Drivers"; with 1 → just the driver.
                          if (!selectedDriverId) return isDispatcher ? 'No Drivers' : 'All Drivers';
                          if (selectedDriverId === 'all') {
                            if (isDispatcher) {
                              if (driversList.length === 0) return 'No Drivers';
                              if (driversList.length === 1) return driversList[0]?.user_name || driversList[0]?.full_name || 'Driver';
                              return 'All Drivers';
                            }
                            return 'All Drivers';
                          }
                          return driversList.find((d) => d?.id === selectedDriverId)?.user_name || driversList.find((d) => d?.id === selectedDriverId)?.full_name || 'Driver';
                        })()
                        }</SelectValue>
                  </SelectTrigger>
                  <SelectContent className="z-[10001] text-body bg-surface border-surface" style={{ pointerEvents: 'auto' }}>
                    {/* "All Drivers" is only useful when more than 1 driver has stops for the
                                    selected date. Otherwise it's redundant (1 driver) or meaningless (0). */}
                    {(!isDispatcher || driversList.length > 1) &&
                      <SelectItem value="all" className="text-body">All Drivers</SelectItem>
                      }
                    {/* Empty dispatcher list — show a disabled placeholder so the dropdown
                                    isn't blank. */}
                    {isDispatcher && driversList.length === 0 &&
                      <SelectItem value="__none__" disabled style={{ color: 'var(--text-slate-400)' }}>No Drivers</SelectItem>
                      }
                    {driversList.map((driver) => {
                      const au = appUserByDriverId.get(driver.user_id || driver.id);
                      const driverStatus = au?.driver_status || 'off_duty';
                      return (
                        <SelectItem key={driver.id} value={driver.id} style={{ color: driver._hasDispatcherStoreDeliveries ? '#047857' : 'var(--text-slate-900)', fontWeight: driver._hasDispatcherStoreDeliveries ? '700' : '400' }}>
                          <span className="flex items-center gap-2">
                            <span
                              className="inline-block w-2.5 h-2.5 rounded-full flex-shrink-0 shadow-sm"
                              style={{ backgroundColor: getStatusColor(driverStatus) }}
                              aria-hidden="true"
                            />
                            <span>{driver.user_name || driver.full_name}</span>
                          </span>
                        </SelectItem>
                      );
                    })}
                  </SelectContent>
                </Select>

                {isDriver && !isAllDriversMode &&
                  <div className="flex items-center flex-shrink-0">
                    <div className="flex flex-col items-center gap-1">
                      <Button variant="outline" size="icon"
                      disabled={currentUser?.status === 'inactive' && isDriver && !isAdmin}
                      onClick={async () => {
                        if (currentUser?.status === 'inactive' && isDriver && !isAdmin) return;
                        const checked = !showAllDriverMarkers;
                        setShowAllDriverMarkers(checked);
                        if (currentUser?.id) saveSetting(currentUser.id, 'show_all_driver_markers', checked);
                        // The sidebar's COD's to Collect badge reports the fleet total in
                        // Show All mode, so it follows this toggle live (owner rule Dec 2 2026).
                        window.dispatchEvent(new CustomEvent('showAllDriverMarkersChanged', { detail: { value: checked } }));
                        // Binoculars toggle is independent of the legend overlay — clear any leftover overlay
                        // so toggling Show All produces a clean Full Show All (on) or active-only (off) view.
                        setOverlayDriverId?.(null);
                        if (currentUser?.id) saveSetting(currentUser.id, 'overlay_driver_id', null);
                        setIsExpanded(false);
                        if (checked) {
                          setIsEntityUpdating(true);
                          try {
                            const selDateStr = format(selectedDate, 'yyyy-MM-dd');
                            let allDateDeliveries;
                            if (dataSource === 'online') {
                              allDateDeliveries = await base44.entities.Delivery.filter({ delivery_date: selDateStr });
                              offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, allDateDeliveries).catch(() => {});
                            } else {
                              allDateDeliveries = await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, selDateStr);
                              if (!allDateDeliveries || allDateDeliveries.length === 0) {
                                allDateDeliveries = await base44.entities.Delivery.filter({ delivery_date: selDateStr });
                                await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, allDateDeliveries);
                              }
                            }
                            if (updateDeliveriesLocally) {
                              const other = deliveries.filter((d) => d && d.delivery_date !== selDateStr);
                              updateDeliveriesLocally([...other, ...allDateDeliveries], true);
                            }
                            await new Promise((r) => setTimeout(r, 300));
                            const locUpdates = await smartRefreshManager.refreshDriverLocations(appUsers, true);
                            if (locUpdates?.hasChanges) driverLocationPoller.processLocationData(currentUser, allDateDeliveries, drivers, stores, locUpdates.appUsers, selectedDate);
                            const showAllLocUpdates = await smartRefreshManager.refreshDriverLocations(appUsers, true, 'Dashboard', selectedDate);
                            window.dispatchEvent(new CustomEvent('driverLocationsUpdated', { detail: { appUsers: showAllLocUpdates?.appUsers || appUsers, forceAll: true } }));
                          } catch (e) {console.error(e);} finally {setIsEntityUpdating(false);}
                        }
                        if (mapLockTimeoutRef.current) {clearTimeout(mapLockTimeoutRef.current);mapLockTimeoutRef.current = null;}
                        mapLockExpiresAtRef.current = null;
                        if (setMapViewPhase && setIsMapViewLocked && setMapViewTrigger) {
                          if (window.__fabFlashUpdate && (window.__currentMapViewPhase ?? 1) === 1) {
                            window.__fabFlashUpdate();
                            setIsMapViewLocked(true);
                            lastProgrammaticMapMoveRef.current = Date.now();window._lastProgrammaticMapMove = Date.now();
                            setMapViewTrigger((p) => p + 1);
                            const lockDuration = 500;const expiresAt = Date.now() + lockDuration;mapLockExpiresAtRef.current = expiresAt;
                            mapLockTimeoutRef.current = setTimeout(() => {if (mapLockExpiresAtRef.current === expiresAt) {setIsMapViewLocked(false);mapLockExpiresAtRef.current = null;mapLockTimeoutRef.current = null;}}, lockDuration);
                          }
                        }
                      }}
                      className={`h-9 w-9 p-0 ${showAllDriverMarkers ? 'bg-emerald-600 hover:bg-emerald-700 text-white' : ''}`}
                      aria-label={showAllDriverMarkers ? "Hide all drivers on map" : "Show all drivers on map"}
                      style={!showAllDriverMarkers ? { background: 'var(--bg-white)', borderColor: 'var(--border-slate-300)', color: 'var(--text-slate-700)' } : {}}>
                        <Binoculars className="w-4 h-4" />
                      </Button>
                    </div>

                    <div className="flex flex-col items-center gap-1">
                      {/* Combined polylines/breadcrumbs toggle button */}
                      <Button variant="outline" size="icon"
                      disabled={false}
                      title={!showRoutes && !showBreadcrumbs ? 'Click to show polylines' : showRoutes && !showBreadcrumbs ? 'Polylines only' : 'Polylines + Breadcrumbs'}
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        // Guard against double-fire (onTouchEnd + onClick on mobile PWA).
                        // We handle this with a simple module-level flag rather than a ref
                        // since this button is not always mounted.
                        if (window.__breadcrumbToggleBusy) return;
                        window.__breadcrumbToggleBusy = true;
                        const release = () => {window.__breadcrumbToggleBusy = false;};
                        if (showBreadcrumbs) {
                          // Currently showing breadcrumbs → back to polylines only
                          setShowBreadcrumbs(false);
                          setBreadcrumbsData({ historical: [], current: [] });
                          setShowRoutes(true);
                          release();
                        } else {
                          // Load breadcrumbs — keep async work inside .then() so onClick stays sync
                          const selDateStr = format(selectedDate, 'yyyy-MM-dd');
                          const driverIdToFetch = selectedDriverId === 'all' ? currentUser?.id : selectedDriverId;
                          loadBreadcrumbsForDriver(driverIdToFetch, selDateStr, appUsers).
                          then((loadedBreadcrumbs) => {
                            if (loadedBreadcrumbs.historical.length === 0 && loadedBreadcrumbs.current.length === 0) {
                              toast.info('No breadcrumb trails available', { description: 'GPS trails appear after a stop is finished with tracking on' });
                              return;
                            }
                            setBreadcrumbsData(loadedBreadcrumbs);
                            setShowBreadcrumbs(true);
                            // Completed route: show breadcrumbs only (no polyline overlap)
                            // In-progress route: show both breadcrumbs + incomplete-stop polylines
                            if (isDateFinished) {
                              setShowRoutes(false);
                            } else {
                              setShowRoutes(true);
                            }
                          }).
                          catch(() => {
                            toast.error('Failed to load breadcrumbs');
                          }).
                          finally(release);
                        }
                      }}
                      className={`h-9 w-9 p-0 text-white ${
                      showBreadcrumbs ?
                      'bg-emerald-600 hover:bg-emerald-700' :
                      showRoutes ?
                      'bg-blue-600 hover:bg-blue-700' :
                      'text-slate-700 dark:text-slate-300'}`
                      }
                      style={!showRoutes && !showBreadcrumbs ? { background: 'var(--bg-white)', borderColor: 'var(--border-slate-300)', color: 'var(--text-slate-700)' } : {}}>
                        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
                          <circle cx="8" cy="3" r="1.5" fill="currentColor" />
                          <circle cx="4" cy="8" r="1.5" fill="currentColor" />
                          <circle cx="12" cy="9" r="1.5" fill="currentColor" />
                          <circle cx="8" cy="13" r="1.5" fill="currentColor" />
                          <path d="M 8 3 Q 6 5, 4 8" stroke="currentColor" strokeWidth="1" fill="none" />
                          <path d="M 4 8 Q 8 8.5, 12 9" stroke="currentColor" strokeWidth="1" fill="none" />
                          <path d="M 12 9 Q 10 11, 8 13" stroke="currentColor" strokeWidth="1" fill="none" />
                        </svg>
                      </Button>
                    </div>
                  </div>
                  }

                {isDispatcherLockedExpanded && <div className="flex-1" />}

                {!hideOptimizationSettingsButton &&
                  <Button variant="outline" size="sm" onClick={() => setShowOptimizationSettings(true)} className="h-8 w-8 p-0 flex-shrink-0" title="Route Optimization Settings" style={{ borderColor: 'var(--border-slate-300)' }} className="text-body bg-surface">
                    <Settings className="w-3.5 h-3.5" />
                  </Button>
                  }

                {isStoreOwnerViewer && storeOwnerStores.length > 1 ?
                  <Select value={soStoreTriggerValue} onValueChange={handleSoStoreChange}>
                    <SelectTrigger
                      className="h-9 w-[152px] flex-shrink-0 text-xs"
                      style={{ borderColor: 'var(--border-slate-300)' }}
                      data-store-filter-trigger
                      title="Store filter">
                      <SelectValue placeholder="All Stores" className="truncate" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All Stores</SelectItem>
                      {storeOwnerStores.map((st) =>
                        <SelectItem key={st.id} value={st.id}>
                          {st.label}
                        </SelectItem>
                      )}
                    </SelectContent>
                  </Select> :
                showInterStoreToggle ?
                  <div className="flex items-stretch rounded-md overflow-hidden border flex-shrink-0 select-none h-11" style={{ borderColor: 'var(--border-slate-300)' }}>
                    <button
                      type="button"
                      onClick={() => {setInterStorePickup();setIsExpanded(false);}}
                      title="InterStore Pickup — click to add a pickup"
                      className={`flex-1 flex items-center justify-between gap-1 h-full transition-colors text-xs font-semibold pl-3 ${interStoreMode === 'pickup' ? 'bg-emerald-600 hover:bg-emerald-700 text-white' : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700'}`}>
                      <ArrowUp className="w-3.5 h-3.5" />
                      <span className="whitespace-nowrap pr-0.5">Inter</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {setInterStoreDropoff();setIsExpanded(false);}}
                      title="InterStore Dropoff — click to add a dropoff"
                      className={`flex-1 flex items-center justify-between gap-1 h-full transition-colors text-xs font-semibold pr-4 ${interStoreMode === 'dropoff' ? 'bg-red-600 hover:bg-red-700 text-white' : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700'}`}>
                      <span className="whitespace-nowrap pl-0.5">Store</span>
                      <ArrowDown className="w-3.5 h-3.5" />
                    </button>
                  </div> :

                  <Button variant="default" size="sm" onClick={() => {
                    const nextShowRoutes = !showRoutes;
                    setShowRoutes(nextShowRoutes);
                    localStorage.setItem('rxdeliver_show_routes', String(nextShowRoutes));
                    if (nextShowRoutes) {
                      setShowBreadcrumbs(false);
                      setBreadcrumbsData({ historical: [], current: [] });
                    }
                    setIsExpanded(false);
                  }} className={`gap-2 h-8 flex-shrink-0 ${showRoutes ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-red-600 hover:bg-red-700'} text-white`}>
                  <Truck className="w-3.5 h-3.5" />{showRoutes ? 'Hide' : 'Show'}
                  </Button>
                  }
              </div>

              {/* data-stats-locked-expanded-end (Oct 2 2026): for dispatchers
                  the driver-select + InterStore row above is NEVER collapsed
                  (isDispatcherLockedExpanded is permanently true), so
                  data-stats-base-end sits ABOVE this always-visible row —
                  DashboardWeatherBar anchored there and rendered its bar
                  overlapping/behind this row for every dispatcher. This marker
                  gives the weather bar a second, lower anchor that exists only
                  while the dispatcher-locked content is on screen. */}
              {isDispatcherLockedExpanded && <div data-stats-locked-expanded-end="true" />}

              {isDriver && !isDispatcher && <>
                <div className="pt-1 border-t border-slate-200 dark:border-slate-700"></div>
                <div className="flex items-center gap-1">
                  <LocationTrackingToggle user={currentUser} onUserUpdate={async () => {await refreshUser();}} />
                  {isDriver && <>
                    <Button variant="outline" size="sm" onClick={() => {
                      // OWNER REPORT (Dec 28 2026): the stats card stayed expanded behind the Adjust
                      // dialog. This button lives INSIDE the card and calls the setter directly, so the
                      // dialog's onOpenChange (which never fires for a programmatic open) could not
                      // collapse it. Collapse it right here.
                      setIsExpanded(false);
                      setShowQuickAdjustments(true);
                    }} className="h-8 gap-1.5 px-2 flex-shrink-0 text-body bg-surface" style={{ borderColor: 'var(--border-slate-300)' }}>
                      <span className="text-xs">Adjust</span>
                    </Button>
                    <Button variant="outline" size="sm" onClick={() => setShowMapStyleOptions((prev) => !prev)} className="h-8 w-8 p-0 flex-shrink-0" title="Map style" style={{ background: showMapStyleOptions ? 'var(--bg-slate-100)' : 'var(--bg-white)', borderColor: 'var(--border-slate-300)' }} className="text-body">
                      <MapIcon className="w-3.5 h-3.5" />
                    </Button>
                  </>}
                  <div className="ml-auto">
                    {!isAllDriversMode &&
                      <TravelModeControl
                        currentUser={currentUser}
                        appUsers={appUsers}
                        value={preferredTravelMode}
                        onChange={onTravelModeChange}
                        selectedDriverId={selectedDriverId}
                        dialogOpen={travelModeDialogOpen}
                        onDialogOpenChange={(open) => {setTravelModeDialogOpen(open);if (open) setIsExpanded(false);}}
                        nearbyStops={[]}
                        selectedStopIds={cyclingSelectedStopIds}
                        onToggleStop={(id) => setCyclingSelectedStopIds((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id])}
                        onOptimize={handleCyclingModeConfirm}
                        isSubmitting={isOptimizingCyclingMode}
                        renderDialogOutside={true} />

                      }
                  </div>
                </div>
              </>}

              {showMapStyleOptions && <>
                <div className="pt-1 border-t border-slate-200 dark:border-slate-700"></div>
                <div className="flex items-center gap-1">
                  <Button variant="outline" size="sm" onClick={() => setMapStyle('explore')} className="h-8 px-2 flex-shrink-0" style={{ background: mapStyle === 'explore' ? '#16a34a' : 'var(--bg-white)', borderColor: mapStyle === 'explore' ? '#16a34a' : 'var(--border-slate-300)', color: mapStyle === 'explore' ? '#ffffff' : 'var(--text-slate-900)' }}>
                    <span className="text-xs">Explore</span>
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => setMapStyle('satellite')} className="h-8 px-2 flex-shrink-0" style={{ background: mapStyle === 'satellite' ? '#16a34a' : 'var(--bg-white)', borderColor: mapStyle === 'satellite' ? '#16a34a' : 'var(--border-slate-300)', color: mapStyle === 'satellite' ? '#ffffff' : 'var(--text-slate-900)' }}>
                    <span className="text-xs">Satellite</span>
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => setMapStyle('hybrid')} className="h-8 px-2 flex-shrink-0" style={{ background: mapStyle === 'hybrid' ? '#16a34a' : 'var(--bg-white)', borderColor: mapStyle === 'hybrid' ? '#16a34a' : 'var(--border-slate-300)', color: mapStyle === 'hybrid' ? '#ffffff' : 'var(--text-slate-900)' }}>
                    <span className="text-xs">Hybrid</span>
                  </Button>
                </div>
              </>}

              {/* Owner Nov 24 2026: this border-t read as an extra divider bar
                  sitting right under the driver-select + InterStore row (the
                  dispatcher card is always expanded), and its mt-2/pt-2 padded
                  the card. Divider removed, gap tightened to 2px.
                  OWNER REQUEST Dec 2 2026: shown on ALL devices inside the
                  expanded section (previously desktop rendered it beside the card). */}
              <div className="pt-0.5"></div>
              <DashboardOfflineSync currentUser={currentUser} dailyPolylineCount={dailyPolylineCount} isExpanded={isExpanded} />
            </motion.div>}
          </AnimatePresence>
        </motion.div>

            {(() => {
              const showDriverLegendRow = legendDataOrdered.length > 0 && !(isDriver && !isAdmin && !isDispatcher && isDateFinished);
              const showStoreRow = showStoreStatusRow && storeStatusData.length > 0;
              if (!showDriverLegendRow && !showStoreRow) return null;
              return (
                <>
                <div data-stats-legend="true" className={`backdrop-blur-sm rounded-xl shadow-lg border h-auto overflow-visible w-full ${emergencyImpactActive ? 'border-red-500' : 'bg-surface border-surface'}`}
                style={{
                  opacity: 1,
                  ...(emergencyImpactActive ? {
                    // Progressive fill: the red sweeps left → right as the
                    // detection window counts down (owner request Nov 14 2026).
                    backgroundImage: 'linear-gradient(180deg, #dc2626 0%, #b91c1c 100%)',
                    backgroundRepeat: 'no-repeat',
                    backgroundSize: `${Math.round(emergencyImpactProgress * 100)}% 100%`,
                    // Unfilled part keeps the normal themed card colour (white in
                    // light, slate in dark) so black/white labels stay readable
                    // on it. Colour is inherited from the theme, NOT forced white
                    // (owner report Nov 14 2026: names went white in light mode).
                    backgroundColor: 'var(--bg-white)',
                    color: 'var(--text-slate-900)',
                    transition: 'background-size 140ms linear',
                    animation: 'rxLegendImpactPulse 1.1s ease-in-out infinite'
                  } : {})
                }}
                onMouseEnter={() => handleCardInteraction(true)} onMouseLeave={() => handleCardInteraction(false)}>
                  {showDriverLegendRow &&
                  <div className="flex h-auto flex-wrap items-center justify-center gap-x-0.25 leading-none gap-y-0.5">
                    {legendDataOrdered.map((route) => {
                      const isActiveDriver = selectedDriverId === route.driverId;
                      // Underline BOTH the active (selected) driver AND the overlaid (extra) driver — only 1 extra at a time.
                      const isOverlaidDriver = !!(overlayDriverId === route.driverId && showAllDriverMarkers && isDriver && !isAdmin);
                      const shouldUnderline = isActiveDriver || isOverlaidDriver;
                      // Store owners select ONE driver's route (tap again = Show
                      // all) exactly like admins and dispatchers; the driver-side
                      // overlay state machine stays for drivers.
                      const useLegacyClick = isAdmin || isDispatcher || isStoreOwnerViewer;
                      return (
                        <button
                          key={route.driverId}
                          type="button" className={`text-base leading-none rounded inline-flex min-h-0 items-center gap-0.5 self-center transition-colors px-0.5 py-0 h-[20px] ${emergencyImpactActive ? 'bg-transparent dark:bg-transparent' : 'hover:bg-slate-100 dark:bg-slate-800 dark:hover:bg-slate-700'} ${shouldUnderline ? 'underline underline-offset-2 font-semibold' : ''}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (useLegacyClick) {
                              // Admins/Dispatchers: toggle selectedDriverId (legacy behavior)
                              handleDriverChange(selectedDriverId === route.driverId ? 'all' : route.driverId);
                            } else {
                              // Non-admin drivers: overlay state machine (active-only ↔ overlay ↔ Full Show All)
                              handleDriverLegendClick?.(route.driverId);
                            }
                          }}>
                        <div className="relative flex items-center justify-center w-2.5 h-2.5 flex-shrink-0">
                          {route.hasHeartbeat &&
                            <div
                              className="absolute inset-0 rounded-full animate-ping opacity-75"
                              style={{ backgroundColor: getStatusColor(route.driverStatus) }} />

                            }
                          <div
                              className="relative w-2.5 h-2.5 rounded-full shadow-sm"
                              style={{ backgroundColor: getStatusColor(route.driverStatus) }} />

                        </div>
                        {/* Owner request Nov 14 2026: labels stay on top of the red
                            fill while the impact/hold sweep runs. Text colour is
                            theme-aware — LIGHT MODE MUST STAY BLACK (owner report
                            Nov 14 2026: names turned white and vanished on the
                            unfilled part of the legend), dark mode keeps white. */}
                        <span className={`text-sm font-medium leading-none whitespace-nowrap ${emergencyImpactActive ? 'text-slate-900 dark:text-white' : 'text-body-2'}`}>{route.driverName || 'Unknown'}</span>
                        {!(isDriver && !isAdmin) &&
                          <span className={`text-sm leading-none ${emergencyImpactActive ? 'text-slate-900/80 dark:text-white/90' : 'text-soft'}`}>({route.totalStops})</span>
                          }
                      </button>);

                    })}
                  </div>
                  }
                  {showStoreRow && (() => {
                    // Split stores into balanced rows: even count → equal halves;
                    // odd count → extra store goes on the first row (e.g. 11 → 6+5).
                    const total = storeStatusData.length;
                    const numRows = Math.ceil(total / 6);
                    const perRow = Math.ceil(total / numRows);
                    const rows = [];
                    for (let i = 0; i < total; i += perRow) {
                      rows.push(storeStatusData.slice(i, i + perRow));
                    }
                    return (
                      <div className={`${showDriverLegendRow ? 'border-t mt-0.5 pt-0.5' : ''} border-surface`}>
                        {rows.map((row, rowIdx) => (
                          <div key={rowIdx} className="flex h-auto flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5">
                            {row.map((store) => (
                              <div key={store.id} className="text-base leading-none rounded inline-flex min-h-0 items-center gap-0.5 self-center px-0.5 py-0 h-[18px]" title={store.abbreviation}>
                                <div className="relative w-2 h-2 rounded-full shadow-sm flex-shrink-0" style={{ backgroundColor: store.color }} />
                                <span className="text-xs font-medium leading-none whitespace-nowrap text-body-2">{store.abbreviation}</span>
                              </div>
                            ))}
                          </div>
                        ))}
                      </div>
                    );
                  })()
                  }
                </div>
                {/* IMPACT DETECTED — owner request Nov 14 2026: replaces the top
                    red bar. Sits directly under the driver legend and pulses
                    until the hit window ends, is tapped away, or the confirm
                    screen takes over. */}
                {emergencyImpactActive && (
                  <div
                    className="mt-1 w-full rounded-lg px-3 py-2 text-center font-extrabold uppercase tracking-wide"
                    style={{
                      background: 'linear-gradient(180deg, #dc2626 0%, #991b1b 100%)',
                      color: '#fff',
                      fontSize: 12,
                      letterSpacing: 1.1,
                      boxShadow: '0 6px 18px rgba(220,38,38,0.55)',
                      animation: 'rxLegendImpactPulse 1.1s ease-in-out infinite'
                    }}>
                    <style>{`
                      @keyframes rxLegendImpactPulse {
                        0%   { filter: brightness(1); box-shadow: 0 6px 18px rgba(220,38,38,0.35); }
                        50%  { filter: brightness(1.35); box-shadow: 0 10px 28px rgba(220,38,38,0.95); }
                        100% { filter: brightness(1); box-shadow: 0 6px 18px rgba(220,38,38,0.35); }
                      }
                    `}</style>
                    ⚠ {emergencyImpactLabel}
                    {emergencyImpactProgress > 0 && emergencyImpactProgress < 1
                      ? ` — ${Math.round((1 - emergencyImpactProgress) * (emergencyImpactLabel === 'Impact detected' ? 15 : 5))}s`
                      : ''}
                    {emergencyImpactLabel === 'Impact detected' ? ' — tap to cancel' : ' — release to cancel'}
                  </div>
                )}
                </>
              );
            })()}

            {/* OWNER REQUEST (Dec 19 2026): "if the side bar is hidden then place
                the refund badge below the driver/store legend panel." Used only
                when the map is too narrow to hold the stats card, the pill and
                the Show Polylines / Breadcrumbs panel side by side, so the pill
                drops under the legend instead of covering the card. */}
            {refundUnderLegend &&
            <div className="mt-1 flex w-full justify-center" style={{ pointerEvents: 'auto' }}>
              <DispatcherRefundBanner currentUser={currentUser} isDispatcher={isDispatcher} isAdmin={isAdmin} fluid compact />
            </div>
            }
        </div>{/* end stats card + legend */}

        {/* OWNER REQUEST (Dec 20 2026): "the route editing notification that pops
            up for drivers when their route is complete but it's before 9:00 p.m.
            is blocking the map fabs and a few other controls just above the stop
            cards. We need to either move it to the top of the screen just below
            the driver's legend which would then mean we need to increase the top
            padding so that everything still displays out from underneath this
            notification on the map for the markers."
            It now lives at the TOP, under the driver/store legend, inside the
            stats CONTAINER. That container's measured height (offsetTop +
            offsetHeight) is exactly what buildMapPadding reserves as the map's
            TOP padding on every device, so moving it here grows the reserved
            space by the banner's own height and the markers stay below it by
            construction - no second measurement, no new prop, one rule.
            Deliberately OUTSIDE statsCardRef: statsCardBaseHeight also feeds
            immersiveTopOffset (the fridge temp badge), and the banner is hidden
            in immersive mode anyway.
            Width is pinned to the stats column so this shrink-to-fit container
            does not widen and shift the card on narrow screens. */}
        <div className="mt-1" style={{ width: statsColumnWidth, maxWidth: statsColumnWidth, pointerEvents: 'none' }}>
          <RouteLockBanner
            deliveries={deliveries}
            currentUser={currentUser}
            isDriver={isDriver}
            isAdmin={isAdmin}
            isDispatcher={isDispatcher} />
        </div>

        {/* FailedDeliveriesDialog (owner feature Dec 29 2026): held open from the
            green plus. Also outside AnimatePresence so collapsing the stats card
            never closes it mid-action. */}
        {failedList.scope.allowed &&
        <FailedDeliveriesDialog
          open={failedPanelOpen}
          onClose={() => setFailedPanelOpen(false)}
          items={failedList.items}
          currentUser={currentUser}
          selectedDateKey={String(selectedDateStr || '').slice(0, 10) || String(selectedDate || '').slice(0, 10)}
          stores={stores || []}
          appUsers={appUsers || []}
          patients={patients || []}
          setIsEntityUpdating={setIsEntityUpdating}
          updateDeliveriesLocally={updateDeliveriesLocally}
          onChanged={() => failedList.refresh()} />}

        {/* TravelModeDialog rendered OUTSIDE AnimatePresence so it survives StatsCard collapse */}
        {isDriver && !isAllDriversMode && travelModeDialogOpen &&
        <TravelModeDialog
          dialogOpen={travelModeDialogOpen}
          onDialogOpenChange={(open) => setTravelModeDialogOpen(open)}
          nearbyStops={getNearbyModeStops({
            deliveries: filteredDeliveries || [],
            patients: patients || [],
            stores,
            currentLocation: getCurrentDriverLocation({ currentUser, appUsers, driverLocation }),
            radiusKm: 200
          })}
          selectedStopIds={cyclingSelectedStopIds}
          onToggleStop={(id) => setCyclingSelectedStopIds((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id])}
          onOptimize={handleCyclingModeConfirm}
          isSubmitting={isOptimizingCyclingMode} />

        }

        {/* PAST-DATE ADD CONFIRM (admin only path — drivers/dispatchers can't
            reach it because the add button is disabled on past dates). */}
        <AlertDialog open={!!pastDateAddPrompt} onOpenChange={(open) => { if (!open) setPastDateAddPrompt(null); }}>
          <AlertDialogContent className="max-w-md">
            <AlertDialogHeader>
              <AlertDialogTitle className="flex items-center gap-2 text-amber-600">
                <span className="text-lg">⚠️</span>
                {pastDateAddPrompt?.title || 'Past date'}
              </AlertDialogTitle>
              <AlertDialogDescription className="text-sm leading-relaxed">
                {pastDateAddPrompt?.message}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel onClick={() => setPastDateAddPrompt(null)}>Cancel</AlertDialogCancel>
              <AlertDialogAction
                className="bg-amber-600 hover:bg-amber-700"
                onClick={() => {
                  setPastDateAddPrompt(null);
                  setEditingDelivery(null);
                  setShowDeliveryForm(true);
                }}>
                Add anyway
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </div>);

}