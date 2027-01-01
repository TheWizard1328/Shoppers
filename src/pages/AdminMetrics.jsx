import { formatCurrency } from '@/components/utils/currencyFormat';
import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { globalFilters } from '../components/utils/globalFilters';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useCompanyStoreScope } from '@/components/utils/companyScope';
import { BarChart3, DollarSign, Store, Package, RefreshCw, TrendingUp, Users, Truck, Share2, Download } from 'lucide-react';
import { toast } from 'sonner';
import html2canvas from 'html2canvas';
import ScreenshotShareModal from '../components/common/ScreenshotShareModal';
import { buildMetricsReportPdf } from '../components/utils/metricsReportPdf';
import { base44 } from '@/api/base44Client';
import { getAdminMetricsAndPayrollData } from '@/functions/getAdminMetricsAndPayrollData';
import { BarChart, Bar, Cell, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer, Customized } from 'recharts';
import { getEffectiveUser } from '@/components/utils/auth';
import { offlineDB } from '@/components/utils/offlineDatabase';
import { isAppOwner, userHasRole } from '../components/utils/userRoles';
import { Switch } from '@/components/ui/switch';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import MonthlyStoreMetricsGrid from '../components/admin/MonthlyStoreMetricsGrid';
import { scopeMetricsToStores } from '../components/utils/scopeMetricsToStores';
import { useAppData } from '../components/utils/AppDataContext';
import DayByDayStoreMetricsGrid from '../components/admin/DayByDayStoreMetricsGrid';
import WeekendBands, { isWeekendDay, GroupCenteredLabels } from '../components/admin/WeekendBands';
import { isStatHoliday } from '../components/utils/albertaStatHolidays';

// Counts printed inside a stacked bar segment (owner request Dec 8 2026). A
// segment too short or too narrow to hold the number stays blank, so a chart with
// several stores ticked still reads cleanly.
const renderSegmentCount = ({ x, y, width, height, value }) => {
  const count = Number(value || 0);
  if (!count || height < 10 || width < 9) return null;
  const fontSize = width >= 13 ? 9 : 7.5;
  return (
    <text
      x={x + width / 2}
      y={y + height / 2}
      fill="#ffffff"
      stroke="rgba(15,23,42,0.45)"
      strokeWidth={2.5}
      paintOrder="stroke"
      fontSize={fontSize}
      fontWeight={700}
      textAnchor="middle"
      dominantBaseline="central">
      {count}
    </text>);

};

