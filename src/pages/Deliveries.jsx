import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useDevice } from '@/components/utils/DeviceContext';
import { Link, useLocation, useNavigate } from "react-router-dom";
import { base44 } from "@/api/base44Client";
import { format, startOfDay, addDays, subDays, isSameDay, isToday, parseISO } from 'date-fns';
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Calendar } from "@/components/ui/calendar";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Calendar as CalendarIcon,
  Clock,
  Truck,
  Map as MapIcon,
  MapPin,
  Package,
  Plus,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  Filter,
  X as XIcon,
  Navigation,
  Home,
  Building2,
  User as UserIcon,
  Phone,
  Search,
  StickyNote,
  CheckCircle,
  XCircle,
  AlertCircle,
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  MoreVertical,
  Eye,
  Pencil,
  Trash2,
  Copy,
  FileDown,
  Settings,
  List,
  LayoutGrid,
  Download,
  Upload,
  RotateCcw,
  GripVertical } from
"lucide-react";
import { AnimatePresence, motion } from "framer-motion";
import { getEffectiveUser, isUserDataAvailable } from "../components/utils/auth";
import ExportRouteButton from "../components/deliveries/ExportRouteButton";
import RouteManagementHeader from "../components/deliveries/RouteManagementHeader";
import DriverOverviewMobileToolbar from "../components/deliveries/DriverOverviewMobileToolbar";
import DeliveryForm from "../components/deliveries/DeliveryForm";
import DeliveryDetails from "../components/deliveries/DeliveryDetails";
import PatientForm from "../components/patients/PatientForm";
import DateListPanel from "../components/deliveries/DateListPanel";
import RouteManagementContent from "../components/deliveries/RouteManagementContent";
import { deleteDeliveryWithPolylineRefresh } from "../components/deliveries/deleteDeliveryWithPolylineRefresh";
import { getData, invalidate } from '../components/utils/dataManager';
import { ensureDeliveryIdentity } from '../components/utils/deliveryIdentity';

import { getDriverDisplayName, getDriverNameForStorage, findDriverByName } from '../components/utils/driverUtils';
import { useAutoRefresh } from '../components/utils/useAutoRefresh';
import { sortUsers } from '../components/utils/sorting';
import DeleteConfirmDialog from "../components/deliveries/DeleteConfirmDialog";
import RouteMapView from "../components/deliveries/RouteMapView";
// Inline debounce — replaces lodash (removed as unused dep)
const debounce = (fn, delay) => { let t; return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), delay); }; };
import { globalFilters } from "../components/utils/globalFilters";
import { userHasRole, isAppOwner } from '../components/utils/userRoles';
import { filterRowsByCompany, getEffectiveCompanyIds, useCompanyStoreScope, filterDeliveriesByCompanyScope } from '../components/utils/companyScope';
import { formatPhoneNumber } from "../components/utils/phoneFormatter";
import { useUser } from '../components/utils/UserContext';

import { useAppData } from '../components/utils/AppDataContext';
import { smartRefreshManager } from '../components/utils/smartRefreshManager';
import { updateDeliveryLocal, batchDeleteDeliveriesLocal } from '../components/utils/entityMutations';
import SmartRefreshIndicator from '../components/layout/SmartRefreshIndicator';
import { ProjectedPickupCard } from '../components/deliveries/RouteManagementHelpers';
import { applyRouteToolbarFilters, createRouteSearchMatcher, getDriverFilterOptions, getRouteScopedStoreOptions, sortDeliveriesByTime } from '../components/deliveries/routeToolbarFilters';
import DriverRouteHeader from "../components/deliveries/DriverRouteHeader";
import { useProjectedRoutes } from "../components/deliveries/useProjectedRoutes";
import { useDeliveryRealtimeSync } from "../components/deliveries/useDeliveryRealtimeSync";
const addMinutesToTime = (timeString, minutesToAdd) => {
  if (!timeString) return null;
  const [hours, minutes] = timeString.split(':').map(Number);
  if (isNaN(hours) || isNaN(minutes)) return timeString;
  const total = hours * 60 + minutes + minutesToAdd;
  const newH = Math.floor(total / 60) % 24;
  const newM = total % 60;
  return `${String(newH).padStart(2, '0')}:${String(newM).padStart(2, '0')}`;
};