const MONTH_NAMES = [
'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];


const COLORS = {
  billable: '#10b981', // Green
  nonBillable: '#f97316' // Orange
};

const EMPTY_METRICS_DATA = {
  monthlyData: MONTH_NAMES.map((month) => ({ month, billable: 0, nonBillable: 0, total: 0 })),
  yearTotals: { billable: 0, nonBillable: 0, activeDrivers: 0 },
  storeDataByMonth: {},
  driverDataByMonth: {},
  driverDataByStore: {},
  dailyDriverData: {},
  storeData: [],
  driverData: [],
  dailyDeliveryData: {},
  dailyStoreData: {},
  monthlyStoreData: {},
  monthlyStoreFees: {},
  storeFeeTotals: {
    total_fees_owed: 0,
    app_fee_rate: 0,
    stores_paying_fees: 0,
    total_stores: 0,
    active_stores: 0,
    total_billable_while_paying: 0,
    monthlyFees: Array(12).fill(0),
    monthly_fees: Array(12).fill(0)
  },
  envelopeMetrics: { byStoreAndMonth: {}, yearTotals: { envelopeDeliveriesCount: 0, totalEnvelopeValue: 0, adjustedDeliveries: 0, actualDeliveries: 0 } }
};

import { previousYearRollover } from '@/components/payroll/previousYearRollover';

export default function AdminMetrics() {
  const [currentUser, setCurrentUser] = useState(null);
  const [hasAccess, setHasAccess] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isFetching, setIsFetching] = useState(false); // For year changes (doesn't hide content)
  const [selectedYear, setSelectedYear] = useState(new Date().getFullYear().toString());
  // JANUARY ROLLOVER (owner request Jan 1 2027): "the Payroll page, and Admin
  // Metrics default to the previous year if the last payroll for the previous
  // year is not yet finalized and the current month is Jan." The year is not
  // trusted until that check has run, so the first metrics fetch cannot waste a
  // read on an empty January.
  const [yearResolved, setYearResolved] = useState(false);
  const [selectedMonth, setSelectedMonth] = useState(null); // null = all year, 1-12 = specific month
  const [selectedStoreMonth, setSelectedStoreMonth] = useState(null); // { month, storeId, storeAbbr } for day-by-day breakdown
  const [metricsViewMode, setMetricsViewMode] = useState('deliveries'); // 'deliveries' | 'fees' | 'extra_km'
  const [showEnvelopeAdjustedTotals, setShowEnvelopeAdjustedTotals] = useState(false);
  const [selectedCityId, setSelectedCityId] = useState(null); // Will be set to user's city
  const [cities, setCities] = useState([]);
  const [appUsers, setAppUsers] = useState([]);
  // ── Multi-store selection (owner request Dec 8 2026) ──────────────────────
  const { stores: contextStores } = useAppData();

  // Every store in the selected city, in the same order the grid and the Stores
  // page use. The picker lists all of them, including stores with no data yet.
  // ── COMPANY SCOPE (owner report Dec 19 2026) ─────────────────────────────
  // "if the dashboard loads correctly but I switch to the payroll page, suddenly
  // it is displaying payroll for All Companies." Both companies' stores sit in
  // the same city, so the city filter alone could never separate them: with a
  // company picked, the store list here — and therefore every card, chart, grid,
  // share capture and export — narrows to that company's own stores.
  const { storeIds: companyStoreIds, companyIds: activeCompanyIds } = useCompanyStoreScope();
  const companyStoreSet = companyStoreIds && companyStoreIds.size > 0 ? companyStoreIds : null;

  const cityStores = useMemo(() => {
    return (contextStores || []).
    filter((store) => store?.abbreviation).
    filter((store) => !selectedCityId || store?.city_id === selectedCityId).
    filter((store) => !companyStoreSet || companyStoreSet.has(String(store.id))).
    sort((a, b) => (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity));
  }, [contextStores, selectedCityId, companyStoreSet]);

  const [rawMetricsData, setRawMetricsData] = useState(null);
  // Nothing ticked means every store, so the page opens unfiltered. Ticking one or
  // more narrows every card, chart, grid, share capture and export to those stores;
  // ticking them all is the same as ticking none. It resets when the city changes
  // because store ids are city-specific.
  const [selectedStoreIds, setSelectedStoreIds] = useState([]); // ticked stores; none ticked or all ticked = every store
  // Everything downstream reads the scoped payload, so a subset behaves exactly
  // like the whole city. Fetching, caching and sync keep using rawMetricsData.
  const storeFilterActive = selectedStoreIds.length > 0 && (cityStores.length === 0 || selectedStoreIds.length < cityStores.length);
  // The payload arrives for the whole CITY. A company pick is a store subset of
  // that same payload, so it rides the existing re-sum: scopeMetricsToStores
  // rebuilds every aggregate from the surviving store rows with the backend's own
  // formulas, which is exactly what a company-scoped view needs.
  const companyScopeStoreIds = useMemo(() => {
    if (!companyStoreSet) return null;
    const own = cityStores.map((store) => String(store.id));
    if (storeFilterActive) {
      const ticked = new Set(selectedStoreIds.map(String));
      return own.filter((id) => ticked.has(id));
    }
    return own;
  }, [companyStoreSet, cityStores, storeFilterActive, selectedStoreIds]);
  const metricsData = useMemo(
    () => scopeMetricsToStores(rawMetricsData, companyScopeStoreIds || (storeFilterActive ? selectedStoreIds : null)),
    [rawMetricsData, storeFilterActive, selectedStoreIds, companyScopeStoreIds]
  );
  const citySelectTriggerRef = useRef(null);
  const metricsContentRef = useRef(null);
  const metricsScrollRef = useRef(null);
  const [screenshotDataUrl, setScreenshotDataUrl] = useState(null);
  const [showScreenshotModal, setShowScreenshotModal] = useState(false);
  const [isCapturingScreenshot, setIsCapturingScreenshot] = useState(false);

  // Unified fee totals (supports both admin metrics and store metrics shapes)
  const feeTotals = useMemo(() => {
    const totals = metricsData?.storeFeeTotals || metricsData?.totals || {};
    return totals || {};
  }, [metricsData]);
  const [error, setError] = useState(null);
  const [initialCitySet, setInitialCitySet] = useState(false);
  const [showDayByDay, setShowDayByDay] = useState(false); // Toggle for day-by-day view
  const [selectedDriverId, setSelectedDriverId] = useState('all'); // Filter by driver
  const [isManualRefreshing, setIsManualRefreshing] = useState(false);
  const [liveSyncStatus, setLiveSyncStatus] = useState(null);
  const [isBackgroundSyncing, setIsBackgroundSyncing] = useState(false);
  const [backgroundSyncLabel, setBackgroundSyncLabel] = useState('');
  const backgroundSyncLabelTimerRef = useRef(null);
  const [showBackgroundSyncLabel, setShowBackgroundSyncLabel] = useState(false);
  const [loadedFromOffline, setLoadedFromOffline] = useState(false);
  const backgroundSyncStartedRef = useRef(false);
  const lastBackgroundSyncKeyRef = useRef('');
  const lastBackgroundSyncAtRef = useRef(0);
  const inFlightMetricsRequestRef = useRef(null);
  const lastMetricsRequestKeyRef = useRef('');
  const latestSelectionRef = useRef({ year: null, cityId: null });
  const servedOfflineForSelectionRef = useRef('');
  const last429AtRef = useRef(0);

  const availableYears = useMemo(() => {
    const currentYear = new Date().getFullYear();
    return [currentYear, currentYear - 1, currentYear - 2];
  }, []);

  // Check access and load cities
  useEffect(() => {
    return () => {
      if (backgroundSyncLabelTimerRef.current) clearTimeout(backgroundSyncLabelTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const checkAccess = async () => {
      try {
        const user = await getEffectiveUser();
        setCurrentUser(user);
        setHasAccess(isAppOwner(user) || userHasRole(user, 'admin'));

        // Load cities for filter (offline-first)
        const cachedCities = await offlineDB.getAll(offlineDB.STORES.CITIES).catch(() => []);
        if (cachedCities?.length) {
          const sortedCachedCities = cachedCities.sort((a, b) => (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity));
          setCities(sortedCachedCities);
        }

        const [citiesData, appUsersData] = await Promise.all([
        base44.entities.City.list(),
        base44.entities.AppUser.list('sort_order', 200, null, 'id,user_id,user_name,app_roles,status,driver_status,driver_id,driver_name,store_ids,city_id,city_ids,sort_order,role,full_name,created_date,updated_date')]
        );
        const sortedCities = citiesData.sort((a, b) => (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity));
        setCities(sortedCities);
        setAppUsers(appUsersData);

        // Default to sidebar city filter, then user's city_id, then first city
        const sidebarCityId = globalFilters.getSelectedCityId();
        const defaultCityId = sidebarCityId || user?.city_id || sortedCities[0]?.id || null;
        if (defaultCityId) {
          setSelectedCityId(defaultCityId);
          setInitialCitySet(true);
        }
      } catch (error) {
        console.error('Access check failed:', error);
        setHasAccess(false);
      }
    };
    checkAccess();
  }, []);

  // OWNER REPORT (Dec 10 2026): a device could render the pack from its own cached
  // payload before the background refresh landed, and a payload written before the
  // inter-store split carries no ISP/ISD counters at all, so the columns read 0.
  // The key is versioned with the payload SHAPE, so a shape change starts every
  // device clean instead of serving a stale copy that looks complete.
  const getAdminMetricsCacheKey = useCallback((year, cityId) => `admin-metrics-v3-${year}-${cityId}`, []);

  const loadOfflineMetrics = useCallback(async (year, cityId) => {
    const cacheId = getAdminMetricsCacheKey(year, cityId);
    const cached = await offlineDB.getById(offlineDB.STORES.ADMIN_METRICS_CACHE, cacheId);
    if (!cached?.metricsData) return false;

    setRawMetricsData((prev) => prev || cached.metricsData);
    setLiveSyncStatus(cached.liveSyncStatus || null);
    setLoadedFromOffline(true);
    setIsLoading(false);
    return true;
  }, [getAdminMetricsCacheKey]);

  const saveOfflineMetrics = useCallback(async (year, cityId, data, syncStatus) => {
    const cacheId = getAdminMetricsCacheKey(year, cityId);
    await offlineDB.save(offlineDB.STORES.ADMIN_METRICS_CACHE, {
      id: cacheId,
      year: parseInt(year, 10),
      city_id: cityId,
      metricsData: data,
      liveSyncStatus: syncStatus,
      updated_date: new Date().toISOString()
    });
  }, [getAdminMetricsCacheKey]);

  const runBackgroundSummaryRefresh = useCallback(async (year, cityId, forceRefresh = false) => {
    if (!hasAccess || !cityId) return;
    if (!forceRefresh && Date.now() - last429AtRef.current < 15000) return;

    const syncMonthLabel = selectedMonth ?
    `${MONTH_NAMES[selectedMonth - 1]} ${year}` :
    `Current month ${MONTH_NAMES[new Date().getMonth()]} ${new Date().getFullYear()}`;
    const syncDriverLabel = selectedDriverId === 'all' ?
    'All drivers' :
    metricsData?.driverData?.find((d) => d.driverId === selectedDriverId)?.name || 'Selected driver';

    const syncKey = `${year}-${cityId}-${selectedMonth || 'all'}-${selectedDriverId || 'all'}`;
    const now = Date.now();
    if (!forceRefresh && lastBackgroundSyncKeyRef.current === syncKey && now - lastBackgroundSyncAtRef.current < 60000) return;
    lastBackgroundSyncKeyRef.current = syncKey;
    lastBackgroundSyncAtRef.current = now;

    const syncingLabel = `${syncMonthLabel} • ${syncDriverLabel}`;
    setBackgroundSyncLabel(syncingLabel);
    if (backgroundSyncLabelTimerRef.current) clearTimeout(backgroundSyncLabelTimerRef.current);
    setShowBackgroundSyncLabel(false);
    backgroundSyncLabelTimerRef.current = setTimeout(() => {
      setShowBackgroundSyncLabel(true);
    }, 600);
    setIsBackgroundSyncing(true);
    try {
      const targetYear = parseInt(year, 10);
      const currentYear = new Date().getFullYear();
      const response = await getAdminMetricsAndPayrollData({
        adminMetricsYear: targetYear,
        adminMetricsCityId: cityId === 'all' ? null : cityId,
        forceRefreshCurrentYear: forceRefresh,
        refreshCurrentMonthSummary: !forceRefresh && targetYear === currentYear,
        payrollYear: null,
        payrollCityId: null,
        payrollDriverId: null
      });

      const data = response?.data?.adminMetrics || response?.adminMetrics || EMPTY_METRICS_DATA;
      const syncStatus = response?.data?.adminMetricsMeta || response?.adminMetricsMeta || {
        source: 'summary',
        currentMonthSynced: false,
        liveWindowApplied: false,
        liveWindowDays: 7
      };
      // Coverage report (owner request Nov 5 2026: "it's not checking the months
      // that actually have data to see if they're correct"). The backend now
      // says which months the response was composed from and which months it
      // found damaged and rebuilt in this request; warn-level so it survives the
      // production console strip and lands in the hourly digest.
      const _coverage = syncStatus?.monthCoverage;
      if (Array.isArray(_coverage)) {
        console.warn(`[AdminMetrics] engine=${syncStatus?.engineVersion || '?'} year=${targetYear} months=[${_coverage.join(',')}] rebuilt=[${(syncStatus?.damagedMonths || []).join(',')}] force=${forceRefresh}`);
      }
      if (!data?.error && latestSelectionRef.current.year === year && latestSelectionRef.current.cityId === cityId) {
        setRawMetricsData(data);
        setLiveSyncStatus(syncStatus);
        setLoadedFromOffline(false);
        await saveOfflineMetrics(year, cityId, data, syncStatus);
      }
    } catch (err) {
      const status = err?.response?.status || err?.status;
      if (status === 429) {
        last429AtRef.current = Date.now();
      }
      if (!metricsData) {
        const hadOfflineData = await loadOfflineMetrics(year, cityId);
        if (!hadOfflineData && status !== 429) {
          setError(err?.response?.data?.error || err.message || 'Failed to load metrics');
        }
      }
      console.error('Background summary refresh failed:', err);
    } finally {
      if (backgroundSyncLabelTimerRef.current) {
        clearTimeout(backgroundSyncLabelTimerRef.current);
        backgroundSyncLabelTimerRef.current = null;
      }
      setShowBackgroundSyncLabel(false);
      setBackgroundSyncLabel('');
      setIsBackgroundSyncing(false);
    }
  }, [
  hasAccess,
  loadOfflineMetrics,
  metricsData,
  saveOfflineMetrics,
  selectedMonth,
  selectedDriverId]
  );

  // Fetch metrics from backend - only when year or city changes or on initial load
  const fetchMetrics = useCallback(async (year, cityId, isInitial = false) => {
    if (!hasAccess || !cityId) return;

    const isForceRefresh = isInitial === 'force-refresh';
    const shouldUseOfflineFirst = isInitial === true;
    const selectionKey = `${year}-${cityId}`;
    const requestKey = `${selectionKey}-${isForceRefresh ? 'force' : shouldUseOfflineFirst ? 'initial' : 'normal'}`;

    if (inFlightMetricsRequestRef.current && lastMetricsRequestKeyRef.current === requestKey) {
      return inFlightMetricsRequestRef.current;
    }

    latestSelectionRef.current = { year, cityId };

    const runRequest = async () => {
      setError(null);

      if (shouldUseOfflineFirst) {
        setIsLoading(true);
        const hadOfflineData = await loadOfflineMetrics(year, cityId);
        setIsLoading(false);
        if (hadOfflineData) {
          servedOfflineForSelectionRef.current = selectionKey;
          runBackgroundSummaryRefresh(year, cityId, false);
          return;
        }
      }

      setIsFetching(true);
      setIsLoading(!metricsData);
      try {
        await runBackgroundSummaryRefresh(year, cityId, isForceRefresh);
      } catch (err) {
        const status = err?.response?.status || err?.status;
        if (!metricsData && status !== 429) {
          setError(err?.response?.data?.error || err.message || 'Failed to load metrics');
        }
      } finally {
        setIsLoading(false);
        setIsFetching(false);
        inFlightMetricsRequestRef.current = null;
        lastMetricsRequestKeyRef.current = '';
      }
    };

    lastMetricsRequestKeyRef.current = requestKey;
    inFlightMetricsRequestRef.current = runRequest();
    return inFlightMetricsRequestRef.current;
  }, [hasAccess, loadOfflineMetrics, metricsData, runBackgroundSummaryRefresh]);

  // Resolve the default year once (January + an unfinalized last payroll of the
  // previous year ⇒ open on that year instead of the empty new one).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      let target = new Date().getFullYear();
      try {
        const rollover = await previousYearRollover();
        if (rollover.applies) target = rollover.year;
      } catch (_) { /* keep the current year on any read failure */ }
      if (cancelled) return;
      setSelectedYear(String(target));
      setYearResolved(true);
    })();
    return () => { cancelled = true; };
  }, []);

  // Initial load - wait for city to be set
  useEffect(() => {
    if (hasAccess && initialCitySet && selectedCityId && yearResolved) {
      fetchMetrics(selectedYear, selectedCityId, true);
    }
  }, [hasAccess, initialCitySet, selectedCityId, selectedYear, yearResolved, fetchMetrics]);

  // Refresh metrics only on explicit manual refreshes or when a route shift completes.
  useEffect(() => {
    const handleRouteShiftCompleted = () => {
      const currentYear = new Date().getFullYear();
      if (selectedYear === currentYear.toString() && hasAccess && selectedCityId) {
        fetchMetrics(selectedYear, selectedCityId, false);
      }
    };

    window.addEventListener('routeShiftCompleted', handleRouteShiftCompleted);

    return () => {
      window.removeEventListener('routeShiftCompleted', handleRouteShiftCompleted);
    };
  }, [selectedYear, hasAccess, selectedCityId, fetchMetrics]);

  // Handle year change without full refresh
  const handleYearChange = (newYear) => {
    if (newYear === selectedYear) return;
    backgroundSyncStartedRef.current = false;
    servedOfflineForSelectionRef.current = '';
    setSelectedYear(newYear);
    setSelectedDriverId('all');
  };

  // Handle city change
  const handleCityChange = (newCityId) => {
    if (!newCityId || newCityId === 'all' || newCityId === selectedCityId) return;
    setSelectedCityId(newCityId);
    setRawMetricsData(null);
    setLoadedFromOffline(false);
    setSelectedStoreIds(null); // store ids are city-specific, so a new city starts at all stores
    servedOfflineForSelectionRef.current = '';
    backgroundSyncStartedRef.current = false;
  };

  // A ticked box means "show only the ticked stores", so every box starts clear.
  const isStoreSelected = useCallback((storeId) => {
    if (!storeId) return false;
    return selectedStoreIds.includes(storeId);
  }, [selectedStoreIds]);

  const toggleStoreSelection = useCallback((storeId) => {
    if (!storeId) return;
    setSelectedStoreIds((prev) =>
    prev.includes(storeId) ? prev.filter((id) => id !== storeId) : [...prev, storeId]
    );
  }, []);

  const clearStoreSelection = useCallback(() => setSelectedStoreIds([]), []);

  const storeSelectionCount = storeFilterActive ? selectedStoreIds.length : cityStores.length;
  const storeFilterLabel = storeFilterActive ?
  `${selectedStoreIds.length} of ${cityStores.length || selectedStoreIds.length} Stores` :
  'All Stores';
  // Named inside the captured area so a shared screenshot says which stores it covers.
  const storeSelectionNames = useMemo(() => {
    if (!storeFilterActive) return '';
    const byId = new Map(cityStores.map((store) => [store.id, store.abbreviation]));
    return selectedStoreIds.map((id) => byId.get(id)).filter(Boolean).join(', ');
  }, [cityStores, storeFilterActive, selectedStoreIds]);

  const handleManualRefresh = async () => {
    setIsManualRefreshing(true);
    backgroundSyncStartedRef.current = true;
    servedOfflineForSelectionRef.current = '';
    await fetchMetrics(selectedYear, selectedCityId, 'force-refresh');
    setIsManualRefreshing(false);
  };

  useEffect(() => {
    if (!hasAccess || !selectedCityId || !selectedYear || !metricsData) return;
    if (backgroundSyncStartedRef.current) return;
    if (!loadedFromOffline) return;

    backgroundSyncStartedRef.current = true;
    runBackgroundSummaryRefresh(selectedYear, selectedCityId, false);
  }, [hasAccess, selectedCityId, selectedYear, metricsData, loadedFromOffline, runBackgroundSummaryRefresh]);

  // Filter data based on selected month, store, and driver (client-side filtering)
  const filteredData = useMemo(() => {
    if (!metricsData) return null;

    // Helper: filter daily driver data by selectedDriverId
    const filterDailyByDriver = (entries = []) => {
      if (selectedDriverId === 'all') return entries;
      return entries.filter((d) => d.driverId === selectedDriverId);
    };

    // Helper: aggregate store totals from daily driver data (respects driver filter)
    const aggregateStoreFromDriverData = (monthNumber) => {
      const dailyDriverData = metricsData.dailyDriverData?.[monthNumber] || {};
      const storeAgg = {};
      Object.entries(dailyDriverData).forEach(([storeId, entries]) => {
        const filtered = filterDailyByDriver(entries);
        if (!filtered.length) return;
        if (!storeAgg[storeId]) storeAgg[storeId] = { storeId, completed: 0, failed: 0, afterHours: 0, fees: 0, extraKm: 0 };
        filtered.forEach((e) => {
          storeAgg[storeId].completed += e.billable || 0;
          storeAgg[storeId].nonBillable = (storeAgg[storeId].nonBillable || 0) + (e.nonBillable || 0);
          storeAgg[storeId].extraKm += e.extra_km || e.extraKm || 0;
        });
      });
      return storeAgg;
    };

    // Store + Month selected: show day-by-day breakdown for that store
    if (selectedStoreMonth) {
      let dailyData = metricsData.dailyStoreData?.[selectedStoreMonth.month]?.[selectedStoreMonth.storeId] || [];
      // If driver filter is active, approximate by filtering dailyDriverData for this store
      if (selectedDriverId !== 'all') {
        const driverEntries = filterDailyByDriver(
          metricsData.dailyDriverData?.[selectedStoreMonth.month]?.[selectedStoreMonth.storeId] || []
        );
        const byDay = driverEntries.reduce((acc, e) => {
          if (!acc[e.day]) acc[e.day] = { day: e.day, completed: 0, failed: 0, afterHours: 0, fees: 0, extraKm: 0 };
          acc[e.day].completed += e.billable || 0;
          acc[e.day].extraKm += e.extra_km || e.extraKm || 0;
          return acc;
        }, {});
        dailyData = Object.values(byDay);
      }
      const dailyDataWithFees = dailyData.map((day) => ({ ...day, fees: day.fees || 0 }));
      return { ...metricsData, storeData: dailyDataWithFees, isDailyBreakdown: true };
    }

    // Only month selected: filter all graphs by month (and driver if set)
    if (selectedMonth) {
      const monthStoreData = metricsData.storeDataByMonth?.[selectedMonth] || metricsData.storeData;
      const monthStoreDataWithFees = metricsData.monthlyStoreData?.[selectedMonth] || metricsData.monthlyStoreFees?.[selectedMonth] || [];
      const monthFees = feeTotals?.monthly_fees?.[selectedMonth - 1] ?? feeTotals?.monthlyFees?.[selectedMonth - 1] ?? 0;

      let mergedStoreData;
      if (selectedDriverId !== 'all') {
        // Re-aggregate store totals from driver-filtered daily data
        const driverAgg = aggregateStoreFromDriverData(selectedMonth);
        mergedStoreData = (monthStoreData || []).map((store) => {
          const agg = driverAgg[store.storeId] || {};
          const feeData = monthStoreDataWithFees.find((s) => s.abbreviation === store.abbreviation || s.storeAbbr === store.abbreviation);
          return {
            ...store,
            completed: agg.completed || 0,
            failed: agg.failed || 0,
            afterHours: agg.afterHours || 0,
            returned: store.returned || 0,
            extraKm: agg.extraKm || 0,
            fees: feeData?.fees ?? feeData?.total_fees ?? 0
          };
        });
      } else {
        mergedStoreData = (monthStoreData || []).map((store) => {
          const feeData = monthStoreDataWithFees.find((s) => s.abbreviation === store.abbreviation || s.storeAbbr === store.abbreviation);
          return { ...store, fees: feeData?.fees ?? feeData?.total_fees ?? 0 };
        });
      }

      return { ...metricsData, storeData: mergedStoreData, displayedFees: monthFees, isDailyBreakdown: false };
    }

    // Nothing selected: return all year data with fees merged (driver filter applied via getFilteredDriverData elsewhere)
    const allMonthsStoreFees = {};
    for (let m = 1; m <= 12; m++) {
      const monthData = metricsData.monthlyStoreData?.[m] || metricsData.monthlyStoreFees?.[m] || [];
      monthData.forEach((s) => {
        const abbr = s.abbreviation || s.storeAbbr;
        if (!abbr) return;
        if (!allMonthsStoreFees[abbr]) allMonthsStoreFees[abbr] = 0;
        allMonthsStoreFees[abbr] += s.fees ?? s.total_fees ?? 0;
      });
    }

    let storeDataWithFees;
    if (selectedDriverId !== 'all') {
      // Aggregate across all months for the selected driver
      const yearAgg = {};
      for (let m = 1; m <= 12; m++) {
        const agg = aggregateStoreFromDriverData(m);
        Object.entries(agg).forEach(([storeId, vals]) => {
          if (!yearAgg[storeId]) yearAgg[storeId] = { storeId, completed: 0, failed: 0, afterHours: 0, extraKm: 0 };
          yearAgg[storeId].completed += vals.completed || 0;
          yearAgg[storeId].failed += vals.failed || 0;
          yearAgg[storeId].afterHours += vals.afterHours || 0;
          yearAgg[storeId].extraKm += vals.extraKm || 0;
        });
      }
      storeDataWithFees = (metricsData.storeData || []).map((store) => ({
        ...store,
        completed: yearAgg[store.storeId]?.completed || 0,
        failed: yearAgg[store.storeId]?.failed || 0,
        afterHours: yearAgg[store.storeId]?.afterHours || 0,
        returned: store.returned || 0,
        extraKm: yearAgg[store.storeId]?.extraKm || 0,
        fees: allMonthsStoreFees[store.abbreviation] || 0
      }));
    } else {
      storeDataWithFees = (metricsData.storeData || []).map((store) => ({
        ...store,
        fees: allMonthsStoreFees[store.abbreviation] || 0
      }));
    }

    return { ...metricsData, storeData: storeDataWithFees };
  }, [metricsData, selectedMonth, selectedStoreMonth, selectedDriverId, feeTotals]);

  // Filter driver data based on selected driver
  // ── Unknown Driver export (owner request Nov 6 2026) ─────────────────────
  // Every payable delivery whose driver_id has no AppUser record lands in the
  // "Unknown Driver" bar. This pulls those rows (paged) and downloads them as a
  // CSV that Excel opens directly: date, actual delivery time, store, driver id,
  // COD required / collected / method and status.
  const [isExportingUnknown, setIsExportingUnknown] = useState(false);
  const exportUnknownDriverRows = useCallback(async () => {
    setIsExportingUnknown(true);
    try {
      const allRows = [];
      let offset = 0;
      for (let page = 0; page < 25; page++) {
        const response = await base44.functions.invoke('unknownDriverReport', {
          year: parseInt(selectedYear, 10), offset, limit: 300
        });
        const data = response?.data || response;
        const rows = Array.isArray(data?.rows) ? data.rows : [];
        allRows.push(...rows);
        offset = data?.next_offset;
        if (offset == null || !rows.length) break;
      }
      if (!allRows.length) {
        toast.info(`No unknown-driver deliveries found for ${selectedYear}`);
        return;
      }
      const header = ['Delivery Date', 'Actual Delivery Time', 'Store', 'Driver ID', 'Driver Name', 'COD Required', 'COD Collected', 'COD Method', 'Status'];
      const esc = (value) => `"${String(value ?? '').replace(/"/g, '""')}"`;
      const csv = [header.map(esc).join(','), ...allRows.map((row) => row.map(esc).join(','))].join('\n');
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `rxdeliver-unknown-driver-${selectedYear}.csv`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
      toast.success(`Exported ${allRows.length} unknown-driver deliveries`);
    } catch (error) {
      toast.error(`Export failed: ${error?.message || 'unknown error'}`);
    } finally {
      setIsExportingUnknown(false);
    }
  }, [selectedYear]);

  const getFilteredDriverData = useCallback((driverData) => {
    if (selectedDriverId === 'all' || !driverData) return driverData;
    return driverData.filter((d) => d.driverId === selectedDriverId);
  }, [selectedDriverId]);

  // Shared CAD formatter (scan item 4, Nov 21 2026): this used to format USD.
  const formatCurrencyLocal = formatCurrency;

  const displayMetricsData = metricsData || EMPTY_METRICS_DATA;
  // Untouched payload: the store bar chart keeps every store visible while a store
  // filter is on, fading the ones that are not ticked (owner request Dec 8 2026).
  const rawDisplayMetricsData = rawMetricsData || EMPTY_METRICS_DATA;
  const showNoDataMessage = !!selectedCityId && !isLoading && !error && !metricsData;

  const bottomStoreChartData = useMemo(() => {
    if (!metricsData) return [];

    if (filteredData?.isDailyBreakdown) {
      const daysInMonth = new Date(parseInt(selectedYear), selectedStoreMonth.month, 0).getDate();
      const rawDailyData = filteredData.storeData || [];
      const dataByDay = new Map(rawDailyData.map((d) => [d.day, d]));

      return Array.from({ length: daysInMonth }, (_, index) => {
        const day = index + 1;
        const existing = dataByDay.get(day);
        const totalReturned = existing?.returned || 0;
        const totalCompleted = (existing?.completed || 0) + (existing?.afterHours || 0);
        const totalFailed = existing?.failed || 0;
        const fees = existing?.fees || 0;
        const extraKm = existing?.extra_km || existing?.extraKm || 0;
        const afterHours = existing?.afterHours || 0;
        return {
          day,
          totalCompleted,
          totalFailed,
          totalReturned,
          afterHours,
          envelopeCount: 0,
          fees,
          extraKm,
          totalDeliveries: totalCompleted + totalFailed + totalReturned
        };
      });
    }

    // With a store filter on, every store keeps its bar so the whole city stays
    // readable; the ticked ones stay solid and the rest fade back.
    const fadeUnselected = storeFilterActive && selectedDriverId === 'all';
    let chartStoreRows;
    if (fadeUnselected) {
      if (selectedMonth) {
        const monthStoreRows = rawDisplayMetricsData.storeDataByMonth?.[selectedMonth] || rawDisplayMetricsData.storeData || [];
        const monthFeeRows = rawDisplayMetricsData.monthlyStoreData?.[selectedMonth] || rawDisplayMetricsData.monthlyStoreFees?.[selectedMonth] || [];
        chartStoreRows = monthStoreRows.map((store) => {
          const feeData = monthFeeRows.find((row) => row.abbreviation === store.abbreviation || row.storeAbbr === store.abbreviation);
          return { ...store, fees: feeData?.fees ?? feeData?.total_fees ?? 0 };
        });
      } else {
        chartStoreRows = rawDisplayMetricsData.storeData || [];
      }
    } else {
      chartStoreRows = filteredData?.storeData || displayMetricsData.storeData || [];
    }
    const envelopeSource = fadeUnselected ? rawDisplayMetricsData.envelopeMetrics : metricsData.envelopeMetrics;

    return chartStoreRows.
    slice().
    filter((item) => {
      const totalDeliveries = (item.completed || 0) + (item.failed || 0) + (item.afterHours || 0) + (item.returned || 0);
      const extraKm = item.extra_km || item.extraKm || 0;
      return totalDeliveries > 0 || (item.fees || 0) > 0 || extraKm > 0;
    }).
    sort((a, b) => (a.sortOrder ?? Infinity) - (b.sortOrder ?? Infinity)).
    map((item) => {
      let envelopeValue = 0;
      if (showEnvelopeAdjustedTotals && envelopeSource?.byStoreAndMonth?.[item.storeId]) {
        if (selectedMonth) {
          envelopeValue = envelopeSource.byStoreAndMonth[item.storeId][selectedMonth]?.totalEnvelopeValue || 0;
        } else {
          const storeMonthData = envelopeSource.byStoreAndMonth[item.storeId];
          for (const month in storeMonthData) {
            envelopeValue += storeMonthData[month]?.totalEnvelopeValue || 0;
          }
        }
      }

      const totalReturned = item.returned || 0;
      const totalCompleted = (item.completed || 0) + (item.afterHours || 0);
      const totalFailed = item.failed || 0;
      const extraKm = item.extra_km || item.extraKm || 0;

      return {
        ...item,
        totalCompleted,
        totalFailed,
        totalReturned,
        envelopeCount: envelopeValue,
        fees: item.fees || 0,
        extraKm,
        totalDeliveries: totalCompleted + totalFailed + totalReturned,
        dimmed: fadeUnselected ? !isStoreSelected(item.storeId) : false
      };
    });
  }, [displayMetricsData.storeData, filteredData, metricsData, rawDisplayMetricsData, selectedMonth, selectedStoreMonth, selectedYear, showEnvelopeAdjustedTotals, storeFilterActive, selectedDriverId, isStoreSelected]);

  // One fade cell per bar so an unticked store reads back at 25% instead of vanishing.
  const storeBarFadeCells = bottomStoreChartData.map((row, index) =>
  <Cell
    key={row.storeId || row.abbreviation || row.day || index}
    fillOpacity={row.dimmed ? 0.25 : 1} />

  );

  const bottomTimeChartData = useMemo(() => {
    if (!metricsData) return [];

    if (!selectedMonth) {
      if (metricsViewMode === 'fees') {
        return MONTH_NAMES.map((month, index) => ({
          month,
          fees: feeTotals?.monthly_fees?.[index] ?? feeTotals?.monthlyFees?.[index] ?? 0
        }));
      }

      if (metricsViewMode === 'extra_km') {
        return MONTH_NAMES.map((month, index) => {
          const monthNumber = index + 1;
          const monthRows = metricsData.monthlyStoreExtraKm?.[monthNumber] || [];
          const extraKm = monthRows.reduce((sum, row) => sum + (row.extra_km || row.extraKm || row.total_extra_km || 0), 0);
          return { month, extraKm };
        });
      }

      if (selectedDriverId === 'all') return displayMetricsData.monthlyData;
      // dailyDriverData is keyed by month (1-12), then by driverId, entries have { day, billable, nonBillable }
      const result = Array(12).fill(null).map((_, i) => ({ billable: 0, nonBillable: 0, adjustedDeliveries: 0, month: MONTH_NAMES[i] }));
      if (metricsData.dailyDriverData) {
        for (let m = 1; m <= 12; m++) {
          const driverEntries = metricsData.dailyDriverData[m]?.[selectedDriverId] || [];
          driverEntries.forEach((entry) => {
            result[m - 1].billable += entry.billable || 0;
            result[m - 1].nonBillable += entry.nonBillable || 0;
          });
        }
      }
      return result;
    }

    const daysInMonth = new Date(parseInt(selectedYear), selectedMonth, 0).getDate();

    if (metricsViewMode === 'fees') {
      // If a specific store+month is selected, use the already-computed bottomStoreChartData
      if (selectedStoreMonth) {
        return bottomStoreChartData || [];
      }

      // City-wide daily fees: sum actual per-day fees from dailyStoreData (backend already respects app_fee_history)
      return Array.from({ length: daysInMonth }, (_, index) => {
        const day = index + 1;
        const totalFees = Object.values(metricsData.dailyStoreData?.[selectedMonth] || {}).reduce((sum, storeDays) => {
          const entry = (storeDays || []).find((item) => item.day === day);
          return sum + (entry?.fees || 0);
        }, 0);
        return { day, fees: totalFees };
      });
    }

    if (metricsViewMode === 'extra_km') {
      if (selectedStoreMonth) {
        return bottomStoreChartData.map((item) => ({ day: item.day, extraKm: item.extraKm || 0 }));
      }
      return Array.from({ length: daysInMonth }, (_, index) => {
        const day = index + 1;
        const extraKm = Object.values(metricsData.dailyStoreData?.[selectedMonth] || {}).reduce((sum, storeDays) => {
          const entry = (storeDays || []).find((item) => item.day === day);
          return sum + (entry?.extra_km || entry?.extraKm || 0);
        }, 0);
        return { day, extraKm };
      });
    }

    let rawDailyData;
    if (selectedDriverId !== 'all') {
      // dailyDriverData[month][driverId] = [{ day, billable, nonBillable }]
      rawDailyData = metricsData.dailyDriverData?.[selectedMonth]?.[selectedDriverId] || [];
    } else {
      rawDailyData = metricsData.dailyDeliveryData?.[selectedMonth] || [];
    }

    const dataByDay = new Map(rawDailyData.map((d) => [d.day, d]));
    return Array.from({ length: daysInMonth }, (_, index) => {
      const day = index + 1;
      const existing = dataByDay.get(day);
      return {
        day,
        billable: existing?.billable || 0,
        nonBillable: existing?.nonBillable || 0,
        adjustedDeliveries: existing?.adjustedDeliveries || 0
      };
    });
  }, [bottomStoreChartData, displayMetricsData.dailyDeliveryData, displayMetricsData.monthlyData, feeTotals, metricsData, metricsViewMode, selectedDriverId, selectedMonth, selectedStoreMonth, selectedYear]);

  const bottomDriverChartData = useMemo(() => {
    if (!metricsData) return [];

    const aggregateDriverData = (entries = []) => {
      const aggregated = entries.reduce((acc, entry) => {
        const existing = acc.find((item) => item.driverId === entry.driverId);
        if (existing) {
          existing.billable += entry.billable || 0;
          existing.nonBillable += entry.nonBillable || 0;
          existing.adjustedDeliveries += entry.adjustedDeliveries || 0;
          existing.fees += entry.fees || 0;
          existing.extraKm += entry.extra_km || entry.extraKm || 0;
        } else {
          acc.push({
            ...entry,
            billable: entry.billable || 0,
            nonBillable: entry.nonBillable || 0,
            adjustedDeliveries: entry.adjustedDeliveries || 0,
            fees: entry.fees || 0,
            extraKm: entry.extra_km || entry.extraKm || 0
          });
        }
        return acc;
      }, []);

      return getFilteredDriverData(aggregated) || [];
    };

    const driverData = selectedStoreMonth ?
    aggregateDriverData(Object.values(metricsData.dailyDriverData?.[selectedStoreMonth.month] || {}).flat()) :
    selectedMonth ?
    aggregateDriverData(Object.values(metricsData.dailyDriverData?.[selectedMonth] || {}).flat()) :
    getFilteredDriverData(displayMetricsData.driverData || []) || [];

    return driverData.
    slice().
    filter((driver) => {
      if (metricsViewMode === 'fees') return (driver.fees || 0) > 0;
      if (metricsViewMode === 'extra_km') return (driver.extraKm || 0) > 0;
      return (driver.billable || 0) + (driver.nonBillable || 0) > 0;
    }).
    sort((a, b) => {
      const aValue = metricsViewMode === 'fees' ? a.fees || 0 : metricsViewMode === 'extra_km' ? a.extraKm || 0 : (a.billable || 0) + (a.nonBillable || 0);
      const bValue = metricsViewMode === 'fees' ? b.fees || 0 : metricsViewMode === 'extra_km' ? b.extraKm || 0 : (b.billable || 0) + (b.nonBillable || 0);
      return bValue - aValue;
    });
  }, [displayMetricsData.driverData, getFilteredDriverData, metricsData, metricsViewMode, selectedMonth, selectedStoreMonth]);

  const needsCitySelection = hasAccess && cities.length > 0 && !selectedCityId;

  useEffect(() => {
    if (!needsCitySelection) return;
    const timer = setTimeout(() => {
      citySelectTriggerRef.current?.click();
    }, 150);
    return () => clearTimeout(timer);
  }, [needsCitySelection]);

  // Drivers who have deliveries in the selected month (or any month of the year)
  const driverDisplayName = useCallback((driver) => {
    if (!driver) return '';
    const appUser = appUsers.find((user) => user.user_id === driver.driverId || user.id === driver.driverId);
    return appUser?.user_name || appUser?.full_name || driver.name || 'Unknown Driver';
  }, [appUsers]);

  const driversWithDeliveries = useMemo(() => {
    if (!metricsData?.driverData) return [];
    const all = metricsData.driverData;
    if (!selectedMonth) return all.
    filter((d) => (d.billable || 0) + (d.nonBillable || 0) > 0).
    sort((a, b) => {
      const auA = appUsers.find((u) => u.user_id === a.driverId || u.id === a.driverId);
      const auB = appUsers.find((u) => u.user_id === b.driverId || u.id === b.driverId);
      return (auA?.sort_order ?? 999) - (auB?.sort_order ?? 999);
    });
    const monthDriverData = metricsData.dailyDriverData?.[selectedMonth];
    if (!monthDriverData) return [];
    const driverIdsInMonth = new Set(
      Object.values(monthDriverData).flat().filter((d) => (d.billable || 0) + (d.nonBillable || 0) > 0).map((d) => d.driverId)
    );
    return all.
    filter((d) => driverIdsInMonth.has(d.driverId)).
    sort((a, b) => {
      const auA = appUsers.find((u) => u.user_id === a.driverId || u.id === a.driverId);
      const auB = appUsers.find((u) => u.user_id === b.driverId || u.id === b.driverId);
      return (auA?.sort_order ?? 999) - (auB?.sort_order ?? 999);
    });
  }, [metricsData, selectedMonth, appUsers]);

  // ── Month-by-month Store Breakdown (owner correction Dec 8 2026): as soon as ONE
  // or more stores are ticked the Store Breakdown graph itself flips from
  // store-by-store to month-to-month, drawing one stacked bar per ticked store per
  // month (completed / failed / returns). Nothing ticked, a single driver picked or
  // a store drill-down keep the original store-by-store graph.
  const multiStoreMonthView = storeFilterActive && selectedDriverId === 'all' && !selectedStoreMonth;
  // Owner request Dec 9 2026: with a store subset live the card shows months, and
  // once a single month is picked it switches to that month day by day, still one
  // bar per ticked store. Both granularities feed the same chart and number rows.
  const storeBreakdownChart = useMemo(() => {
    if (!multiStoreMonthView) return { rows: [], legend: [], storeTotals: [], valueMode: null, isDaily: false };
    const tickedStores = cityStores.filter((store) => selectedStoreIds.includes(store.id));
    const valueMode = metricsViewMode === 'fees' ? 'fees' : metricsViewMode === 'extra_km' ? 'extra_km' : null;
    const isDaily = Boolean(selectedMonth);

    const legend = tickedStores.map((store) => ({ label: store.abbreviation, color: store.color || '#64748b' }));
    if (!valueMode) {
      legend.push({ label: 'Failed', color: '#ef4444' });
      legend.push({ label: 'Returns', color: '#f97316' });
    }

    const storeTotals = tickedStores.map((store) => ({
      abbr: store.abbreviation,
      color: store.color || '#64748b',
      completed: 0,
      failed: 0,
      returned: 0,
      isp: 0,
      isd: 0,
      value: 0
    }));

    const rows = [];
    // keepEmpty holds a store's slot on a day it delivered nothing, so the bars stay
    // in their own day group instead of two days' bars sliding together.
    const pushRow = (store, storeIndex, bucketLabel, groupLabel, detail, firstInGroup, keepEmpty = false) => {
      storeTotals[storeIndex].completed += detail.completed;
      storeTotals[storeIndex].failed += detail.failed;
      storeTotals[storeIndex].returned += detail.returned;
      storeTotals[storeIndex].isp += detail.isp || 0;
      storeTotals[storeIndex].isd += detail.isd || 0;
      storeTotals[storeIndex].value += detail.value;
      const magnitude = valueMode ? detail.value : detail.completed + detail.failed + detail.returned;
      if (!magnitude && !keepEmpty) return false;
      rows.push({
        key: `${bucketLabel}-${store.id}`,
        label: bucketLabel,
        groupLabel,
        firstInGroup,
        abbr: store.abbreviation,
        color: store.color || '#64748b',
        ...detail,
        // OWNER REQUEST (Dec 11 2026): the count strip reads Completed NET of the
        // inter-store transfers, so Completed + ISP/ISD + Failed + Returned is the
        // whole bar and the strip matches the pack. The bar itself is unchanged,
        // so its completed segment still contains the transfers.
        netCompleted: Math.max(0, detail.completed - (detail.isp || 0) - (detail.isd || 0))
      });
      return true;
    };

    if (isDaily) {
      const perStore = rawDisplayMetricsData.dailyStoreData?.[selectedMonth] || {};
      const daysInMonth = new Date(Number(selectedYear), selectedMonth, 0).getDate();
      for (let day = 1; day <= daysInMonth; day++) {
        let firstInGroup = true;
        tickedStores.forEach((store, storeIndex) => {
          const entry = (perStore[store.id] || []).find((d) => d.day === day);
          const detail = { completed: 0, failed: 0, returned: 0, isp: 0, isd: 0, value: 0 };
          if (valueMode === 'fees') detail.value = entry?.fees || 0;else
          if (valueMode === 'extra_km') detail.value = entry?.extra_km || 0;else
          {
            detail.completed = (entry?.completed || 0) + (entry?.afterHours || 0);
            detail.failed = entry?.failed || 0;
            detail.returned = entry?.returned || 0;
            // OWNER REQUEST (Dec 11 2026): inter-store pickups (ISP) and drop-offs
            // (ISD) get their own count row, so the day's share is readable without
            // sectioning the bars. completed already contains them.
            detail.isp = entry?.interstorePickups || 0;
            detail.isd = entry?.interstoreDropoffs || 0;
          }
          // Owner request Dec 9 2026: every ticked store keeps its slot on every day,
          // deliveries or not, so a quiet store never lets the next day's bars close up.
          if (pushRow(store, storeIndex, String(day), `Day ${day}`, detail, firstInGroup, true)) firstInGroup = false;
        });
      }
    } else {
      const rowsByMonth = rawDisplayMetricsData.storeDataByMonth || {};
      const feeRowsByMonth = rawDisplayMetricsData.monthlyStoreFees || {};
      const kmRowsByMonth = rawDisplayMetricsData.monthlyStoreExtraKm || {};
      MONTH_NAMES.forEach((label, index) => {
        const month = index + 1;
        const monthRows = rowsByMonth[month] || [];
        let firstInGroup = true;
        tickedStores.forEach((store, storeIndex) => {
          const row = monthRows.find((entry) => entry.storeId === store.id || entry.abbreviation === store.abbreviation);
          const detail = { completed: 0, failed: 0, returned: 0, isp: 0, isd: 0, value: 0 };
          if (valueMode === 'fees') {
            const feeRow = (feeRowsByMonth[month] || []).find((entry) => entry.abbreviation === store.abbreviation || entry.storeAbbr === store.abbreviation);
            detail.value = row?.fees ?? feeRow?.fees ?? feeRow?.total_fees ?? 0;
          } else if (valueMode === 'extra_km') {
            const kmRow = (kmRowsByMonth[month] || []).find((entry) => entry.abbreviation === store.abbreviation || entry.storeAbbr === store.abbreviation);
            detail.value = row?.extra_km ?? row?.extraKm ?? kmRow?.extra_km ?? kmRow?.extraKm ?? 0;
          } else {
            detail.completed = (row?.completed || 0) + (row?.afterHours || 0);
            detail.failed = row?.failed || 0;
            detail.returned = row?.returned || 0;
            detail.isp = row?.interstorePickups || 0;
            detail.isd = row?.interstoreDropoffs || 0;
          }
          if (pushRow(store, storeIndex, label, label, detail, firstInGroup)) firstInGroup = false;
        });
      });
    }

    return { rows, legend, storeTotals, valueMode, isDaily };
  }, [cityStores, metricsViewMode, multiStoreMonthView, rawDisplayMetricsData, selectedMonth, selectedStoreIds, selectedYear]);

  // ── Driver breakdowns (owner request Dec 8 2026): one total graph and one
  // month-by-month graph, both honouring the store ticks and the driver picker.
  // Completed counts returns the way the driver grid does (owner rule Nov 3 2026);
  // per-driver returns are not carried separately in the payload.
  const driverStatusChart = useMemo(() => {
    const byMonth = rawMetricsData?.driverStoreByMonth || {};
    const storeSet = storeFilterActive ? new Set(selectedStoreIds) : null;
    const totals = new Map();
    const monthTotals = Array.from({ length: 12 }, () => new Map());

    for (let m = 1; m <= 12; m++) {
      const perDriver = byMonth[m] || {};
      Object.entries(perDriver).forEach(([driverId, perStore]) => {
        let completed = 0;
        let failed = 0;
        let afterHours = 0;
        let returned = 0;
        Object.entries(perStore || {}).forEach(([storeId, cell]) => {
          if (storeSet && !storeSet.has(storeId)) return;
          completed += cell?.completed || 0;
          failed += cell?.failed || 0;
          afterHours += cell?.afterHours || 0;
          returned += cell?.returned || 0;
        });
        // Owner request Dec 9 2026: returns are broken out, so take them out of the
        // completed count the payload folds them into.
        completed = Math.max(0, completed - returned);
        if (!completed && !failed && !afterHours && !returned) return;
        const running = totals.get(driverId) || { driverId, completed: 0, failed: 0, afterHours: 0, returned: 0 };
        running.completed += completed;
        running.failed += failed;
        running.afterHours += afterHours;
        running.returned += returned;
        totals.set(driverId, running);
        monthTotals[m - 1].set(driverId, { completed, failed, afterHours, returned });
      });
    }

    const palette = ['#2563eb', '#db2777', '#16a34a', '#d97706', '#7c3aed', '#0891b2', '#be123c', '#4d7c0f', '#9333ea', '#0f766e'];
    const named = Array.from(totals.values()).
    sort((a, b) => b.completed + b.failed - (a.completed + a.failed)).
    map((driver, index) => ({
      ...driver,
      name: driverDisplayName(
        (rawMetricsData?.driverData || []).find((entry) => entry.driverId === driver.driverId) || { driverId: driver.driverId }
      ) || 'Unknown Driver',
      color: palette[index % palette.length]
    }));

    const matchesDriver = (driver) => selectedDriverId === 'all' || driver.driverId === selectedDriverId;
    const eligibleDrivers = named.filter(matchesDriver).slice(0, 10);

    // Totals graph: the year, or just the picked month (owner Dec 9 2026: under a
    // store subset the driver graphs follow the picked month too).
    const periodMonth = selectedMonth || null;

    // With a month picked, only drivers who actually delivered that month for the
    // ticked stores stay in the charts.
    const monthDrivers = periodMonth ?
    eligibleDrivers.filter((driver) => {
      const cell = monthTotals[periodMonth - 1].get(driver.driverId);
      return (cell?.completed || 0) + (cell?.failed || 0) > 0;
    }) :
    eligibleDrivers;
    const periodDrivers = monthDrivers.
    map((driver) => {
      const cell = periodMonth ? monthTotals[periodMonth - 1].get(driver.driverId) : null;
      return {
        name: driver.name,
        driverId: driver.driverId,
        completed: periodMonth ? cell?.completed || 0 : driver.completed,
        failed: periodMonth ? cell?.failed || 0 : driver.failed,
        afterHours: periodMonth ? cell?.afterHours || 0 : driver.afterHours || 0,
        returned: periodMonth ? cell?.returned || 0 : driver.returned || 0
      };
    }).
    filter((driver) => driver.completed + driver.failed + driver.afterHours + driver.returned > 0);

    // Month graph: ONE bar per month with each driver stacked inside it, so a
    // driver who did not deliver that month simply has no segment (owner Dec 9
    // 2026: "incorporate each drivers bar into a single overlapping bar").
    const monthChartData = MONTH_NAMES.map((label, index) => {
      const point = { month: label };
      monthDrivers.forEach((driver) => {
        const cell = monthTotals[index].get(driver.driverId);
        point[`${driver.driverId}_completed`] = cell?.completed || 0;
        point[`${driver.driverId}_failed`] = cell?.failed || 0;
      });
      return point;
    });

    const monthSeries = [];
    monthDrivers.forEach((driver) => {
      monthSeries.push({ key: `${driver.driverId}_completed`, stackId: 'drivers', color: driver.color, label: driver.name });
      monthSeries.push({ key: `${driver.driverId}_failed`, stackId: 'drivers', color: '#ef4444', label: `${driver.name} failed` });
    });

    // The rows printed under the month graph: one per driver, a total under each
    // month bar, blank where that driver had nothing.
    const matrixRows = monthDrivers.map((driver) => ({
      driverId: driver.driverId,
      name: driver.name,
      color: driver.color,
      values: MONTH_NAMES.map((label, index) => {
        const cell = monthTotals[index].get(driver.driverId);
        return (cell?.completed || 0) + (cell?.failed || 0);
      })
    }));

    // All or none ticked keeps the earlier one-bar-per-driver-per-month look, so the
    // single stacked bar and the per-driver rows only appear for a real subset.
    const flatRows = [];
    MONTH_NAMES.forEach((label, index) => {
      const active = monthDrivers.
      map((driver) => ({ driver, cell: monthTotals[index].get(driver.driverId) })).
      filter((entry) => entry.cell && entry.cell.completed + entry.cell.failed > 0);
      active.forEach((entry, position) => {
        flatRows.push({
          key: `${label}-${entry.driver.driverId}`,
          month: label,
          monthIndex: index,
          firstInMonth: position === 0,
          driverName: entry.driver.name,
          color: entry.driver.color,
          completed: entry.cell.completed,
          failed: entry.cell.failed
        });
      });
    });

    // One total per month for the strip under the graph (owner request Dec 9 2026).
    const monthTotalsRow = MONTH_NAMES.map((label, index) => {
      let total = 0;
      monthDrivers.forEach((driver) => {
        const cell = monthTotals[index].get(driver.driverId);
        total += (cell?.completed || 0) + (cell?.failed || 0) + (cell?.returned || 0) + (cell?.afterHours || 0);
      });
      return total;
    });

    // Daily per-store per-driver rows for the picked month (owner request Dec 9
    // 2026): one bar per ticked store per day, each bar stacked by driver.
    const dailyRows = [];
    const dailySeries = [];
    let dailyDays = 0;
    if (storeFilterActive && selectedMonth) {
      const tickedStores = cityStores.filter((store) => selectedStoreIds.includes(store.id));
      const byDay = rawMetricsData?.driverStoreDaily?.[selectedMonth] || {};
      // Nothing to draw (old payload or an empty month) leaves the monthly chart in
      // place instead of an empty day grid.
      const hasDaily = Object.keys(byDay).length > 0;
      if (!hasDaily) return { totalData: periodDrivers, monthChartData, monthSeries, monthTotalsRow, matrixRows, flatRows, dailyRows, dailySeries, dailyDays, drivers: monthDrivers };
      dailyDays = new Date(Number(selectedYear), selectedMonth, 0).getDate();
      const dayMap = new Map();
      for (let day = 1; day <= dailyDays; day++) dayMap.set(day, { day: String(day) });
      tickedStores.forEach((store) => {
        monthDrivers.forEach((driver) => {
          dailySeries.push({ key: `${store.id}|${driver.driverId}`, stackId: store.id, color: driver.color, label: driver.name });
          const cells = byDay[driver.driverId]?.[store.id] || [];
          cells.forEach((entry) => {
            const point = dayMap.get(entry.day);
            if (!point) return;
            const returned = entry.returned || 0;
            point[`${store.id}|${driver.driverId}`] = Math.max(0, (entry.completed || 0) - returned) + (entry.afterHours || 0);
            point[`${store.id}|failed`] = (point[`${store.id}|failed`] || 0) + (entry.failed || 0);
            point[`${store.id}|returned`] = (point[`${store.id}|returned`] || 0) + returned;
          });
        });
        dailySeries.push({ key: `${store.id}|failed`, stackId: store.id, color: '#ef4444', label: `${store.abbreviation} failed` });
        dailySeries.push({ key: `${store.id}|returned`, stackId: store.id, color: '#f97316', label: `${store.abbreviation} returned` });
      });
      dailyRows.push(...dayMap.values());
      dailyRows.forEach((row) => {
        let total = 0;
        Object.entries(row).forEach(([key, value]) => {
          if (key !== 'day') total += Number(value) || 0;
        });
        row.total = total;
      });
    }

    const scopeTotals = periodDrivers.reduce((acc, driver) => {
      acc.completed += driver.completed || 0;
      acc.failed += driver.failed || 0;
      acc.returned += driver.returned || 0;
      acc.afterHours += driver.afterHours || 0;
      return acc;
    }, { completed: 0, failed: 0, returned: 0, afterHours: 0 });

    return { totalData: periodDrivers, scopeTotals, monthChartData, monthSeries, monthTotalsRow, matrixRows, flatRows, dailyRows, dailySeries, dailyDays, drivers: monthDrivers };
  }, [cityStores, driverDisplayName, rawMetricsData, selectedDriverId, selectedMonth, selectedStoreIds, selectedYear, storeFilterActive]);

  // Driver totals graph reads the status figures in deliveries mode and the older
  // fee / extra-km rows in the other two modes.
  const driverTotalChartData = metricsViewMode === 'deliveries' ? driverStatusChart.totalData : bottomDriverChartData;
  const driverTotalSeries =
  metricsViewMode === 'deliveries' ?
  [
  { key: 'completed', label: 'Completed', color: '#10b981' },
  { key: 'failed', label: 'Failed', color: '#ef4444' },
  { key: 'returned', label: 'Returns', color: '#f97316' },
  { key: 'afterHours', label: 'After Hours', color: '#0ea5e9' }] :

  metricsViewMode === 'fees' ?
  [{ key: 'fees', label: 'App Fees', color: '#f59e0b' }] :
  [{ key: 'extraKm', label: 'Extra KM', color: '#8b5cf6' }];

  // ── Share: build the statistics PDF for whatever the page is showing ──────
  // Owner request Dec 9 2026: the share button now produces the same report as the
  // printed Sherwood Park pack (totals, month by month, daily breakdown) scoped to
  // the selected stores, year and month, instead of a screenshot of the page.
  const handleShareMetrics = useCallback(async () => {
    if (isCapturingScreenshot) return;
    setIsCapturingScreenshot(true);
    try {
      const reportStores = storeFilterActive ?
      cityStores.filter((store) => selectedStoreIds.includes(store.id)) :
      cityStores;
      if (!reportStores.length) {
        toast.error('No stores to report on');
        return;
      }
      const doc = await buildMetricsReportPdf({
        year: parseInt(selectedYear, 10),
        stores: reportStores,
        rawMetrics: rawMetricsData,
        month: selectedMonth || null,
        cityName: cities.find((city) => city.id === selectedCityId)?.name || ''
      });
      const suffix = `${selectedYear}${selectedMonth ? '-' + MONTH_NAMES[selectedMonth - 1] : ''}${storeFilterActive ? '-' + reportStores.map((store) => store.abbreviation).join('-') : ''}`;
      const fileName = `rxdeliver-stats-${suffix}.pdf`;
      const blob = doc.output('blob');
      const file = new File([blob], fileName, { type: 'application/pdf' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: `RxDeliver statistics ${selectedYear}` });
      } else {
        doc.save(fileName);
        toast.success('Statistics PDF downloaded');
      }
    } catch (error) {
      if (error?.name !== 'AbortError') {
        console.error('Metrics PDF error:', error);
        toast.error('Failed to build the statistics PDF');
      }
    } finally {
      setIsCapturingScreenshot(false);
    }
  }, [cities, cityStores, isCapturingScreenshot, rawMetricsData, selectedCityId, selectedMonth, selectedStoreIds, selectedYear, storeFilterActive]);

  const renderHeaderSection = () =>
  <div className="shrink-0 space-y-3">
      <div>
        <h1 className="text-2xl md:text-3xl font-bold text-body">
          Admin Metrics
        </h1>
        {/* Named here (not in the hidden control bar) so a shared screenshot
         always says which stores it covers. */}
        {storeFilterActive &&
      <p className="text-xs font-medium mt-0.5 hidden" style={{ color: '#b45309' }}>
            Stores: {storeSelectionNames} ({storeSelectionCount} of {cityStores.length || storeSelectionCount})
          </p>
      }
      </div>
      <div id="admin-metrics-controls" className="flex items-center gap-1.5 md:gap-2 flex-nowrap overflow-x-auto overflow-y-hidden pb-1">
        {/* OWNER (Jan 1 2027): "the Admin Metrics does not need the Company filter
            and should use the company selection from the side bar selection." The
            page already scopes every number through useCompanyStoreScope, which
            follows the sidebar pick and its companyChanged event, so the extra
            control only duplicated the same choice. */}
        <Select value={selectedCityId || ''} onValueChange={handleCityChange}>
          <SelectTrigger ref={citySelectTriggerRef} className="w-[5.5rem] sm:w-[7rem] md:w-[140px]">
            <SelectValue placeholder="Select City" />
          </SelectTrigger>
          <SelectContent>
            {cities.map((city) =>
          <SelectItem key={city.id} value={city.id}>{city.name}</SelectItem>
          )}
          </SelectContent>
        </Select>

        <Select value={selectedYear} onValueChange={handleYearChange}>
          <SelectTrigger className="w-[5rem] sm:w-[7rem] md:w-[140px]">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {availableYears.map((year) =>
          <SelectItem key={year} value={year.toString()}>{year}</SelectItem>
          )}
          </SelectContent>
        </Select>

        {/* Driver filter - only shows drivers with deliveries in the selected period */}
        {driversWithDeliveries.length > 0 &&
      <Select value={selectedDriverId} onValueChange={(v) => setSelectedDriverId(v)}>
            <SelectTrigger className="w-[5.5rem] sm:w-[7rem] md:w-[140px]">
              <SelectValue placeholder="All Drivers" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All Drivers</SelectItem>
              {driversWithDeliveries.map((d) =>
          <SelectItem key={d.driverId} value={d.driverId}>{driverDisplayName(d)}</SelectItem>
          )}
            </SelectContent>
          </Select>
      }

        {/* Multi-store picker: same selection the grid's header checkboxes drive */}
        <Popover>
          <PopoverTrigger asChild>
            <Button
            variant="outline"
            size="sm"
            className={`h-9 gap-1.5 px-2 text-xs whitespace-nowrap shrink-0 ${storeFilterActive ? 'border-amber-500 text-amber-600' : ''}`}
            title="Show only these stores">

              <Store className="w-3.5 h-3.5" />
              {storeFilterLabel}
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-64 p-2 bg-surface border-surface">
            <div className="flex items-center justify-between gap-2 px-1 pb-1.5">
              <span className="text-xs font-semibold text-label" title="Tick stores to show only them. Nothing ticked shows every store.">
                Stores
              </span>
              <Button
              size="sm"
              variant="ghost"
              className="h-6 px-1.5 text-xs"
              onClick={clearStoreSelection}
              disabled={!selectedStoreIds.length}>

                Clear
              </Button>
            </div>
            <div className="max-h-64 overflow-y-auto space-y-0.5">
              {cityStores.map((store) =>
            <label
              key={store.id}
              className="flex items-center gap-2 rounded px-1 py-1 text-xs cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800">

                  <Checkbox
                checked={isStoreSelected(store.id)}
                onCheckedChange={() => toggleStoreSelection(store.id)} />

                  <span className="font-semibold shrink-0" style={{ color: store.color || undefined }}>
                    {store.abbreviation}
                  </span>
                  <span className="truncate text-soft">{store.name}</span>
                </label>
            )}
              {!cityStores.length &&
            <p className="px-1 py-2 text-xs text-soft">No stores loaded for this city yet.</p>
            }
            </div>
          </PopoverContent>
        </Popover>

        <div className="ml-0 md:ml-auto flex items-center gap-1.5 md:gap-2 shrink-0">
          {/* OWNER RULE (Dec 17 2026): "give the Admin metrics the same on load
              instant sync as the payroll page does with the little syncing balloon
              next to the refresh spinner button and make the button disable while
              syncing and turn green." Same affordance as the payroll header: the
              balloon says "Syncing…" only while a read is actually running, and
              "Saved data" while the page is still painting the device copy. The
              refresh button is disabled for the whole sync (a second tap could
              stack another read on top of it) and turns solid green while it runs,
              then returns to the outline look. */}
          {(isBackgroundSyncing || (loadedFromOffline && !isFetching && !isManualRefreshing)) && (
            <span
              className="text-[10px] italic whitespace-nowrap text-slate-400 dark:text-slate-500"
              title={isBackgroundSyncing
                ? 'Fetching the latest metrics from the server'
                : 'Showing the metrics saved on this device; the live sync has not finished'}>
              {isBackgroundSyncing ? 'Syncing…' : 'Saved data'}
            </span>
          )}
          <Button
          aria-label="Refresh metrics" variant="outline"
          size="icon"
          onClick={handleManualRefresh}
          disabled={!selectedCityId || isFetching || isManualRefreshing || isBackgroundSyncing}
          title={isBackgroundSyncing ? 'Syncing the latest metrics' : 'Refresh metrics'}
          className={isBackgroundSyncing
            ? 'border-emerald-600 bg-emerald-600 text-white hover:bg-emerald-700 hover:text-white dark:bg-emerald-600 dark:text-white dark:border-emerald-500 dark:hover:bg-emerald-500'
            : ''}>
            <RefreshCw className={`w-4 h-4 ${isFetching || isManualRefreshing || isBackgroundSyncing ? 'animate-spin' : ''}`} />
          </Button>
          <Button aria-label="Share metrics" variant="outline" size="icon" onClick={handleShareMetrics} disabled={!selectedCityId || isCapturingScreenshot}>
            <Share2 className="w-4 h-4" />
          </Button>
        </div>
      </div>
    </div>;


  if (!hasAccess) {
    return (
      <div className="min-h-screen flex items-center justify-center" style={{ background: 'var(--bg-slate-50)' }}>
        <Card className="p-8 text-center text-body bg-surface">
          <h2 className="text-xl font-bold mb-2 text-body">Access Denied</h2>
          <p className="text-label">Only app owners can access this page.</p>
        </Card>
      </div>);

  }

  if (needsCitySelection) {
    return (
      <div className="h-full min-h-0 overflow-y-auto overflow-x-hidden p-4 md:p-6" style={{ background: 'var(--bg-slate-50)' }}>
        <div className="max-w-7xl mx-auto min-h-full flex flex-col gap-3 md:gap-4">
          {renderHeaderSection()}
          <Card className="p-8 text-center text-body bg-surface">
            <h2 className="text-xl font-bold mb-2 text-body">Select a City</h2>
            <p className="text-label">Choose a city to load admin metrics.</p>
          </Card>
        </div>
      </div>);

  }

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center" style={{ background: 'var(--bg-slate-50)' }}>
        <div className="animate-spin w-8 h-8 border-4 border-emerald-500 border-t-transparent rounded-full"></div>
        <span className="ml-3 text-lg text-label">Loading metrics...</span>
      </div>);

  }

  if (error) {
    return (
      <div className="min-h-screen flex items-center justify-center" style={{ background: 'var(--bg-slate-50)' }}>
        <Card className="p-8 text-center text-body bg-surface">
          <h2 className="text-xl font-bold mb-2" style={{ color: '#ef4444' }}>Error Loading Metrics</h2>
          <p style={{ marginBottom: '1rem' }} className="text-label">{error}</p>
          <Button onClick={() => fetchMetrics(selectedYear, selectedCityId, false)}>Retry</Button>
        </Card>
      </div>);

  }

  return (
    <div className="h-full min-h-0 overflow-y-auto overflow-x-hidden p-4 md:p-6" style={{ background: 'var(--bg-slate-50)' }}>
      <div ref={metricsContentRef} className="max-w-7xl mx-auto min-h-full flex flex-col gap-3 md:gap-4">
        {/* Header */}
        {renderHeaderSection()}

        {showNoDataMessage &&
        <Card className="p-4 bg-surface border-surface">
            <p className="text-label">No admin metrics data was found for the selected city yet.</p>
          </Card>
        }

        {(liveSyncStatus || showBackgroundSyncLabel) &&
        <div className="flex items-center gap-2 text-xs md:text-sm text-label">
            {liveSyncStatus &&
          <Badge variant="secondary">
                {loadedFromOffline ? 'Loaded from offline cache' : liveSyncStatus.source === 'summary' ? 'Loaded from summary' : liveSyncStatus.liveWindowApplied ? `Live sync: last ${liveSyncStatus.liveWindowDays} days` : 'Summary only'}
              </Badge>
          }
            {showBackgroundSyncLabel && <span>Refreshing {backgroundSyncLabel || 'Current month • All drivers'} in background…</span>}
            {!isBackgroundSyncing && !showBackgroundSyncLabel && liveSyncStatus?.currentMonthSynced && <span>Summary is up to date.</span>}
          </div>
        }

        {/* Summary Cards */}
        <div className="shrink-0 grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
          <Card className="bg-surface border-surface">
            <CardContent className="p-4 pt-3 pb-3 min-w-[75px]">
              <p className="text-sm mb-2 text-soft">{selectedMonth || selectedStoreMonth ? `${MONTH_NAMES[(selectedStoreMonth?.month || selectedMonth) - 1]} Billable` : `${selectedYear} Billable`}</p>
              <div className="flex items-center gap-2">
                <div className="p-2 rounded-lg" style={{ background: '#d1fae5' }}>
                  <Package className="w-5 h-5" style={{ color: '#059669' }} />
                </div>
                <p className="text-2xl font-bold text-body">
                  {(() => {
                    const sourceRows = selectedMonth ?
                    displayMetricsData.monthlyStoreData?.[selectedMonth] || [] :
                    Object.values(displayMetricsData.monthlyStoreData || {}).flat();
                    const total = sourceRows.
                    filter((row) => (row.fees || 0) > 0).
                    reduce((sum, row) => sum + (row.completed || 0) + (row.failed || 0) + (row.afterHours || 0), 0);
                    return total.toLocaleString();
                  })()}
                </p>
              </div>
            </CardContent>
          </Card>

          <Card className="bg-surface border-surface">
            <CardContent className="p-4 pt-3 pb-3">
              <p className="text-sm mb-2 text-soft">{selectedMonth ? `${MONTH_NAMES[selectedMonth - 1]} Non-Billable` : `${selectedYear} Non-Billable`}</p>
              <div className="flex items-center gap-2">
                <div className="p-2 rounded-lg" style={{ background: '#fed7aa' }}>
                  <TrendingUp className="w-5 h-5" style={{ color: '#b45309' }} />
                </div>
                <p className="text-2xl font-bold text-body">
                  {(() => {
                    const sourceRows = selectedMonth ?
                    displayMetricsData.monthlyStoreData?.[selectedMonth] || [] :
                    Object.values(displayMetricsData.monthlyStoreData || {}).flat();
                    const total = sourceRows.
                    filter((row) => (row.fees || 0) <= 0).
                    reduce((sum, row) => sum + (row.completed || 0) + (row.failed || 0) + (row.afterHours || 0), 0);
                    return total.toLocaleString();
                  })()}
                </p>
              </div>
            </CardContent>
          </Card>

          <Card className="bg-surface border-surface">
            <CardContent className="p-4 pt-3 pb-3">
              <p className="text-sm mb-2 text-soft">Active Drivers</p>
              <div className="flex items-center gap-2">
                <div className="p-2 rounded-lg" style={{ background: '#e9d5ff' }}>
                  <Truck className="w-5 h-5" style={{ color: '#7e22ce' }} />
                </div>
                <p className="text-2xl font-bold text-body">{displayMetricsData.yearTotals?.activeDrivers || 0}</p>
              </div>
            </CardContent>
          </Card>

          <Card className="bg-surface border-surface">
            <CardContent className="p-4 pt-3 pb-3">
              <p className="text-sm mb-2 text-soft">Stores Paying</p>
              <div className="flex items-center gap-2">
                <div className="p-2 rounded-lg" style={{ background: '#dbeafe' }}>
                  <Store className="w-5 h-5" style={{ color: '#1e40af' }} />
                </div>
                <p className="text-2xl font-bold text-body">
                  {feeTotals?.stores_paying_fees || 0} / {feeTotals?.total_stores || feeTotals?.active_stores || feeTotals?.totalStores || 0}
                </p>
              </div>
            </CardContent>
          </Card>

          <Card className="bg-surface border-surface">
            <CardContent className="p-4 pt-3 pb-3">
              <p className="text-sm mb-2 text-soft">Fee Rate</p>
              <div className="flex items-center gap-2">
                <div className="p-2 rounded-lg" style={{ background: 'var(--bg-slate-200)' }}>
                  <DollarSign className="w-5 h-5 text-label" />
                </div>
                <p className="text-2xl font-bold text-body">
                  {formatCurrencyLocal(feeTotals?.app_fee_rate || 0)}
                </p>
              </div>
            </CardContent>
          </Card>

          <Card style={{ background: '#fef3c7', borderColor: '#fcd34d' }}>
            <CardContent className="p-4 pt-3 pb-3">
              <p className="text-sm mb-2" style={{ color: '#b45309' }}>{selectedMonth ? MONTH_NAMES[selectedMonth - 1] : selectedYear} Fees</p>
              <div className="flex items-center gap-2">
                <div className="p-2 rounded-lg" style={{ background: '#f59e0b' }}>
                  <DollarSign className="w-5 h-5" style={{ color: 'white' }} />
                </div>
                <p className="text-2xl font-bold" style={{ color: '#78350f' }}>
                  {formatCurrencyLocal(
                    selectedMonth ?
                    feeTotals?.monthly_fees?.[selectedMonth - 1] ?? feeTotals?.monthlyFees?.[selectedMonth - 1] ?? 0 :
                    feeTotals?.total_fees_owed ?? feeTotals?.totalFeesOwed ?? 0
                  )}
                </p>
              </div>
            </CardContent>
          </Card>
        </div>

        <div
          ref={metricsScrollRef}
          className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden pr-1 md:pr-2 space-y-6"
          style={{
            paddingBottom: 'calc(var(--bottom-nav-height, 0px) + 1rem)',
            scrollPaddingBottom: 'calc(var(--bottom-nav-height, 0px) + 1rem)'
          }}>

        {/* Row 1: Monthly Store App Fees */}
        <div>
          <MonthlyStoreMetricsGrid
              metricsData={displayMetricsData}
              selectedYear={selectedYear}
              selectedMonth={selectedMonth}
              selectedStoreMonth={selectedStoreMonth}
              metricsViewMode={metricsViewMode}
              selectedDriverId={selectedDriverId}
              showEnvelopeAdjustedTotals={showEnvelopeAdjustedTotals}
              onMonthClick={(month) => {
                if (selectedMonth === month && !selectedStoreMonth) {
                  setSelectedMonth(null);
                  setShowDayByDay(false);
                } else {
                  setSelectedMonth(month);
                  setSelectedStoreMonth(null);
                  setShowDayByDay(true);
                  setSelectedDriverId('all'); // Reset driver filter when month changes
                }
              }}
              selectedStoreIds={selectedStoreIds}
              isStoreSelected={isStoreSelected}
              onToggleStore={toggleStoreSelection}
              fullMetricsData={rawDisplayMetricsData}
              onStoreMonthClick={(month, storeId, storeAbbr, storeName) => {
                // Drilling into a store the filter hides would contradict the rest
                // of the page, so add it back to the selection first.
                if (storeFilterActive) {
                  setSelectedStoreIds((prev) =>
                  storeId && !prev.includes(storeId) ? [...prev, storeId] : prev
                  );
                }
                setSelectedStoreMonth({ month, storeId, storeAbbr, storeName });
                setSelectedMonth(month); // Also set month filter
              }}
              onResetView={() => {
                setSelectedStoreMonth(null);
                setSelectedMonth(null);
              }}
              onViewModeChange={(mode) => setMetricsViewMode(mode)}
              onEnvelopeToggleChange={setShowEnvelopeAdjustedTotals} />

        </div>

        {/* Row 2: Store Breakdown or Day-by-Day Breakdown. With two or more stores
                   ticked this same card flips to a month-by-month view instead of gaining a
                   second chart (owner correction Dec 8 2026). */}
        <Card className="min-h-0 overflow-hidden bg-surface border-surface">
          <CardHeader className="px-4 py-2 space-y-1.5 flex flex-row items-center justify-between">
            <CardTitle className="flex items-center gap-2">
              <Store className="w-5 h-5" />
              {selectedStoreMonth ?
                `${selectedStoreMonth.storeName || selectedStoreMonth.storeAbbr} - ${MONTH_NAMES[selectedStoreMonth.month - 1]} ${selectedYear} (Day-by-Day)` :
                multiStoreMonthView ?
                `Store ${metricsViewMode === 'fees' ? 'App Fees' : metricsViewMode === 'extra_km' ? 'Extra KM' : 'Breakdown'} by ${storeBreakdownChart.isDaily ? `Day (${MONTH_NAMES[selectedMonth - 1]} ${selectedYear})` : `Month (${selectedYear})`} - ${storeSelectionNames}` :
                `Store ${metricsViewMode === 'fees' ? 'App Fees' : 'Breakdown'} (${selectedMonth ? MONTH_NAMES[selectedMonth - 1] : 'All'} ${selectedYear})`
                }
                {isAppOwner(currentUser) && selectedMonth && !selectedStoreMonth && metricsViewMode === 'deliveries' &&
                <span className="ml-2 text-[11px] font-normal text-amber-600 dark:text-amber-400 whitespace-nowrap" title="Reminder: the + next to each daily total marks each After Hours pickup.">
                    + = After Hours pickup
                  </span>
                }
                </CardTitle>

            {/* View Mode Toggle Buttons - show only when a month is selected (not a specific store) */}
            {selectedMonth && !selectedStoreMonth && !storeFilterActive &&
              <div className="flex items-center gap-2">
                <Button
                  onClick={() => setShowDayByDay(true)}
                  variant={showDayByDay ? "default" : "outline"}
                  size="sm"
                  className="whitespace-nowrap">
                  Day by Day
                </Button>
                <Button
                  onClick={() => setShowDayByDay(false)}
                  variant={!showDayByDay ? "default" : "outline"}
                  size="sm"
                  className="whitespace-nowrap">
                  By Store
                </Button>
              </div>
              }
          </CardHeader>
          <CardContent className="px-1 py-3">
            {showDayByDay && selectedMonth && !selectedStoreMonth && !storeFilterActive ?
              // Day-by-Day Grid View - Use dailyDeliveryData billable/non-billable values
              <DayByDayStoreMetricsGrid
                metricsData={{
                  ...metricsData,
                  dailyDeliveryData: metricsData.dailyDeliveryData
                }}
                selectedMonth={selectedMonth}
                selectedYear={selectedYear}
                metricsViewMode={metricsViewMode}
                selectedCityId={selectedCityId} /> :


              // Ticked-store view: months, or the picked month day by day. One
              // stacked bar per store, completed / failed / returns.
              multiStoreMonthView ?
              <div>
                <div className="h-[300px]">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart
                      data={storeBreakdownChart.rows}
                      margin={{ top: 6, right: 8, bottom: 0, left: 0 }}
                      barCategoryGap="18%">
                      {/* Owner request Dec 9 2026: weekends shaded on the day view too. */}
                      <Customized
                        component={(props) =>
                        <WeekendBands
                          {...props}
                          rows={storeBreakdownChart.rows}
                          xValue={(row) => row.key}
                          isWeekend={(row) => storeBreakdownChart.isDaily && isWeekendDay(selectedYear, selectedMonth, row.label)}
                          isHoliday={(row) => storeBreakdownChart.isDaily && isStatHoliday(selectedYear, selectedMonth, row.label)} />
                        } />
                      <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                      <XAxis
                        dataKey="key"
                        interval={0}
                        height={24}
                        tick={() => null} />
                      {/* OWNER REQUEST (Dec 11 2026): the day number sits in the middle of
                          that day's whole column set, not under its first bar. */}
                      <Customized
                        component={(props) =>
                        <GroupCenteredLabels
                          {...props}
                          rows={storeBreakdownChart.rows}
                          xValue={(row) => row.key}
                          groupValue={(row) => row.label}
                          labelValue={(row) => row.label} />
                        } />
                      <YAxis width={64} tick={{ fill: 'var(--text-slate-600)', fontSize: 11 }} />
                      <Tooltip
                        cursor={{ fill: 'rgba(148,163,184,0.12)' }}
                        content={({ active, payload }) => {
                          if (!active || !payload || !payload.length) return null;
                          const row = payload[0].payload;
                          return (
                            <div className="rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs shadow-sm">
                              <div className="mb-1 flex items-center gap-1.5 font-semibold text-slate-900">
                                <span className="inline-block h-2 w-2 rounded-sm" style={{ backgroundColor: row.color }} />
                                {row.groupLabel} - {row.abbr}
                              </div>
                              {storeBreakdownChart.valueMode ?
                              <div className="text-slate-700">
                                  {metricsViewMode === 'fees' ? `$${Number(row.value || 0).toFixed(2)}` : Number(row.value || 0).toFixed(2)}
                                </div> :

                              <div className="space-y-0.5">
                                  <div className="text-emerald-600">Completed: {(row.completed || 0).toLocaleString()}</div>
                                  {row.isp || row.isd ?
                              <div className="text-slate-600">ISP/ISD: {row.isp || 0}/{row.isd || 0}</div> :
                              null}
                                  <div className="text-red-500">Failed: {(row.failed || 0).toLocaleString()}</div>
                                  <div className="text-orange-500">Returned: {(row.returned || 0).toLocaleString()}</div>
                                </div>
                              }
                            </div>);

                        }} />
                      {storeBreakdownChart.valueMode ?
                      <Bar dataKey="value" name={metricsViewMode === 'fees' ? 'App Fees' : 'Extra KM'} radius={[2, 2, 0, 0]}>
                          {storeBreakdownChart.rows.map((row) =>
                        <Cell key={row.key} fill={row.color} />
                        )}
                        </Bar> :

                      <>
                          <Bar dataKey="completed" stackId="status" name="Completed">
                            {storeBreakdownChart.rows.map((row) =>
                          <Cell key={row.key} fill={row.color} />
                          )}
                          </Bar>
                          <Bar dataKey="failed" stackId="status" name="Failed" fill="#ef4444" />
                          <Bar dataKey="returned" stackId="status" name="Returned" fill="#f97316" radius={[2, 2, 0, 0]} />
                        </>
                      }
                    </BarChart>
                  </ResponsiveContainer>
                </div>

                {/* Owner request Dec 9 2026: the counts live in three rows under the
                      graph, one column per bar, so every bar is readable without
                      crowding numbers into thin segments. */}
                {!storeBreakdownChart.valueMode &&
                <div className="flex">
                    {/* OWNER REQUEST (Dec 11 2026): an ISP/ISD row sits between
                        Completed and Failed, and the row headers and values are a
                        size larger so the strip reads at a glance. The pair prints
                        P/D, the same way the PDF pack does. */}
                    {/* OWNER REQUEST (Dec 11 2026): the counts align with the bars, so this
                        gutter is exactly the YAxis width (64) and the cells take the same
                        width as a category band. */}
                    <div className="w-[64px] shrink-0 text-right text-[11px] font-semibold leading-5">
                      <div className="text-emerald-600">Completed:</div>
                      <div className="text-slate-700">ISP/ISD:</div>
                      <div className="text-red-500">Failed:</div>
                      <div className="text-orange-500">Returned:</div>
                    </div>
                    <div className="flex-1 pr-2">
                      {[
                    { key: 'completed', tone: 'text-slate-700', read: (row) => row.netCompleted || '' },
                    { key: 'interstore', tone: 'text-slate-700', read: (row) => row.isp || row.isd ? `${row.isp || 0}/${row.isd || 0}` : '' },
                    { key: 'failed', tone: 'text-red-500', read: (row) => row.failed || '' },
                    { key: 'returned', tone: 'text-orange-500', read: (row) => row.returned || '' }].
                    map((metric) =>
                    <div key={metric.key} className="flex">
                          {storeBreakdownChart.rows.map((row) =>
                      <div
                        key={row.key}
                        className={`flex-1 text-center text-[11px] leading-5 tabular-nums ${metric.tone}`}>

                              {metric.read(row)}
                            </div>
                      )}
                        </div>
                    )}
                    </div>
                  </div>
                }

                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-2 pt-1">
                  {storeBreakdownChart.legend.map((item) =>
                  <span key={item.label} className="flex items-center gap-1 text-[11px] text-slate-600">
                      <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ backgroundColor: item.color }} />
                      {item.label}
                    </span>
                  )}
                  {storeBreakdownChart.isDaily &&
                  <span className="flex items-center gap-1 text-[11px] text-slate-600">
                      <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ backgroundColor: 'rgba(100,116,139,0.16)' }} />
                      Weekend
                    </span>
                  }
                  {storeBreakdownChart.isDaily &&
                  <span className="flex items-center gap-1 text-[11px] text-slate-600">
                      <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ backgroundColor: 'rgba(37,99,235,0.20)' }} />
                      Stat holiday
                    </span>
                  }
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 px-2 text-[11px] text-slate-600">
                  {(storeBreakdownChart.storeTotals || []).map((store) =>
                  <span key={store.abbr} className="flex items-center gap-1">
                      <span className="inline-block h-2 w-2 rounded-sm" style={{ backgroundColor: store.color }} />
                      <span className="font-semibold text-slate-700">{store.abbr}</span>
                      {metricsViewMode === 'deliveries' ?
                    <span>
                          Comp = <span className="text-emerald-600">{store.completed.toLocaleString()}</span> ·{' '}
                          Failed = <span className="text-red-500">{store.failed.toLocaleString()}</span> ·{' '}
                          RTN = <span className="text-orange-500">{store.returned.toLocaleString()}</span>
                        </span> :

                    <span className="text-slate-700">
                          {metricsViewMode === 'fees' ? `$${store.value.toFixed(2)}` : store.value.toFixed(2)}
                        </span>
                    }
                    </span>
                  )}
                </div>
              </div> :

              // Bar Chart View
              <div className="h-[300px]">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={bottomStoreChartData}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis
                      dataKey={selectedStoreMonth ? "day" : "abbreviation"}
                      tick={selectedStoreMonth ? (props) => {
                        const { x, y, payload } = props;
                        const dayData = bottomStoreChartData.find((d) => d.day === payload.value);
                        const hasAH = (dayData?.afterHours || 0) > 0;
                        return (
                          <g transform={`translate(${x},${y})`}>
                            <text x={0} y={0} dy={12} textAnchor="middle" fill="var(--text-slate-600)" fontSize={11}
                            fontWeight={hasAH ? 'bold' : 'normal'}
                            textDecoration={hasAH ? 'underline' : 'none'}>
                              {payload.value}
                            </text>
                          </g>);

                      } : (props) => {
                        const { x, y, payload } = props;
                        const storeData = bottomStoreChartData.find((s) => s.abbreviation === payload.value);
                        // An unticked store keeps its bar but its label fades with it.
                        const labelFill = storeData?.dimmed ? '#cbd5e1' : 'var(--text-slate-600)';
                        const labelOpacity = storeData?.dimmed ? 0.7 : 1;
                        if (metricsViewMode !== 'deliveries') {
                          const displayValue = metricsViewMode === 'fees' ?
                          `$${(storeData?.fees || 0).toFixed(0)}` :
                          Number(storeData?.extraKm || 0).toFixed(2);
                          return (
                            <g transform={`translate(${x},${y})`} opacity={labelOpacity}>
                              <text x={0} y={0} dy={12} textAnchor="middle" fill={labelFill} fontSize={11}>{payload.value}</text>
                              <text x={0} y={0} dy={26} textAnchor="middle" fill={metricsViewMode === 'fees' ? '#f59e0b' : '#8b5cf6'} fontSize={10} fontWeight="600">{displayValue}</text>
                            </g>);

                        }
                        const c = storeData?.totalCompleted || 0;
                        const f = storeData?.totalFailed || 0;
                        const r = storeData?.totalReturned || 0;
                        return (
                          <g transform={`translate(${x},${y})`} opacity={labelOpacity}>
                            <text x={0} y={0} dy={12} textAnchor="middle" fill={labelFill} fontSize={11}>{payload.value}</text>
                            <text x={0} y={0} dy={25} textAnchor="middle" fontSize={9} fontWeight="700">
                              <tspan fill="#10b981">{c}</tspan>
                              <tspan fill="var(--text-slate-400)">/</tspan>
                              <tspan fill="#ef4444">{f}</tspan>
                              <tspan fill="var(--text-slate-400)">/</tspan>
                              <tspan fill="#f97316">{r}</tspan>
                            </text>
                          </g>);

                      }}
                      interval={0}
                      height={50} />

                  <YAxis tick={{ fill: '#64748b', fontSize: 12 }} />
                  <Tooltip
                      contentStyle={{
                        background: 'var(--bg-white)',
                        border: '1px solid var(--border-slate-200)',
                        borderRadius: '8px',
                        color: 'var(--text-slate-900)'
                      }}
                      formatter={(value, name) => [metricsViewMode === 'fees' ? `$${Number(value).toFixed(2)}` : metricsViewMode === 'extra_km' ? Number(value).toFixed(2) : value, name]}
                      labelFormatter={(label) => {
                        if (selectedStoreMonth) {
                          return `Day ${label}`;
                        }
                        const store = rawDisplayMetricsData.storeData?.find((s) => s.abbreviation === label);
                        return store?.name || label;
                      }} />

                  <Legend />
                  {metricsViewMode === 'fees' ?
                    <Bar dataKey="fees" fill="#f59e0b" name="App Fees" radius={[4, 4, 0, 0]}>{storeBarFadeCells}</Bar> : metricsViewMode === 'extra_km' ?
                    <Bar dataKey="extraKm" fill="#8b5cf6" name="Extra KM" radius={[4, 4, 0, 0]}>{storeBarFadeCells}</Bar> :
                    <>
                      <Bar dataKey="totalCompleted" stackId="completed" fill="#10b981" name="Completed" radius={showEnvelopeAdjustedTotals ? [0, 0, 0, 0] : [4, 4, 0, 0]}>{storeBarFadeCells}</Bar>
                      {showEnvelopeAdjustedTotals &&
                      <Bar dataKey="envelopeCount" stackId="completed" fill="#3b82f6" name="Envelope" radius={[4, 4, 0, 0]}>{storeBarFadeCells}</Bar>
                      }
                      <Bar dataKey="totalFailed" stackId="failReturn" fill="#ef4444" name="Failed" radius={[0, 0, 0, 0]}>{storeBarFadeCells}</Bar>
                      <Bar dataKey="totalReturned" stackId="failReturn" fill="#f97316" name="Returned" radius={[4, 4, 0, 0]}>{storeBarFadeCells}</Bar>
                    </>
                    }
                </BarChart>
              </ResponsiveContainer>
            </div>
              }
          </CardContent>
        </Card>


        {/* Row 3: Driver totals (quarter width) + driver month-by-month (three
                   quarters) for a store subset; the original live pair keeps an even split. */}
        <div className="grid grid-cols-1 lg:grid-cols-10 gap-6">
        {storeFilterActive ?
            <>

          {/* Driver totals for the period */}
          <Card className="min-h-0 overflow-hidden bg-surface border-surface lg:col-span-3">
            <CardHeader className="px-4 py-2 flex flex-row items-center justify-between gap-2">
              <CardTitle className="flex items-center gap-2">
                <Users className="w-5 h-5" />
                {metricsViewMode === 'fees' ? 'Driver App Fees' : metricsViewMode === 'extra_km' ? 'Driver Extra KM' : 'Driver Breakdown'}
                {selectedStoreMonth ?
                    ` - ${selectedStoreMonth.storeName || selectedStoreMonth.storeAbbr}` :
                    selectedMonth ?
                    ` (${MONTH_NAMES[selectedMonth - 1]} ${selectedYear})` :
                    ` (All ${selectedYear})`
                    }
                {storeFilterActive && !selectedStoreMonth ? ` - ${storeSelectionNames}` : ''}
              </CardTitle>
              







                  
            </CardHeader>
            <CardContent className="px-1 py-3">
              <div className="h-[300px]">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={driverTotalChartData} barCategoryGap="15%">
                    <CartesianGrid strokeDasharray="3 3" stroke="var(--border-slate-200)" />
                    <XAxis
                          dataKey="name"
                          tick={{ fill: 'var(--text-slate-600)', fontSize: 11 }}
                          interval={0}
                          angle={-45}
                          textAnchor="end"
                          height={80} />
                    <YAxis tick={{ fill: 'var(--text-slate-600)', fontSize: 12 }} />
                    <Tooltip
                          contentStyle={{
                            background: 'white',
                            border: '1px solid #e2e8f0',
                            borderRadius: '8px'
                          }}
                          formatter={(value, name) => [
                          metricsViewMode === 'fees' ? `$${Number(value || 0).toFixed(2)}` :
                          metricsViewMode === 'extra_km' ? Number(value || 0).toFixed(2) :
                          Number(value || 0).toLocaleString(), name]
                          } />
                    <Legend wrapperStyle={{ fontSize: '11px' }} />
                    {driverTotalSeries.map((entry) =>
                        <Bar
                          key={entry.key}
                          dataKey={entry.key}
                          stackId="driverTotal"
                          fill={entry.color}
                          name={entry.label}
                          radius={[2, 2, 0, 0]} />

                        )}
                  </BarChart>
                </ResponsiveContainer>
              </div>
              {metricsViewMode === 'deliveries' &&
                  <div className="mt-1 grid grid-cols-2 gap-x-3 gap-y-0.5 px-2 text-[10px] leading-4">
                  <span className="flex items-center justify-between gap-1">
                    <span className="text-emerald-600">Completed</span>
                    <span className="font-semibold tabular-nums text-slate-700">{(driverStatusChart.scopeTotals?.completed || 0).toLocaleString()}</span>
                  </span>
                  <span className="flex items-center justify-between gap-1">
                    <span className="text-red-500">Failed</span>
                    <span className="font-semibold tabular-nums text-slate-700">{(driverStatusChart.scopeTotals?.failed || 0).toLocaleString()}</span>
                  </span>
                  <span className="flex items-center justify-between gap-1">
                    <span className="text-orange-500">Returns</span>
                    <span className="font-semibold tabular-nums text-slate-700">{(driverStatusChart.scopeTotals?.returned || 0).toLocaleString()}</span>
                  </span>
                  <span className="flex items-center justify-between gap-1">
                    <span className="text-sky-600">After Hours</span>
                    <span className="font-semibold tabular-nums text-slate-700">{(driverStatusChart.scopeTotals?.afterHours || 0).toLocaleString()}</span>
                  </span>
                </div>
                  }
            </CardContent>
          </Card>

          {/* Driver month-by-month */}
          <Card className="min-h-0 overflow-hidden bg-surface border-surface lg:col-span-7">
            <CardHeader className="px-4 py-2">
              <CardTitle className="flex items-center gap-2">
                <BarChart3 className="w-5 h-5" />
                {driverStatusChart.dailyRows.length > 0 ? `Driver Daily Breakdown (${MONTH_NAMES[selectedMonth - 1]} ${selectedYear})` : `Driver Monthly Breakdown (${selectedYear})`}
                {storeFilterActive ? ` - ${storeSelectionNames}` : ''}
                {driverStatusChart.dailyRows.length > 0 &&
                <span className="ml-2 text-[11px] font-normal text-slate-500 whitespace-nowrap">grey = weekend, blue = stat holiday</span>
                }
              </CardTitle>
            </CardHeader>
            <CardContent className="px-1 py-3">
              {storeFilterActive ?
                  <>
              {driverStatusChart.dailyRows.length > 0 ?
                    <div>
                <div className="h-[300px]">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart
                            data={driverStatusChart.dailyRows}
                            margin={{ top: 6, right: 8, bottom: 0, left: 0 }}
                            barCategoryGap="18%">
                      {/* Owner request Dec 9 2026: weekends shaded so a quiet Saturday reads at a glance. */}
                      <Customized
                              component={(props) =>
                              <WeekendBands
                                {...props}
                                rows={driverStatusChart.dailyRows}
                                xValue={(row) => row.day}
                                isWeekend={(row) => isWeekendDay(selectedYear, selectedMonth, row.day)}
                                isHoliday={(row) => isStatHoliday(selectedYear, selectedMonth, row.day)} />
                              } />
                      <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                      <XAxis dataKey="day" interval={0} height={22} tick={{ fill: 'var(--text-slate-600)', fontSize: 10 }} />
                      <YAxis width={44} tick={{ fill: 'var(--text-slate-600)', fontSize: 11 }} />
                      <Tooltip
                              cursor={{ fill: 'rgba(148,163,184,0.12)' }}
                              content={({ active, payload }) => {
                                if (!active || !payload || !payload.length) return null;
                                const row = payload[0].payload;
                                const entries = driverStatusChart.dailySeries.
                                map((series) => ({ series, value: row[series.key] || 0 })).
                                filter((entry) => entry.value > 0);
                                if (!entries.length) return null;
                                return (
                                  <div className="rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs shadow-sm">
                              <div className="mb-1 font-semibold text-slate-900">
                                {MONTH_NAMES[selectedMonth - 1]} {row.day}, {selectedYear}
                              </div>
                              {entries.map((entry) =>
                                    <div key={entry.series.key} className="flex items-center gap-1.5 py-0.5">
                                  <span className="inline-block h-2 w-2 rounded-sm" style={{ backgroundColor: entry.series.color }} />
                                  <span className="text-slate-700">{entry.series.label}</span>
                                  <span className="ml-auto pl-2 tabular-nums text-slate-900">{entry.value.toLocaleString()}</span>
                                </div>
                                    )}
                            </div>);

                              }} />
                      {driverStatusChart.dailySeries.map((entry) =>
                            <Bar key={entry.key} dataKey={entry.key} stackId={entry.stackId} fill={entry.color} name={entry.label} />
                            )}
                    </BarChart>
                  </ResponsiveContainer>
                </div>
                <div className="flex">
                  <div className="w-11 shrink-0 pr-1 text-right text-[9px] font-semibold leading-4 text-slate-600">
                    Total:
                  </div>
                  <div className="flex-1 pr-2">
                    <div className="flex">
                      {driverStatusChart.dailyRows.map((row) =>
                            <div key={row.day} className="flex-1 text-center text-[9px] leading-4 tabular-nums text-slate-700">
                          {row.total || ''}
                        </div>
                            )}
                    </div>
                  </div>
                </div>
              </div> :
                    <>

              <div className="h-[300px]">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                            data={driverStatusChart.monthChartData}
                            margin={{ top: 6, right: 8, bottom: 0, left: 0 }}
                            barCategoryGap="20%">
                    <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                    <XAxis dataKey="month" interval={0} height={22} tick={{ fill: 'var(--text-slate-600)', fontSize: 11 }} />
                    <YAxis width={44} tick={{ fill: 'var(--text-slate-600)', fontSize: 11 }} />
                    <Tooltip
                              cursor={{ fill: 'rgba(148,163,184,0.12)' }}
                              content={({ active, payload }) => {
                                if (!active || !payload || !payload.length) return null;
                                const row = payload[0].payload;
                                const entries = driverStatusChart.drivers.
                                map((driver) => ({
                                  driver,
                                  completed: row[`${driver.driverId}_completed`] || 0,
                                  failed: row[`${driver.driverId}_failed`] || 0
                                })).
                                filter((entry) => entry.completed + entry.failed > 0);
                                if (!entries.length) return null;
                                return (
                                  <div className="rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs shadow-sm">
                            <div className="mb-1 font-semibold text-slate-900">{row.month} {selectedYear}</div>
                            {entries.map((entry) =>
                                    <div key={entry.driver.driverId} className="flex items-center gap-1.5 py-0.5">
                                <span className="inline-block h-2 w-2 rounded-sm" style={{ backgroundColor: entry.driver.color }} />
                                <span className="text-slate-700">{entry.driver.name}</span>
                                <span className="ml-auto pl-2 tabular-nums text-slate-900">
                                  {(entry.completed + entry.failed).toLocaleString()}
                                </span>
                                <span className="pl-1 tabular-nums text-red-500">{entry.failed ? `(${entry.failed} f)` : ''}</span>
                              </div>
                                    )}
                          </div>);

                              }} />
                    {driverStatusChart.monthSeries.map((entry) =>
                            <Bar
                              key={entry.key}
                              dataKey={entry.key}
                              stackId={entry.stackId}
                              fill={entry.color}
                              name={entry.label} />

                            )}
                  </BarChart>
                </ResponsiveContainer>
              </div>

              {/* Owner request Dec 9 2026: no driver names or figures here, just the
                                    total under each month bar, with the colour bullets left in the legend. */}
              <div className="flex">
                <div className="w-11 shrink-0 pr-1 text-right text-[9px] font-semibold leading-4 text-slate-600">
                  Total:
                </div>
                <div className="flex-1 pr-2">
                  <div className="flex">
                    {driverStatusChart.monthTotalsRow.map((total, index) =>
                            <div key={index} className="flex-1 text-center text-[9px] leading-4 tabular-nums text-slate-700">
                        {total || ''}
                      </div>
                            )}
                  </div>
                </div>
              </div>

              </>
                    }

              <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 px-2 pt-1">
                {driverStatusChart.drivers.map((driver) =>
                      <span key={driver.driverId} className="flex items-center gap-1 text-[11px] text-slate-600">
                    <span className="inline-block h-2.5 w-2.5 rounded-full" style={{ backgroundColor: driver.color }} />
                    {driver.name}
                  </span>
                      )}
              </div>
            
              </> :
                  <>

              <div className="h-[300px]">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={driverStatusChart.flatRows} barCategoryGap="18%">
                    <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                    <XAxis
                            dataKey="key"
                            interval={0}
                            height={30}
                            tick={(props) => {
                              const row = driverStatusChart.flatRows[props.index];
                              if (!row || !row.firstInMonth) return <g />;
                              return (
                                <text x={props.x} y={props.y + 14} textAnchor="middle" fill="var(--text-slate-600)" fontSize={11} fontWeight="600">
                              {row.month}
                            </text>);

                            }} />
                    <YAxis tick={{ fill: 'var(--text-slate-600)', fontSize: 12 }} />
                    <Tooltip
                            cursor={{ fill: 'rgba(148,163,184,0.12)' }}
                            content={({ active, payload }) => {
                              if (!active || !payload || !payload.length) return null;
                              const row = payload[0].payload;
                              return (
                                <div className="rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs shadow-sm">
                              <div className="font-semibold text-slate-900">{row.month} - {row.driverName}</div>
                              <div className="text-emerald-600">Completed: {Number(row.completed || 0).toLocaleString()}</div>
                              <div className="text-red-500">Failed: {Number(row.failed || 0).toLocaleString()}</div>
                            </div>);

                            }} />
                    <Bar dataKey="completed" stackId="status" name="Completed" radius={[2, 2, 0, 0]}>
                      {driverStatusChart.flatRows.map((row) =>
                            <Cell key={`c-${row.key}`} fill={row.color} />
                            )}
                    </Bar>
                    <Bar dataKey="failed" stackId="status" name="Failed" fill="#ef4444" radius={[2, 2, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-2 pt-1">
                {driverStatusChart.drivers.map((driver) =>
                      <span key={driver.driverId} className="flex items-center gap-1 text-[11px] text-slate-600">
                    <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ backgroundColor: driver.color }} />
                    {driver.name}
                  </span>
                      )}
                <span className="flex items-center gap-1 text-[11px] text-slate-600">
                  <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ backgroundColor: '#ef4444' }} />
                  Failed
                </span>
              </div>
            
              </>}
            </CardContent>
          </Card>
          </> :
            <>

          {/* Monthly Deliveries Chart - Shows daily breakdown when month selected */}
          <Card className="min-h-0 overflow-hidden bg-surface border-surface lg:col-span-5">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-body">
                <BarChart3 className="w-5 h-5" />
                {selectedMonth ?
                    `Daily ${metricsViewMode === 'fees' ? 'App Fees' : metricsViewMode === 'extra_km' ? 'Extra KM' : 'Deliveries'} - ${MONTH_NAMES[selectedMonth - 1]} ${selectedYear}${selectedDriverId !== 'all' ? ` - ${driverDisplayName(displayMetricsData.driverData?.find((d) => d.driverId === selectedDriverId))}` : ''}` :
                    `Monthly ${metricsViewMode === 'fees' ? 'App Fees' : metricsViewMode === 'extra_km' ? 'Extra KM' : 'Deliveries'} (${selectedYear})${selectedDriverId !== 'all' ? ` - ${driverDisplayName(displayMetricsData.driverData?.find((d) => d.driverId === selectedDriverId))}` : ''}`
                    }
              </CardTitle>
              <Button
                    variant="outline"
                    size="sm"
                    className="mt-2 self-start gap-1.5"
                    onClick={exportUnknownDriverRows}
                    disabled={isExportingUnknown}>
                  
                <Download className="w-3.5 h-3.5" />
                {isExportingUnknown ? 'Exporting…' : 'Export Unknown Driver (CSV)'}
              </Button>
            </CardHeader>
            <CardContent>
              <div className="h-[300px]">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={bottomTimeChartData}>
                    <CartesianGrid strokeDasharray="3 3" stroke="var(--border-slate-200)" />
                    <XAxis
                          dataKey={selectedMonth ? "day" : "month"}
                          tick={selectedMonth ? (props) => {
                            const { x, y, payload } = props;
                            const dayData = bottomTimeChartData.find((d) => d.day === payload.value);
                            const total = metricsViewMode === 'fees' ? dayData?.fees || 0 : metricsViewMode === 'extra_km' ? dayData?.extraKm || 0 : (dayData?.billable || 0) + (dayData?.nonBillable || 0);
                            return (
                              <g transform={`translate(${x},${y})`}>
                            <text x={0} y={0} dy={12} textAnchor="middle" fill="var(--text-slate-600)" fontSize={10}>
                              {payload.value}
                            </text>
                            <text x={0} y={0} dy={24} textAnchor="middle" fill={metricsViewMode === 'fees' ? '#f59e0b' : metricsViewMode === 'extra_km' ? '#8b5cf6' : '#10b981'} fontSize={9} fontWeight="600">
                              {total > 0 ? metricsViewMode === 'fees' ? `$${Number(total).toFixed(0)}` : metricsViewMode === 'extra_km' ? Number(total).toFixed(2) : total : ''}
                            </text>
                          </g>);

                          } : { fill: 'var(--text-slate-600)', fontSize: 12 }}
                          interval={selectedMonth ? 0 : 0}
                          height={selectedMonth ? 40 : 30} />

                    <YAxis tick={{ fill: 'var(--text-slate-600)', fontSize: 12 }} />
                    <Tooltip
                          contentStyle={{
                            background: 'white',
                            border: '1px solid #e2e8f0',
                            borderRadius: '8px'
                          }}
                          labelFormatter={(label) => selectedMonth ? `Day ${label}` : label} />

                    <Legend />
                    {metricsViewMode === 'fees' ?
                        <Bar dataKey="fees" fill="#f59e0b" name="App Fees" radius={[4, 4, 0, 0]} /> : metricsViewMode === 'extra_km' ?
                        <Bar dataKey="extraKm" fill="#8b5cf6" name="Extra KM" radius={[4, 4, 0, 0]} /> : metricsViewMode === 'deliveries' && showEnvelopeAdjustedTotals ?
                        <Bar dataKey="adjustedDeliveries" fill="#10b981" name="Adjusted Deliveries" radius={[4, 4, 0, 0]} /> :
                        <>
                        <Bar dataKey="billable" fill={COLORS.billable} name="Billable" radius={[4, 4, 0, 0]} />
                        <Bar dataKey="nonBillable" fill={COLORS.nonBillable} name="Non-Billable" radius={[4, 4, 0, 0]} />
                      </>
                        }
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </CardContent>
          </Card>

          {/* Driver Performance Chart - Breakdown by Driver */}
          <Card className="min-h-0 overflow-hidden bg-surface border-surface lg:col-span-5">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-body">
                <Users className="w-5 h-5" />
                {metricsViewMode === 'fees' ? 'Driver App Fees' : metricsViewMode === 'extra_km' ? 'Driver Extra KM' : 'Driver Breakdown'} 
                {selectedStoreMonth ?
                    ` - ${selectedStoreMonth.storeName || selectedStoreMonth.storeAbbr}` :
                    selectedMonth ?
                    ` (${MONTH_NAMES[selectedMonth - 1]} ${selectedYear})` :
                    ` (All ${selectedYear})`
                    }
              </CardTitle>
            </CardHeader>
            <CardContent>
              <div className="h-[300px]">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                        data={bottomDriverChartData}
                        barCategoryGap="15%">

                    <CartesianGrid strokeDasharray="3 3" stroke="var(--border-slate-200)" />
                    <XAxis
                          dataKey="name"
                          tick={{ fill: 'var(--text-slate-600)', fontSize: 11 }}
                          interval={0}
                          angle={-45}
                          textAnchor="end"
                          height={80} />

                    <YAxis tick={{ fill: 'var(--text-slate-600)', fontSize: 12 }} />
                    <Tooltip
                          contentStyle={{
                            background: 'white',
                            border: '1px solid #e2e8f0',
                            borderRadius: '8px'
                          }} />

                    <Legend wrapperStyle={{ fontSize: '11px' }} />
                    {metricsViewMode === 'fees' ?
                        <Bar dataKey="fees" fill="#f59e0b" name="App Fees" radius={[2, 2, 0, 0]} /> : metricsViewMode === 'extra_km' ?
                        <Bar dataKey="extraKm" fill="#8b5cf6" name="Extra KM" radius={[2, 2, 0, 0]} /> :
                        <>
                        <Bar dataKey="billable" fill={COLORS.billable} name="Billable" radius={[2, 2, 0, 0]} />
                        <Bar dataKey="nonBillable" fill={COLORS.nonBillable} name="Non-Billable" radius={[2, 2, 0, 0]} />
                      </>
                        }
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </CardContent>
          </Card>
          </>}
        

        </div>


        </div>
      </div>

      {/* Screenshot Share Modal — native share sheet with the captured image,
             plus download fallback. Mirrors the Driver Payroll share flow. */}
      <ScreenshotShareModal
        isOpen={showScreenshotModal}
        onClose={() => setShowScreenshotModal(false)}
        imageDataUrl={screenshotDataUrl}
        filename={`admin-metrics-${selectedYear}${selectedMonth ? '-' + MONTH_NAMES[selectedMonth - 1] : ''}.png`} />

    </div>);

}