const statusConfig = {
  pending: { color: 'bg-yellow-100 text-yellow-800', label: 'Pending' },
  'Ready For Pickup': { color: 'bg-blue-100 text-blue-800', label: 'Ready For Pickup' },
  picked_up: { color: 'bg-purple-100 text-purple-800', label: 'Picked Up' },
  in_transit: { color: 'bg-purple-100 text-purple-800', label: 'In Transit' },
  completed: { color: 'bg-emerald-100 text-emerald-800', label: 'Completed' },
  failed: { color: 'bg-red-100 text-red-800', label: 'Failed' },
  cancelled: { color: 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200', label: 'Cancelled' },
  returned: { color: 'bg-orange-100 text-orange-800', label: 'Returned' },
  projected: { color: 'bg-gray-100 dark:bg-slate-800 text-gray-700 dark:text-slate-300', label: 'Projected' }
};

export default function DeliveriesPage() {
  const location = useLocation();
  const navigate = useNavigate();

  const {
    deliveries: contextDeliveries = [],
    patients: contextPatients = [],
    stores: contextStores = [],
    drivers: contextDrivers = [],
    users: contextUsers = [],
    cities: contextCities = [],
    isDataLoaded: contextDataLoaded,
    updateDeliveriesLocally,
    setIsEntityUpdating
  } = useAppData();

  const [allDeliveries, setAllDeliveries] = useState([]);
  const [allPatients, setAllPatients] = useState([]);
  const [stores, setStores] = useState([]);
  const [cities, setCities] = useState([]);
  const [freshAppUsers, setFreshAppUsers] = useState([]);

  const [currentUser, setCurrentUser] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isLoadingData, setIsLoadingData] = useState(false);
  const [isOffline, setIsOffline] = useState(false);
  const [hasAccess, setHasAccess] = useState(false);
  const [allUsers, setAllUsers] = useState([]);

  const [dataLoaded, setDataLoaded] = useState(false);

  const [showDeliveryForm, setShowDeliveryForm] = useState(false);
  const [editingDelivery, setEditingDelivery] = useState(null);
  const [editingPatient, setEditingPatient] = useState(null);

  const [selectedDate, setSelectedDate] = useState(null);
  const [statusFilter, setStatusFilter] = useState('all');
  const [searchTerm, setSearchTerm] = useState('');
  const [driverFilter, setDriverFilter] = useState('all');
  const [storeFilter, setStoreFilter] = useState('all');
  const [selectedYear, setSelectedYear] = useState(new Date().getFullYear());
  const [selectedMonth, setSelectedMonth] = useState(new Date().getMonth());
  const [selectedOverviewYear, setSelectedOverviewYear] = useState('all');
  const [selectedCityId, setSelectedCityId] = useState('all');

  const { isMobile } = useDevice();
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);

  const [showRouteMap, setShowRouteMap] = useState(false);

  const [activeDriver, setActiveDriver] = useState(null);
  const [isDriverOnline, setIsDriverOnline] = useState(false);
  const isMounted = useRef(false);
  const [viewMode, setViewModeState] = useState('list');

  // Track if this is initial page load (not refresh)
  const isInitialPageLoadRef = useRef(true);
  // Track previous mode to detect transition INTO Route Management
  const prevModeRef = useRef(null);

  // Wrap setViewMode to immediately persist and prevent re-renders
  const setViewMode = useCallback((mode) => {
    localStorage.setItem('rxdeliver_routes_view_mode', mode);
    setViewModeState(mode);
  }, []);

  // Count unique drivers with deliveries for dispatchers
  const uniqueDriversForDispatcher = useMemo(() => {
    if (!currentUser || (!userHasRole(currentUser, 'dispatcher') && !userHasRole(currentUser, 'store_owner')) || userHasRole(currentUser, 'admin')) {
      return null; // Not applicable
    }

    const dispatcherStoreIds = new Set(currentUser.store_ids || []);
    if (dispatcherStoreIds.size === 0) return null;

    const deliveriesToCheck = allDeliveries?.length > 0 ? allDeliveries : contextDeliveries;
    if (!deliveriesToCheck || deliveriesToCheck.length === 0) return null;

    // Find unique driver IDs with deliveries for dispatcher's stores
    const driverIds = new Set();
    deliveriesToCheck.forEach((d) => {
      if (d && d.store_id && dispatcherStoreIds.has(d.store_id) && d.driver_id) {
        driverIds.add(d.driver_id);
      }
    });

    return { count: driverIds.size, driverIds: Array.from(driverIds) };
  }, [currentUser, allDeliveries, contextDeliveries]);

  // Determine if we should show Driver Overview mode
  // - Drivers always bypass (go directly to their route)
  // - Dispatchers bypass if only 1 driver has deliveries for their stores
  // - Admins see Driver Overview when filter is 'all'
  const isDriverOverviewMode = useMemo(() => {
    if (driverFilter !== 'all') return false;

    // Drivers always bypass Driver Overview
    if (userHasRole(currentUser, 'driver') && !userHasRole(currentUser, 'admin') && !userHasRole(currentUser, 'dispatcher') && !userHasRole(currentUser, 'store_owner')) {
      return false;
    }

    // Dispatchers never use Driver Overview in Route Management
    if ((userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'store_owner')) && !userHasRole(currentUser, 'admin')) {
      return false;
    }

    return true;
  }, [driverFilter, currentUser]);
  const [refreshKey, setRefreshKey] = React.useState(0);

  const lastLoadTime = useRef(0);
  const loadInProgress = useRef(0);
  const initialLoadDone = useRef(false);
  const patientsLoadedRef = useRef(false);
  const yearAutoSelectDone = useRef(false);
  const yearManuallySelected = useRef(false);
  const skipContextSyncUntil = useRef(0);
  const manualDateSelectionRef = useRef(false);

  const checkAccess = useCallback(async () => {
    try {
      const user = await getEffectiveUser();
      if (!user) {
        setHasAccess(false);
        return false;
      }

      setCurrentUser(user);

      // Allow access for admin, dispatcher, driver and store owner roles.
      // OWNER DIRECTIVE (Dec 15 2026): the Routes page is gated for a store owner
      // to THEIR stores only, so they must be able to reach it (they used to be
      // refused here even though the sidebar showed them Routes) and every list
      // below is store-scoped for them.
      if (userHasRole(user, 'admin') || userHasRole(user, 'dispatcher') || userHasRole(user, 'driver') || userHasRole(user, 'store_owner')) {
        setHasAccess(true);
        return true;
      }

      setHasAccess(false);
      return false;

    } catch (error) {
      console.error("❌ [Deliveries] Error checking access:", error);
      setHasAccess(false);
      return false;
    }
  }, [setHasAccess, setCurrentUser]);

  const loadData = useCallback(async (forceRefresh = false) => {
    const now = Date.now();
    const timeSinceLastLoad = now - lastLoadTime.current;

    if (!forceRefresh && timeSinceLastLoad < 2000 && loadInProgress.current > 0) {
      return;
    }

    if (loadInProgress.current > 0) {
      return;
    }

    if (isLoadingData && !forceRefresh) {
      return;
    }


    loadInProgress.current = 1;
    lastLoadTime.current = now;
    setIsLoadingData(true);

    try {
      let user = currentUser;
      if (!user) {
        user = await getEffectiveUser();
        if (isMounted.current) {
          setCurrentUser(user);
        }
      }


      const [storesData, appUsersData, citiesData] = await Promise.all([
      getData('Store', '-created_date', null, forceRefresh),
      getData('AppUser', '-created_date', null, forceRefresh),
      getData('City', '-created_date', null, forceRefresh)]);

      if (isMounted.current) {
        setStores(storesData || []);
        setCities(citiesData || []);
      }

      let allAuthUsers = [];
      if (user?.role === 'admin' || isAppOwner(user)) {
        const usersData = await getData('User', '-created_date', null, forceRefresh);
        allAuthUsers = (usersData || []).filter((u) => u.role === 'admin' || u.role === 'user');
      } else {
      }


      let mergedUsers = [];

      if (allAuthUsers.length > 0) {
        mergedUsers = allAuthUsers.map((authUser) => {
          const appUser = (appUsersData || []).find((au) => au.user_id === authUser.id);
          if (appUser) {
            return {
              ...authUser,
              ...appUser,
              id: authUser.id,
              appUserId: appUser.id,
              user_name: appUser.user_name || authUser.full_name,
              app_roles: appUser.app_roles || ['driver'],
              display_name: appUser.user_name || authUser.full_name,
              first_name: authUser.full_name.split(' ')[0]
            };
          }
          return {
            ...authUser,
            user_name: authUser.full_name,
            app_roles: ['driver'],
            display_name: authUser.full_name,
            first_name: authUser.full_name.split(' ')[0]
          };
        });
      } else {
        mergedUsers = (appUsersData || []).map((appUser) => {
          return {
            id: appUser.user_id,
            appUserId: appUser.id,
            email: `${appUser.user_name}@unknown.com`,
            full_name: appUser.user_name,
            role: 'user',
            ...appUser,
            user_name: appUser.user_name,
            app_roles: appUser.app_roles || ['driver'],
            display_name: appUser.user_name,
            first_name: appUser.user_name ? appUser.user_name.split(' ')[0] : ''
          };
        });
      }

      const preFilterCount = mergedUsers.length;
      mergedUsers = mergedUsers.filter((u) => {
        const userNameLower = (u.user_name || '').toLowerCase();
        const storePatterns = [
        '.shoppers',
        'shoppers.',
        '.pharmacy',
        'pharmacy.',
        'rite.choice',
        'rite-choice',
        'ritechoice'];

        const isStoreAccount = storePatterns.some((pattern) => userNameLower.includes(pattern));
        if (isStoreAccount) return false;

        const matchesStoreName = (storesData || []).some((store) => {
          const storeName = (store.name || '').toLowerCase();
          const storeAbbr = (store.abbreviation || '').toLowerCase();
          return userNameLower === storeName || userNameLower === storeAbbr;
        });
        return !matchesStoreName;
      });


      mergedUsers = mergedUsers.filter((u) => {
        const roles = Array.isArray(u.app_roles) ? u.app_roles : u.app_role ? [u.app_role] : [];
        const hasRole = roles.some((r) => r === 'driver' || r === 'admin' || r === 'dispatcher');
        return hasRole;
      });

      if (isMounted.current) {
        setAllUsers(sortUsers(mergedUsers));
      }

      let deliveriesData = [];

      if (isDriverOverviewMode) {

        // STEP 1: Load immediately from offline DB
        try {
          const { offlineDB: offlineDBInstance } = await import('../components/utils/offlineDatabase');
          const offlineDeliveries = await offlineDBInstance.getAll(offlineDBInstance.STORES.DELIVERIES);

          if (offlineDeliveries && offlineDeliveries.length > 0) {
            deliveriesData = offlineDeliveries;

            // Update UI immediately with cached data
            if (isMounted.current) {
              setAllDeliveries(deliveriesData);
            }
          }
        } catch (offlineError) {
          console.warn('⚠️ [Deliveries] Failed to load from offline DB:', offlineError);
        }

        // STEP 2: Start background sync from online DB (non-blocking)
        // CRITICAL: Age-based sync intervals - older data syncs less frequently
        const lastHistoricalSyncKey = 'lastHistoricalDeliveriesSyncTime';
        const lastSyncTime = localStorage.getItem(lastHistoricalSyncKey);
        const hoursSinceLastSync = lastSyncTime ? (Date.now() - parseInt(lastSyncTime)) / (1000 * 60 * 60) : Infinity;

        // Determine sync interval based on data age
        const getSyncInterval = () => {
          const currentDate = new Date();
          const currentMonth = currentDate.getMonth();
          const currentYear = currentDate.getFullYear();

          // Recent data (current & last month): 12h interval
          // 2-3 months ago: 48h interval
          // 4-6 months ago: 1 week interval
          // 6+ months ago: 2 weeks interval
          // 1+ year ago: 30 days interval
          return {
            recent: 12, // current + last month
            months2_3: 48, // 2-3 months ago
            months4_6: 168, // 4-6 months ago (1 week)
            months6plus: 336, // 6+ months ago (2 weeks)
            year1plus: 720 // 1+ year ago (30 days)
          };
        };

        const intervals = getSyncInterval();
        const shouldSync = hoursSinceLastSync > intervals.recent;

        if (shouldSync) {
          setTimeout(async () => {
            try {
              const { runHistoricalDeliveriesSync } = await import('../components/deliveries/deliveriesDataLoader');
              const allYearData = await runHistoricalDeliveriesSync();

              // Filter out deleted deliveries before saving to offline DB
              const { smartRefreshManager } = await import('../components/utils/smartRefreshManager');
              const filteredData = allYearData.filter((d) => !smartRefreshManager.isDeliveryDeleted(d.id));

              if (filteredData.length > 0) {
                const { offlineDB: offlineDBInstance } = await import('../components/utils/offlineDatabase');
                await offlineDBInstance.bulkSave(offlineDBInstance.STORES.DELIVERIES, filteredData);
                if (isMounted.current) {
                  setAllDeliveries(filteredData);
                }
              }

              localStorage.setItem(lastHistoricalSyncKey, Date.now().toString());
            } catch (error) {
              console.error('❌ [Deliveries Background] Sync failed:', error);
            }
          }, 100); // Start background sync after 100ms
        } else {
        }

        if (deliveriesData && deliveriesData.length > 0) {
          const dates = deliveriesData.map((d) => d.delivery_date).filter(Boolean).sort();
        }
      } else {
        // Rolling ~90-day window back through end of current year — independent of
        // selectedYear/selectedMonth, so month/year changes never require a re-fetch.
        const now = new Date();
        const startDateStr = format(subDays(now, 90), 'yyyy-MM-dd');
        const endDateStr = format(new Date(now.getFullYear(), 11, 31), 'yyyy-MM-dd');

        if (allDeliveries && allDeliveries.length > 0 && !forceRefresh) {
          deliveriesData = allDeliveries;
        } else {
          const { fetchDeliveriesInRange } = await import('../components/deliveries/deliveriesDataLoader');
          // FAST FIRST PAINT (owner request Nov 12 2026): the page used to pull the
          // whole 90-day window before painting anything. Now it fetches ONLY the
          // month on screen, paints, and widens to the full window in the
          // background so search / other months still fill in.
          const monthIdx = Number.isInteger(selectedMonth) ? selectedMonth : now.getMonth();
          const monthStart = `${selectedYear}-${String(monthIdx + 1).padStart(2, '0')}-01`;
          const monthEnd = format(new Date(selectedYear, monthIdx + 1, 0), 'yyyy-MM-dd');
          try {
            deliveriesData = await fetchDeliveriesInRange(monthStart, monthEnd);
          } catch (error) {
            console.error('❌ [Deliveries] Error fetching month deliveries:', error.message);
            deliveriesData = allDeliveries.length > 0 ? allDeliveries : [];
          }
          if (isMounted.current) setAllDeliveries(deliveriesData || []);
          if ((deliveriesData || []).length > 0) initialLoadDone.current = true;

          setTimeout(async () => {
            try {
              const wide = await fetchDeliveriesInRange(startDateStr, endDateStr);
              if (!isMounted.current || !wide || wide.length === 0) return;
              const byId = new Map((deliveriesData || []).map((d) => [d && d.id, d]));
              wide.forEach((d) => { if (d && d.id && !byId.has(d.id)) byId.set(d.id, d); });
              if (byId.size > (deliveriesData || []).length) {
                setAllDeliveries(Array.from(byId.values()));
              }
            } catch (_) { /* background widen is best-effort */ }
          }, 60);
        }
      }

      if (isMounted.current) {
        setAllDeliveries(deliveriesData || []);
        initialLoadDone.current = true;
      }

      // ── PATIENTS (deferred) ────────────────────────────────────────────────
      // Owner request Nov 12 2026: the patient table (4,000+ rows) was fetched
      // BEFORE anything painted, so Route Management waited on it every load.
      // It now loads after the dates/table are on screen, and only once per
      // session unless a force refresh asks for it again.
      if (forceRefresh || !patientsLoadedRef.current) {
        const roleIsAdmin = userHasRole(user, 'admin');
        const roleIsDispatcher = !roleIsAdmin && (userHasRole(user, 'dispatcher') || userHasRole(user, 'store_owner'));
        const roleIsDriver = !roleIsAdmin && !roleIsDispatcher && userHasRole(user, 'driver');
        const dispatcherStoreIds = (user && user.store_ids) || [];
        const runPatientLoad = async () => {
          let patientsData = [];
          try {
            if (roleIsAdmin || roleIsDriver || (!roleIsDispatcher && !roleIsAdmin && !roleIsDriver)) {
              const allPatientsRaw = await getData('Patient', 'full_name', null, forceRefresh);
              const uniquePatientIds = new Set(
                (deliveriesData || []).filter((d) => d.patient_id).map((d) => d.patient_id)
              );
              patientsData = (allPatientsRaw || []).filter((p) => uniquePatientIds.has(p.id));
            } else if (dispatcherStoreIds.length > 0) {
              patientsData = await getData('Patient', 'full_name', { store_id: { $in: dispatcherStoreIds } }, forceRefresh);
            }
          } catch (error) {
            console.error('Failed to fetch patients:', error && error.message);
            patientsData = [];
          }
          if (isMounted.current && (patientsData || []).length > 0) {
            setAllPatients(patientsData);
            patientsLoadedRef.current = true;
          }
        };
        if (typeof requestIdleCallback === 'function') requestIdleCallback(runPatientLoad, { timeout: 1500 });
        else setTimeout(runPatientLoad, 40);
      }

      initialLoadDone.current = true;

    } catch (error) {
      console.error('[Deliveries] Error loading data:', error);
      // CRITICAL: Never wipe existing data on a failed refresh — previously this
      // caught every transient error (token refresh, rate-limit, network blip)
      // ~15–20s after load and erased all date cards, forcing a page reload.
      // Only wipe on the very first load when there's nothing to preserve.
      if (isMounted.current && !initialLoadDone.current) {
        setAllDeliveries([]); setAllPatients([]); setStores([]); setAllUsers([]); setCities([]);
      }
    } finally {
      if (isMounted.current) {
        setIsLoadingData(false);
        setDataLoaded(true);
      }
      loadInProgress.current = 0;
    }
  }, [currentUser, selectedYear, selectedMonth, isDriverOverviewMode, selectedOverviewYear]);

  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  // Listen for GuideAssistant 'Add To Route' event to auto-open the delivery form
  useEffect(() => {
    const handleOpenAddToRoute = () => {
      setEditingDelivery(null);
      setShowDeliveryForm(true);
    };
    window.addEventListener('rxdeliver_open_add_to_route', handleOpenAddToRoute);
    return () => window.removeEventListener('rxdeliver_open_add_to_route', handleOpenAddToRoute);
  }, [setEditingDelivery, setShowDeliveryForm]);

  // CRITICAL: Listen for smart refresh and import completion to update date cards
  useEffect(() => {
    const handleSmartRefreshComplete = () => {
      if (!isDriverOverviewMode) {
        setRefreshKey((prev) => prev + 1);
      }
    };

    const handleImportComplete = () => {
      if (!isDriverOverviewMode) {
        setRefreshKey((prev) => prev + 1);
      }
    };

    const handleDataRefresh = () => {
      setRefreshKey((prev) => prev + 1);
    };

    window.addEventListener('smartRefreshComplete', handleSmartRefreshComplete);
    window.addEventListener('offlineSyncComplete', handleImportComplete);
    window.addEventListener('deliveriesImported', handleImportComplete);
    window.addEventListener('refreshDeliveryStats', handleDataRefresh);

    return () => {
      window.removeEventListener('smartRefreshComplete', handleSmartRefreshComplete);
      window.removeEventListener('offlineSyncComplete', handleImportComplete);
      window.removeEventListener('deliveriesImported', handleImportComplete);
      window.removeEventListener('refreshDeliveryStats', handleDataRefresh);
    };
  }, [isDriverOverviewMode]);

  // WebSocket subscriptions are handled by useDeliveryRealtimeSync (called below near projectedRoutes)

  // Fetch fresh AppUser data periodically for accurate driver_status
  useEffect(() => {
    if (!isDriverOverviewMode) return;

    const fetchFreshAppUsers = async () => {
      try {
        const freshData = await base44.entities.AppUser.list(null, null, null, 'id,user_id,user_name,app_roles,status,driver_status,driver_id,driver_name,store_ids,city_id,city_ids,home_latitude,home_longitude,current_latitude,current_longitude,location_tracking_enabled,location_updated_at,preferred_travel_mode,sort_order,role,full_name,created_date,updated_date');
        setFreshAppUsers(freshData || []);
      } catch (error) {
        console.warn('Failed to fetch fresh AppUser data:', error);
      }
    };

    fetchFreshAppUsers();
    const interval = setInterval(fetchFreshAppUsers, 10000);
    return () => clearInterval(interval);
  }, [isDriverOverviewMode]);

  useEffect(() => {
    if (!contextDataLoaded || !initialLoadDone.current || !dataLoaded) {
      return;
    }

    if (Date.now() < skipContextSyncUntil.current) {
      return;
    }

    // CRITICAL: Route Management loads its own month data independently
    // NEVER sync context deliveries into Route Management (both overview and with driver selected)
    // Route Management is completely decoupled from Dashboard
    if (!isDriverOverviewMode) {
      // Still sync other data
      if (contextPatients.length > 0) {
        setAllPatients(contextPatients);
      }
      if (contextStores.length > 0) {
        setStores(contextStores);
      }
      if (contextCities.length > 0) {
        setCities(contextCities);
      }
      if (contextUsers.length > 0) {
        setAllUsers(contextUsers);
      }
      return;
    }

    // Driver Overview: DO NOT sync deliveries from context (contextDeliveries is date-filtered)
    // Driver Overview loads its own data independently from offline DB

    if (contextPatients.length > 0) {
      setAllPatients(contextPatients);
    }

    if (contextStores.length > 0) {
      setStores(contextStores);
    }

    if (contextCities.length > 0) {
      setCities(contextCities);
    }

    if (contextUsers.length > 0) {
      setAllUsers(contextUsers);
    }
  }, [contextDataLoaded, contextDeliveries, contextPatients, contextStores, contextCities, contextUsers, dataLoaded, isDriverOverviewMode]);

  useEffect(() => {
    checkAccess();
  }, [checkAccess]);

  // Auto-select driver for driver-only users OR dispatchers with single driver
  useEffect(() => {
    if (!currentUser || !hasAccess) return;

    // Driver-only users: auto-select themselves
    if (userHasRole(currentUser, 'driver') && !userHasRole(currentUser, 'admin') && !userHasRole(currentUser, 'dispatcher') && !userHasRole(currentUser, 'store_owner')) {
      if (driverFilter === 'all') {
        setDriverFilter(currentUser.id);
      }
    }

    // Dispatchers default to 'all' drivers — show all store deliveries across all drivers
  }, [currentUser, hasAccess, driverFilter]);

  useEffect(() => {
    if (!hasAccess || initialLoadDone.current) {
      return;
    }


    initialLoadDone.current = true;

    setIsLoading(true);
    loadData(false).finally(() => {
      if (isMounted.current) {
        setIsLoading(false);
      }
    });
  }, [hasAccess]);

  // CRITICAL: Reload data on mode transition OR year/month change in Route Management
  const prevYMRef = useRef({ y: selectedYear, m: selectedMonth });
  useEffect(() => {
    if (prevModeRef.current === null) return;
    // Driver switches are a CLIENT-SIDE filter over the month already loaded. The
    // old code re-ran the whole loadData() on every driver change, which blanked the
    // panel behind a 5-10s spinner (owner report Nov 8 2026). Only a real year/month
    // change reloads now.
    if (prevModeRef.current === true && !isDriverOverviewMode && driverFilter !== 'all') {
      const ymChanged = prevYMRef.current.y !== selectedYear || prevYMRef.current.m !== selectedMonth;
      if (ymChanged) loadData(false).catch(() => {});
      prevYMRef.current = { y: selectedYear, m: selectedMonth };
      return;
    }
    if (isDriverOverviewMode || !initialLoadDone.current) return;
    // Route Management loads a fixed now-based window independent of selectedYear/selectedMonth — no re-fetch needed on month change.
    prevYMRef.current = { y: selectedYear, m: selectedMonth };
  }, [isDriverOverviewMode, driverFilter, loadData, selectedYear, selectedMonth]);

  // ── COMPANY SCOPE (owner request Dec 23 2026): "i now need the Routes page to
  // follow the Side bars company selection." ──────────────────────────────────
  // The Routes page is this page's route tab, and nothing on it was company-aware:
  // an admin's role gate returned allDeliveries untouched, and Route Management mode
  // reads allDeliveries directly, so both paths showed every company's stops. This
  // is the SAME scope the dashboard uses, so a pick in the sidebar narrows the two
  // pages identically; with no pick (or a single-company account) it narrows nothing.
  const { storeIds: companyStoreIds, companyIds: activeCompanyIds } = useCompanyStoreScope();
  const companyScopedDeliveries = useMemo(
    () => filterDeliveriesByCompanyScope(allDeliveries, companyStoreIds, activeCompanyIds),
    [allDeliveries, companyStoreIds, activeCompanyIds]
  );

  const availableOverviewYears = useMemo(() => {

    if (!companyScopedDeliveries || !Array.isArray(companyScopedDeliveries) || companyScopedDeliveries.length === 0) {
      return [];
    }


    const years = [...new Set(companyScopedDeliveries.map((d) => {
      if (!d || !d.delivery_date) return null;
      try {
        return new Date(d.delivery_date.replace(/-/g, '/')).getFullYear();
      } catch (error) {
        console.warn('⚠️ Invalid delivery_date:', d.delivery_date);
        return null;
      }
    }).filter(Boolean))];

    const sortedYears = years.sort((a, b) => b - a);

    return sortedYears;
  }, [companyScopedDeliveries]);

  useEffect(() => {
    if (!isDriverOverviewMode || !dataLoaded || !hasAccess) return;
    if (!availableOverviewYears || availableOverviewYears.length === 0) return;

    if (yearAutoSelectDone.current) {
      return;
    }

    const params = new URLSearchParams(location.search);
    const yearParam = params.get('overviewYear');

    if (yearParam) {
      if (yearParam === 'all') {
        setSelectedOverviewYear('all');
      } else {
        setSelectedOverviewYear(yearParam);
      }
      yearAutoSelectDone.current = true;
      yearManuallySelected.current = true;
      return;
    }

    const currentYear = new Date().getFullYear();
    const targetYear = availableOverviewYears.includes(currentYear) ?
    currentYear.toString() :
    availableOverviewYears[0]?.toString();

    if (targetYear) {
      setSelectedOverviewYear(targetYear);
    }

    yearAutoSelectDone.current = true;
  }, [isDriverOverviewMode, dataLoaded, hasAccess, availableOverviewYears.length, location.search]);

  useEffect(() => {
    if (isDriverOverviewMode && isMobileMenuOpen) {
      setIsMobileMenuOpen(false);
    }
  }, [isDriverOverviewMode, isMobileMenuOpen]);

  useEffect(() => {
    globalFilters.setSelectedDate(selectedDate);
  }, [selectedDate]);

  useEffect(() => {
    globalFilters.setSelectedDriverId(driverFilter);
  }, [driverFilter]);

  // Removed - now handled directly in setViewMode callback

  const updateUrl = useCallback((newFilters) => {
    const params = new URLSearchParams(location.search);
    const todayString = format(new Date(), 'yyyy-MM-dd');
    const currentYear = new Date().getFullYear().toString();
    const currentMonth = (new Date().getMonth() + 1).toString();

    Object.entries(newFilters).forEach(([key, value]) => {
      if (value === undefined || value === null || value === '' || value === 'all') {
        params.delete(key);
        return;
      }

      if (key === 'date') {
        try {
          let dateStr;

          if (value instanceof Date) {
            if (isNaN(value.getTime())) {
              console.warn('[updateUrl] Invalid Date object');
              return;
            }
            dateStr = format(value, 'yyyy-MM-dd');
          } else if (typeof value === 'string') {
            const [y, m, d] = value.split('-').map(Number);
            if (isNaN(y) || isNaN(m) || isNaN(d)) {
              console.warn('[updateUrl] Invalid date string format:', value);
              return;
            }
            dateStr = value;
          } else {
            console.warn('[updateUrl] Unexpected date value type:', typeof value);
            return;
          }

          if (dateStr !== todayString) {
            params.set(key, dateStr);
          } else {
            params.delete(key);
          }
        } catch (error) {
          console.error('[updateUrl] Error formatting date:', error, value);
        }
      } else if (key === 'year') {
        const paramValue = value.toString();
        if (paramValue !== currentYear) {
          params.set(key, paramValue);
        } else {
          params.delete(key);
        }
      } else if (key === 'month') {
        const paramValue = value.toString();
        if (paramValue !== currentMonth) {
          params.set(key, paramValue);
        } else {
          params.delete(key);
        }
      } else if (key === 'city') {
        if (value !== 'all') {
          params.set(key, value);
        } else {
          params.delete(key);
        }
      } else {
        params.set(key, value.toString());
      }
    });

    navigate(`${location.pathname}?${params.toString()}`, { replace: true });
  }, [location.search, location.pathname, navigate]);

  const handleStatusChange = useCallback((value) => {setStatusFilter(value);const params = new URLSearchParams(location.search);if (!value || value === 'all') params.delete('status');else params.set('status', value);navigate(`${location.pathname}?${params.toString()}`, { replace: true });}, [location.search, location.pathname, navigate]);

  const effectiveDeliveries = useMemo(() => {
    if (!currentUser || !companyScopedDeliveries || !Array.isArray(companyScopedDeliveries)) return [];
    if (userHasRole(currentUser, 'admin')) return companyScopedDeliveries.filter((d) => d);

    if (userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'store_owner')) {
      const dispatcherStoreIds = currentUser.store_ids || [];
      return companyScopedDeliveries.filter((d) => d).filter((d) => {
        if (!d) return false;
        if (d.store_id && dispatcherStoreIds.includes(d.store_id)) {
          return true;
        }

        if (d.patient_id) {
          const patient = allPatients.find((p) => p && p.id === d.patient_id);
          if (patient && patient.store_id && dispatcherStoreIds.includes(patient.store_id)) {
            return true;
          }
        }
        return false;
      });
    }

    if (userHasRole(currentUser, 'driver') && !userHasRole(currentUser, 'admin')) {
      return companyScopedDeliveries.filter((d) =>
      d && (
      d.driver_id && d.driver_id === currentUser.id ||
      !d.driver_id && d.driver_name && (d.driver_name === currentUser.full_name || d.driver_name === currentUser.user_name))
      );
    }
    return [];
  }, [currentUser, companyScopedDeliveries, allPatients]);

  const effectivePatients = useMemo(() => {
    if (!currentUser || !allPatients || !Array.isArray(allPatients)) return [];
    if (userHasRole(currentUser, 'admin')) return allPatients;

    if (userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'store_owner')) {
      const dispatcherStoreIds = currentUser.store_ids || [];
      return allPatients.filter((p) => p && dispatcherStoreIds.includes(p.store_id));
    }

    if (userHasRole(currentUser, 'driver') && !userHasRole(currentUser, 'admin')) {
      const uniquePatientIds = new Set(effectiveDeliveries.map((d) => d.patient_id).filter(Boolean));
      return allPatients.filter((p) => uniquePatientIds.has(p.id));
    }
    return [];
  }, [currentUser, allPatients, effectiveDeliveries]);

  // ── SCOPED DRIVER POOL (owner report Dec 23 2026) ──────────────────────────
  // "some drivers are missing from the Drivers filter". The pool is every
  // driver/admin/dispatcher account in the picked company, ACTIVE OR NOT. The
  // assignment pickers keep using the active-only list (effectiveDrivers) so a
  // retired driver can never be assigned, while the ROUTES driver FILTER offers
  // retired accounts that have real delivery history, so their days stay readable.
  const scopedDriverPool = useMemo(() => {
    if (!currentUser || !allUsers || !Array.isArray(allUsers)) {
      return [];
    }

    const pool = allUsers.filter((u) => {
      if (!u) {
        return false;
      }

      return userHasRole(u, 'driver') || userHasRole(u, 'admin') || userHasRole(u, 'dispatcher');
    });

    // COMPANY SCOPE (owner rule): a company owner's driver list is their own
    // company's drivers, never another company's. Rows with no company stamp are
    // kept rather than hidden on a guess.
    return filterRowsByCompany(pool, getEffectiveCompanyIds());
  }, [allUsers, currentUser]);

  const effectiveDrivers = useMemo(() => {
    if (!currentUser || !scopedDriverPool.length) {
      return [];
    }

    const driversOnly = scopedDriverPool;

    if (userHasRole(currentUser, 'admin')) {
      // CRITICAL: Include specific driver from URL even if inactive (for history viewing or cleanup)
      const filtered = driversOnly.filter((u) => u && (u.status === 'active' || u.id === driverFilter));
      return filtered;
    }

    if (userHasRole(currentUser, 'dispatcher')) {
      // CRITICAL: Include specific driver from URL even if inactive (for history viewing)
      let filteredDrivers = driversOnly.filter((u) => u && (u.status === 'active' || u.id === driverFilter));
      if (currentUser.city_id) {
        const beforeCityFilter = filteredDrivers.length;
        filteredDrivers = filteredDrivers.filter((d) => d && d.city_id === currentUser.city_id);
      }
      return filteredDrivers;
    }

    // OWNER DIRECTIVE (Dec 15 2026): a store owner's Routes page is gated to their
    // own stores, so the driver picker lists only drivers who have deliveries at
    // those stores (driver AppUser records often carry no store_ids, so the
    // delivery history is the reliable link) plus anyone assigned to the store.
    if (userHasRole(currentUser, 'store_owner') && !userHasRole(currentUser, 'admin')) {
      const ownerStoreIds = new Set(currentUser.store_ids || []);
      const deliveriesToCheck = allDeliveries?.length > 0 ? allDeliveries : contextDeliveries;
      const driverKeys = new Set();
      (deliveriesToCheck || []).forEach((del) => {
        if (!del || !del.store_id || !ownerStoreIds.has(del.store_id)) return;
        if (del.driver_id) driverKeys.add(del.driver_id);
        if (del.driver_name) driverKeys.add(String(del.driver_name).toLowerCase().trim());
      });
      const filteredDrivers = driversOnly.filter((u) => {
        if (!u || (u.status !== 'active' && u.id !== driverFilter)) return false;
        if (driverKeys.has(u.id) || driverKeys.has(u.user_id) || driverKeys.has(u.appUserId)) return true;
        if (driverKeys.has(String(u.full_name || '').toLowerCase().trim())) return true;
        if (driverKeys.has(String(u.user_name || '').toLowerCase().trim())) return true;
        return (u.store_ids || []).some((sid) => ownerStoreIds.has(sid));
      });
      return filteredDrivers;
    }

    if (userHasRole(currentUser, 'driver') && !userHasRole(currentUser, 'admin')) {
      const filtered = driversOnly.filter((d) => d.id === currentUser.id);
      return filtered;
    }

    return [];
  }, [currentUser, scopedDriverPool, isDriverOverviewMode]);

  useEffect(() => {
    if (!dataLoaded || !hasAccess || isLoadingData) return;


    const params = new URLSearchParams(location.search);
    const driverParam = params.get("driver");
    const statusParam = params.get("status");
    const searchParam = params.get("search");
    const yearParam = params.get("year");
    const monthParam = params.get("month");
    const cityParam = params.get("city");

    // NOTE: dateParam is no longer used in Route Management (only year/month are used in URL)

    // CRITICAL: Route Management only uses year/month in URL (no date param)
    let initialSelectedYear = new Date().getFullYear();
    let initialSelectedMonth = new Date().getMonth();

    if (yearParam) initialSelectedYear = parseInt(yearParam);
    if (monthParam) {
      initialSelectedMonth = parseInt(monthParam) - 1;
    } else {
      // No month param: use current month
      initialSelectedMonth = new Date().getMonth();
    }


    setSelectedYear(initialSelectedYear);
    setSelectedMonth(initialSelectedMonth);

    let initialSelectedCityId = 'all';
    if (userHasRole(currentUser, 'admin')) {
      initialSelectedCityId = cityParam || 'all';
    } else if (userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'driver') || userHasRole(currentUser, 'store_owner')) {
      if (currentUser.city_id) {
        initialSelectedCityId = currentUser.city_id;
      }
    }
    setSelectedCityId(initialSelectedCityId);

    // CRITICAL: Driver Overview doesn't use selectedDate - it shows stats for the entire year/period
    // Route Management: selectedDate is managed by date cards selection effect (auto-selected after data loads)

    let newDriverFilter = globalFilters.getSelectedDriverId() || 'all';

    if (driverParam) {
      newDriverFilter = driverParam;
    } else if (userHasRole(currentUser, 'driver')) {
      const driverUser = (effectiveDrivers || []).find((d) => d.id === newDriverFilter);
      if (driverUser) {
        newDriverFilter = driverUser.id;
      }
    }
    setDriverFilter(newDriverFilter);
    if ((statusParam || 'all') !== statusFilter) setStatusFilter(statusParam || 'all');
    if ((searchParam || '') !== searchTerm) setSearchTerm(searchParam || '');

    const currentDriver = (effectiveDrivers || []).find((d) => d.id === newDriverFilter);
    setActiveDriver(currentDriver || null);
    if (currentDriver && currentDriver.location_tracking_enabled) {
      setIsDriverOnline(true);
    } else {
      setIsDriverOnline(false);
    }

    // CRITICAL: Ensure year/month are always in URL for both modes
    if (!yearParam || !monthParam) {
      const urlParams = new URLSearchParams(location.search);
      if (!yearParam) urlParams.set('year', initialSelectedYear.toString());
      if (!monthParam) urlParams.set('month', (initialSelectedMonth + 1).toString());
      // Remove date param if it exists (should never be in URL)
      urlParams.delete('date');
      navigate(`${location.pathname}?${urlParams.toString()}`, { replace: true });
    }

  }, [location.search, currentUser, dataLoaded, hasAccess, isLoadingData, cities, navigate, location.pathname]);

  // ── PICKED DRIVER'S YEAR BACKFILL (owner report Dec 23 2026) ───────────────
  // "when I view the Route Management page some drivers are still not showing
  //  data". The page holds the selected month plus a rolling ~90-day window, so a
  // retired driver whose last stop was months ago had nothing to show even once
  // they could be picked. Picking a driver now pulls THAT driver's rows for the
  // selected year once per session and merges them (and caches them in IDB).
  const driverBackfillRef = useRef(new Set());
  useEffect(() => {
    if (!driverFilter || driverFilter === 'all' || isDriverOverviewMode || isLoadingData) return;
    if (!allDeliveries || allDeliveries.length === 0) return; // wait for the first load
    const year = Number(selectedYear) || new Date().getFullYear();
    const key = `${driverFilter}|${year}`;
    if (driverBackfillRef.current.has(key)) return;
    const hasRows = allDeliveries.some((d) => d && d.driver_id === driverFilter);
    if (hasRows) { driverBackfillRef.current.add(key); return; }
    driverBackfillRef.current.add(key);
    let cancelled = false;
    (async () => {
      try {
        const { fetchDeliveriesInRange } = await import('../components/deliveries/deliveriesDataLoader');
        const rows = await fetchDeliveriesInRange(`${year}-01-01`, `${year}-12-31`, { driver_id: driverFilter });
        if (cancelled || !rows || rows.length === 0) return;
        const { offlineDB: offlineDBInstance } = await import('../components/utils/offlineDatabase');
        await offlineDBInstance.bulkSave(offlineDBInstance.STORES.DELIVERIES, rows);
        setAllDeliveries((prev) => {
          const byId = new Map((prev || []).map((d) => [d && d.id, d]));
          rows.forEach((d) => { if (d && d.id && !byId.has(d.id)) byId.set(d.id, d); });
          return byId.size > (prev || []).length ? Array.from(byId.values()) : prev;
        });
      } catch (_) { /* backfill is best-effort; the day still reads from the server */ }
    })();
    return () => { cancelled = true; };
  }, [driverFilter, selectedYear, isDriverOverviewMode, isLoadingData, allDeliveries]);

  const driverFilteredDeliveries = useMemo(() => {
    // Route Management mode reads the month's loaded set directly (not
    // effectiveDeliveries) — now the COMPANY-SCOPED set, so the sidebar pick
    // reaches this path too.
    const source = !isDriverOverviewMode ? companyScopedDeliveries : effectiveDeliveries;

    if (!source || !Array.isArray(source)) return [];

    let filtered = source;

    // CRITICAL: For dispatchers, filter to only their assigned stores
    if ((userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'store_owner')) && !userHasRole(currentUser, 'admin')) {
      const dispatcherStoreIds = new Set(currentUser.store_ids || []);
      filtered = source.filter((d) => d && d.store_id && dispatcherStoreIds.has(d.store_id));
    }

    if (driverFilter === 'all') {
      return filtered;
    }

    const selectedDriver = (effectiveDrivers || []).find((d) => d.id === driverFilter || d.appUserId === driverFilter || d.user_id === driverFilter) ||
      (scopedDriverPool || []).find((d) => d.id === driverFilter || d.appUserId === driverFilter || d.user_id === driverFilter);
    if (!selectedDriver) return filtered.filter((d) => d && d.driver_id === driverFilter);

    return filtered.filter((d) =>
    d.driver_id && (d.driver_id === selectedDriver.id || d.driver_id === selectedDriver.appUserId || d.driver_id === selectedDriver.user_id) ||
    !d.driver_id && d.driver_name && (d.driver_name === selectedDriver.full_name || d.driver_name === selectedDriver.user_name)
    );
  }, [companyScopedDeliveries, effectiveDeliveries, effectiveDrivers, scopedDriverPool, driverFilter, isDriverOverviewMode, currentUser]);

  const groupedDeliveries = useMemo(() => {
    // CRITICAL: Group deliveries by date within selected month/year
    if (!driverFilteredDeliveries || driverFilteredDeliveries.length === 0) {
      return {};
    }

    // CRITICAL: For dispatchers, filter to only their assigned stores BEFORE grouping
    let deliveriesToGroup = driverFilteredDeliveries;
    if ((userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'store_owner')) && !userHasRole(currentUser, 'admin')) {
      const dispatcherStoreIds = new Set(currentUser.store_ids || []);
      deliveriesToGroup = driverFilteredDeliveries.filter((d) =>
      d && d.store_id && dispatcherStoreIds.has(d.store_id)
      );
    }

    // Show all dates from loaded data (current month through end of year + any past dates loaded)
    return deliveriesToGroup.reduce((acc, delivery) => {
      if (!delivery || !delivery.delivery_date) {
        return acc;
      }
      const dateKey = delivery.delivery_date.substring(0, 10);
      if (!acc[dateKey]) {
        acc[dateKey] = [];
      }
      acc[dateKey].push(delivery);
      return acc;
    }, {});
  }, [driverFilteredDeliveries, isDriverOverviewMode, selectedYear, selectedMonth, currentUser]);

  const sortedDates = useMemo(() => {
    return Object.keys(groupedDeliveries).sort((a, b) => new Date(b.replace(/-/g, '/')) - new Date(a.replace(/-/g, '/')));
  }, [groupedDeliveries]);

  const selectedDateDeliveries = useMemo(() => {
    if (!selectedDate) return [];
    const dateString = format(selectedDate, 'yyyy-MM-dd');
    return (groupedDeliveries[dateString] || []).filter((d) => !d.isProjected);
  }, [selectedDate, groupedDeliveries]);

  const routeScopedStoreOptions = useMemo(() => getRouteScopedStoreOptions(selectedDateDeliveries, stores), [selectedDateDeliveries, stores]);
  // The Routes driver FILTER is fed the FULL scoped pool (retired accounts
  // included) for an admin or dispatcher only — a driver must still see just
  // themselves — so no driver with history is ever unreachable in the dropdown.
  const canBrowseAllDrivers = userHasRole(currentUser, 'admin') || userHasRole(currentUser, 'dispatcher');
  const driverFilterSource = canBrowseAllDrivers && scopedDriverPool.length > 0 ? scopedDriverPool : effectiveDrivers;
  const driverFilterOptions = useMemo(() => getDriverFilterOptions({ effectiveDrivers: driverFilterSource, effectiveDeliveries, selectedDate, currentUser, driverFilter, includeInactive: canBrowseAllDrivers }), [driverFilterSource, effectiveDeliveries, selectedDate, currentUser, driverFilter, canBrowseAllDrivers]);

  const availableYears = useMemo(() => {
    const years = [...new Set(sortedDates.map((date) => new Date(date.replace(/-/g, '/')).getFullYear()))];
    return years.sort((a, b) => b - a);
  }, [sortedDates]);

  const availableMonths = useMemo(() => {
    const monthsInYear = sortedDates.
    filter((date) => new Date(date.replace(/-/g, '/')).getFullYear() === selectedYear).
    map((date) => new Date(date.replace(/-/g, '/')).getMonth());
    return [...new Set(monthsInYear)].sort((a, b) => b - a);
  }, [sortedDates, selectedYear]);

  const filteredDatesByMonth = useMemo(() => {
    if (!sortedDates) return [];
    // Show all available dates (current month through end of year, plus any past dates in loaded data)
    return sortedDates;
  }, [sortedDates]);

  const dateListWithStats = useMemo(() => {
    const patientMap = new Map((effectivePatients || []).map((p) => [p.id, p]));
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const tomorrow = new Date(today);
    tomorrow.setDate(today.getDate() + 1);

    const todayString = format(today, 'yyyy-MM-dd');
    const tomorrowString = format(tomorrow, 'yyyy-MM-dd');

    const currentYear = now.getFullYear();
    const currentMonth = now.getMonth();
    const isViewingCurrentPeriod = selectedYear === currentYear && selectedMonth === currentMonth;

    const datesSet = new Set(Array.isArray(filteredDatesByMonth) ? filteredDatesByMonth : []);

    filteredDatesByMonth.forEach((date) => datesSet.add(date));

    const sortedAndFilteredDates = Array.from(datesSet).sort((a, b) => new Date(b.replace(/-/g, '/')) - new Date(a.replace(/-/g, '/')));

    return sortedAndFilteredDates.map((date) => {
      const deliveriesOnDate = groupedDeliveries[date] || [];
      const total = deliveriesOnDate.length;
      const isReturnDelivery = (d) => (d.delivery_notes || '').toLowerCase().includes('return') || ((patientMap.get(d.patient_id)?.address) || '').toLowerCase().includes('rtn'), isCountable = (d) => (d.patient_id && d.patient_id !== '') || d.after_hours_pickup === true;
      const failedByStatus = deliveriesOnDate.filter((d) => isCountable(d) && d.status === 'failed').length;
      const completed = deliveriesOnDate.filter((d) => isCountable(d) && ((d.after_hours_pickup === true && ['completed','cancelled'].includes(d.status)) || (d.status === 'completed' && !isReturnDelivery(d) && !d.after_hours_pickup))).length;
      const returned = deliveriesOnDate.filter((d) => isCountable(d) && isReturnDelivery(d)).length;

      const dateObj = new Date(date.replace(/-/g, '/'));
      let displayLabel;
      if (isViewingCurrentPeriod && isSameDay(dateObj, today)) {
        displayLabel = 'Today';
      } else if (isViewingCurrentPeriod && isSameDay(dateObj, tomorrow)) {
        displayLabel = 'Tomorrow';
      } else {
        displayLabel = format(dateObj, 'EEE MMM d');
      }

      return { date, total, completed, failed: failedByStatus, returned, displayLabel, actualDeliveries: deliveriesOnDate.length };
    });
  }, [filteredDatesByMonth, groupedDeliveries, effectivePatients, selectedYear, selectedMonth, refreshKey]);

  useEffect(() => {
    if (prevModeRef.current === null) {
      prevModeRef.current = isDriverOverviewMode;
    }

    if (isDriverOverviewMode || isLoading || isLoadingData) {
      prevModeRef.current = isDriverOverviewMode;
      return;
    }

    const transitionedToRouteManagement = prevModeRef.current === true && isDriverOverviewMode === false;
    prevModeRef.current = isDriverOverviewMode;

    const selectTopDate = (reason) => {
      if (dateListWithStats.length === 0) return;
      const topDate = dateListWithStats[0].date;
      const topDateObj = new Date(topDate.replace(/-/g, '/'));
      topDateObj.setHours(0, 0, 0, 0);
      manualDateSelectionRef.current = false;
      setSelectedDate(topDateObj);
    };

    if (isInitialPageLoadRef.current) {
      selectTopDate('Initial page load - selecting most recent date');
      isInitialPageLoadRef.current = false;
      return;
    }

    if (transitionedToRouteManagement) {
      selectTopDate('Transitioned to Route Management - selecting most recent date');
      return;
    }

    // CRITICAL: Never auto-override a manual date selection (prevents clicks from being ignored)
    if (manualDateSelectionRef.current) return;
    const selectedDateString = selectedDate ? format(selectedDate, 'yyyy-MM-dd') : null;
    const validDateStrings = new Set(dateListWithStats.map((item) => item.date));
    if (!selectedDateString && dateListWithStats.length > 0) { selectTopDate('No date selected, selecting most recent'); return; }
    if (selectedDateString && !validDateStrings.has(selectedDateString) && dateListWithStats.length > 0) { selectTopDate('Selected date no longer valid, auto-selecting most recent'); }
  }, [selectedDate, isDriverOverviewMode, isLoading, isLoadingData, dateListWithStats]);

  useEffect(() => {
    if (isDriverOverviewMode || isLoading || !dateListWithStats.length || !effectiveDrivers.length || !hasAccess || isLoadingData) {
      return;
    }

    if (manualDateSelectionRef.current) {
      return;
    }

    // Skip on initial page load - let the initial date selection effect handle it
    if (isInitialPageLoadRef.current) {
      return;
    }

    const now = new Date();
    const todayString = format(now, 'yyyy-MM-dd');
    const tomorrowString = format(addDays(now, 1), 'yyyy-MM-dd');
    const currentSelectedDateString = selectedDate ? format(selectedDate, 'yyyy-MM-dd') : null;

    const isCurrentlyToday = currentSelectedDateString && isSameDay(new Date(currentSelectedDateString.replace(/-/g, '/')), now);

    if (isCurrentlyToday === false) {
      return;
    }

    const currentHour = now.getHours();

    const todayDeliveriesForActiveDriver = (effectiveDeliveries || []).filter((d) =>
    d.delivery_date === todayString && (d.driver_id && (d.driver_id === activeDriver?.id || d.driver_id === activeDriver?.appUserId) || d.driver_name === activeDriver?.full_name || d.driver_name === activeDriver?.user_name)
    );
    const allTodayCompleteForActiveDriver = todayDeliveriesForActiveDriver.length > 0 &&
    todayDeliveriesForActiveDriver.every((d) => ['completed', 'returned', 'failed', 'cancelled'].includes(d.status));

    const selectedDriverFromFilter = (effectiveDrivers || []).find((d) => d.id === driverFilter);
    const tomorrowHasActualDeliveries = groupedDeliveries[tomorrowString]?.length > 0;

    let targetDateString = null;

    if (currentHour >= 18 && allTodayCompleteForActiveDriver && tomorrowHasActualDeliveries) {
      targetDateString = tomorrowString;
    } else {
      if (isCurrentlyToday || !currentSelectedDateString) {
        const todayStats = dateListWithStats.find((d) => d.date === todayString);
        if (todayStats) {
          targetDateString = todayString;
        } else {
          targetDateString = dateListWithStats[0]?.date;
        }
      }
    }

    if (targetDateString && currentSelectedDateString !== targetDateString) {
      const [year, month, day] = targetDateString.split('-').map(Number);
      const newDate = new Date(year, month - 1, day);
      setSelectedDate(newDate);
      updateUrl({ date: targetDateString });
    }

  }, [
  dateListWithStats,
  driverFilter,
  effectiveDeliveries,
  effectiveDrivers,
  isDriverOverviewMode,
  isLoading,
  selectedDate,
  updateUrl,
  setSelectedDate,
  activeDriver,
  hasAccess,
  groupedDeliveries,
  isLoadingData]
  );

  const filteredAndSortedDeliveries = useMemo(() => applyRouteToolbarFilters({
    selectedDateDeliveries,
    storeFilter,
    statusFilter,
    searchTerm,
    effectivePatients,
    stores,
    sortDeliveriesByTime
  }), [selectedDateDeliveries, storeFilter, statusFilter, searchTerm, effectivePatients, stores, sortDeliveriesByTime]);

  // Filter date cards based on search term (search across all available dates).
  // Owner spec Nov 13 2026: the cards must survive the SAME matches the stop
  // list uses — patient notes, delivery notes, COD amounts and the COD/tender
  // keywords — so a COD search lights up every date that carries one.
  const filteredDatesBySearch = useMemo(() => {
    const matcher = createRouteSearchMatcher(searchTerm, effectivePatients, stores);
    if (!matcher) {
      return dateListWithStats;
    }

    const deliveriesByDate = new Map();
    (driverFilteredDeliveries || []).forEach((d) => {
      if (!d?.delivery_date) return;
      const bucket = deliveriesByDate.get(d.delivery_date);
      if (bucket) bucket.push(d);
      else deliveriesByDate.set(d.delivery_date, [d]);
    });

    return dateListWithStats.filter((dateItem) => (deliveriesByDate.get(dateItem.date) || []).some(matcher));
  }, [searchTerm, dateListWithStats, driverFilteredDeliveries, effectivePatients, stores]);

  // Dates the Route Date cards are allowed to show while a search is active.
  const searchVisibleDates = useMemo(() => {
    if (!searchTerm) return null;
    return new Set(filteredDatesBySearch.map((item) => item.date));
  }, [searchTerm, filteredDatesBySearch]);

  // While searching, if the selected date has no matches but other dates do,
  // jump to the most recent matching date so the stop list isn't empty.
  useEffect(() => {
    if (!searchTerm || isLoading || isLoadingData) return;
    if (filteredDatesBySearch.length === 0) return;
    const currentDateStr = selectedDate ? format(selectedDate, 'yyyy-MM-dd') : null;
    if (currentDateStr && filteredDatesBySearch.some((item) => item.date === currentDateStr)) return;
    const targetDate = filteredDatesBySearch[0]?.date;
    if (!targetDate) return;
    const [y, m, d] = targetDate.split('-').map(Number);
    setSelectedDate(new Date(y, m - 1, d));
    updateUrl({ date: targetDate });
  }, [searchTerm, filteredDatesBySearch, selectedDate, setSelectedDate, updateUrl, isLoading, isLoadingData]);

  const createDriverPickupStops = useCallback(async (driver, deliveryDate) => {
    try {
      const driverName = driver.full_name;
      const driverId = driver.id;
      const appUserId = driver.appUserId;

      const driverStores = (stores || []).filter((store) => {
        const deliveryDateObj = new Date(deliveryDate);
        const dayOfWeek = deliveryDateObj.getDay();

        if (dayOfWeek === 6) {
          return store.saturday_am_enabled && store.saturday_am_start && (store.driver_saturday_am_id === driverId || store.driver_saturday_am_id === appUserId || store.driver_saturday_am === driverName) ||
          store.saturday_pm_enabled && store.saturday_pm_start && (store.driver_saturday_pm_id === driverId || store.driver_saturday_pm_id === appUserId || store.driver_saturday_pm === driverName);
        } else if (dayOfWeek === 0) {
          return store.sunday_am_enabled && store.sunday_am_start && (store.sunday_am_driver_id === driverId || store.sunday_am_driver_id === appUserId || store.sunday_am_driver === driverName) ||
          store.sunday_pm_enabled && store.sunday_pm_start && (store.sunday_pm_driver_id === driverId || store.sunday_pm_driver_id === appUserId || store.sunday_pm_driver === driverName);
        } else {
          return store.weekday_am_enabled && store.weekday_am_start && (store.weekday_am_driver_id === driverId || store.weekday_am_driver_id === appUserId || store.weekday_am_driver === driverName) ||
          store.weekday_pm_enabled && store.weekday_pm_start && (store.weekday_pm_driver_id === driverId || store.weekday_pm_driver_id === appUserId || store.weekday_pm_driver === driverName);
        }
      });

      const storesWithTimes = driverStores.map(async ({ ...store }) => {
        const deliveryDateObj = new Date(deliveryDate);
        const dayOfWeek = deliveryDateObj.getDay();
        let earliestStorePickupTime = null;
        let earliestStorePickupEndTime = null;

        if (dayOfWeek === 6) {
          if (store.saturday_am_enabled && store.saturday_am_start && (store.driver_saturday_am_id === driverId || store.driver_saturday_am_id === appUserId || store.driver_saturday_am === driverName)) {
            earliestStorePickupTime = store.saturday_am_start;
            earliestStorePickupEndTime = addMinutesToTime(earliestStorePickupTime, 60);
          }
          if (store.saturday_pm_enabled && store.saturday_pm_start && (store.driver_saturday_pm_id === driverId || store.driver_saturday_pm_id === appUserId || store.driver_saturday_pm === driverName)) {
            const pmStart = store.saturday_pm_start || '13:00';
            if (!earliestStorePickupTime || pmStart < earliestStorePickupTime) {
              earliestStorePickupTime = pmStart;
              earliestStorePickupEndTime = addMinutesToTime(pmStart, 60);
            }
          }
        } else if (dayOfWeek === 0) {
          if (store.sunday_am_enabled && store.sunday_am_start && (store.sunday_am_driver_id === driverId || store.sunday_am_driver_id === appUserId || store.sunday_am_driver === driverName)) {
            earliestStorePickupTime = store.sunday_am_start;
            earliestStorePickupEndTime = addMinutesToTime(earliestStorePickupTime, 60);
          }
          if (store.sunday_pm_enabled && store.sunday_pm_start && (store.sunday_pm_driver_id === driverId || store.sunday_pm_driver_id === appUserId || store.sunday_pm_driver === driverName)) {
            const pmStart = store.sunday_pm_start || '13:00';
            if (!earliestStorePickupTime || pmStart < earliestStorePickupTime) {
              earliestStorePickupTime = pmStart;
              earliestStorePickupEndTime = addMinutesToTime(pmStart, 60);
            }
          }
        } else {
          if (store.weekday_am_enabled && store.weekday_am_start && (store.weekday_am_driver_id === driverId || store.weekday_am_driver_id === appUserId || store.weekday_am_driver === driverName)) {
            earliestStorePickupTime = store.weekday_am_start;
            earliestStorePickupEndTime = addMinutesToTime(earliestStorePickupTime, 60);
          }
          if (store.weekday_pm_enabled && store.weekday_pm_start && (store.weekday_pm_driver_id === driverId || store.weekday_pm_driver_id === appUserId || store.weekday_pm_driver === driverName)) {
            const pmStart = store.weekday_pm_start || '13:00';
            if (!earliestStorePickupTime || pmStart < earliestStorePickupTime) {
              earliestStorePickupTime = pmStart;
              earliestStorePickupEndTime = addMinutesToTime(pmStart, 60);
            }
          }
        }
        return { store, pickupTime: earliestStorePickupTime, pickupEndTime: earliestStorePickupEndTime };
      });

      const resolvedStoresWithTimes = (await Promise.all(storesWithTimes)).filter((s) => s.pickupTime);

      resolvedStoresWithTimes.sort((a, b) => (a.pickupTime || '').localeCompare(b.pickupTime || ''));

      const pickupPromises = resolvedStoresWithTimes.map(async ({ store, pickupTime, pickupEndTime }, storeIndex) => {
        const storeAbbr = store.abbreviation || 'XX';
        const baseTrackingNumber = storeIndex * 20;
        const pickupTrackingNumber = `${storeAbbr}${String(baseTrackingNumber).padStart(2, '0')}`;

        const allCurrentDeliveries = await getData('Delivery');
        const pickupExists = (allCurrentDeliveries || []).some((d) =>
        d.delivery_date === deliveryDate && (
        d.driver_id && (d.driver_id === driverId || d.driver_id === appUserId) || !d.driver_id && d.driver_name === driverName) &&
        d.store_id === store.id &&
        d.patient_id === null
        );

        if (!pickupExists) {
          const pickupPayload = {
            store_id: store.id,
            delivery_date: deliveryDate,
            status: 'pending',
            driver_name: driverName,
            driver_id: driverId,
            tracking_number: pickupTrackingNumber,
            delivery_notes: `Store Pickup for ${store.name}`,
            delivery_address: store.address,
            delivery_time_start: pickupTime,
            delivery_time_end: pickupEndTime,
            stop_order: 1
          };

          // Identity guard (owner report Nov 14 2026): pickups created here were
          // reaching the database with a BLANK company_id because this path
          // writes straight to the entity and never went through the
          // createDeliveryLocal / createDelivery stamping.
          await base44.entities.Delivery.create(ensureDeliveryIdentity(pickupPayload));
          await invalidate('Delivery');
        }
      });

      await Promise.all(pickupPromises);
    } catch (error) {
      console.error("Error creating driver pickup stops:", error);
    }
  }, [stores]);

  const calculateOptimalTimeWindow = useCallback((patient, store, existingDeliveriesForDriver, deliveryDate) => {
    if (patient?.time_window_start && patient?.time_window_end) {
      return {
        delivery_time_start: patient.time_window_start,
        delivery_time_end: patient.time_window_end
      };
    }

    const deliveryDateObj = new Date(deliveryDate);
    const dayOfWeek = deliveryDateObj.getDay();

    let earliestStorePickupTime = null;
    let earliestStorePickupEndTime = null;

    if (store) {
      if (dayOfWeek === 6) {
        if (store.saturday_am_enabled && store.saturday_am_start) {
          earliestStorePickupTime = store.saturday_am_start;
          earliestStorePickupEndTime = addMinutesToTime(earliestStorePickupTime, 60);
        }
        if (store.saturday_pm_enabled && store.saturday_pm_start) {
          const pmStart = store.saturday_pm_start || '13:00';
          if (!earliestStorePickupTime || pmStart < earliestStorePickupTime) {
            earliestStorePickupTime = pmStart;
            earliestStorePickupEndTime = addMinutesToTime(pmStart, 60);
          }
        }
      } else if (dayOfWeek === 0) {
        if (store.sunday_am_enabled && store.sunday_am_start) {
          earliestStorePickupTime = store.sunday_am_start;
          earliestStorePickupEndTime = addMinutesToTime(earliestStorePickupTime, 60);
        }
        if (store.sunday_pm_enabled && store.sunday_pm_start) {
          const pmStart = store.sunday_pm_start || '13:00';
          if (!earliestStorePickupTime || pmStart < earliestStorePickupTime) {
            earliestStorePickupTime = pmStart;
            earliestStorePickupEndTime = addMinutesToTime(pmStart, 60);
          }
        }
      } else {
        if (store.weekday_am_enabled && store.weekday_am_start) {
          earliestStorePickupTime = store.weekday_am_start;
          earliestStorePickupEndTime = addMinutesToTime(earliestStorePickupTime, 60);
        }
        if (store.weekday_pm_enabled && store.weekday_pm_start) {
          const pmStart = store.weekday_pm_start || '13:00';
          if (!earliestStorePickupTime || pmStart < earliestStorePickupTime) {
            earliestStorePickupTime = pmStart;
            earliestStorePickupEndTime = addMinutesToTime(pmStart, 60);
          }
        }
      }
    }

    if (!earliestStorePickupTime) {
      earliestStorePickupTime = '09:00';
      earliestStorePickupEndTime = '10:00';
    }

    const defaultDeliveryStartTime = addMinutesToTime(earliestStorePickupEndTime, 5);

    return {
      delivery_time_start: defaultDeliveryStartTime,
      delivery_time_end: patient?.time_window_end || null
    };
  }, []);

  const optimizeRouteOrder = useCallback(async (storeId, deliveryDate, driver) => {
    const allDeliveriesRaw = await getData('Delivery');
    const driverName = driver.full_name;
    const driverId = driver.id;
    const appUserId = driver.appUserId;

    const store = (stores || []).find((s) => s.id === storeId);
    if (!store) return;

    const storeAbbr = store.abbreviation || 'XX';

    const routeDeliveries = (allDeliveriesRaw || []).filter((d) =>
    d.store_id === storeId &&
    d.delivery_date === deliveryDate && (
    d.driver_id && (d.driver_id === driverId || d.driver_id === appUserId) || !d.driver_id && d.driver_name === driverName) &&
    d.status === 'pending'
    );

    let pickupDelivery = routeDeliveries.find((d) => d.patient_id === null);
    let patientDeliveries = routeDeliveries.filter((d) => d.patient_id !== null);

    const pickupTrackingBase = pickupDelivery ? pickupDelivery.tracking_number : `${storeAbbr}00`;

    patientDeliveries.sort((a, b) => (a.stop_order ?? Infinity) - (b.stop_order ?? Infinity));

    const updates = [];

    if (pickupDelivery) {
      if (pickupDelivery.stop_order !== 1 || pickupDelivery.tracking_number !== pickupTrackingBase) {
        updates.push(base44.entities.Delivery.update(pickupDelivery.id, { stop_order: 1, tracking_number: pickupTrackingBase }));
      }
    }

    let baseNum = 0;
    const baseNumMatch = pickupTrackingBase.match(/\D*(\d+)$/);
    if (baseNumMatch && baseNumMatch[1]) {
      baseNum = parseInt(baseNumMatch[1]);
    }

    patientDeliveries.forEach((delivery, index) => {
      const newStopOrder = (pickupDelivery ? 1 : 0) + index + 1;
      const newTrackingNumber = `${storeAbbr}${String(baseNum + index + 1).padStart(3, '0')}`;

      if (delivery.stop_order !== newStopOrder || delivery.tracking_number !== newTrackingNumber) {
        updates.push(base44.entities.Delivery.update(delivery.id, { stop_order: newStopOrder, tracking_number: newTrackingNumber }));
      }
    });

    if (updates.length > 0) {
      await Promise.all(updates);
      await invalidate('Delivery');
    }
  }, [allPatients, stores]);

  const handleSaveDelivery = useCallback(async (deliveryData) => {

    try {
      if (deliveryData._isBatchSave && deliveryData._stagedDeliveries) {

        const stagedDeliveries = deliveryData._stagedDeliveries;

        for (const staged of stagedDeliveries) {
          const patient = staged.patient_id ? (allPatients || []).find((p) => p && p.id === staged.patient_id) : null;
          const store = (stores || []).find((s) => s && s.id === staged.store_id);

          if (!store) {
            console.warn('⚠️ Skipping staged delivery - store not found:', staged.store_id);
            continue;
          }

          let actualDriver = null;
          if (staged.driver_id && staged.driver_id !== 'unassigned') {
            actualDriver = allUsers.find((u) => u.id === staged.driver_id);
          }

          let dispatcher_id = null;
          if (store.dispatcher_id) {
            dispatcher_id = store.dispatcher_id;
          } else if (store.dispatcher_name) {
            const dispatcher = allUsers.find((u) => {
              const userName = (u.user_name || u.full_name || '').toLowerCase().trim();
              const dispatcherName = store.dispatcher_name.toLowerCase().trim();
              return userName === dispatcherName;
            });
            if (dispatcher) {
              dispatcher_id = dispatcher.id;
            }
          }

          if (actualDriver) {
            const allCurrentDeliveries = await getData('Delivery');
            const hasPickupForStore = (allCurrentDeliveries || []).some((d) =>
            d.store_id === store.id &&
            d.patient_id === null &&
            d.delivery_date === staged.delivery_date && (
            d.driver_id === actualDriver.id || d.driver_name === actualDriver.full_name)
            );

            if (!hasPickupForStore) {
              await createDriverPickupStops(actualDriver, staged.delivery_date);
            }
          }

          const timeWindows = patient ?
          calculateOptimalTimeWindow(patient, store, [], staged.delivery_date) :
          { delivery_time_start: staged.time_window_start || '09:00', delivery_time_end: staged.time_window_end || null };

          const finalDeliveryData = {
            ...staged,
            delivery_time_start: staged.delivery_time_start || timeWindows.delivery_time_start,
            delivery_time_end: staged.delivery_time_end || timeWindows.delivery_time_end || null,
            store_id: store.id,
            dispatcher_id: dispatcher_id,
            driver_id: actualDriver?.id || null,
            driver_name: actualDriver ? getDriverNameForStorage(actualDriver) : '',
            tracking_number: 'temp',
            stop_order: 9999
          };

          delete finalDeliveryData._tempId;
          delete finalDeliveryData.store_name;
          delete finalDeliveryData.store_abbreviation;
          delete finalDeliveryData.distanceFromStore;
          delete finalDeliveryData.delivery_address;

          // Identity guard: staged stops arrive without a company_id, so the
          // blank used to land in the database. Stamp before the write.
          await base44.entities.Delivery.create(ensureDeliveryIdentity(finalDeliveryData));

          if (actualDriver) {
            await optimizeRouteOrder(store.id, staged.delivery_date, actualDriver);
          }
        }

        await invalidate('Delivery');
        const freshDeliveries = await base44.entities.Delivery.list('-created_date');
        setAllDeliveries(freshDeliveries || []);
        setShowDeliveryForm(false);
        setEditingDelivery(null);

        return;
      }

      const isEditing = !!editingDelivery;

      if (deliveryData._storeUpdates) {
        await base44.entities.Store.update(deliveryData._storeUpdates.id, { phone: deliveryData._storeUpdates.phone });
        await invalidate('Store');
        delete deliveryData._storeUpdates;
      }

      if (deliveryData._patientUpdates) {
        await base44.entities.Patient.update(deliveryData._patientUpdates.id, deliveryData._patientUpdates);
        await invalidate('Patient');
        delete deliveryData._patientUpdates;
      }

      let actualDriver = null;
      if (deliveryData.driver_id && deliveryData.driver_id !== 'unassigned') {
        actualDriver = allUsers.find((u) => u.id === deliveryData.driver_id);
        if (actualDriver) {
          deliveryData.driver_id = actualDriver.id;
          deliveryData.driver_name = getDriverNameForStorage(actualDriver);
        } else {
          deliveryData.driver_id = null;
          deliveryData.driver_name = '';
        }
      } else {
        deliveryData.driver_id = null;
        deliveryData.driver_name = '';
      }

      if (deliveryData.store_id && stores) {
        const selectedStore = stores.find((s) => s.id === deliveryData.store_id);
        if (selectedStore) {
          if (selectedStore.dispatcher_id) {
            deliveryData.dispatcher_id = selectedStore.dispatcher_id;
          } else if (selectedStore.dispatcher_name) {
            console.warn('⚠️ [Deliveries] Store has dispatcher_name but no dispatcher_id, falling back to name lookup');
            const dispatcher = allUsers.find((u) => {
              const userName = (u.user_name || u.full_name || '').toLowerCase().trim();
              const dispatcherName = selectedStore.dispatcher_name.toLowerCase().trim();
              return userName === dispatcherName;
            });
            if (dispatcher) {
              deliveryData.dispatcher_id = dispatcher.id;
            } else {
              deliveryData.dispatcher_id = null;
              console.warn('⚠️ [Deliveries] No dispatcher found for name:', selectedStore.dispatcher_name);
            }
          } else {
            deliveryData.dispatcher_id = null;
          }
        } else {
          deliveryData.dispatcher_id = null;
        }
      } else {
        deliveryData.dispatcher_id = null;
      }

      if (isEditing) {
        await base44.entities.Delivery.update(editingDelivery.id, deliveryData);
        await invalidate('Delivery');
      } else {
        const patient = (allPatients || []).find((p) => p && p.id === deliveryData.patient_id);
        if (!patient) throw new Error("Selected patient could not be found.");
        const store = (stores || []).find((s) => s && s.id === patient.store_id);
        if (!store) throw new Error("Patient's assigned store could not be found. Please check patient data.");

        const allCurrentDeliveries = await getData('Delivery');
        const existingDeliveriesForDriver = (allCurrentDeliveries || []).filter((d) =>
        (actualDriver && (d.driver_id === actualDriver.id || d.driver_id === actualDriver.appUserId) || !d.driver_id && actualDriver && d.driver_name === actualDriver.full_name) &&
        d.delivery_date === deliveryData.delivery_date
        );

        if (actualDriver) {
          const hasPickupForStore = existingDeliveriesForDriver.some((d) =>
          d.store_id === store.id && d.patient_id === null
          );

          if (!hasPickupForStore) {
            await createDriverPickupStops(actualDriver, deliveryData.delivery_date);
          }
        }

        const timeWindows = calculateOptimalTimeWindow(patient, store, existingDeliveriesForDriver, deliveryData.delivery_date);
        const finalDeliveryData = {
          ...deliveryData,
          delivery_time_start: deliveryData.delivery_time_start || timeWindows.delivery_time_start,
          delivery_time_end: deliveryData.delivery_time_end || timeWindows.delivery_time_end || null,
          store_id: store.id,
          tracking_number: 'temp',
          stop_order: 9999
        };

        // Identity guard: same blank-company_id leak on the single-stop path.
        await base44.entities.Delivery.create(ensureDeliveryIdentity(finalDeliveryData));
        await invalidate('Delivery');

        if (actualDriver) {
          await optimizeRouteOrder(store.id, deliveryData.delivery_date, actualDriver);
        }
      }

      const freshDeliveries = await base44.entities.Delivery.list('-created_date');
      setAllDeliveries(freshDeliveries || []);

      setShowDeliveryForm(false);
      setEditingDelivery(null);

    } catch (error) {
      console.error("Error saving delivery:", error);
      alert(`Failed to save delivery: ${error.message}`);
    }
  }, [editingDelivery, allPatients, stores, setShowDeliveryForm, setEditingDelivery, createDriverPickupStops, calculateOptimalTimeWindow, optimizeRouteOrder, effectiveDrivers, setAllDeliveries, allUsers]);

  const handleImportComplete = useCallback(async () => {

    try {


      invalidate('Delivery');
      invalidate('Patient');
      invalidate('Store');
      invalidate('User');
      invalidate('AppUser');
      invalidate('City');


      await new Promise((resolve) => setTimeout(resolve, 100));

      const [freshDeliveries, freshPatients, freshStores, freshAppUsers, freshCities] = await Promise.all([
      getData('Delivery', '-delivery_date', null, true),
      getData('Patient', 'full_name', null, true),
      getData('Store', '-created_date', null, true),
      getData('AppUser', '-created_date', null, true),
      getData('City', '-created_date', null, true)]
      );


      if (isMounted.current) {
        setAllDeliveries(freshDeliveries || []);
        setAllPatients(freshPatients || []);
        setStores(freshStores || []);
        setCities(freshCities || []);

        let allAuthUsers = [];
        if (currentUser?.role === 'admin' || isAppOwner(currentUser)) {
          const usersData = await getData('User', '-created_date', null, true);
          allAuthUsers = (usersData || []).filter((u) => u.role === 'admin' || u.role === 'user');
        }

        let mergedUsers = [];
        if (allAuthUsers.length > 0) {
          mergedUsers = allAuthUsers.map((authUser) => {
            const appUser = (freshAppUsers || []).find((au) => au.user_id === authUser.id);
            if (appUser) {
              return {
                ...authUser,
                ...appUser,
                id: authUser.id,
                appUserId: appUser.id,
                user_name: appUser.user_name || authUser.full_name,
                app_roles: appUser.app_roles || ['driver'],
                display_name: appUser.user_name || authUser.full_name,
                first_name: authUser.full_name.split(' ')[0]
              };
            }
            return {
              ...authUser,
              user_name: authUser.full_name,
              app_roles: ['driver'],
              display_name: authUser.full_name,
              first_name: authUser.full_name.split(' ')[0]
            };
          });
        } else {
          mergedUsers = (freshAppUsers || []).map((appUser) => {
            return {
              id: appUser.user_id,
              appUserId: appUser.id,
              email: `${appUser.user_name}@unknown.com`,
              full_name: appUser.user_name,
              role: 'user',
              ...appUser,
              user_name: appUser.user_name,
              app_roles: appUser.app_roles || ['driver'],
              display_name: appUser.user_name,
              first_name: appUser.user_name ? appUser.user_name.split(' ')[0] : ''
            };
          });
        }

        mergedUsers = mergedUsers.filter((u) => {
          const userNameLower = (u.user_name || '').toLowerCase();
          const storePatterns = [
          '.shoppers',
          'shoppers.',
          '.pharmacy',
          'pharmacy.',
          'rite.choice',
          'rite-choice',
          'ritechoice'];

          const isStoreAccount = storePatterns.some((pattern) => userNameLower.includes(pattern));
          if (isStoreAccount) return false;

          const matchesStoreName = (freshStores || []).some((store) => {
            const storeName = (store.name || '').toLowerCase();
            const storeAbbr = (store.abbreviation || '').toLowerCase();
            return userNameLower === storeName || userNameLower === storeAbbr;
          });
          return !matchesStoreName;
        });

        mergedUsers = mergedUsers.filter((u) => {
          const roles = Array.isArray(u.app_roles) ? u.app_roles : u.app_role ? [u.app_role] : [];
          const hasRole = roles.some((r) => r === 'driver' || r === 'admin' || r === 'dispatcher');
          const statusOk = isDriverOverviewMode ? u.status === 'active' || u.status === 'inactive' : u.status === 'active';
          return hasRole && statusOk;
        });

        setAllUsers(sortUsers(mergedUsers));

        setRefreshKey((k) => k + 1);

      }

    } catch (error) {
      console.error('❌ [Deliveries] Error during post-import refresh:', error);
      alert('Import completed but there was an error refreshing the display. Please refresh the page.');
    }
  }, [currentUser, isDriverOverviewMode, isMounted]);

  const handleEditDelivery = useCallback((delivery) => {
    setEditingDelivery(delivery);
    setShowDeliveryForm(true);
  }, [setEditingDelivery, setShowDeliveryForm]);

  const handleEditPatient = useCallback((patientId) => {
    const patientToEdit = (allPatients || []).find((p) => p && p.id === patientId);
    if (patientToEdit) {
      setEditingPatient(patientToEdit);
      alert(`Edit Patient: ${patientToEdit.full_name} (ID: ${patientToEdit.id}) - Form not yet implemented.`);
    }
  }, [allPatients]);

  const handleStatusUpdate = useCallback(async (deliveryId, newStatus) => {
    try {
      const delivery = (effectiveDeliveries || []).find((d) => d.id === deliveryId);
      if (!delivery) return;

      const updateData = { status: newStatus };

      const finishedStatuses = ['completed', 'failed', 'cancelled'];
      const isFinishing = finishedStatuses.includes(newStatus);
      const wasFinished = finishedStatuses.includes(delivery.status);

      const todayString = format(new Date(), 'yyyy-MM-dd');
      const isToday = delivery.delivery_date === todayString;

      if (isFinishing && isToday && !delivery.actual_delivery_time) {
        const now = new Date();
        if (now && typeof now.toISOString === 'function') {
          updateData.actual_delivery_time = now.toISOString();
        }
      }

      if (wasFinished && !isFinishing) {
        updateData.actual_delivery_time = null;
      }

      await updateDeliveryLocal(deliveryId, updateData);

      if (newStatus === 'completed' && delivery.patient_id) {
        const { updatePatientLocal } = await import('../components/utils/offlineMutations');
        await updatePatientLocal(delivery.patient_id, {
          last_delivery_date: delivery.delivery_date
        });
        await invalidate('Patient');
      }

      setAllDeliveries((prev) =>
      prev.map((d) => d.id === deliveryId ? { ...d, ...updateData, updated_date: new Date().toISOString() } : d)
      );

      invalidate('Delivery');

      const isPickup = delivery.patient_id === null;
      if (isPickup && newStatus === 'en_route') {
        const relatedDeliveries = (effectiveDeliveries || []).filter((d) =>
        d && d.store_id === delivery.store_id &&
        d.delivery_date === delivery.delivery_date &&
        d.driver_name === delivery.driver_name &&
        d.patient_id &&
        d.status === 'pending'
        );

        const updatePromises = relatedDeliveries.map((d) =>
        updateDeliveryLocal(d.id, { status: 'in_transit' })
        );
        await Promise.all(updatePromises);

        setAllDeliveries((prev) =>
        prev.map((d) => {
          const updated = relatedDeliveries.find((rd) => rd.id === d.id);
          return updated ? { ...d, status: 'in_transit', updated_date: new Date().toISOString() } : d;
        })
        );
      }

    } catch (error) {
      console.error('Error updating delivery status:', error);
    }
  }, [effectiveDeliveries, setAllDeliveries]);

  const handleNotesUpdate = useCallback(async (deliveryId, newNotes) => {
    try {
      await updateDeliveryLocal(deliveryId, { delivery_notes: newNotes });
      setAllDeliveries((prev) =>
      prev.map((d) => d.id === deliveryId ? { ...d, delivery_notes: newNotes, updated_date: new Date().toISOString() } : d)
      );
      invalidate('Delivery');
    } catch (error) {
      console.error("Error updating delivery notes:", error);
      alert("Failed to update delivery notes.");
    }
  }, [setAllDeliveries]);

  const handleCODUpdate = useCallback(async (deliveryId, requiresCod) => {
    try {
      await updateDeliveryLocal(deliveryId, { requires_cod: requiresCod });
      setAllDeliveries((prev) =>
      prev.map((d) => d.id === deliveryId ? { ...d, requires_cod: requiresCod, updated_date: new Date().toISOString() } : d)
      );
      invalidate('Delivery');
    } catch (error) {
      console.error("Error updating COD status:", error);
      alert("Failed to update COD status.");
    }
  }, [setAllDeliveries]);

  const handleRestartDelivery = useCallback(async (deliveryId) => {
    if (!confirm('Are you sure you want to retry this delivery? It will be marked as pending.')) return;
    try {
      await updateDeliveryLocal(deliveryId, { status: 'pending', actual_delivery_time: null });
      setAllDeliveries((prev) =>
      prev.map((d) => d.id === deliveryId ? { ...d, status: 'pending', actual_delivery_time: null, updated_date: new Date().toISOString() } : d)
      );
      invalidate('Delivery');
    } catch (error) {
      console.error("Error retrying delivery:", error);
      alert("Failed to retry delivery.");
    }
  }, [setAllDeliveries]);

  const handleReturn = useCallback(async (deliveryId) => {
    if (!confirm('Are you sure you want to mark this delivery for return? It will be marked as returned and completed.')) return;
    try {
      const now = new Date();
      const updateData = {
        status: 'returned',
        actual_delivery_time: now.toISOString()
      };
      await updateDeliveryLocal(deliveryId, updateData);
      setAllDeliveries((prev) =>
      prev.map((d) => d.id === deliveryId ? { ...d, ...updateData, updated_date: new Date().toISOString() } : d)
      );
      invalidate('Delivery');
    } catch (error) {
      console.error("Error returning delivery:", error);
      alert("Failed to mark delivery for return.");
    }
  }, [setAllDeliveries]);

  const handleDeleteDelivery = useCallback(async (deliveryId) => {
    try {
      await deleteDeliveryWithPolylineRefresh({
        deliveryId,
        deliveries: allDeliveries,
        setAllDeliveries
      });
    } catch (error) {
      console.error("Error deleting delivery:", error);
      alert("Failed to delete delivery.");
      await loadData(true);
    }
  }, [allDeliveries, loadData]);

  const handleMapView = useCallback(() => {
    setShowRouteMap(true);
  }, [setShowRouteMap]);

  const driverOverviewStats = useMemo(() => {
    if (isDriverOverviewMode || !activeDriver) return null;

    const driverDeliveriesForSelectedDate = (selectedDateDeliveries || []).filter(
      (d) =>
      d.driver_id && (d.driver_id === activeDriver.id || d.driver_id === activeDriver.appUserId) ||
      !d.driver_id && d.driver_name && (d.driver_name === activeDriver.full_name || d.driver_name === activeDriver.user_name)
    );

    const totalStops = driverDeliveriesForSelectedDate.length;

    // Helper to check if delivery is a return (by notes or address)
    const isReturnDelivery = (d) => {
      const patient = (effectivePatients || []).find((p) => p.id === d.patient_id);
      const notesReturn = (d.delivery_notes || '').toLowerCase().includes('return');
      const addressReturn = patient && (patient.address || '').toLowerCase().includes('rtn');
      return notesReturn || addressReturn;
    };

    // Completed should NOT include failed, returned, or cancelled statuses
    const completed = driverDeliveriesForSelectedDate.filter((d) =>
    d.status === 'completed' &&
    !['failed', 'returned', 'cancelled'].includes(d.status) &&
    !isReturnDelivery(d)
    ).length;

    const returned = driverDeliveriesForSelectedDate.filter((d) => isReturnDelivery(d)).length;

    const failed = driverDeliveriesForSelectedDate.filter((d) => d.status === 'failed').length;

    return { totalStops, completed, failed, returned };
  }, [isDriverOverviewMode, selectedDateDeliveries, activeDriver, effectivePatients]);

  const [statCardBaseWidth, setStatCardBaseWidth] = React.useState(0);
  const handleStatMeasure = React.useCallback((w) => {
    setStatCardBaseWidth((prev) => w > prev ? w : prev);
  }, []);

  const activeDriverDeliveries = React.useMemo(() => {
    if (!activeDriver || !selectedDateDeliveries || !Array.isArray(selectedDateDeliveries)) return [];
    return selectedDateDeliveries.filter((d) =>
    d?.driver_id && (d.driver_id === activeDriver.id || d.driver_id === activeDriver.appUserId) ||
    !d?.driver_id && d?.driver_name && (d.driver_name === activeDriver.user_name || d.driver_name === activeDriver.full_name)
    );
  }, [selectedDateDeliveries, activeDriver]);

  const projectedRoutes = useProjectedRoutes({ activeDriver, activeDriverDeliveries, stores, effectivePatients, allPatients, selectedDate });

  // Real-time WebSocket subscription — updates UI state AND offline DB on every event
  useDeliveryRealtimeSync({ isMountedRef: isMounted, setAllDeliveries, setAllPatients });

  // Projected routes logic moved to useProjectedRoutes hook above

  const handleYearChange = useCallback((year) => {
    manualDateSelectionRef.current = false;
    const newYear = parseInt(year);
    setSelectedYear(newYear);
    updateUrl({ year: newYear, month: selectedMonth + 1 });
  }, [selectedMonth, updateUrl]);

  const handleMonthChange = useCallback((month) => {
    manualDateSelectionRef.current = false;
    const newMonth = parseInt(month);
    setSelectedMonth(newMonth);
    updateUrl({ year: selectedYear, month: newMonth + 1 });
  }, [selectedYear, updateUrl]);

  const handleDateSelect = useCallback((dateString) => {
    if (!dateString) return;
    try {
      const [year, month, day] = dateString.split('-').map(Number);
      if (isNaN(year) || isNaN(month) || isNaN(day)) return;
      const dateObj = new Date(year, month - 1, day);
      dateObj.setHours(0, 0, 0, 0);
      if (isNaN(dateObj.getTime())) return;
      manualDateSelectionRef.current = true;
      setSelectedDate(dateObj);
      if (year !== selectedYear || month - 1 !== selectedMonth) {
        setSelectedYear(year);
        setSelectedMonth(month - 1);
        updateUrl({ year: year.toString(), month: month.toString() });
      }
    } catch (error) {
      console.error('[handleDateSelect] Error:', error);
    }
  }, [selectedYear, selectedMonth, updateUrl]);

  const handleSearchChange = useMemo(() => debounce((value) => {
    setSearchTerm(value);
  }, 100), []);

  const handleDriverChange = useCallback((driverId) => {
    try {
      manualDateSelectionRef.current = false;
      setDriverFilter(driverId);
      setStoreFilter('all');
      updateUrl({
        driver: driverId,
        year: (selectedYear || new Date().getFullYear()).toString(),
        month: ((selectedMonth ?? new Date().getMonth()) + 1).toString()
      });
    } catch (error) {
      console.error('[handleDriverChange] Error:', error);
    }
  }, [updateUrl, selectedYear, selectedMonth]);

  const handleStoreChange = useCallback((storeId) => {
    setStoreFilter(storeId || 'all');
  }, []);

  // CRITICAL: Offline-first driver stats with smart refresh
  const [backendDriverStats, setBackendDriverStats] = useState(null);
  const [isLoadingStats, setIsLoadingStats] = useState(false);
  const lastStatsParamsRef = useRef({ year: null, timestamp: 0 });
  const lastStatsScopeRef = useRef(null);

  // CRITICAL: Fetch full-year driver stats from backend function and cache in offline DB
  useEffect(() => {
    if (!isDriverOverviewMode || !currentUser) return;

    // ── COMPANY SCOPE FOR THE CARD NUMBERS (owner report Dec 23 2026): "the driver
    // stats on the cards for other companies than the selected one."
    // The card LIST was scoped, but every card prefers backendDriverStats, which the
    // backend computed over every company's deliveries (it only knew storeIds), and
    // this guard was keyed without the company — so switching company kept serving
    // the previous scope's numbers for up to 30s. Both carry the company now.
    const scopeCompanyIds = activeCompanyIds && activeCompanyIds.size > 0 ? [...activeCompanyIds].map(String).sort() : [];
    const scopeStoreIds = companyStoreIds && companyStoreIds.size > 0 ? [...companyStoreIds].map(String).sort() : [];
    const scopeKey = `${scopeCompanyIds.join(',') || 'all'}|${scopeStoreIds.join(',') || 'all'}`;

    // A new company must never paint the previous one's numbers while its own
    // request is in flight: drop the payload and let the scoped local calc show.
    if (lastStatsScopeRef.current !== scopeKey) {
      lastStatsScopeRef.current = scopeKey;
      setBackendDriverStats(null);
    }

    // CRITICAL: Prevent re-fetching with same parameters within 5 seconds
    const cacheKey = `${selectedOverviewYear}-${currentUser.id}-${scopeKey}`;
    const now = Date.now();
    if (lastStatsParamsRef.current.year === cacheKey && now - lastStatsParamsRef.current.timestamp < 30000) {
      return;
    }

    const loadDriverStats = async () => {
      setIsLoadingStats(true);
      try {
        const { offlineDB: offlineDBInstance } = await import('../components/utils/offlineDatabase');

        // Build storeIds filter for dispatchers; a picked company contributes its
        // own stores as the fallback scope for rows that carry no company stamp.
        let storeIdsFilter = null;
        if ((userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'store_owner')) && !userHasRole(currentUser, 'admin')) {
          storeIdsFilter = [...(currentUser.store_ids || [])];
        } else if (scopeStoreIds.length > 0) {
          storeIdsFilter = [...scopeStoreIds];
        }

        // The cache key carries the company too, so a cached all-companies payload is
        // never reused for a single-company view.
        const storeIdKey = storeIdsFilter && storeIdsFilter.length > 0 ? [...storeIdsFilter].sort().join(',') : 'all';
        const storeIdsHash = `${storeIdKey}|c:${scopeCompanyIds.length > 0 ? scopeCompanyIds.join(',') : 'all'}`;

        // CRITICAL: Check offline DB FIRST for cached stats
        const cachedStatsRecords = await offlineDBInstance.getAll(offlineDBInstance.STORES.DRIVER_OVERVIEW_STATS);
        const cachedStats = cachedStatsRecords?.find((s) => s.year === (selectedOverviewYear || 'all') && s.store_ids_hash === storeIdsHash);

        if (cachedStats) {
          const cacheAge = Date.now() - new Date(cachedStats.calculated_at).getTime();
          const cacheAgeMinutes = Math.round(cacheAge / 60000);
          setBackendDriverStats(cachedStats.driver_stats || []);
          lastStatsParamsRef.current = { year: cacheKey, timestamp: now };
          setIsLoadingStats(false);
          return;
        }

        // CRITICAL: Fetch from lighter overview endpoint if not cached

        const response = await base44.functions.invoke('getDriverOverviewStats', {
          year: selectedOverviewYear || new Date().getFullYear(),
          storeIds: storeIdsFilter,
          companyIds: scopeCompanyIds.length > 0 ? scopeCompanyIds : null,
          forceRefresh: false
        });

        const statsData = response?.data?.driverStats || response?.driverStats || [];

        // CRITICAL: Cache in offline DB for future use
        if (statsData.length > 0) {
          const cacheRecord = {
            year: selectedOverviewYear || 'all',
            store_ids_hash: storeIdsHash,
            driver_stats: statsData,
            calculated_at: new Date().toISOString()
          };
          await offlineDBInstance.save(offlineDBInstance.STORES.DRIVER_OVERVIEW_STATS, cacheRecord);
        }

        setBackendDriverStats(statsData);
        lastStatsParamsRef.current = { year: cacheKey, timestamp: now };
      } catch (error) {
        console.error('❌ [Deliveries] Failed to load driver stats:', error);
        lastStatsParamsRef.current = { year: cacheKey, timestamp: now };
      } finally {
        setIsLoadingStats(false);
      }
    };

    loadDriverStats();
  }, [isDriverOverviewMode, selectedOverviewYear, selectedCityId, currentUser?.id, activeCompanyIds, companyStoreIds]);

  const driverCards = useMemo(() => {
    if (!isDriverOverviewMode) {
      return [];
    }


    // Driver Overview reads the company-scoped set (never contextDeliveries, which
    // is date-filtered), so the cards count only the picked company's stops.
    const deliveriesToUse = companyScopedDeliveries?.length > 0 ? companyScopedDeliveries : [];
    const patientsToUse = allPatients?.length > 0 ? allPatients : contextPatients;
    const usersToUse = allUsers?.length > 0 ? allUsers : contextUsers;


    if (!deliveriesToUse || !Array.isArray(deliveriesToUse)) {
      console.warn('⚠️ No deliveries available');
      return [];
    }

    if (!usersToUse || usersToUse.length === 0) {
      console.warn('⚠️ No users available');
      return [];
    }

    if (!patientsToUse || !Array.isArray(patientsToUse)) {
      console.warn('⚠️ No patients available');
    }

    const yearFilteredDeliveries = selectedOverviewYear === 'all' ?
    deliveriesToUse :
    deliveriesToUse.filter((d) => {
      if (!d || !d.delivery_date) return false;
      try {
        const deliveryYear = new Date(d.delivery_date.replace(/-/g, '/')).getFullYear();
        return deliveryYear === parseInt(selectedOverviewYear, 10);
      } catch (error) {
        console.warn('⚠️ Invalid delivery_date during year filtering:', d.delivery_date);
        return false;
      }
    });


    if (yearFilteredDeliveries.length > 0) {
      const dates = yearFilteredDeliveries.map((d) => d.delivery_date).filter(Boolean).sort();
    }

    const driverNamesInDeliveries = [...new Set(yearFilteredDeliveries.map((d) => (d.driver_name || '').toLowerCase().trim()).filter(Boolean))];
    const driverIdsInDeliveries = [...new Set(yearFilteredDeliveries.map((d) => d.driver_id).filter(Boolean))];

    // ── BACKEND-REPORTED DRIVERS (owner report Dec 23 2026) ───────────────────
    // "still missing drivers on the Driver Overview page and stats for the some of
    //  the visible drivers". The card LIST was built only from the stops this
    // device holds (the selected month plus a rolling ~90-day window), while the
    // year selector says 2026. A driver whose last stop was months ago (Sandy to
    // May, Kyle J to Feb, Lisa to May, Shawn to May, Jas to Jun) therefore had no
    // card, and a driver with few local rows showed partial numbers. The backend
    // stats payload is YEAR-scoped and COMPANY-scoped over the whole table, so it
    // is the authoritative list: any driver it reports gets a card, and the card
    // already prefers those numbers over the local calculation.
    const backendDriverIds = new Set(
      (backendDriverStats || []).map((st) => (st && st.driverId ? String(st.driverId) : null)).filter(Boolean)
    );
    const backendDriverNameById = new Map(
      (backendDriverStats || [])
        .filter((st) => st && st.driverId)
        .map((st) => [String(st.driverId), (st.driverName || '').trim()])
    );

    const driversWithRoles = usersToUse.filter((u) => {
      if (!u) return false;
      const roles = Array.isArray(u.app_roles) ? u.app_roles : [];
      const hasDriverRole = roles.includes('driver');
      const isAdminDriver = roles.includes('admin') && roles.includes('driver');

      if (hasDriverRole || isAdminDriver) {
        return true;
      }
      return false;
    });

    const deliveryDriverIds = [...new Set(deliveriesToUse.map((d) => d.driver_id).filter(Boolean))];

    let cityFilteredDrivers = driversWithRoles;

    if (userHasRole(currentUser, 'admin')) {
      if (selectedCityId && selectedCityId !== 'all') {
        cityFilteredDrivers = driversWithRoles.filter((d) => d.city_id === selectedCityId);
      } else {
      }
    } else if (userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'store_owner')) {
      // CRITICAL: Dispatchers (and store owners, same rule) should only see drivers
      // who have deliveries for their assigned stores.
      const dispatcherStoreIds = new Set(currentUser.store_ids || []);

      // Find all driver IDs that have deliveries for the dispatcher's stores
      const driversWithStoreDeliveries = new Set();
      yearFilteredDeliveries.forEach((d) => {
        if (d && d.store_id && dispatcherStoreIds.has(d.store_id)) {
          if (d.driver_id) {
            driversWithStoreDeliveries.add(d.driver_id);
          }
          if (d.driver_name) {
            driversWithStoreDeliveries.add((d.driver_name || '').toLowerCase().trim());
          }
        }
      });

      // Filter to only show drivers who have deliveries for dispatcher's stores
      cityFilteredDrivers = driversWithRoles.filter((d) => {
        if (!d) return false;
        const driverIdMatch = driversWithStoreDeliveries.has(d.id) ||
        d.appUserId && driversWithStoreDeliveries.has(d.appUserId);
        const driverNameMatch = driversWithStoreDeliveries.has((d.full_name || '').toLowerCase().trim()) ||
        driversWithStoreDeliveries.has((d.user_name || '').toLowerCase().trim());
        return driverIdMatch || driverNameMatch;
      });
    } else if (userHasRole(currentUser, 'driver')) {
      if (currentUser.city_id) {
        cityFilteredDrivers = driversWithRoles.filter((d) => d.city_id === currentUser.city_id);
      }
    }

    const driversWithDeliveries = cityFilteredDrivers.filter((u) => {
      if (!u) return false;

      const userFullNameLower = (u.full_name || '').toLowerCase().trim();
      const userUserNameLower = (u.user_name || '').toLowerCase().trim();

      const hasDeliveries = driverIdsInDeliveries.includes(u.id) ||
      u.appUserId && driverIdsInDeliveries.includes(u.appUserId) ||
      driverNamesInDeliveries.includes(userFullNameLower) ||
      driverNamesInDeliveries.includes(userUserNameLower) ||
      backendDriverIds.has(String(u.id)) ||
      (u.appUserId && backendDriverIds.has(String(u.appUserId))) ||
      (u.user_id && backendDriverIds.has(String(u.user_id)));

      if (!hasDeliveries) {
        return false;
      }

      return true;
    });


    let driversToShow = [];

    // ── FORMER DRIVERS WITH NO ACCOUNT (owner report Dec 23 2026) ─────────────
    // "now there are drivers missing for the RGistics company that have had
    //  deliveries for 2026". The grid is built from AppUser rows, so a driver whose
    // account was deleted had 475 real 2026 stops (Jas, May 19 to Jun 23) and no
    // card at all: there was no AppUser to hang one on. Every driver_id that
    // appears in the company-scoped stops but resolves to no account now gets an
    // inactive stand-in built from the delivery rows themselves (name from the
    // stops, "Inactive" badge, first/last delivery as the date span). Admins and
    // dispatchers only: a driver sees only their own card. Rows with a blank
    // driver_id are unassigned stops and correctly get no card.
    const formerDriverStandIns = (() => {
      if (!(userHasRole(currentUser, 'admin') || userHasRole(currentUser, 'dispatcher'))) return [];
      const known = new Set();
      usersToUse.forEach((u) => {
        if (!u) return;
        [u.id, u.appUserId, u.user_id].forEach((k) => { if (k) known.add(String(k)); });
      });
      const knownNames = new Set();
      usersToUse.forEach((u) => {
        [u?.full_name, u?.user_name].forEach((n) => {
          const v = (n || '').toLowerCase().trim();
          if (v) knownNames.add(v);
        });
      });
      const byId = new Map();
      yearFilteredDeliveries.forEach((d) => {
        if (!d || !d.driver_id) return;
        const key = String(d.driver_id);
        if (known.has(key)) return;
        const nm = (d.driver_name || '').trim();
        // A row named after a driver who DOES have an account is a stale id on that
        // person's own stop, not a separate driver.
        if (nm && knownNames.has(nm.toLowerCase())) return;
        if (!byId.has(key)) byId.set(key, { names: new Map() });
        if (nm) byId.get(key).names.set(nm, (byId.get(key).names.get(nm) || 0) + 1);
      });
      // A driver the backend reports for the year who matches no account still gets
      // a card, named from the stops themselves. If that name belongs to a REAL
      // account the id is a stale duplicate on someone else's stop, not a separate
      // driver (Shawn's old id carries 1 stop), so it gets no card.
      backendDriverIds.forEach((id) => {
        if (known.has(id) || byId.has(id)) return;
        const nm = backendDriverNameById.get(id) || '';
        if (nm && knownNames.has(nm.toLowerCase())) return;
        if (!nm) return;
        byId.set(id, { names: new Map([[nm, 1]]) });
      });
      return [...byId.entries()].map(([id, info]) => {
        const best = [...info.names.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || 'Former driver';
        return {
          id,
          appUserId: id,
          user_id: id,
          full_name: best,
          user_name: best,
          display_name: best,
          first_name: best.split(' ')[0],
          app_roles: ['driver'],
          status: 'inactive',
          is_active: false,
          _formerDriver: true,
        };
      });
    })();

    if (userHasRole(currentUser, 'admin') || userHasRole(currentUser, 'dispatcher')) {
      driversToShow = [...driversWithDeliveries, ...formerDriverStandIns];
    } else if (userHasRole(currentUser, 'driver')) {
      // Drivers can only see their own card
      driversToShow = driversWithDeliveries.filter((d) =>
      d.id === currentUser.id || d.appUserId === currentUser.id
      );
    } else {
      return [];
    }

    if (!driversToShow.length) {
      return [];
    }

    const todayStr = format(new Date(), 'yyyy-MM-dd');

    // CRITICAL: For dispatchers, only count deliveries for their assigned stores
    const dispatcherStoreIds = (userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'store_owner')) && !userHasRole(currentUser, 'admin') ?
    new Set(currentUser.store_ids || []) :
    null;

    // CRITICAL: Use backend stats if available, otherwise fall back to local calculation
    const cards = driversToShow.map((driver) => {
      // Try to get stats from backend first
      const backendStats = backendDriverStats?.find((s) => s.driverId === driver.id || s.driverId === driver.appUserId);

      if (backendStats) {
        return {
          driver: driver,
          firstName: getDriverDisplayName(driver),
          stats: {
            totalStops: backendStats.totalStops,
            pickups: backendStats.pickups,
            completed: backendStats.completed,
            failed: backendStats.failed,
            returned: backendStats.returned,
            completionRate: backendStats.completionRate
          },
          todayStats: backendStats.todayStats
        };
      }

      // Fallback to local calculation if backend stats not available

      const driverDeliveries = yearFilteredDeliveries.filter((d) => {
        if (!d) return false;

        // CRITICAL: For dispatchers, only include deliveries for their stores
        if (dispatcherStoreIds && d.store_id && !dispatcherStoreIds.has(d.store_id)) {
          return false;
        }

        if (d.driver_id) {
          if (d.driver_id === driver.id || d.driver_id === driver.appUserId) {
            return true;
          }
        }

        if (d.driver_name) {
          const deliveryDriverName = (d.driver_name || '').toLowerCase().trim();
          const driverFullName = (driver.full_name || '').toLowerCase().trim();
          const driverUserName = (driver.user_name || '').toLowerCase().trim();

          if (deliveryDriverName === driverFullName || deliveryDriverName === driverUserName) {
            return true;
          }

          const driverFirstName = driverUserName.split(' ')[0];
          if (driverFirstName && deliveryDriverName === driverFirstName) {
            return true;
          }
        }

        return false;
      });

      const totalStops = driverDeliveries.length;

      const pickups = driverDeliveries.filter((d) => {
        const isPickup = !d.patient_id || d.patient_id === '';
        return isPickup && d.status === 'completed';
      }).length;

      const completed = driverDeliveries.filter((d) => {
        const isDelivery = d.patient_id && d.patient_id !== '';
        return isDelivery && d.status === 'completed';
      }).length;

      const returned = driverDeliveries.filter((d) => {
        const patient = patientsToUse.find((p) => p && (p.id === d.patient_id || p.patient_id === d.patient_id));
        const notesReturn = (d.delivery_notes || '').toLowerCase().includes('return');
        const addressReturn = patient && (patient.address || '').toLowerCase().includes('rtn');
        return notesReturn || addressReturn;
      }).length;

      const failed = driverDeliveries.filter((d) => d.status === 'failed').length;

      const todayDeliveries = driverDeliveries.filter((d) => d.delivery_date === todayStr);

      const isReturn = (delivery) => {
        if (!delivery) return false;
        const patient = patientsToUse.find((p) => p && p.id === delivery.patient_id);
        const notesReturn = (delivery.delivery_notes || '').toLowerCase().includes('return');
        const addressReturn = patient && (patient.address || '').toLowerCase().includes('rtn');
        return notesReturn || addressReturn;
      };

      const todayStats = {
        active: todayDeliveries.filter((d) => ['in_transit', 'en_route', 'pending'].includes(d.status)).length,
        completed: todayDeliveries.filter((d) => d.status === 'completed' || d.status === 'delivered').length,
        failed: todayDeliveries.filter((d) => d.status === 'failed' && !isReturn(d)).length,
        returned: todayDeliveries.filter((d) => d.status === 'returned' || isReturn(d)).length,
        total: todayDeliveries.length
      };

      const firstName = getDriverDisplayName(driver);

      return {
        driver: driver,
        firstName: firstName,
        stats: {
          totalStops,
          pickups,
          completed,
          failed,
          returned,
          completionRate: totalStops > 0 ? Math.round(completed / totalStops * 100) : 0
        },
        todayStats
      };
    });

    // CRITICAL: Filter out drivers with 0 stops before sorting
    const cardsWithStops = cards.filter((c) => c.stats.totalStops > 0);

    const sortedCards = sortUsers(cardsWithStops.map((c) => ({ ...c.driver, _cardData: c }))).map((driver) => driver._cardData);

    return sortedCards;
  }, [
  isDriverOverviewMode,
  effectiveDeliveries,
  effectivePatients,
  allUsers,
  allDeliveries,
  allPatients,
  currentUser?.id,
  selectedOverviewYear,
  selectedCityId,
  contextDeliveries,
  contextPatients,
  contextUsers,
  refreshKey,
  backendDriverStats]
  );

  // ── DRIVER DATE SPAN (owner request Oct 30 2026) ───────────────────────────
  // Cards now show "Start Date: <first delivery>" and, for inactive accounts,
  // " - <last delivery>". There is no hire-date field on AppUser, so the span is
  // the driver's ALL-TIME delivery history (delivery_date), keyed by driver_id
  // AND by lowercased driver_name because older rows carry a name but no id.
  // allDeliveries — never the year-filtered set — so the span is account-wide.
  const driverDateSpan = useMemo(() => {
    const map = new Map();
    const bump = (key, date) => {
      if (!key || !date) return;
      const cur = map.get(key);
      if (!cur) { map.set(key, { first: date, last: date }); return; }
      if (date < cur.first) cur.first = date;
      if (date > cur.last) cur.last = date;
    };
    (companyScopedDeliveries || []).forEach((d) => {
      if (!d || !d.delivery_date) return;
      const date = String(d.delivery_date).slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}/.test(date)) return;
      bump(d.driver_id, date);
      const name = (d.driver_name || '').toLowerCase().trim();
      if (name) bump(name, date);
    });
    return map;
  }, [companyScopedDeliveries]);

  // Resolve a card's driver to its span (id first, then appUserId, then name).
  const getDriverDateSpan = (driver) => {
    if (!driver) return null;
    const keys = [
      driver.id,
      driver.appUserId,
      (driver.full_name || '').toLowerCase().trim(),
      (driver.user_name || '').toLowerCase().trim()
    ].filter(Boolean);
    for (const key of keys) {
      const span = driverDateSpan.get(key);
      if (span) return span;
    }
    return null;
  };

  // Start dates the delivery history cannot prove (owner report Oct 30 2026:
  // Robert started Feb 21 2023, which is before any data this app holds). Keyed
  // by lowercased AppUser user_name / full_name. Add more names here as needed.
  const DRIVER_START_DATE_OVERRIDES = useMemo(() => ({
    'robert': '2023-02-21'
  }), []);

  const getDriverStartDateOverride = (driver) => {
    if (!driver) return null;
    const names = [
      (driver.user_name || '').toLowerCase().trim(),
      (driver.full_name || '').toLowerCase().trim(),
      (driver.display_name || '').toLowerCase().trim()
    ].filter(Boolean);
    for (const name of names) {
      if (DRIVER_START_DATE_OVERRIDES[name]) return DRIVER_START_DATE_OVERRIDES[name];
      const firstWord = name.split(/\s+/)[0];
      if (firstWord && DRIVER_START_DATE_OVERRIDES[firstWord]) return DRIVER_START_DATE_OVERRIDES[firstWord];
    }
    return null;
  };

  // Calendar-correct "3y . 8m . 1w . 2d" between two dates (owner spec: years,
  // months, weeks, days, dot-separated, zero units dropped).
  const describeDateSpan = (startStr, endStr) => {
    if (!startStr || !endStr) return null;
    let start;
    let end;
    try {
      start = parseISO(String(startStr).slice(0, 10));
      end = parseISO(String(endStr).slice(0, 10));
    } catch (e) {
      return null;
    }
    if (!start || !end || isNaN(start) || isNaN(end) || end < start) return null;
    let years = end.getFullYear() - start.getFullYear();
    let months = end.getMonth() - start.getMonth();
    let days = end.getDate() - start.getDate();
    if (days < 0) {
      months -= 1;
      // Borrow the length of the month BEFORE the end date.
      days += new Date(end.getFullYear(), end.getMonth(), 0).getDate();
    }
    if (months < 0) {
      years -= 1;
      months += 12;
    }
    const weeks = Math.floor(days / 7);
    const remDays = days % 7;
    const parts = [];
    if (years > 0) parts.push(`${years}y`);
    if (months > 0) parts.push(`${months}m`);
    if (weeks > 0) parts.push(`${weeks}w`);
    if (remDays > 0) parts.push(`${remDays}d`);
    return parts.length ? parts.join(' . ') : '0d';
  };

  const formatCardDate = (dateStr) => {
    if (!dateStr) return null;
    try {
      return format(parseISO(String(dateStr).slice(0, 10)), 'MMM d, yyyy');
    } catch (e) {
      return null;
    }
  };

  // ── ACTIVE / INACTIVE SPLIT (owner request Oct 30 2026) ────────────────────
  // The Driver Overview grid mixed retired/disabled driver accounts in with the
  // working ones. Cards for drivers whose AppUser is inactive now live in their
  // own section under the active grid (see the render below), so the working
  // drivers are never pushed down the page by people who no longer run routes.
  // "Inactive" = the ACCOUNT flag (AppUser.status 'inactive' / is_active false),
  // NOT the live duty status — an off-duty driver is still a working driver.
  const [showInactiveDrivers, setShowInactiveDrivers] = useState(true);
  const { activeDriverCards, inactiveDriverCards } = useMemo(() => {
    const isInactiveDriver = (driver) => {
      if (!driver) return false;
      const fresh = freshAppUsers.find((au) => au?.user_id === driver.id || au?.id === driver.id || au?.user_id === driver.appUserId);
      const status = String(fresh?.status ?? driver.status ?? '').toLowerCase();
      const isActiveFlag = [fresh?.is_active, driver.is_active].find((v) => v !== undefined && v !== null);
      if (status === 'inactive') return true;
      if (isActiveFlag === false) return true;
      return false;
    };
    const active = [];
    const inactive = [];
    (driverCards || []).forEach((card) => {
      if (isInactiveDriver(card.driver)) inactive.push(card);
      else active.push(card);
    });
    return { activeDriverCards: active, inactiveDriverCards: inactive };
  }, [driverCards, freshAppUsers]);

  const canCreateDeliveries = useMemo(() => {
    return userHasRole(currentUser, 'admin') || userHasRole(currentUser, 'dispatcher');
  }, [currentUser]);

  // Helper function to get driver status badge class
  const getDriverStatusBadgeClass = useCallback((driverId, fallbackStatus) => {
    const freshAppUser = freshAppUsers.find((au) => au?.user_id === driverId);
    const driverStatus = freshAppUser?.driver_status ?? fallbackStatus ?? 'off_duty';

    if (driverStatus === 'on_duty') return 'bg-emerald-500 text-white border-emerald-500';
    if (driverStatus === 'on_break') return 'bg-blue-500 text-white border-blue-500';
    if (driverStatus === 'online') return 'bg-emerald-500 text-white border-emerald-500';
    if (driverStatus === 'off_duty') return 'bg-red-500 text-white border-red-500';
    return 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-400 border-slate-300 dark:border-slate-600';
  }, [freshAppUsers]);

  const handleDriverCardClick = useCallback((driver) => {

    const driverDeliveries = (effectiveDeliveries || []).filter((d) =>
    d.driver_id && (d.driver_id === driver.id || d.driver_id === driver.appUserId) ||
    !d.driver_id && d.driver_name && (d.driver_name === driver.full_name || d.driver_name === driver.user_name)
    );

    let targetDate = new Date();
    if (driverDeliveries.length > 0) {
      const latest = [...driverDeliveries].sort(
        (a, b) => new Date(b.delivery_date.replace(/-/g, '/')) - new Date(a.delivery_date.replace(/-/g, '/'))
      )[0];
      if (latest?.delivery_date) {
        const [y, m, d] = latest.delivery_date.split('-').map(Number);
        if (!isNaN(y) && !isNaN(m) && !isNaN(d)) {
          targetDate = new Date(y, m - 1, d);
          targetDate.setHours(0, 0, 0, 0);
        }
      }
    }

    if (isNaN(targetDate.getTime())) {
      targetDate = new Date();
      targetDate.setHours(0, 0, 0, 0);
    }

    const targetYear = targetDate.getFullYear();
    const targetMonth = targetDate.getMonth();


    // CRITICAL: Set driver filter immediately to prevent it from being cleared
    setDriverFilter(driver.id);
    setSelectedYear(targetYear);
    setSelectedMonth(targetMonth);

    // CRITICAL: Only use year/month/driver in URL, NO date param
    const params = new URLSearchParams();
    params.set('driver', driver.id);
    params.set('year', targetYear.toString());
    params.set('month', (targetMonth + 1).toString());

    navigate(`${location.pathname}?${params.toString()}`, { replace: false });
  }, [effectiveDeliveries, navigate, location.pathname]);

  const renderDeliveries = useCallback((deliveriesToRender) => {
    return (
      <RouteManagementContent
        deliveries={deliveriesToRender}
        patients={effectivePatients || []}
        stores={stores || []}
        drivers={effectiveDrivers || []}
        currentUser={currentUser}
        selectedDate={selectedDate}
        allDeliveries={effectiveDeliveries || []}
        viewMode={viewMode}
        canBulkEdit={userHasRole(currentUser, 'admin') || userHasRole(currentUser, 'dispatcher')}
        onEdit={handleEditDelivery}
        onEditPatient={handleEditPatient}
        onDelete={handleDeleteDelivery}
        onRestart={handleRestartDelivery}
        onStatusUpdate={handleStatusUpdate}
        onNotesUpdate={handleNotesUpdate}
        onCODUpdate={handleCODUpdate}
        loadData={loadData}
        appUsers={contextUsers || []} />);

  }, [
  effectivePatients,
  stores,
  effectiveDrivers,
  effectiveDeliveries,
  currentUser,
  selectedDate,
  viewMode,
  handleEditDelivery,
  handleEditPatient,
  handleDeleteDelivery,
  handleRestartDelivery,
  handleStatusUpdate,
  handleNotesUpdate,
  handleCODUpdate,
  loadData]
  );

  function LogoImage({ className }) {
    const [idx, setIdx] = React.useState(0);
    const candidates = ['/app-logo.png', '/logo.png', '/logo.svg', '/logo192.png', '/favicon.png'];
    const src = candidates[idx];
    return (
      <img
        src={src}
        alt="Routes"
        className={className}
        onError={() => setIdx((i) => i + 1 < candidates.length ? i + 1 : i)} />);

  }

  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center text-xl text-slate-700 dark:text-slate-300">
        <div className="text-center">
          <div className="animate-spin w-8 h-8 border-4 border-emerald-500 border-t-transparent rounded-full mx-auto mb-4"></div>
          <p>Loading deliveries...</p>
          {(isOffline || !navigator.onLine) &&
          <p className="text-sm text-orange-600 mt-2">Network issues detected. Showing cached data if available.</p>
          }
        </div>
      </div>);

  }

  if (!hasAccess && !isLoading) {
    return (
      <div className="flex h-full items-center justify-center text-xl text-slate-700 dark:text-slate-300 bg-slate-50 dark:bg-slate-800">
        <div className="text-center p-6 bg-white dark:bg-slate-900 rounded-lg shadow-md">
          <h2 className="text-2xl font-bold text-red-600 mb-4">Access Denied</h2>
          <p className="text-base text-slate-600 dark:text-slate-400 mb-6">
            You do not have permission to view this page. Please contact your administrator.
          </p>
          <Button onClick={() => navigate('/')} className="bg-emerald-600 hover:bg-emerald-700">
            Go to Dashboard
          </Button>
        </div>
      </div>);

  }

  const shouldShowNoDataMessage = !isLoading && (isOffline || effectiveDeliveries.length === 0);

  // One card renderer for BOTH sections (active + inactive) so the two grids
  // can never drift apart. `dimmed` only softens the inactive cards.
  const renderDriverOverviewCard = (card, dimmed = false) => {
    const driverBadgeClass = getDriverStatusBadgeClass(card.driver.id, card.driver.driver_status);
    return (
      <Card
        key={card.driver.id || card.driver.appUserId || card.firstName}
        className={`bg-surface text-card-foreground rounded-xl border shadow cursor-pointer transition-shadow backdrop-blur-sm hover:shadow-lg h-auto text-body bg-surface border-surface${dimmed ? ' opacity-70' : ''}`}
        style={{ minWidth: '280px', display: 'flex', flexDirection: 'column' }}
        onClick={() => handleDriverCardClick(card.driver)}>
        <CardHeader className="px-6 py-2 flex flex-col space-y-1.5">
          <CardTitle className="text-base flex items-center justify-between">
            <span className="text-lg font-bold text-body">
              {card.firstName}
            </span>
            <span className="flex items-center gap-1.5">
              {dimmed && (
                <Badge variant="outline" className="px-2 py-0.5 text-[10px] font-semibold rounded-full bg-slate-200 text-slate-700 border-slate-300 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-600">
                  Inactive
                </Badge>
              )}
              <Badge
                variant="outline" className={`px-2.5 py-0.5 text-xs font-semibold rounded-full inline-flex items-center justify-center border transition-colors focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 ${driverBadgeClass}`}>
                {card.stats.totalStops} stops
              </Badge>
            </span>
          </CardTitle>
          {(() => {
            // START DATE. Priority: manual override (history cannot reach that far
            // back) → first delivery on record → account created_date.
            // Inactive accounts also append the date of their last delivery:
            // "Start Date: Jan 5, 2025 - Sep 12, 2026".
            const span = getDriverDateSpan(card.driver);
            const overrideStart = getDriverStartDateOverride(card.driver);
            const startStr = overrideStart || span?.first || (card.driver?.created_date ? String(card.driver.created_date).slice(0, 10) : null);
            const startLabel = formatCardDate(startStr) || 'Unknown';
            const lastLabel = dimmed ? formatCardDate(span?.last) : null;
            // Tenure: start → today for a working driver, start → last delivery for
            // an inactive one. Dots instead of dashes per owner spec.
            const spanEnd = dimmed ? (span?.last || null) : format(new Date(), 'yyyy-MM-dd');
            const spanText = describeDateSpan(startStr, spanEnd);
            return (
              <>
                <div className="text-xs text-label" title={lastLabel ? `Last delivery: ${lastLabel}` : `Start date: ${startLabel}`}>
                  <span className="font-medium">Start Date:</span> {startLabel}
                  {lastLabel && <span className="text-label"> - {lastLabel}</span>}
                </div>
                {spanText && (
                  <div className="text-xs text-label font-medium">({spanText})</div>
                )}
              </>
            );
          })()}
        </CardHeader>
        <CardContent className="p-6 px-4 py-3 flex flex-col">
          <div className="mb-3 flex items-center justify-center" style={{ borderBottom: '1px solid var(--border-slate-100)' }}>
            {card.todayStats && card.todayStats.total > 0 ?
              <div className="flex items-center justify-center gap-2 text-xs font-medium flex-wrap">
                <span className="text-blue-600">Active: {card.todayStats.active}</span>
                <span className="text-green-600">Comp: {card.todayStats.completed}</span>
                <span className="text-red-600">Failed: {card.todayStats.failed}</span>
                <span className="text-orange-600">Returns: {card.todayStats.returned}</span>
              </div> :
              <div className="text-xs" style={{ color: 'var(--text-slate-400)' }}>No deliveries today</div>
            }
          </div>
          <div className="space-y-1 text-sm">
            <div className="flex justify-between items-center">
              <span className="text-label">Pickups:</span>
              <span className="bg-blue-500 text-white px-3 py-1 text-xs rounded-full font-medium text-center">{card.stats.pickups}</span>
            </div>
            <div className="flex justify-between items-center">
              <span className="text-label">Completed:</span>
              <span className="bg-emerald-500 text-white px-3 py-1 text-xs rounded-full font-medium text-center">{card.stats.completed}</span>
            </div>
            {(card.stats.failed > 0 || card.stats.returned > 0) &&
              <div className="flex justify-between items-center">
                <span className="text-label">Failed/Returned:</span>
                <span className="bg-red-500 text-white px-3 py-1 text-xs rounded-full font-medium text-center">
                  {card.stats.failed}/{card.stats.returned}
                </span>
              </div>
            }
          </div>
        </CardContent>
      </Card>);
  };

  return (
      <div className="h-full min-h-0 min-w-0 flex flex-col relative overflow-hidden" style={{ background: 'var(--bg-slate-50)' }}>

      <div className={`${isMobile ? 'block' : 'hidden'} px-4 py-3 flex-shrink-0 z-20 bg-surface`} style={{ borderBottom: '1px solid var(--border-slate-200)' }}>
        {isDriverOverviewMode ?
        <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-2">
            <div className="flex items-center gap-3">
              <h1 className="text-xl font-bold text-body">Driver Overview</h1>
              <SmartRefreshIndicator inline={true} />
            </div>
          </div> :

        <div className="flex justify-between items-center">
            <h1 className="text-xl font-bold text-body">Route Management</h1>
            <Button variant="ghost" size="icon" aria-label="Open route dates menu" onClick={() => setIsMobileMenuOpen((v) => !v)}>
              <CalendarIcon className="w-5 h-5" />
            </Button>
          </div>
        }
      </div>

      <div className="hidden lg:block flex-shrink-0 z-20 px-4 py-2 bg-surface" style={{ borderBottom: '1px solid var(--border-slate-200)' }}>
        {isDriverOverviewMode ?
        <div className="flex items-center gap-3">
          <h1 className="text-3xl font-bold text-body">Driver Overview</h1>
          <SmartRefreshIndicator inline={true} />
          {isLoadingStats &&
          <div className="animate-spin w-6 h-6 border-3 border-emerald-500 border-t-transparent rounded-full flex-shrink-0" />
          }
        </div> :

        <RouteManagementHeader
          currentUser={currentUser}
          driverFilter={driverFilter}
          selectedDate={selectedDate}
          driverFilteredDeliveries={driverFilteredDeliveries}
          searchTerm={searchTerm}
          handleSearchChange={handleSearchChange}
          driverFilterOptions={driverFilterOptions}
          handleDriverChange={handleDriverChange}
          storeFilter={storeFilter}
          handleStoreChange={handleStoreChange}
          routeScopedStoreOptions={routeScopedStoreOptions}
          statusFilter={statusFilter}
          handleStatusChange={handleStatusChange} />

        }
      </div>

      <div className="flex-1 flex overflow-hidden min-h-0" style={{ paddingBottom: isMobile ? 'var(--bottom-nav-height, 88px)' : 0 }}>

        {!isDriverOverviewMode &&
        <div className="hidden lg:flex w-72 flex-col h-full bg-surface" style={{ borderRight: '1px solid var(--border-slate-200)' }}>
            <div className="p-2 flex items-center gap-2" style={{ borderBottom: '1px solid var(--border-slate-100)' }}>
              <CalendarIcon className="w-5 h-5 text-body-2" />
              <h2 className="text-lg font-semibold" style={{ color: 'var(--text-slate-800)' }}>Route Dates</h2>
            </div>
            <div className="flex-1 p-1 sm:p-2 overflow-y-auto">
              <DateListPanel
              deliveries={(userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'store_owner')) && !userHasRole(currentUser, 'admin') ? companyScopedDeliveries.filter((d) => d && (currentUser.store_ids || []).includes(d.store_id)) : driverFilteredDeliveries}
              selectedDate={selectedDate ? format(selectedDate, 'yyyy-MM-dd') : null}
              dateListWithStats={filteredDatesBySearch}
              visibleDates={searchVisibleDates}
              onDateSelect={handleDateSelect}
              patients={effectivePatients}
              selectedDriverId={driverFilter}
              currentUser={currentUser}
              onDeleteRoute={async (dateStr, driverId) => {
                try {
                  const deliveriesToDelete = driverFilteredDeliveries.filter(
                    (d) => d.delivery_date === dateStr && d.driver_id === driverId
                  );
                  const deliveryIds = deliveriesToDelete.map((d) => d.id).filter(Boolean);


                  await batchDeleteDeliveriesLocal(deliveryIds, {
                    userId: currentUser?.id,
                    userName: currentUser?.user_name || currentUser?.full_name
                  });

                  setAllDeliveries((prev) => prev.filter((d) => !deliveryIds.includes(d.id)));
                  invalidate('Delivery');
                  setRefreshKey((prev) => prev + 1);
                } catch (error) {
                  console.error('❌ [DeleteRoute] Error:', error);
                  alert('Failed to delete route. Please try again.');
                  await loadData(true);
                }
              }}
              onDeleteMonth={async (year, month, driverId) => {
                try {
                  if (!confirm(`Delete all deliveries for ${driverId ? 'this driver for ' : ''}this month?`)) return;

                  const monthStart = new Date(year, month, 1);
                  const monthEnd = new Date(year, month + 1, 0);
                  const startDateStr = format(monthStart, 'yyyy-MM-dd');
                  const endDateStr = format(monthEnd, 'yyyy-MM-dd');

                  const deliveriesToDelete = driverFilteredDeliveries.filter(
                    (d) => d.delivery_date >= startDateStr && d.delivery_date <= endDateStr && (
                    driverId ? d.driver_id === driverId : true)
                  );
                  const deliveryIds = deliveriesToDelete.map((d) => d.id);


                  await batchDeleteDeliveriesLocal(deliveryIds, {
                    userId: currentUser?.id,
                    userName: currentUser?.user_name || currentUser?.full_name
                  });

                  invalidate('Delivery');
                  setRefreshKey((prev) => prev + 1);
                } catch (error) {
                  console.error('❌ [DeleteMonth] Error:', error);
                  alert('Failed to delete month. Please try again.');
                  await loadData(true);
                }
              }} />
            </div>
          </div>
        }

        {!isDriverOverviewMode && !activeDriver && isMobile &&
        <button
          aria-label="Open route dates menu"
          onClick={() => setIsMobileMenuOpen((v) => !v)}
          className="absolute left-0 top-24 z-30 font-semibold py-3 px-1.5 rounded-r-lg shadow-lg transition-transform hover:scale-105 flex items-center justify-center text-body-2 bg-surface" style={{ borderTop: '1px solid var(--border-slate-200)', borderRight: '1px solid var(--border-slate-200)', borderBottom: '1px solid var(--border-slate-200)' }}>

            <CalendarIcon className="w-5 h-5" />
          </button>
        }

        {!isDriverOverviewMode && isMobile && isMobileMenuOpen &&
        <div
          className="fixed left-0 right-0 bg-black/30 z-40" style={{ top: 'calc(3rem + var(--app-inset-top))', bottom: 'calc(var(--bottom-nav-height, 88px) + var(--app-inset-bottom))' }}
          onClick={() => setIsMobileMenuOpen(false)} />

        }

        <AnimatePresence>
          {!isDriverOverviewMode && isMobile && isMobileMenuOpen &&
          <motion.div
            initial={{ x: "-100%" }}
            animate={{ x: 0 }}
            exit={{ x: "-100%" }}
            transition={{ type: "spring", stiffness: 300, damping: 30 }}
            className="fixed left-0 w-64 shadow-xl z-[9999] flex flex-col overflow-hidden bg-surface" style={{ top: 'calc(var(--mobile-header-height, 64px) + var(--app-inset-top))', bottom: 'calc(var(--bottom-nav-height, 88px) + var(--app-inset-bottom))', height: 'auto' }}
            onClick={(e) => e.stopPropagation()}>

              <div className="p-4 flex items-center justify-between" style={{ borderBottom: '1px solid var(--border-slate-100)' }}>
                <div className="flex items-center gap-2">
                  <CalendarIcon className="w-5 h-5 text-body-2" />
                  <h2 className="text-lg font-semibold" style={{ color: 'var(--text-slate-800)' }}>Route Dates</h2>
                </div>
                <Button variant="ghost" size="icon" aria-label="Close route dates menu" onClick={() => setIsMobileMenuOpen(false)}>
                  <XIcon className="w-5 h-5" />
                </Button>
              </div>
              <div className="flex-1 p-2 sm:p-4 overflow-y-auto">
                <DateListPanel
                deliveries={(userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'store_owner')) && !userHasRole(currentUser, 'admin') ? companyScopedDeliveries.filter((d) => d && (currentUser.store_ids || []).includes(d.store_id)) : driverFilteredDeliveries}
                selectedDate={selectedDate ? format(selectedDate, 'yyyy-MM-dd') : null}
                dateListWithStats={filteredDatesBySearch}
                visibleDates={searchVisibleDates}
                onDateSelect={(dateStr) => {
                  handleDateSelect(dateStr);
                  setIsMobileMenuOpen(false);
                }}
                patients={effectivePatients}
                selectedDriverId={driverFilter}
                currentUser={currentUser}
                onDeleteRoute={async (dateStr, driverId) => {
                  try {
                    const deliveriesToDelete = driverFilteredDeliveries.filter(
                      (d) => d.delivery_date === dateStr && d.driver_id === driverId
                    );
                    const deliveryIds = deliveriesToDelete.map((d) => d.id).filter(Boolean);


                    await batchDeleteDeliveriesLocal(deliveryIds, {
                      userId: currentUser?.id,
                      userName: currentUser?.user_name || currentUser?.full_name
                    });

                    setAllDeliveries((prev) => prev.filter((d) => !deliveryIds.includes(d.id)));
                    invalidate('Delivery');
                    setRefreshKey((prev) => prev + 1);
                    setIsMobileMenuOpen(false);
                  } catch (error) {
                    console.error('❌ [DeleteRoute-Mobile] Error:', error);
                    alert('Failed to delete route. Please try again.');
                    await loadData(true);
                  }
                }}
                onDeleteMonth={async (year, month, driverId) => {
                  try {
                    if (!confirm(`Delete all deliveries for ${driverId ? 'this driver for ' : ''}this month?`)) return;

                    const monthStart = new Date(year, month, 1);
                    const monthEnd = new Date(year, month + 1, 0);
                    const startDateStr = format(monthStart, 'yyyy-MM-dd');
                    const endDateStr = format(monthEnd, 'yyyy-MM-dd');

                    const deliveriesToDelete = driverFilteredDeliveries.filter(
                      (d) => d.delivery_date >= startDateStr && d.delivery_date <= endDateStr && (
                      driverId ? d.driver_id === driverId : true)
                    );
                    const deliveryIds = deliveriesToDelete.map((d) => d.id);


                    await batchDeleteDeliveriesLocal(deliveryIds, {
                      userId: currentUser?.id,
                      userName: currentUser?.user_name || currentUser?.full_name
                    });

                    invalidate('Delivery');
                    setRefreshKey((prev) => prev + 1);
                    setIsMobileMenuOpen(false);
                  } catch (error) {
                    console.error('❌ [DeleteMonth-Mobile] Error:', error);
                    alert('Failed to delete month. Please try again.');
                    await loadData(true);
                  }
                }} />
              </div>
            </motion.div>
          }
        </AnimatePresence>

        <div className="flex-1 flex flex-col overflow-hidden min-h-0" style={{ ['--driver-info-offset']: !isDriverOverviewMode ? isMobile ? '56px' : '120px' : '88px', paddingBottom: isMobile ? 'var(--bottom-nav-height, 88px)' : 0 }}>

           {isDriverOverviewMode ?
          <div className="flex flex-col h-full overflow-hidden">
              <Card className="backdrop-blur-sm hidden lg:block flex-shrink-0 m-4 mb-2 bg-surface border-surface">
                <CardContent className="p-6">
                  <div className="flex items-center gap-3">
                    {userHasRole(currentUser, 'admin') && cities && cities.length > 0 &&
                  <Select value={selectedCityId} onValueChange={(value) => {
                    setSelectedCityId(value);
                    updateUrl({ city: value });
                  }}>
                        <SelectTrigger className="w-[140px] text-body bg-surface" style={{ borderColor: 'var(--border-slate-300)' }}>
                          <SelectValue placeholder="Select City" />
                        </SelectTrigger>
                        <SelectContent className="bg-surface border-surface">
                          <SelectItem value="all" className="text-body">All Cities</SelectItem>
                          {cities.map((city) =>
                      <SelectItem key={city.id} value={city.id} className="text-body">{city.name}</SelectItem>
                      )}
                        </SelectContent>
                      </Select>
                  }

                    <Select value={selectedOverviewYear} onValueChange={(year) => {
                    yearManuallySelected.current = true;
                    setSelectedOverviewYear(year);
                    const params = new URLSearchParams(location.search);
                    if (year === 'all') {
                      params.set('overviewYear', 'all');
                    } else {
                      params.set('overviewYear', year);
                    }
                    navigate(`${location.pathname}?${params.toString()}`, { replace: true });
                  }}>
                      <SelectTrigger className="w-[140px] text-body bg-surface" style={{ borderColor: 'var(--border-slate-300)' }}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className="bg-surface border-surface">
                        <SelectItem value="all" className="text-body">All Years</SelectItem>
                        {availableOverviewYears.map((year) =>
                      <SelectItem key={year} value={year.toString()} className="text-body">{year}</SelectItem>
                      )}
                      </SelectContent>
                    </Select>

                    <div className="flex-grow"></div>

                  </div>
                </CardContent>
              </Card>

              <Card className="bg-white/80 backdrop-blur-sm hidden md:block lg:hidden flex-shrink-0 m-4 mb-2">
                <CardContent className="p-6">
                  <div className="flex items-center gap-3 min-w-0 flex-wrap">
                    {userHasRole(currentUser, 'admin') && cities && cities.length > 0 &&
                    <Select value={selectedCityId} onValueChange={(value) => {
                      setSelectedCityId(value);
                      updateUrl({ city: value });
                    }}>
                          <SelectTrigger className="w-[140px] bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-600">
                            <SelectValue placeholder="Select City" />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="all">All Cities</SelectItem>
                            {cities.map((city) =>
                        <SelectItem key={city.id} value={city.id}>{city.name}</SelectItem>
                        )}
                          </SelectContent>
                        </Select>
                    }

                      <Select value={selectedOverviewYear} onValueChange={(year) => {
                      yearManuallySelected.current = true;
                      setSelectedOverviewYear(year);
                      const params = new URLSearchParams(location.search);
                      if (year === 'all') {
                        params.set('overviewYear', 'all');
                      } else {
                        params.set('overviewYear', year);
                      }
                      navigate(`${location.pathname}?${params.toString()}`, { replace: true });
                    }}>
                        <SelectTrigger className="w-[140px] bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-600">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="all">All Years</SelectItem>
                          {availableOverviewYears.map((year) =>
                        <SelectItem key={year} value={year.toString()}>{year}</SelectItem>
                        )}
                        </SelectContent>
                      </Select>
                  </div>
                </CardContent>
              </Card>

              <Card className="backdrop-blur-sm md:hidden flex-shrink-0 m-4 mb-2 bg-surface border-surface">
                <CardContent className="p-4">
                  <DriverOverviewMobileToolbar
                  currentUser={currentUser}
                  cities={cities}
                  searchTerm={searchTerm}
                  onSearchChange={setSearchTerm}
                  selectedCityId={selectedCityId}
                  onCityChange={(value) => {
                    setSelectedCityId(value);
                    updateUrl({ city: value });
                  }}
                  selectedOverviewYear={selectedOverviewYear}
                  onOverviewYearChange={(year) => {
                    yearManuallySelected.current = true;
                    setSelectedOverviewYear(year);
                    const params = new URLSearchParams(location.search);
                    if (year === 'all') {
                      params.set('overviewYear', 'all');
                    } else {
                      params.set('overviewYear', year);
                    }
                    navigate(`${location.pathname}?${params.toString()}`, { replace: true });
                  }}
                  availableOverviewYears={availableOverviewYears}
                  canAddDelivery={userHasRole(currentUser, 'admin') || userHasRole(currentUser, 'dispatcher')}
                  onAddDelivery={() => {
                    setEditingDelivery(null);
                    setShowDeliveryForm(true);
                  }}
                  />
                
                </CardContent>
              </Card>

              <div className="flex-1 flex flex-col min-h-0 px-4">
                {(isLoadingData || isLoadingStats) && driverCards.length === 0 ?
              <div className="text-center py-12 text-soft">
                    <div className="animate-spin w-8 h-8 border-4 border-emerald-500 border-t-transparent rounded-full mx-auto mb-4"></div>
                    <p className="text-lg font-medium">Loading driver stats...</p>
                  </div> :
              driverCards.length === 0 ?
              <div className="text-center py-12 text-soft">
                    <Package className="w-16 h-16 mx-auto mb-4 opacity-30" />
                    <p className="text-lg font-medium">No drivers with deliveries for this period</p>
                    <p className="text-sm mt-2">Select a different year or add deliveries</p>
                  </div> :

              <div key={refreshKey} className="flex-1 min-h-0 w-full overflow-y-auto" style={{ marginBottom: 'var(--bottom-nav-height, 0px)', paddingBottom: '12px', boxSizing: 'border-box' }}>
                  {/* ACTIVE DRIVERS (owner request Oct 30 2026: driver cards are
                      split — working accounts here, inactive accounts in their own
                      section below, so retired drivers never push the active grid down). */}
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: '12px', alignContent: 'start' }}>
                    {activeDriverCards.map((card) => renderDriverOverviewCard(card, false))}
                  </div>

                  {/* INACTIVE DRIVERS — collapsible, dimmed cards, count in the header. */}
                  {inactiveDriverCards.length > 0 && (
                    <div className="mt-6">
                      <button
                        type="button"
                        onClick={() => setShowInactiveDrivers((v) => !v)}
                        className="flex items-center gap-2 w-full text-left px-1 py-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                        aria-expanded={showInactiveDrivers}>
                        {showInactiveDrivers ?
                          <ChevronDown className="w-4 h-4 text-label flex-shrink-0" /> :
                          <ChevronRight className="w-4 h-4 text-label flex-shrink-0" />
                        }
                        <span className="text-sm font-semibold text-label uppercase tracking-wide">Inactive drivers</span>
                        <span className="px-2 py-0.5 text-[11px] font-semibold rounded-full bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-200">
                          {inactiveDriverCards.length}
                        </span>
                      </button>
                      {showInactiveDrivers && (
                        <div className="mt-3" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: '12px', alignContent: 'start' }}>
                          {inactiveDriverCards.map((card) => renderDriverOverviewCard(card, true))}
                        </div>
                      )}
                    </div>
                  )}
              </div>
              }
              </div>
            </div> :

          <>
              <DriverRouteHeader
                activeDriver={activeDriver}
                currentUser={currentUser}
                isDriverOnline={isDriverOnline}
                driverFilter={driverFilter}
                effectiveDrivers={effectiveDrivers}
                handleDriverChange={handleDriverChange}
                selectedDate={selectedDate}
                driverFilteredDeliveries={driverFilteredDeliveries}
                driverOverviewStats={driverOverviewStats}
                statCardBaseWidth={statCardBaseWidth}
                handleStatMeasure={handleStatMeasure}
setIsMobileMenuOpen={setIsMobileMenuOpen}
              />

              <div className="flex-1 min-h-0 min-w-0 h-full max-h-full w-full max-w-full overflow-hidden">
                {renderDeliveries(filteredAndSortedDeliveries)}
              </div>
            </>
          }
        </div>

      </div>

      <AnimatePresence>
        {showDeliveryForm &&
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2 }}
          className="absolute inset-0 z-[10030] flex items-center justify-center bg-black/50 backdrop-blur-sm overflow-auto">

            <DeliveryForm
            delivery={editingDelivery}
            patients={effectivePatients || []}
            stores={stores || []}
            drivers={effectiveDrivers || []}
            onSave={handleSaveDelivery}
            onCancel={() => {setShowDeliveryForm(false);setEditingDelivery(null);}}
            suggestedDate={selectedDate ? format(selectedDate, 'yyyy-MM-dd') : format(new Date(), 'yyyy-MM-dd')}
            currentUser={currentUser}
            allDeliveries={effectiveDeliveries || []}
            initialDriverId={
            editingDelivery ?
            (effectiveDrivers || []).find((d) => d.id === editingDelivery.driver_id || d.appUserId === editingDelivery.driver_id || d.full_name === editingDelivery.driver_name || d.user_name === editingDelivery.driver_name)?.id :
            driverFilter === 'all' ? null : driverFilter
            }
            closeOnSave={true} />

          </motion.div>
        }

        <RouteMapView
          isOpen={showRouteMap}
          onClose={() => setShowRouteMap(false)}
          deliveries={filteredAndSortedDeliveries}
          patients={effectivePatients || []}
          stores={stores || []}
          drivers={effectiveDrivers || []}
          selectedDate={selectedDate}
          currentUser={currentUser} />

      </AnimatePresence>
    </div>);

}