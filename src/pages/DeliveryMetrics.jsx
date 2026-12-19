import React, { useState, useEffect, useMemo, useRef } from "react";
import { base44 } from "@/api/base44Client";
import { getData, ensureMetricsDeliverySpan } from '../components/utils/dataManager';
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Calendar as CalendarIcon,
  TrendingUp,
  TrendingDown,
  Clock,
  MapPin,
  Package,
  AlertCircle,
  CheckCircle,
  XCircle,
  Truck,
  User,
  RefreshCw,
  Target } from
"lucide-react";
import { format, startOfWeek, endOfWeek, startOfMonth, endOfMonth, startOfYear, endOfYear, subDays, subWeeks, subMonths, subYears, parseISO, startOfQuarter, endOfQuarter, subQuarters } from "date-fns";
import { BarChart, Bar, LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer } from "recharts";
import { getEffectiveUser } from "../components/utils/auth";
import { getDriverDisplayName, getDriverNameForComparison } from '../components/utils/driverUtils';
import { sortUsers, sortStores } from '../components/utils/sorting';
import { filterRowsByCompany, getEffectiveCompanyIds, useCompanyStoreScope, filterDeliveriesByCompanyScope } from '../components/utils/companyScope';
import CompanyFilterSelect from '@/components/common/CompanyFilterSelect';
import SmartRefreshIndicator from '../components/layout/SmartRefreshIndicator';
import { getReturnCountFromPatientId } from '../components/utils/returnDeliveryUtils';
import { calculateDistanceKmSafe } from '@/components/utils/geoUtils';

// Consolidated (scan #3, Oct 21 2026) — shared math + local falsy->0 guard
// (previous semantics: metric sums fall back to 0 on missing coords).
const calculateDistance = (lat1, lng1, lat2, lng2) => calculateDistanceKmSafe(lat1, lng1, lat2, lng2) ?? 0;

const MetricCard = ({ title, value, subtitle, icon: Icon, trend, previousValue, color = "blue" }) => {
  const colorClasses = {
    blue: "text-blue-600 bg-blue-100",
    green: "text-green-600 bg-green-100",
    orange: "text-orange-600 bg-orange-100",
    purple: "text-purple-600 bg-purple-100",
    red: "text-red-600 bg-red-100"
  };

  // Calculate percentage change if previousValue is provided
  let percentChange = null;
  let isPositive = null;
  if (previousValue !== null && previousValue !== undefined && previousValue !== 0) {
    const numValue = parseFloat(String(value).replace(/[^0-9.-]/g, '')) || 0; // Robustly parse value
    const numPrevious = parseFloat(String(previousValue).replace(/[^0-9.-]/g, '')) || 0; // Robustly parse previousValue
    if (numPrevious !== 0) {// Avoid division by zero
      percentChange = ((numValue - numPrevious) / numPrevious * 100).toFixed(1);
      isPositive = numValue >= numPrevious;
    } else if (numValue > 0) {
      percentChange = '100.0'; // If previous was 0 and current is >0, it's 100% growth
      isPositive = true;
    } else if (numValue < 0) {
      percentChange = '-100.0'; // If previous was 0 and current is <0, it's -100%
      isPositive = false;
    } else {
      percentChange = null; // Both are zero, no change
    }
  }

  // MOBILE CLEANUP (owner request Dec 4 2026): two cards per row on a phone left
  // ~150px each, so a title like "Avg Time Between Stops" and the trend line
  // each wrapped onto extra rows. Everything scales down at the phone size,
  // wraps at word boundaries, and the trend reads "vs prev" instead of
  // "vs previous period" so it stays on one line.
  return (
    <Card className="min-w-0 bg-surface border-surface">
      <CardHeader className="flex flex-row items-start justify-between gap-2 space-y-0 p-3 pb-1 sm:p-4 sm:pb-2">
        <CardTitle className="min-w-0 text-xs font-medium leading-snug text-body-2 sm:text-sm">{title}</CardTitle>
        <div className={`shrink-0 rounded-full p-1.5 sm:p-2 ${colorClasses[color]}`}>
          <Icon className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
        </div>
      </CardHeader>
      <CardContent className="min-w-0 p-3 pt-0 sm:p-4 sm:pt-0">
        <div className="truncate text-xl font-bold text-body sm:text-2xl">{value}</div>
        {subtitle && <p className="mt-0.5 text-[11px] leading-snug text-soft sm:mt-1 sm:text-xs">{subtitle}</p>}
        {percentChange !== null &&
        <div className={`mt-1.5 flex items-center whitespace-nowrap text-[11px] sm:mt-2 sm:text-xs ${isPositive ? 'text-green-600' : 'text-red-600'}`}>
            {isPositive ? <TrendingUp className="mr-1 h-3 w-3 shrink-0" /> : <TrendingDown className="mr-1 h-3 w-3 shrink-0" />}
            {Math.abs(percentChange)}%<span className="ml-1 hidden sm:inline">vs previous period</span><span className="ml-1 sm:hidden">vs prev</span>
          </div>
        }
        {previousValue !== null && previousValue !== undefined && percentChange === null &&
        <p className="mt-1 truncate text-[11px] sm:text-xs" style={{ color: 'var(--text-slate-400)' }}>Previous: {previousValue}</p>
        }
      </CardContent>
    </Card>);

};

// Helper function to get date ranges based on selection
// ── BUSINESS DAY ROLLOVER (owner request Dec 4 2026) ───────────────────────
// Every window on this page used to flip at midnight, so a driver still out
// after 12:00 AM watched Today go blank while the route he was on carried the
// previous calendar date. The division now happens at 3:00 AM: 'now' is shifted
// back three hours before any boundary is computed, which moves Today, This
// Week, Last Week, This Month, Last Month, the quarters and the previous period
// with it. Only the window moves — no stored delivery_date changes, so a route
// dated Dec 4 stays Dec 4 and keeps showing under Today until 3:00 AM.
const BUSINESS_DAY_ROLLOVER_HOURS = 3;
const businessNow = (base = new Date()) =>
  new Date(base.getTime() - BUSINESS_DAY_ROLLOVER_HOURS * 60 * 60 * 1000);

// ── WHICH ROWS COUNT (owner decision Dec 4 2026) ───────────────────────────
// A patient stop always counts. An after-hours pickup counts as ONE delivery of
// its own, on top of the patient stops it carries: Hamptons on Dec 1 is 10
// deliveries plus 1 after-hours pickup = 11, and Robert confirmed 11 is right.
// A regular daytime pickup never counts, because it is only a container for
// stops that are already counted (it carries no bags of its own).
const isCountedStop = (d) => !!d?.patient_id || d?.after_hours_pickup === true;

const getDateRanges = (rangeType, year = businessNow().getFullYear()) => {
  const now = businessNow();
  let start, end, prevStart, prevEnd;

  switch (rangeType) {
    case 'today':
      start = new Date(now.setHours(0, 0, 0, 0));
      end = new Date(now.setHours(23, 59, 59, 999));
      prevStart = subDays(start, 1);
      prevEnd = subDays(end, 1);
      break;

    case 'week':
      start = startOfWeek(now, { weekStartsOn: 1 }); // Monday
      end = endOfWeek(now, { weekStartsOn: 1 }); // Sunday
      prevStart = startOfWeek(subWeeks(now, 1), { weekStartsOn: 1 });
      prevEnd = endOfWeek(subWeeks(now, 1), { weekStartsOn: 1 });
      break;

    case 'lastWeek':
      start = startOfWeek(subWeeks(now, 1), { weekStartsOn: 1 });
      end = endOfWeek(subWeeks(now, 1), { weekStartsOn: 1 });
      prevStart = startOfWeek(subWeeks(now, 2), { weekStartsOn: 1 });
      prevEnd = endOfWeek(subWeeks(now, 2), { weekStartsOn: 1 });
      break;

    case 'month':
      start = startOfMonth(now);
      end = endOfMonth(now);
      prevStart = startOfMonth(subMonths(now, 1));
      prevEnd = endOfMonth(subMonths(now, 1));
      break;

    case 'lastMonth':
      start = startOfMonth(subMonths(now, 1));
      end = endOfMonth(subMonths(now, 1));
      prevStart = startOfMonth(subMonths(now, 2));
      prevEnd = endOfMonth(subMonths(now, 2));
      break;

    case 'q1':
      start = startOfQuarter(new Date(year, 0, 1));
      end = endOfQuarter(new Date(year, 0, 1));
      prevStart = startOfQuarter(new Date(year - 1, 0, 1));
      prevEnd = endOfQuarter(new Date(year - 1, 0, 1));
      break;

    case 'q2':
      start = startOfQuarter(new Date(year, 3, 1));
      end = endOfQuarter(new Date(year, 3, 1));
      prevStart = startOfQuarter(new Date(year - 1, 3, 1));
      prevEnd = endOfQuarter(new Date(year - 1, 3, 1));
      break;

    case 'q3':
      start = startOfQuarter(new Date(year, 6, 1));
      end = endOfQuarter(new Date(year, 6, 1));
      prevStart = startOfQuarter(new Date(year - 1, 6, 1));
      prevEnd = endOfQuarter(new Date(year - 1, 6, 1));
      break;

    case 'q4':
      start = startOfQuarter(new Date(year, 9, 1));
      end = endOfQuarter(new Date(year, 9, 1));
      prevStart = startOfQuarter(new Date(year - 1, 9, 1));
      prevEnd = endOfQuarter(new Date(year - 1, 9, 1));
      break;

    case 'year':
      start = startOfYear(new Date(year, 0, 1));
      end = endOfYear(new Date(year, 0, 1));
      prevStart = startOfYear(new Date(year - 1, 0, 1));
      prevEnd = endOfYear(new Date(year - 1, 0, 1));
      break;

    default: // Defaulting to 'week' calculation
      start = startOfWeek(now, { weekStartsOn: 1 });
      end = endOfWeek(now, { weekStartsOn: 1 });
      prevStart = startOfWeek(subWeeks(now, 1), { weekStartsOn: 1 });
      prevEnd = endOfWeek(subWeeks(now, 1), { weekStartsOn: 1 });
  }

  return { start, end, prevStart, prevEnd };
};

function DeliveryMetricsInner() {
  const [dateRange, setDateRange] = useState('week');
  const [selectedYear, setSelectedYear] = useState(businessNow().getFullYear());
  const [startDate, setStartDate] = useState(startOfWeek(businessNow(), { weekStartsOn: 1 }));
  const [endDate, setEndDate] = useState(endOfWeek(businessNow(), { weekStartsOn: 1 }));
  const [prevStartDate, setPrevStartDate] = useState(null);
  const [prevEndDate, setPrevEndDate] = useState(null);
  const [deliveries, setDeliveries] = useState([]);
  const [patients, setPatients] = useState([]);
  const [stores, setStores] = useState([]);
  const [drivers, setDrivers] = useState([]);
  const [selectedDriver, setSelectedDriver] = useState('all');
  const [selectedStore, setSelectedStore] = useState('all');
  const [currentUser, setCurrentUser] = useState(null);
  const [currentAppUser, setCurrentAppUser] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  // Non-blocking "resyncing" flag. The blocking spinner is only for the very
  // first paint; every later load (range change, realtime refresh, resync)
  // updates in place so the screen never clears.
  const [isSyncing, setIsSyncing] = useState(false);
  // On-duty segments for the productivity metric (loaded in the background).
  const [activityRows, setActivityRows] = useState([]);
  const activityCacheRef = useRef(new Map());
  // Spans this page instance has already resynced from the server. A normal load
  // paints the device copy and then pulls once, so the page never sits on a stale
  // snapshot waiting for a Refresh Data tap; repeat loads (realtime echo, focus)
  // fall back to the loader's TTL and cost nothing.
  const resyncedSpanRef = useRef(new Set());
  // ── ONE-TIME DEFAULTS (owner report Dec 4 2026) ───────────────────────────
  // The dispatcher branch below used to set the view to This Month on EVERY
  // loadData run. Since a range change re-runs loadData, choosing Today / This
  // Week / anything else immediately flipped back to This Month, forever. The
  // default now applies once per session, and the same guard keeps the driver
  // filter from snapping back to All Drivers after a dispatcher picks someone.
  const dispatcherRangeDefaultedRef = useRef(false);
  const dispatcherDriverDefaultedRef = useRef(false);
  const seededDriversRef = useRef(false);
  
  const availableYears = useMemo(() => {
    const currentYear = businessNow().getFullYear();
    return [currentYear, currentYear - 1, currentYear - 2];
  }, []);

  useEffect(() => {
    const loadUser = async () => {
      const user = await getEffectiveUser();
      setCurrentUser(user);
    };
    loadUser();
  }, []);

  // OWNER REPORT (Dec 16 2026): "the drivers filter does not load any drivers when the
  // page loads. it waits till about 5-10 sec after the page has loaded." loadData only
  // fills the roster after its AppUser and delivery reads come back, and until then the
  // toolbar showed the single "My Route" chip instead of the dropdown. window.__appUsers
  // is the app's own in-memory AppUser list (kept current by updateAppUsersLocally and
  // the realtime receive path), so the roster is seeded from it as soon as the signed-in
  // user is known; loadData replaces it with the authoritative list a moment later.
  useEffect(() => {
    if (!currentUser || seededDriversRef.current) return;
    let cancelled = false;
    let tries = 0;
    let timer = null;

    const trySeed = () => {
      try {
      if (cancelled || seededDriversRef.current) return;
      const raw = (typeof window !== 'undefined' && Array.isArray(window.__appUsers))
        ? window.__appUsers.filter(Boolean)
        : [];
      if (raw.length === 0) {
        // Layout has not published its AppUser list yet: keep trying for ~3s, then
        // leave it to the loader so nothing runs forever.
        if (tries++ < 12) timer = setTimeout(trySeed, 250);
        return;
      }
      seededDriversRef.current = true;
      const viewerAppUser = raw.find((au) => String(au?.user_id || au?.id || '') === String(currentUser?.id || '')) || null;
      const viewerRoles = viewerAppUser?.app_roles || [];
      const viewerIsAdmin = currentUser?.role === 'admin' || viewerRoles.includes('admin');
      const viewerSeesRoster = viewerIsAdmin || viewerRoles.includes('dispatcher') || viewerRoles.includes('store_owner');
      let seeded = [];
      if (!viewerSeesRoster) {
        // A plain driver only ever offers themselves here.
        seeded = [{
          ...(viewerAppUser || {}),
          ...currentUser,
          id: viewerAppUser?.user_id || currentUser.id,
          user_id: viewerAppUser?.user_id || currentUser.id,
          user_name: viewerAppUser?.user_name || currentUser.full_name,
          display_name: viewerAppUser?.user_name || currentUser.full_name
        }];
      } else {
        seeded = raw
          .filter((au) => (au.app_roles || []).some((r) => r === 'driver' || r === 'admin'))
          .map((au) => ({
            ...au,
            id: au.user_id || au.id,
            user_id: au.user_id || au.id,
            display_name: au.user_name,
            app_role: (au.app_roles || [])[0] || 'driver'
          }));
        // Same company scope the loader applies, so another company's drivers never
        // flash into the list.
        seeded = filterRowsByCompany(seeded, getEffectiveCompanyIds());
        // A store owner only offers drivers attached to their own stores.
        const viewerStoreIds = new Set(viewerAppUser?.store_ids || []);
        if (!viewerIsAdmin && viewerRoles.includes('store_owner') && viewerStoreIds.size > 0) {
          const narrowed = seeded.filter((dr) => (dr.store_ids || []).some((sid) => viewerStoreIds.has(sid)));
          if (narrowed.length > 0) seeded = narrowed;
        }
      }
      if (seeded.length > 0) {
        setDrivers((prev) => (prev.length > 0 ? prev : sortUsers(seeded)));
      }
      } catch (err) {
        // Never let a seed attempt break the page; the loader still fills the roster.
        console.warn('[DeliveryMetrics] driver seed skipped:', err?.message || err);
      }
    };

    trySeed();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [currentUser]);

  useEffect(() => {
    const ranges = getDateRanges(dateRange, selectedYear);
    setStartDate(ranges.start);
    setEndDate(ranges.end);
    setPrevStartDate(ranges.prevStart);
    setPrevEndDate(ranges.prevEnd);
  }, [dateRange, selectedYear]);

  useEffect(() => {
    if (currentUser) {
      loadData(selectedYear);
    }
    // The loaded span is derived from the selected range, so switching Week ->
    // Month has to re-run the loader. ensureMetricsDeliverySpan keeps that
    // cheap: it only touches the server when a day in the new span is missing
    // from the device and the span marker is stale.
  }, [currentUser, selectedYear, dateRange]); // Reload when user, year or range changes

  // Listen for broadcast sync events to refresh data
  useEffect(() => {
    const handleBroadcastRefresh = () => {
      console.log('📢 [DeliveryMetrics] Received broadcast refresh event, reloading data...');
      loadData();
    };

    window.addEventListener('realtimeSyncRefresh', handleBroadcastRefresh);
    window.addEventListener('refreshDeliveryStats', handleBroadcastRefresh);

    return () => {
      window.removeEventListener('realtimeSyncRefresh', handleBroadcastRefresh);
      window.removeEventListener('refreshDeliveryStats', handleBroadcastRefresh);
    };
  }, [currentUser]);

  // PRODUCTIVITY (#4, owner-approved Dec 3 2026): stops per on-duty hour.
  // On-duty time comes from DriverDailyActivity segments, so it is shift math
  // and works for every device whether or not the phone had GPS. Loaded AFTER
  // the page paints, never awaited by loadData, and cached per span for the
  // session so flipping between views cannot re-query it.
  const loadActivityForSpan = async (spanStart, spanEnd, opts = {}) => {
    const key = `${spanStart}:${spanEnd}`;
    const cache = activityCacheRef.current;
    const force = opts?.forceRefresh === true;
    // OWNER BUG (Dec 17 2026): "if there are deliveries to count then there has
    // to be time on duty to count too." An activity read that came back empty
    // was cached for the whole session, so Stops / On-Duty Hour stayed '—' and
    // Refresh Data never retried it. Only a non-empty result is cached now, a
    // forced refresh drops the entry first, and a failed read clears it so the
    // next load tries again instead of trusting a poisoned cache.
    if (force) cache.delete(key);
    if (!force && cache.has(key)) {
      setActivityRows(cache.get(key));
      return;
    }
    try {
      const rows = await getData('DriverDailyActivity', '-activity_date', {
        activity_date: { $gte: spanStart, $lte: spanEnd }
      });
      const safeRows = Array.isArray(rows) ? rows : [];
      if (safeRows.length) cache.set(key, safeRows); else cache.delete(key);
      setActivityRows(safeRows);
    } catch {
      cache.delete(key);
      setActivityRows((prev) => (Array.isArray(prev) && prev.length ? prev : []));
    }
  };

  const loadData = async (forceYear = null, options = {}) => {
    if (!currentUser) return;
    const forceRefresh = options?.forceRefresh === true;
    const hasDataAlready = deliveries.length > 0;

    // IDB-FIRST, NO BLANKING (owner report Dec 3 2026): switching view types
    // used to raise the blocking spinner, so the whole page cleared and
    // re-rendered while the server was asked for the new span. Now the first
    // paint only spins when there is nothing to show, the cached rows for the
    // span are painted as soon as they are read, and the resync lands on top.
    if (!hasDataAlready) setIsLoading(true);
    setIsSyncing(true);
    try {
      const yearToFetch = (typeof forceYear === 'number' && !isNaN(forceYear)) ? forceYear : selectedYear;
      console.log('🔄 [DeliveryMetrics] Fetching metrics span for:', dateRange, yearToFetch);

      // SPAN LOAD (owner report Dec 3 2026): the previous period read low or
      // missing because the page asked the offline cache for the whole year and
      // only hit the server when that cache was empty. Now we ask for exactly
      // the span we display — current period plus previous period as ONE range —
      // and ensureMetricsDeliverySpan throttles it (one query per span, a
      // persisted marker so reloads inside 5 min / 6 h cost nothing, and never
      // a pull wider than 400 days). Year and quarter views compare against the
      // same window a year earlier, which is too wide to pull, so those narrow
      // to the current window and keep whatever the cache already holds.
      const ranges = getDateRanges(dateRange, yearToFetch);
      let spanStart = format(ranges.start, 'yyyy-MM-dd');
      let spanEnd = format(ranges.end, 'yyyy-MM-dd');
      if (ranges.prevStart && ranges.prevEnd) {
        const unionStart = ranges.prevStart < ranges.start ? ranges.prevStart : ranges.start;
        const unionEnd = ranges.prevEnd > ranges.end ? ranges.prevEnd : ranges.end;
        const spanDays = Math.round((unionEnd - unionStart) / 86400000) + 1;
        if (spanDays <= 400) {
          spanStart = format(unionStart, 'yyyy-MM-dd');
          spanEnd = format(unionEnd, 'yyyy-MM-dd');
        }
      }

      // Phase 1 (instant): whatever the device already holds for this span.
      // Phase 2 (gated): ensureMetricsDeliverySpan only touches the server when
      // a day in the span is missing or its marker is stale, then merges.
      const spanKey = `${spanStart}:${spanEnd}`;
      const onLoadResync = !forceRefresh && !resyncedSpanRef.current.has(spanKey);
      if (onLoadResync) resyncedSpanRef.current.add(spanKey);
      const deliveriesData = await ensureMetricsDeliverySpan(spanStart, spanEnd, {
        todayKey: format(businessNow(), 'yyyy-MM-dd'),
        forceRefresh,
        alwaysResync: onLoadResync,
        onLocal: (localRows) => {
          if (Array.isArray(localRows) && localRows.length > 0) {
            setDeliveries(localRows);
            setIsLoading(false);
          }
        }
      });

      console.log(`✅ [DeliveryMetrics] Loaded ${deliveriesData.length} deliveries for span ${spanStart}..${spanEnd}`);

      // Only re-read what we do not already hold; these are cache-first anyway.
      const [patientsData, storesData, appUsersData] = await Promise.all([
        patients.length > 0 ? patients : getData('Patient'),
        stores.length > 0 ? stores : getData('Store'),
        getData('AppUser')
      ]);

      setPatients(patientsData || []);
      setStores(storesData || []);

      // Check if user is admin via platform role OR app_roles
      const foundAppUser = (appUsersData || []).find((au) => au.user_id === currentUser.id);
      setCurrentAppUser(foundAppUser || null);
      const isAdmin = currentUser?.role === 'admin' || foundAppUser?.app_roles?.includes('admin');
      const isDispatcher = (foundAppUser?.app_roles?.includes('dispatcher') || foundAppUser?.app_roles?.includes('store_owner')) && !isAdmin;

      // Dispatchers start with all stores selected (no auto-select)
      console.log('👤 [DeliveryMetrics] Current user:', currentUser?.full_name, 'isAdmin:', isAdmin, 'platform role:', currentUser?.role, 'app_roles:', currentAppUser?.app_roles);
      
      let allDrivers = [];

      if (isAdmin) {
        // OWNER REPORT (Dec 16 2026): "On the Route metrics for a company owner the
        // drivers filter is not loading correctly. Showing 0 drivers." The admin
        // branch built its list from the platform User entity, and only a platform
        // administrator can read that in full: a company owner carries the app admin
        // role but a plain platform role, so the read came back with just themselves
        // (or threw), and the Drivers filter then narrowed to nothing. AppUser
        // records are readable by any signed-in user and carry every driver, so they
        // seed the list and the platform users merge on top when that read works.
        const appUserDrivers = (appUsersData || [])
          .filter((au) => au && (au.app_roles?.includes('driver') || au.app_roles?.includes('admin')))
          .map((au) => ({
            id: au.user_id || au.id,
            user_id: au.user_id,
            appUserId: au.id,
            user_name: au.user_name,
            full_name: au.full_name,
            display_name: au.user_name || au.full_name,
            app_role: au.app_roles?.[0] || 'driver',
            app_roles: au.app_roles,
            store_ids: au.store_ids || [],
            company_id: au.company_id,
            company_ids: au.company_ids,
            status: au.status,
          }));

        let platformDrivers = [];
        try {
          const usersData = await getData('User');
          platformDrivers = (usersData || [])
            .filter((u) => u && (u.role === 'admin' || u.role === 'user'))
            .map((authUser) => {
              const appUser = (appUsersData || []).find((au) => au.user_id === authUser.id);
              if (appUser) {
                return {
                  ...authUser,
                  ...appUser,
                  user_name: appUser.user_name || authUser.full_name,
                  app_role: appUser.app_roles?.[0] || 'driver',
                  display_name: appUser.user_name || authUser.full_name,
                };
              }
              return authUser;
            })
            .filter((u) => {
              const appRole = u.app_role || u.app_roles?.[0];
              return appRole === 'driver' || appRole === 'admin';
            });
        } catch (userListError) {
          console.warn('[DeliveryMetrics] Platform user list unavailable, using AppUser drivers:', userListError?.message || userListError);
          platformDrivers = [];
        }

        // Union the two sources by account id: AppUser first so nobody is lost, the
        // merged platform row overwriting its own entry when both exist.
        const byAccount = new Map();
        [...appUserDrivers, ...platformDrivers].forEach((dr) => {
          const key = String(dr?.user_id || dr?.id || '').trim();
          if (!key) return;
          byAccount.set(key, { ...(byAccount.get(key) || {}), ...dr });
        });
        allDrivers = [...byAccount.values()];

        // Company scope: a company owner sees their own company's drivers only.
        allDrivers = filterRowsByCompany(allDrivers, getEffectiveCompanyIds());
        console.log('👥 [DeliveryMetrics] Admin drivers:', allDrivers.length, allDrivers.map(d => d.user_name || d.full_name));
      } else if (isDispatcher) {
        // Dispatchers: show all drivers (active AND inactive) for their city's stores.
        // This Month is the default view, applied ONCE per session — never on a
        // later load, or every view change would be undone.
        if (!dispatcherRangeDefaultedRef.current) {
          dispatcherRangeDefaultedRef.current = true;
          setDateRange('month');
        }
        // selectedDriver defaults to 'all'
        try {
          // Fetch ALL AppUsers directly (bypassing cache which may filter active-only)
          const [usersData, allAppUsers] = await Promise.all([
            getData('User'),
            base44.entities.AppUser.list()
          ]);
          const allAuthUsers = (usersData || []).filter((u) => u.role === 'admin' || u.role === 'user');
          allDrivers = (allAppUsers || [])
            .filter(au => au.app_roles?.includes('driver') || au.app_roles?.includes('admin'))
            .map(au => {
              const authUser = allAuthUsers.find(u => u.id === au.user_id);
              return {
                ...(authUser || {}),
                ...au,
                id: au.user_id,
                user_name: au.user_name || authUser?.full_name,
                app_role: au.app_roles?.[0] || 'driver',
                display_name: au.user_name || authUser?.full_name
              };
            });
        } catch {
          allDrivers = (appUsersData || [])
            .filter(au => au.app_roles?.includes('driver') || au.app_roles?.includes('admin'))
            .map(au => ({
              id: au.user_id,
              user_id: au.user_id,
              user_name: au.user_name,
              display_name: au.user_name,
              app_role: au.app_roles?.[0] || 'driver',
              app_roles: au.app_roles
            }));
        }
        // OWNER DIRECTIVE (Dec 15 2026): the Route Metrics page is gated to a
        // store owner's own stores, the same as the Routes page, so their driver
        // list is the drivers who actually ran those stores in this span plus
        // anyone assigned to them — never the whole company.
        const _viewerStoreIds = new Set(foundAppUser?.store_ids || []);
        if (_viewerStoreIds.size > 0) {
          const _driverKeys = new Set();
          (deliveriesData || []).forEach((d) => {
            if (!d || !d.store_id || !_viewerStoreIds.has(d.store_id)) return;
            if (d.driver_id) _driverKeys.add(String(d.driver_id));
            if (d.driver_name) _driverKeys.add(String(d.driver_name).toLowerCase().trim());
          });
          const _scopedDrivers = allDrivers.filter((dr) => {
            const ids = [dr?.id, dr?.user_id, dr?.appUserId].filter(Boolean).map(String);
            if (ids.some((v) => _driverKeys.has(v))) return true;
            if (_driverKeys.has(String(dr?.user_name || '').toLowerCase().trim())) return true;
            if (_driverKeys.has(String(dr?.display_name || dr?.full_name || '').toLowerCase().trim())) return true;
            return (dr?.store_ids || []).some((sid) => _viewerStoreIds.has(sid));
          });
          if (_scopedDrivers.length > 0) allDrivers = _scopedDrivers;
        }
        // Default the driver filter to 'all' for dispatchers, once. After that a
        // dispatcher's own pick survives a reload or a range change.
        if (!dispatcherDriverDefaultedRef.current) {
          dispatcherDriverDefaultedRef.current = true;
          setSelectedDriver('all');
        }
      } else {
        // Regular driver: only show themselves
        if (currentAppUser) {
          allDrivers = [{
            ...currentUser,
            ...currentAppUser,
            user_name: currentAppUser.user_name || currentUser.full_name,
            app_role: currentAppUser.app_roles?.[0] || 'driver',
            display_name: currentAppUser.user_name || currentUser.full_name
          }];
        } else {
          allDrivers = [currentUser];
        }
      }

      console.log('👥 [DeliveryMetrics] Final drivers list:', allDrivers.length, allDrivers.map(d => ({ id: d.id, user_id: d.user_id, name: d.user_name || d.full_name })));
      
      // Ensure all drivers have a valid id
      const driversWithIds = allDrivers.filter(d => d.id || d.user_id).map(d => ({
        ...d,
        id: d.id || d.user_id
      }));
      console.log('👥 [DeliveryMetrics] Drivers with valid IDs:', driversWithIds.length);
      
      setDrivers(sortUsers(driversWithIds));
      const nextRows = deliveriesData || [];
      setDeliveries((prev) => {
        // Same rows back from the resync: keep the existing array so the memo
        // does not recompute and the charts do not re-render for nothing.
        if (prev.length === nextRows.length) {
          let identical = true;
          for (let i = 0; i < prev.length; i++) {
            if (prev[i]?.id !== nextRows[i]?.id || prev[i]?.updated_date !== nextRows[i]?.updated_date) {
              identical = false;
              break;
            }
          }
          if (identical) return prev;
        }
        return nextRows;
      });

      console.log(`✅ [DeliveryMetrics] Stored ${nextRows.length} total deliveries in state`);

      // Fire and forget: productivity fills in when this returns. Refresh Data
      // re-reads the shift rows instead of trusting the session cache.
      loadActivityForSpan(spanStart, spanEnd, { forceRefresh });
    } catch (error) {
      console.error("Error loading metrics data:", error);
    } finally {
      setIsLoading(false);
      setIsSyncing(false);
    }
  };

  // Compute effective store IDs for filtering — dispatchers are always scoped to their stores
  const dispatcherStoreIds = useMemo(() => {
    const isAdmin = currentUser?.role === 'admin' || currentAppUser?.app_roles?.includes('admin');
    const isDispatcher = (currentAppUser?.app_roles?.includes('dispatcher') || currentAppUser?.app_roles?.includes('store_owner')) && !isAdmin;
    if (isDispatcher && currentAppUser?.store_ids?.length > 0) {
      return new Set(currentAppUser.store_ids);
    }
    return null; // null = no dispatcher restriction
  }, [currentUser, currentAppUser]);

  // Build set of patient IDs for the selected store filter
  const storeFilteredPatientIds = useMemo(() => {
    // Specific store selected
    if (selectedStore !== 'all') {
      return new Set(patients.filter(p => p.store_id === selectedStore).map(p => p.id));
    }
    // Dispatcher seeing "all" — still restrict to their stores
    if (dispatcherStoreIds) {
      return new Set(patients.filter(p => dispatcherStoreIds.has(p.store_id)).map(p => p.id));
    }
    return null; // admin/driver with no restriction
  }, [selectedStore, patients, dispatcherStoreIds]);

  // ── DRIVER SELF SCOPE (owner request Dec 4 2026) ───────────────────────────
  // A driver must see only his own numbers and graphs. Before this, a driver's
  // page still loaded the whole span and the metrics memo ran with
  // selectedDriver 'all', so every aggregate, chart and the By Driver tab mixed
  // in other drivers' stops. The scope is resolved here once and applied to the
  // source rows, not to the filter controls, so nothing can leak through a tab.
  // Declared BEFORE the filter lists below, which read scopedDeliveries.
  const driverSelfScope = useMemo(() => {
    const isAdmin = currentUser?.role === 'admin' || currentAppUser?.app_roles?.includes('admin');
    const isDispatcher = (currentAppUser?.app_roles?.includes('dispatcher') || currentAppUser?.app_roles?.includes('store_owner')) && !isAdmin;
    if (isAdmin || isDispatcher) return null;
    const ids = new Set();
    [currentAppUser?.user_id, currentAppUser?.id, currentUser?.id, currentUser?.user_id]
      .filter(Boolean)
      .forEach((v) => ids.add(String(v)));
    if (ids.size === 0) return null;
    const names = new Set();
    const addName = (v) => {
      const n = String(v || '').trim().toLowerCase();
      if (n) names.add(n);
    };
    addName(currentAppUser?.user_name);
    addName(currentUser?.full_name);
    addName(currentUser?.user_name);
    return { ids, names };
  }, [currentUser, currentAppUser]);

  const isDriverOnly = !!driverSelfScope;

  // The picked company's store set (empty when no company is picked, in which
  // case the page behaves exactly as before).
  const { storeIds: companyStoreIds, companyIds: activeCompanyIds } = useCompanyStoreScope();
  const companyStoreSet = companyStoreIds && companyStoreIds.size > 0 ? companyStoreIds : null;

  // Rows the whole page is allowed to see. Admins and dispatchers get everything
  // the span holds; a driver gets only the rows stamped with his id (or, for a
  // legacy row with no driver_id, his name).
  const scopedDeliveries = useMemo(() => {
    // COMPANY SCOPE (owner report Dec 19 2026): both companies' stores share a
    // city, so nothing but the company's own store set can separate their rows.
    // Gating the source rows here means every tab, chart, card and export on the
    // page follows the picked company, not just the ones with a store filter.
    let rows = companyStoreSet
      ? filterDeliveriesByCompanyScope(deliveries, companyStoreSet, activeCompanyIds)
      : deliveries;
    if (driverSelfScope) {
      rows = rows.filter((d) => {
        if (!d) return false;
        if (d.driver_id) return driverSelfScope.ids.has(String(d.driver_id));
        const name = String(d.driver_name || '').trim().toLowerCase();
        return !!name && driverSelfScope.names.has(name);
      });
    }
    // OWNER DIRECTIVE (Dec 15 2026): a store owner (and a dispatcher, same rule)
    // only ever sees their own stores on Route Metrics. Scoping the source rows
    // here means every tab, chart, card and export is gated, not just the ones
    // that remembered to apply the store filter. A stop with no store_id is kept
    // when its patient belongs to one of the viewer's stores.
    if (dispatcherStoreIds) {
      const patientStoreById = new Map((patients || []).map((pt) => [pt?.id, pt?.store_id]));
      rows = rows.filter((d) => {
        if (!d) return false;
        if (d.store_id && dispatcherStoreIds.has(d.store_id)) return true;
        if (d.patient_id) {
          const sid = patientStoreById.get(d.patient_id);
          if (sid && dispatcherStoreIds.has(sid)) return true;
        }
        return false;
      });
    }
    return rows;
  }, [deliveries, driverSelfScope, dispatcherStoreIds, patients, companyStoreSet, activeCompanyIds]);

  // OWNER DIRECTIVE (Dec 16 2026, corrected): the two filters follow the app's own
  // DRIVER ORDER and STORE ORDER (AppUser.sort_order and Store.sort_order), the same
  // order the Drivers and Stores pages list them in. The earlier alphabetical sort
  // was wrong: "both the Store and driver filters on the Route Metrics page for the
  // company owner are still alphabetically instead of via the Driver and store
  // orders."
  const sortDriverNames = (list) => sortUsers(list);

  // ── DRIVERS FILTER LIST ────────────────────────────────────────────────────
  // OWNER DIRECTIVE (Dec 16 2026): "the drivers filter is only showing the drivers
  // with deliveries for the most recent date. It should be showing the active users
  // for the companies Owner." The Dec 4 2026 rule narrowed the dropdown to whoever
  // had a counted stop inside the selected window, so on a short range it read as
  // "only today's drivers". The list is now the company's ACTIVE driver/admin
  // accounts (already company- and role-scoped where `drivers` is built), and the
  // current pick is always kept so the control can never lose its own value. A
  // single store pick still narrows to the active drivers attached to that store or
  // who actually worked it in the window.
  const driversForFilter = useMemo(() => {
    if (!Array.isArray(drivers) || drivers.length === 0) return [];
    const isActiveAccount = (dr) => {
      const status = String(dr?.status ?? dr?.account_status ?? '').trim().toLowerCase();
      if (!status) return true; // no status field: never hide an account on a guess
      return status === 'active';
    };
    const keyOf = (dr) => String(dr?.id || dr?.user_id || '');
    const dedupe = (list) => {
      const seen = new Set();
      return list.filter((dr) => {
        const key = keyOf(dr) || String(getDriverDisplayName(dr) || '');
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    };
    const selectedEntry = selectedDriver && selectedDriver !== 'all'
      ? drivers.filter((dr) => keyOf(dr) === String(selectedDriver) || String(dr?.user_id || '') === String(selectedDriver))
      : [];

    if (selectedStore && selectedStore !== 'all') {
      const storeIds = new Set([selectedStore]);
      const keysWithStops = new Set();
      const namesWithStops = new Set();
      const startStr = startDate ? format(startDate, 'yyyy-MM-dd') : null;
      const endStr = endDate ? format(endDate, 'yyyy-MM-dd') : null;
      for (const d of scopedDeliveries) {
        if (!d?.delivery_date || !isCountedStop(d)) continue;
        if (startStr && d.delivery_date < startStr) continue;
        if (endStr && d.delivery_date > endStr) continue;
        const inStore = (d.store_id && storeIds.has(d.store_id)) ||
          (storeFilteredPatientIds && d.patient_id && storeFilteredPatientIds.has(d.patient_id));
        if (!inStore) continue;
        if (d.driver_id) keysWithStops.add(String(d.driver_id));
        if (d.driver_name) namesWithStops.add(String(d.driver_name).toLowerCase());
      }
      const narrowed = drivers.filter((dr) => {
        if (!isActiveAccount(dr)) return false;
        const ids = [dr?.id, dr?.user_id, dr?.appUserId].filter(Boolean).map(String);
        if (ids.some((v) => keysWithStops.has(v))) return true;
        const name = String(getDriverDisplayName(dr) || dr?.full_name || dr?.user_name || '').toLowerCase();
        if (name && namesWithStops.has(name)) return true;
        return (dr?.store_ids || []).includes(selectedStore);
      });
      return sortDriverNames(dedupe([...narrowed, ...selectedEntry]));
    }

    return sortDriverNames(dedupe([...drivers.filter(isActiveAccount), ...selectedEntry]));
  }, [drivers, scopedDeliveries, startDate, endDate, selectedStore, storeFilteredPatientIds, selectedDriver]);

  // ── STORES FILTER LIST (owner request Dec 4 2026) ─────────────────────────
  // Same rule as the Drivers filter: offer only stores that actually have a stop
  // in the selected window, so choosing a store can never land on an empty page.
  // A stop resolves its store from store_id, or from the patient when the row
  // carries none. The store already selected always stays in the list so the
  // Select can never lose its own value.
  const storesForFilter = useMemo(() => {
    if (!Array.isArray(stores) || stores.length === 0) return [];
    if (!startDate || !endDate) return stores;
    const startStr = format(startDate, 'yyyy-MM-dd');
    const endStr = format(endDate, 'yyyy-MM-dd');
    const patientStoreById = new Map();
    for (const p of patients || []) {
      if (p?.id && p?.store_id) patientStoreById.set(String(p.id), p.store_id);
    }
    const storeIdsWithData = new Set();
    for (const d of scopedDeliveries) {
      if (!d?.delivery_date) continue;
      // Same counted population as the metrics, never a regular daytime pickup.
      if (!isCountedStop(d)) continue;
      if (d.delivery_date < startStr || d.delivery_date > endStr) continue;
      const storeId = d.store_id || (d.patient_id ? patientStoreById.get(String(d.patient_id)) : null);
      if (storeId) storeIdsWithData.add(String(storeId));
    }
    return filterRowsByCompany(stores, getEffectiveCompanyIds()).filter((st) => {
      if (!st?.id) return false;
      if (selectedStore !== 'all' && String(st.id) === String(selectedStore)) return true;
      return storeIdsWithData.has(String(st.id));
    }).sort((a, b) => (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity) || String(a.name || '').localeCompare(String(b.name || '')));
  }, [stores, scopedDeliveries, patients, startDate, endDate, selectedStore]);

  const metrics = useMemo(() => {
    // CRITICAL: Filter to only include deliveries (has patient_id) OR after_hours_pickup
    // Excludes regular pickups from all stats
    let relevantDeliveries = scopedDeliveries.filter((d) => {
      if (!d.delivery_date) return false;
      // Patient stops, plus pickups only when they are genuinely after hours.
      if (!isCountedStop(d)) return false;

      // Store filter: specific store selected, OR dispatcher scoped to their stores
      if (selectedStore !== 'all' || dispatcherStoreIds) {
        const activeStoreIds = selectedStore !== 'all'
          ? new Set([selectedStore])
          : dispatcherStoreIds;
        const matchesStore = activeStoreIds.has(d.store_id) ||
          (d.patient_id && storeFilteredPatientIds?.has(d.patient_id));
        if (!matchesStore) return false;
      }
      
      // CRITICAL: Parse dates as YYYY-MM-DD strings for comparison to avoid timezone issues
      const deliveryDate = d.delivery_date;
      const startDateStr = format(startDate, 'yyyy-MM-dd');
      const endDateStr = format(endDate, 'yyyy-MM-dd');
      
      return deliveryDate >= startDateStr && deliveryDate <= endDateStr;
    });

    // ONE DRIVER MATCHER FOR EVERY METRIC (owner report Dec 17 2026)
    // "When I view All Drivers, the Pickup Wait, Stops / On-Duty Hour and Rework
    // Rate have values but on single driver they are all 0's."
    // The dropdown's value is the AppUser record id (driver.id || user_id) while
    // deliveries and DriverDailyActivity rows carry the platform user_id, and
    // some rows carry only a driver NAME. The delivery list already matched on
    // id OR name, but Pickup Wait and Stops / On-Duty Hour compared
    // d.driver_id !== selectedDriver strictly, so a picked driver matched no
    // pickup and no activity row and both read zero. Resolve every id form and
    // the name once, then match through this predicate everywhere.
    const selectedDriverEntry = selectedDriver !== 'all'
      ? drivers.find((dr) => String(dr?.id || '') === String(selectedDriver) || String(dr?.user_id || '') === String(selectedDriver))
      : null;
    const selectedDriverIds = new Set();
    const selectedDriverNames = new Set();
    if (selectedDriver !== 'all') {
      [selectedDriver, selectedDriverEntry?.id, selectedDriverEntry?.user_id, selectedDriverEntry?.appUserId]
        .filter(Boolean)
        .forEach((v) => selectedDriverIds.add(String(v)));
      const entryName = selectedDriverEntry ? getDriverDisplayName(selectedDriverEntry) : null;
      if (entryName) selectedDriverNames.add(String(entryName).toLowerCase());
    }
    const matchesSelectedDriver = (driverId, driverName) => {
      if (selectedDriver === 'all') return true;
      if (driverId && selectedDriverIds.has(String(driverId))) return true;
      if (driverName && selectedDriverNames.has(String(driverName).toLowerCase())) return true;
      return false;
    };

    let prevRelevantDeliveries = [];

    if (selectedDriver !== 'all') {
      // Same matcher as the three driver metrics, so the totals and the new
      // cards can never scope differently (AppUser id vs platform user_id).
      relevantDeliveries = relevantDeliveries.filter((d) => matchesSelectedDriver(d.driver_id, d.driver_name));
    }

    if (prevStartDate && prevEndDate) {
      prevRelevantDeliveries = scopedDeliveries.filter((d) => {
        if (!d.delivery_date) return false;
        if (!isCountedStop(d)) return false;

        // Store filter for previous period
        if (selectedStore !== 'all' || dispatcherStoreIds) {
          const activeStoreIds = selectedStore !== 'all'
            ? new Set([selectedStore])
            : dispatcherStoreIds;
          const matchesStore = activeStoreIds.has(d.store_id) ||
            (d.patient_id && storeFilteredPatientIds?.has(d.patient_id));
          if (!matchesStore) return false;
        }
        
        const deliveryDate = new Date(d.delivery_date + 'T00:00:00');
        const start = new Date(prevStartDate.getFullYear(), prevStartDate.getMonth(), prevStartDate.getDate());
        const end = new Date(prevEndDate.getFullYear(), prevEndDate.getMonth(), prevEndDate.getDate(), 23, 59, 59);
        return deliveryDate >= start && deliveryDate <= end;
      });

      if (selectedDriver !== 'all') {
        prevRelevantDeliveries = prevRelevantDeliveries.filter((d) => matchesSelectedDriver(d.driver_id, d.driver_name));
      }
    }

    const patientDeliveries = relevantDeliveries.filter((d) => {
      const hasPatient = d.patient_id && d.patient_id !== "";
      const wasAttempted = d.status === 'completed' || d.status === 'failed';
      const hasTimestamp = d.actual_delivery_time;
      return hasPatient && wasAttempted && hasTimestamp;
    });

    console.log('📊 Patient deliveries for route metrics:', patientDeliveries.length);
    if (patientDeliveries.length > 0) {
      console.log('📊 Sample delivery:', patientDeliveries[0]);
    }

    const prevPatientDeliveries = prevRelevantDeliveries.filter((d) => {
      const hasPatient = d.patient_id && d.patient_id !== "";
      const wasAttempted = d.status === 'completed' || d.status === 'failed';
      const hasTimestamp = d.actual_delivery_time;
      return hasPatient && wasAttempted && hasTimestamp;
    });

    // After-hours pickups count as one delivery each (owner confirmed Dec 4 2026:
    // Hamptons Dec 1 = 10 deliveries + 1 after-hours pickup = 11)
    const afterHoursPickups = relevantDeliveries.filter((d) => d.after_hours_pickup && !d.patient_id).length;

    // Completed and failed count patient deliveries only
    const completedDeliveries = relevantDeliveries.filter((d) => d.status === 'completed' && d.patient_id).length;
    const failedDeliveries = relevantDeliveries.filter((d) => d.status === 'failed' && d.patient_id).length;

    // Total = Completed + Failed + After Hours Pickups
    const totalDeliveries = completedDeliveries + failedDeliveries + afterHoursPickups;
    const returnedDeliveries = relevantDeliveries.reduce((sum, d) => {
      const isFinishedReturn = (d?.status === 'completed' || d?.status === 'returned') && getReturnCountFromPatientId(d, patients) > 0;
      return sum + (isFinishedReturn ? 1 : 0);
    }, 0);

    const completionRate = completedDeliveries + failedDeliveries > 0 ?
    (completedDeliveries / (completedDeliveries + failedDeliveries) * 100).toFixed(1) :
    0;

    console.log('📊 Stats - Total:', totalDeliveries, 'Completed:', completedDeliveries, 'Failed:', failedDeliveries, 'Returned:', returnedDeliveries);

    // Previous period after-hours pickups
    const prevAfterHoursPickups = prevRelevantDeliveries.filter((d) => d.after_hours_pickup && !d.patient_id).length;

    // Previous period completed and failed count patient deliveries only
    const prevCompletedDeliveries = prevRelevantDeliveries.filter((d) => d.status === 'completed' && d.patient_id).length;
    const prevFailedDeliveries = prevRelevantDeliveries.filter((d) => d.status === 'failed' && d.patient_id).length;

    // Previous Total = Completed + Failed + After Hours Pickups
    const prevTotalDeliveries = prevCompletedDeliveries + prevFailedDeliveries + prevAfterHoursPickups;
    const prevReturnedDeliveries = prevRelevantDeliveries.reduce((sum, d) => {
      const isFinishedReturn = (d?.status === 'completed' || d?.status === 'returned') && getReturnCountFromPatientId(d, patients) > 0;
      return sum + (isFinishedReturn ? 1 : 0);
    }, 0);

    const prevCompletionRate = prevCompletedDeliveries + prevFailedDeliveries > 0 ?
    (prevCompletedDeliveries / (prevCompletedDeliveries + prevFailedDeliveries) * 100).toFixed(1) :
    0;

    // Helper: accumulate per-stop metrics (on-time, time-at-stop) for ALL stops in a route,
    // and inter-stop metrics (distance, time-between) for consecutive pairs.
    // ── BREAK WINDOWS (owner question Dec 4 2026) ───────────────────────────
    // A driver going on break between two stops used to inflate Avg Time
    // Between Stops by the entire break, and a break taken mid-stop inflated
    // Avg Time at Stops. Per the DriverDailyActivity schema the gaps between
    // on-duty segments ARE the breaks, so they are built per driver per day and
    // subtracted from every gap and every arrival-to-completion window.
    const breakWindowsByDriverDay = new Map();
    (activityRows || []).forEach((row) => {
      const driverKey = row?.driver_id;
      const dateKey = row?.activity_date;
      if (!driverKey || !dateKey) return;
      const segs = (row.activity_segments || [])
        .map((seg) => ({
          start: seg?.start_time ? new Date(seg.start_time).getTime() : NaN,
          end: seg?.end_time ? new Date(seg.end_time).getTime() : NaN
        }))
        .filter((seg) => Number.isFinite(seg.start))
        .sort((a, b) => a.start - b.start);
      const gaps = [];
      for (let i = 0; i < segs.length - 1; i++) {
        const curEnd = segs[i].end;
        const nextStart = segs[i + 1].start;
        if (Number.isFinite(curEnd) && Number.isFinite(nextStart) && nextStart > curEnd) {
          gaps.push({ start: curEnd, end: nextStart });
        }
      }
      if (gaps.length > 0) breakWindowsByDriverDay.set(`${driverKey}|${dateKey}`, gaps);
    });

    const breakOverlapMs = (gaps, fromMs, toMs) => {
      if (!gaps || !Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return 0;
      let total = 0;
      for (const g of gaps) {
        const s = Math.max(fromMs, g.start);
        const e = Math.min(toMs, g.end);
        if (e > s) total += e - s;
      }
      return total;
    };

    const accumulateRouteMetrics = (routeDeliveries, acc, breakGaps = null) => {
      // OWNER BUG (Dec 17 2026): "values on the Route Metrics page keeps changing
      // everytime I click the Refresh Data button even when the Period, Stores and
      // driver never changed." Distance and time-between are measured on
      // CONSECUTIVE pairs, so the walk has to be identical for identical data. Live
      // data has 36 driver-day groups (74 stops) where two stops share the exact
      // actual_delivery_time; a bare time sort left those ties in whatever order the
      // rows arrived (IDB read vs a server pull sorted by -updated_date), so the
      // pair sum and the minute average moved on every refresh. stop_order then id
      // make the walk total and repeatable.
      const sorted = [...routeDeliveries].sort((a, b) => {
        const byTime = new Date(a.actual_delivery_time) - new Date(b.actual_delivery_time);
        if (Number.isFinite(byTime) && byTime !== 0) return byTime;
        const byOrder = (Number(a.stop_order) || 0) - (Number(b.stop_order) || 0);
        if (byOrder !== 0) return byOrder;
        return String(a.id || '').localeCompare(String(b.id || ''));
      });
      // Per-stop metrics — iterate ALL stops
      sorted.forEach((d) => {
        if (d.status === 'completed' && d.delivery_time_start && d.delivery_time_end) {
          acc.totalDeliveriesWithTimeWindow++;
          const actualTime = new Date(d.actual_delivery_time);
          const [sh, sm] = d.delivery_time_start.split(':').map(Number);
          const [eh, em] = d.delivery_time_end.split(':').map(Number);
          const base = new Date(d.delivery_date + 'T00:00:00');
          const wStart = new Date(base); wStart.setHours(sh, sm, 0, 0);
          const wEnd = new Date(base); wEnd.setHours(eh, em, 0, 0);
          if (actualTime >= wStart && actualTime <= wEnd) acc.onTimeDeliveries++;
        }
        if (d.status === 'completed' && d.arrival_time && d.actual_delivery_time) {
          const arriveMs = new Date(d.arrival_time).getTime();
          const doneMs = new Date(d.actual_delivery_time).getTime();
          const rawMin = (doneMs - arriveMs) / 60000;
          // A break taken between arriving and completing is not time at the door.
          const breakMin = breakOverlapMs(breakGaps, arriveMs, doneMs) / 60000;
          const timeAtStop = rawMin - breakMin;
          if (Number.isFinite(timeAtStop) && timeAtStop >= 0 && timeAtStop < 120) {
            acc.totalTimeAtStops += timeAtStop;
            acc.stopsWithTimeAtStop++;
            if (breakMin > 0) acc.breakMinutesDeducted += breakMin;
          }
        }
      });
      // Inter-stop metrics — consecutive pairs
      for (let i = 0; i < sorted.length - 1; i++) {
        const cur = sorted[i];
        const nxt = sorted[i + 1];
        const curPatient = patients.find((p) => p.id === cur.patient_id);
        const nxtPatient = patients.find((p) => p.id === nxt.patient_id);
        if (curPatient?.latitude && curPatient?.longitude && nxtPatient?.latitude && nxtPatient?.longitude) {
          acc.totalDistance += calculateDistance(curPatient.latitude, curPatient.longitude, nxtPatient.latitude, nxtPatient.longitude);
          const fromMs = new Date(cur.actual_delivery_time).getTime();
          const toMs = new Date(nxt.actual_delivery_time).getTime();
          const rawGapMin = (toMs - fromMs) / 60000;
          // Subtract the break taken between the two stops. If the whole gap was
          // break there was no working time to average, so the pair is dropped
          // from the time mean instead of counting as zero and dragging it down.
          const breakMin = breakOverlapMs(breakGaps, fromMs, toMs) / 60000;
          const workedGapMin = rawGapMin - breakMin;
          if (Number.isFinite(workedGapMin) && workedGapMin > 0) {
            acc.totalTimeBetweenStops += workedGapMin;
            acc.timeBetweenSamples++;
            if (breakMin > 0) acc.breakMinutesDeducted += breakMin;
          }
          acc.stopCount++;
        }
      }
    };

    // Calculate route metrics for current period
    const routeGroups = new Map();
    patientDeliveries.forEach((delivery) => {
      // Use driver_id as primary key, fall back to driver_name to avoid bad grouping
      const driverKey = delivery.driver_id || delivery.driver_name || 'unknown';
      const key = `${driverKey}-${delivery.delivery_date}`;
      if (!routeGroups.has(key)) routeGroups.set(key, []);
      routeGroups.get(key).push(delivery);
    });

    console.log('📊 Route groups:', routeGroups.size);

    const acc = {
      totalDistance: 0, totalTimeBetweenStops: 0, stopCount: 0,
      timeBetweenSamples: 0, breakMinutesDeducted: 0,
      onTimeDeliveries: 0, totalDeliveriesWithTimeWindow: 0,
      totalTimeAtStops: 0, stopsWithTimeAtStop: 0
    };
    routeGroups.forEach((routeDeliveries, key) =>
      accumulateRouteMetrics(routeDeliveries, acc, breakWindowsByDriverDay.get(key) || null));
    const { totalDistance, totalTimeBetweenStops, stopCount, onTimeDeliveries,
      totalDeliveriesWithTimeWindow, totalTimeAtStops, stopsWithTimeAtStop,
      timeBetweenSamples } = acc;

    console.log('📊 Route metrics - Distance:', totalDistance.toFixed(2), 'Time (min):', totalTimeBetweenStops.toFixed(0), 'Stops:', stopCount);

    console.log('📊 Route metrics - Distance:', totalDistance.toFixed(2), 'Time (min):', totalTimeBetweenStops.toFixed(0), 'Stops:', stopCount);

    // Calculate previous period route metrics
    const prevRouteGroups = new Map();
    prevPatientDeliveries.forEach((delivery) => {
      const driverKey = delivery.driver_id || delivery.driver_name || 'unknown';
      const key = `${driverKey}-${delivery.delivery_date}`;
      if (!prevRouteGroups.has(key)) prevRouteGroups.set(key, []);
      prevRouteGroups.get(key).push(delivery);
    });

    const prevAcc = {
      totalDistance: 0, totalTimeBetweenStops: 0, stopCount: 0,
      timeBetweenSamples: 0, breakMinutesDeducted: 0,
      onTimeDeliveries: 0, totalDeliveriesWithTimeWindow: 0,
      totalTimeAtStops: 0, stopsWithTimeAtStop: 0
    };
    prevRouteGroups.forEach((routeDeliveries, key) =>
      accumulateRouteMetrics(routeDeliveries, prevAcc, breakWindowsByDriverDay.get(key) || null));
    const { totalDistance: prevTotalDistance, totalTimeBetweenStops: prevTotalTimeBetweenStops,
      stopCount: prevStopCount, onTimeDeliveries: prevOnTimeDeliveries,
      totalDeliveriesWithTimeWindow: prevTotalDeliveriesWithTimeWindow,
      totalTimeAtStops: prevTotalTimeAtStops, stopsWithTimeAtStop: prevStopsWithTimeAtStop,
      timeBetweenSamples: prevTimeBetweenSamples } = prevAcc;

    const avgDistance = stopCount > 0 ? (totalDistance / stopCount).toFixed(2) : 0;
    const avgTimeBetweenStops = timeBetweenSamples > 0 ? Math.round(totalTimeBetweenStops / timeBetweenSamples) : 0;
    const onTimeRate = totalDeliveriesWithTimeWindow > 0 ?
    (onTimeDeliveries / totalDeliveriesWithTimeWindow * 100).toFixed(1) :
    0;
    const avgTimeAtStops = stopsWithTimeAtStop > 0 ? Math.round(totalTimeAtStops / stopsWithTimeAtStop) : 0;

    const prevAvgDistance = prevStopCount > 0 ? (prevTotalDistance / prevStopCount).toFixed(2) : 0;
    const prevAvgTimeBetweenStops = prevTimeBetweenSamples > 0 ? Math.round(prevTotalTimeBetweenStops / prevTimeBetweenSamples) : 0;
    const prevOnTimeRate = prevTotalDeliveriesWithTimeWindow > 0 ?
    (prevOnTimeDeliveries / prevTotalDeliveriesWithTimeWindow * 100).toFixed(1) :
    0;
    const prevAvgTimeAtStops = prevStopsWithTimeAtStop > 0 ? Math.round(prevTotalTimeAtStops / prevStopsWithTimeAtStop) : 0;

    const uniqueDays = new Set(relevantDeliveries.map((d) => d.delivery_date)).size;
    const avgDeliveriesPerDay = uniqueDays > 0 ? (totalDeliveries / uniqueDays).toFixed(1) : 0;

    const prevUniqueDays = new Set(prevRelevantDeliveries.map((d) => d.delivery_date)).size;
    const prevAvgDeliveriesPerDay = prevUniqueDays > 0 ? (prevTotalDeliveries / prevUniqueDays).toFixed(1) : 0;

    // Status breakdown
    const statusCounts = {
      completed: relevantDeliveries.filter((d) => d.status === 'completed').length,
      inTransit: relevantDeliveries.filter((d) => d.status === 'in_transit').length,
      pending: relevantDeliveries.filter((d) => d.status === 'pending' || d.status === 'Ready For Pickup').length,
      failed: failedDeliveries,
      returned: returnedDeliveries
    };

    // STATUS ROWS (owner request Dec 3 2026): the status tab now draws a stacked
    // bar plus counted rows, so the counts have to be mutually consistent — a
    // returned stop is not also counted as completed, exactly like the daily
    // chart. Kept beside statusCounts so nothing else changes.
    const statusRows = (() => {
      const rows = { completed: 0, inTransit: 0, pending: 0, failed: 0, returned: 0 };
      for (const d of relevantDeliveries) {
        const isReturned = getReturnCountFromPatientId(d, patients) > 0;
        if (isReturned) rows.returned++;
        else if (d.status === 'completed') rows.completed++;
        if (d.status === 'failed') rows.failed++;
        if (d.status === 'in_transit') rows.inTransit++;
        if (d.status === 'pending' || d.status === 'Ready For Pickup') rows.pending++;
      }
      return rows;
    })();

    const prevStatusCounts = {
      completed: prevRelevantDeliveries.filter((d) => d.status === 'completed').length,
      inTransit: prevRelevantDeliveries.filter((d) => d.status === 'in_transit').length,
      pending: prevRelevantDeliveries.filter((d) => d.status === 'pending' || d.status === 'Ready For Pickup').length,
      failed: prevFailedDeliveries,
      returned: prevReturnedDeliveries
    };

    // Daily breakdown for line charts
    let currentPeriodDailyData;
    let previousPeriodDailyData;

    // Determine if the current date range is weekly or daily-focused for fixed-day charts
    const isWeeklyRange = ['today', 'week', 'lastWeek'].includes(dateRange);

    if (isWeeklyRange) {
      // For weekly ranges (and today, which is a single day, can fit in this too for XAxis consistency)
      // Create a fixed 7-day structure (Mon-Sun) - ALWAYS show all 7 days
      const dayNames = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
      const weeklyDataMap = new Map(dayNames.map((day) => [day, { day, completed: 0, failed: 0, returned: 0, total: 0, prevCompleted: 0, prevFailed: 0, prevReturned: 0, prevTotal: 0 }]));

      const processDeliveriesForWeeklyMap = (deliveriesToProcess, isPrevious = false) => {
        deliveriesToProcess.forEach((delivery) => {
          if (!delivery.delivery_date) return;
          const deliveryDate = new Date(delivery.delivery_date + 'T00:00:00');
          const dayIndex = (deliveryDate.getDay() + 6) % 7; // Convert Sunday=0 to Monday=0
          const dayName = dayNames[dayIndex];
          const dayData = weeklyDataMap.get(dayName);

          if (isPrevious) {
            dayData.prevTotal++;
            const isReturned = getReturnCountFromPatientId(delivery, patients) > 0;
            
            if (isReturned) {
              dayData.prevReturned++;
            } else if (delivery.status === 'completed') {
              dayData.prevCompleted++;
            }
            if (delivery.status === 'failed') dayData.prevFailed++;
          } else {
            dayData.total++;
            const isReturned = getReturnCountFromPatientId(delivery, patients) > 0;
            
            if (isReturned) {
              dayData.returned++;
            } else if (delivery.status === 'completed') {
              dayData.completed++;
            }
            if (delivery.status === 'failed') dayData.failed++;
          }
        });
      };

      processDeliveriesForWeeklyMap(relevantDeliveries, false);
      if (prevStartDate && prevEndDate) {
        processDeliveriesForWeeklyMap(prevRelevantDeliveries, true);
      }
      currentPeriodDailyData = Array.from(weeklyDataMap.values()); // This will be the merged data for weekly views
      previousPeriodDailyData = []; // Not needed as it's merged into currentPeriodDailyData
    } else if (dateRange === 'year') {
      // For Full Year: aggregate into monthly buckets
      const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      const monthlyStats = {};
      monthNames.forEach((m, i) => {
        monthlyStats[i] = { date: m, completed: 0, failed: 0, returned: 0, total: 0 };
      });

      relevantDeliveries.forEach((delivery) => {
        if (!delivery.delivery_date) return;
        const monthIndex = parseInt(delivery.delivery_date.split('-')[1], 10) - 1;
        const bucket = monthlyStats[monthIndex];
        if (!bucket) return;
        bucket.total++;
        const isReturned = getReturnCountFromPatientId(delivery, patients) > 0;
        if (isReturned) bucket.returned++;
        else if (delivery.status === 'completed') bucket.completed++;
        if (delivery.status === 'failed') bucket.failed++;
      });

      const prevMonthlyStats = {};
      monthNames.forEach((m, i) => {
        prevMonthlyStats[i] = { date: m, completed: 0, failed: 0, returned: 0, total: 0 };
      });

      prevRelevantDeliveries.forEach((delivery) => {
        if (!delivery.delivery_date) return;
        const monthIndex = parseInt(delivery.delivery_date.split('-')[1], 10) - 1;
        const bucket = prevMonthlyStats[monthIndex];
        if (!bucket) return;
        bucket.total++;
        const isReturned = getReturnCountFromPatientId(delivery, patients) > 0;
        if (isReturned) bucket.returned++;
        else if (delivery.status === 'completed') bucket.completed++;
        if (delivery.status === 'failed') bucket.failed++;
      });

      currentPeriodDailyData = Object.values(monthlyStats);
      previousPeriodDailyData = Object.values(prevMonthlyStats);
    } else {
      // For monthly/quarterly ranges, use date-based breakdown
      // CRITICAL: Generate entries for ALL dates in the range, even if no data
      const dailyStats = {};
      
      // Initialize all dates in current period range with zero values
      const currentDate = new Date(startDate);
      while (currentDate <= endDate) {
        const dateStr = format(currentDate, 'yyyy-MM-dd');
        dailyStats[dateStr] = { date: dateStr, completed: 0, failed: 0, returned: 0, total: 0 };
        currentDate.setDate(currentDate.getDate() + 1);
      }
      
      // Fill in actual delivery data
      relevantDeliveries.forEach((delivery) => {
        const date = delivery.delivery_date;
        if (dailyStats[date]) {
          dailyStats[date].total++;
          const isReturned = getReturnCountFromPatientId(delivery, patients) > 0;
          
          if (isReturned) {
            dailyStats[date].returned++;
          } else if (delivery.status === 'completed') {
            dailyStats[date].completed++;
          }
          if (delivery.status === 'failed') dailyStats[date].failed++;
        }
      });

      const prevDailyStats = {};
      if (prevStartDate && prevEndDate) {
        // Initialize all dates in previous period range with zero values
        const prevDate = new Date(prevStartDate);
        while (prevDate <= prevEndDate) {
          const dateStr = format(prevDate, 'yyyy-MM-dd');
          prevDailyStats[dateStr] = { date: dateStr, completed: 0, failed: 0, returned: 0, total: 0 };
          prevDate.setDate(prevDate.getDate() + 1);
        }
        
        // Fill in actual delivery data
        prevRelevantDeliveries.forEach((delivery) => {
          const date = delivery.delivery_date;
          if (prevDailyStats[date]) {
            prevDailyStats[date].total++;
            const isReturned = getReturnCountFromPatientId(delivery, patients) > 0;
            
            if (isReturned) {
              prevDailyStats[date].returned++;
            } else if (delivery.status === 'completed') {
              prevDailyStats[date].completed++;
            }
            if (delivery.status === 'failed') prevDailyStats[date].failed++;
          }
        });
      }

      currentPeriodDailyData = Object.values(dailyStats).sort((a, b) =>
      new Date(a.date) - new Date(b.date)
      ).map((d) => ({
        ...d,
        date: format(parseISO(d.date), 'MMM d')
      }));

      previousPeriodDailyData = Object.values(prevDailyStats).sort((a, b) =>
      new Date(a.date) - new Date(b.date)
      ).map((d) => ({
        ...d,
        date: format(parseISO(d.date), 'MMM d')
      }));
    }

    // Driver stats
    const driverStats = {};
    relevantDeliveries.forEach((delivery) => {
      const driverName = delivery.driver_name || 'Unassigned';
      const driverFirstName = driverName.split(' ')[0];
      if (!driverStats[driverFirstName]) {
        driverStats[driverFirstName] = { name: driverFirstName, completed: 0, failed: 0, returned: 0, total: 0 };
      }
      driverStats[driverFirstName].total++;
      if (delivery.status === 'completed') driverStats[driverFirstName].completed++;
      if (delivery.status === 'failed') driverStats[driverFirstName].failed++;

      if (getReturnCountFromPatientId(delivery, patients) > 0) driverStats[driverFirstName].returned++;
    });

    const prevDriverStats = {};
    prevRelevantDeliveries.forEach((delivery) => {
      const driverName = delivery.driver_name || 'Unassigned';
      const driverFirstName = driverName.split(' ')[0];
      if (!prevDriverStats[driverFirstName]) {
        prevDriverStats[driverFirstName] = { name: driverFirstName, completed: 0, failed: 0, returned: 0, total: 0 };
      }
      prevDriverStats[driverFirstName].total++;
      if (delivery.status === 'completed') prevDriverStats[driverFirstName].completed++;
      if (delivery.status === 'failed') prevDriverStats[driverFirstName].failed++;

      if (getReturnCountFromPatientId(delivery, patients) > 0) prevDriverStats[driverFirstName].returned++;
    });

    /* ── NEW DRIVER METRICS (owner-approved Dec 3 2026) ─────────────────────
     * #2 Pickup wait: time at the pharmacy, from arriving at the pickup stop to
     *    completing it. Both stamps are written by the app when the driver works
     *    the stop, so PWA drivers (Erin, Mathew) count too whenever they actually
     *    open the app to act. Samples vs completed pickups is reported so a phone
     *    that sat idle can never masquerade as a long wait.
     * #5 Rework rate: a stop that is a second attempt for a patient who already
     *    had a failed or returned stop earlier in the window, per 100 stops, so a
     *    40-stop week and a 140-stop week compare fairly.
     * #4 Productivity: stops per on-duty hour from DriverDailyActivity segments
     *    (computed below, outside this pass).
     */
    const windowStartStr = format(startDate, 'yyyy-MM-dd');
    const windowEndStr = format(endDate, 'yyyy-MM-dd');
    const pickupStops = scopedDeliveries.filter((d) => {
      if (!d.delivery_date) return false;
      // Pickup Wait measures the pharmacy, so it samples every completed pickup.
      // It is a duration, not a delivery count, and it is the one card that is
      // supposed to look at pickups; the charts and totals do not count them.
      if (d.patient_id) return false;
      if (d.delivery_date < windowStartStr || d.delivery_date > windowEndStr) return false;
      if (selectedStore !== 'all' || dispatcherStoreIds) {
        const activeStoreIds = selectedStore !== 'all' ? new Set([selectedStore]) : dispatcherStoreIds;
        if (!activeStoreIds.has(d.store_id)) return false;
      }
      if (!matchesSelectedDriver(d.driver_id, d.driver_name)) return false;
      return true;
    });
    const completedPickups = pickupStops.filter((d) => d.status === 'completed');
    let pickupWaitTotal = 0;
    let pickupWaitSamples = 0;
    completedPickups.forEach((d) => {
      if (!d.arrival_time || !d.actual_delivery_time) return;
      const arriveMs = new Date(d.arrival_time).getTime();
      const leaveMs = new Date(d.actual_delivery_time).getTime();
      const rawMin = (leaveMs - arriveMs) / 60000;
      // Same rule as the other time metrics: a break taken while sitting at the
      // pharmacy is not wait time.
      const breakMin = breakOverlapMs(
        breakWindowsByDriverDay.get(`${d.driver_id || d.driver_name}|${d.delivery_date}`) || null,
        arriveMs,
        leaveMs
      ) / 60000;
      const mins = rawMin - breakMin;
      if (!Number.isFinite(mins) || mins < 0 || mins > 600) return;
      pickupWaitTotal += mins;
      pickupWaitSamples++;
    });
    const pickupWaitMinutes = pickupWaitSamples > 0 ? Math.round(pickupWaitTotal / pickupWaitSamples) : 0;
    const pickupWaitCoverage = completedPickups.length > 0
      ? Math.round((pickupWaitSamples / completedPickups.length) * 100)
      : 0;

    const stopsByPatient = new Map();
    patientDeliveries.forEach((d) => {
      if (!d.patient_id) return;
      if (!stopsByPatient.has(d.patient_id)) stopsByPatient.set(d.patient_id, []);
      stopsByPatient.get(d.patient_id).push(d);
    });
    // OWNER REPORT (Dec 17 2026): "now we need to get this card, Rework Rate,
    // working for single and all drivers too." The old count treated EVERY stop
    // that came after a failed attempt as a rework, so a patient who failed once
    // and had ordinary deliveries later in the month added one rework each: Dec
    // 1-15 read 29 "redeliveries" against 15 stops that were actually created as
    // redeliveries. A rework is now what the app itself records: a retry stop
    // (notes carry [Redelivery]) or a store return stop (the (RTN) patient). A
    // stop is counted once, never twice, and an ordinary later delivery for a
    // patient who once failed is not a rework. Legacy rows written before the
    // markers existed fall back to the ordering rule for ONE stop per failure
    // chain, so old data still contributes without inflating.
    const isRedeliveryNote = (d) => /\[redelivery[\s\]}]/i.test(String(d?.delivery_notes || ''));
    const isReturnStop = (d) => getReturnCountFromPatientId(d, patients) > 0;
    let reworkCount = 0;
    stopsByPatient.forEach((rows) => {
      // Same determinism rule as the route walk: a stop that failed and the retry
      // that shares its timestamp must always be walked in the same order, or the
      // rework count flickers between refreshes.
      const ordered = rows.slice().sort((a, b) => {
        const aKey = `${a.delivery_date || ''}${a.actual_delivery_time || ''}`;
        const bKey = `${b.delivery_date || ''}${b.actual_delivery_time || ''}`;
        const byKey = aKey.localeCompare(bKey);
        if (byKey !== 0) return byKey;
        const byOrder = (Number(a.stop_order) || 0) - (Number(b.stop_order) || 0);
        if (byOrder !== 0) return byOrder;
        return String(a.id || '').localeCompare(String(b.id || ''));
      });
      let sawBadAttempt = false;
      let countedSinceBadAttempt = false;
      ordered.forEach((d) => {
        const marked = isRedeliveryNote(d) || isReturnStop(d);
        if (marked) {
          reworkCount++;
        } else if (sawBadAttempt && !countedSinceBadAttempt) {
          // Legacy row with no marker: one rework for the stop that follows the
          // failure, not for every later delivery to the same patient.
          reworkCount++;
          countedSinceBadAttempt = true;
        }
        if (d.status === 'failed' || isReturnStop(d)) {
          sawBadAttempt = true;
          countedSinceBadAttempt = false;
        }
      });
    });
    const failedInScope = patientDeliveries.filter((d) => d.status === 'failed' || isReturnStop(d)).length;
    const reworkBase = patientDeliveries.length;
    const reworkPer100 = reworkBase > 0 ? (reworkCount / reworkBase) * 100 : 0;

    // On-duty minutes for the drivers in scope (activity rows carry no store).
    // OWNER BUG (Dec 17 2026): "values on the Route Metrics page keeps changing
    // everytime I click the Refresh Data button even when the Period, Stores and
    // driver never changed." Cause: an activity segment with no end_time was
    // measured up to Date.now(), so every click counted a few more minutes of
    // on-duty time and Stops / On-Duty Hour drifted. Live data has 8 such
    // segments, including Mathew on 2026-12-14 (started 13:30, never closed),
    // which sits inside the Dec 1-15 view. Only TODAY's open segment may run to
    // now (a shift in progress); a forgotten end on any earlier day is closed at
    // that day's last completed stop, or at the end of that day when there is
    // none, so the number is identical on every refresh.
    const businessTodayKey = format(businessNow(), 'yyyy-MM-dd');
    const lastStopMsByDriverDay = new Map();
    patientDeliveries.forEach((d) => {
      if (!d?.driver_id || !d?.delivery_date || !d?.actual_delivery_time) return;
      const ms = new Date(d.actual_delivery_time).getTime();
      if (!Number.isFinite(ms)) return;
      const key = `${d.driver_id}|${d.delivery_date}`;
      const prev = lastStopMsByDriverDay.get(key);
      if (!Number.isFinite(prev) || ms > prev) lastStopMsByDriverDay.set(key, ms);
    });
    let onDutyMinutes = 0;
    const shiftMinutesByDriverDay = new Map();
    (activityRows || []).forEach((row) => {
      if (!row?.activity_date) return;
      if (row.activity_date < windowStartStr || row.activity_date > windowEndStr) return;
      // A driver's productivity must divide HIS stops by HIS on-duty time, so the
      // self scope applies here too, before the selectedDriver filter.
      if (driverSelfScope && !driverSelfScope.ids.has(String(row.driver_id))) return;
      if (!matchesSelectedDriver(row.driver_id, row.driver_name)) return;
      const dayEndMs = new Date(`${row.activity_date}T23:59:59`).getTime();
      const lastStopMs = lastStopMsByDriverDay.get(`${row.driver_id}|${row.activity_date}`);
      (row.activity_segments || []).forEach((seg) => {
        let mins = Number(seg?.tot ?? seg?.tot_time);
        if (!Number.isFinite(mins) && seg?.start_time) {
          const segStart = new Date(seg.start_time).getTime();
          let segEnd;
          if (seg?.end_time) {
            segEnd = new Date(seg.end_time).getTime();
          } else if (row.activity_date === businessTodayKey) {
            // A shift in progress: count it to now so it is not read as zero.
            segEnd = Date.now();
          } else if (Number.isFinite(lastStopMs)) {
            segEnd = Math.max(segStart, lastStopMs);
          } else {
            segEnd = dayEndMs;
          }
          if (Number.isFinite(dayEndMs)) segEnd = Math.min(segEnd, dayEndMs);
          if (Number.isFinite(segStart) && Number.isFinite(segEnd) && segEnd > segStart) {
            mins = Math.min((segEnd - segStart) / 60000, 24 * 60);
          }
        }
        if (Number.isFinite(mins) && mins > 0) {
          onDutyMinutes += mins;
          const dayKey = `${row.driver_id}|${row.activity_date}`;
          shiftMinutesByDriverDay.set(dayKey, (shiftMinutesByDriverDay.get(dayKey) || 0) + mins);
        }
      });
    });

    // OWNER RULE (Dec 17 2026): "if there are deliveries to count then there has
    // to be time on duty to count too. Can't have one without the other for
    // single driver or all drivers." A driver-day that has stops but no shift
    // minutes (no activity row at all, or a shift whose segments never closed on
    // an older day) is measured from the work itself: the earliest pickup window
    // or arrival on that day to the last completion. Shift rows always win, so a
    // normal day is never double counted.
    const toMsOf = (value) => {
      if (!value) return null;
      const t = value instanceof Date ? value.getTime() : new Date(value).getTime();
      return Number.isFinite(t) ? t : null;
    };
    const stopStartMs = (d) => {
      const arrived = toMsOf(d?.arrival_time);
      if (Number.isFinite(arrived)) return arrived;
      const raw = String(d?.delivery_time_start || '');
      if (/^\d{1,2}:\d{2}/.test(raw) && d?.delivery_date) return toMsOf(`${d.delivery_date}T${raw.slice(0, 5)}`);
      return toMsOf(raw);
    };
    const stopDoneMs = (d) => toMsOf(d?.actual_delivery_time);

    let routeTimeMinutes = 0;
    let routeTimeDays = 0;
    if (patientDeliveries.length > 0) {
      const spanByDriverDay = new Map();
      relevantDeliveries.forEach((d) => {
        if (!d?.driver_id || !d?.delivery_date) return;
        const key = `${d.driver_id}|${d.delivery_date}`;
        const cur = spanByDriverDay.get(key) || { start: null, end: null };
        const st = stopStartMs(d);
        const en = stopDoneMs(d);
        if (Number.isFinite(st) && (!Number.isFinite(cur.start) || st < cur.start)) cur.start = st;
        if (Number.isFinite(en) && (!Number.isFinite(cur.end) || en > cur.end)) cur.end = en;
        spanByDriverDay.set(key, cur);
      });
      const stopDays = new Set(patientDeliveries
        .filter((d) => d?.driver_id && d?.delivery_date)
        .map((d) => `${d.driver_id}|${d.delivery_date}`));
      stopDays.forEach((key) => {
        if ((shiftMinutesByDriverDay.get(key) || 0) > 0) return;
        const span = spanByDriverDay.get(key);
        if (!span || !Number.isFinite(span.start) || !Number.isFinite(span.end) || span.end <= span.start) return;
        routeTimeMinutes += Math.min((span.end - span.start) / 60000, 24 * 60);
        routeTimeDays++;
      });
    }

    const onDutyHours = (onDutyMinutes + routeTimeMinutes) / 60;
    const onDutyFromRouteTimes = routeTimeDays > 0;
    const stopsPerOnDutyHour = onDutyHours >= 0.1 ? patientDeliveries.length / onDutyHours : null;

    const driverData = Object.values(driverStats).sort((a, b) => b.total - a.total);
    const prevDriverData = Object.values(prevDriverStats).sort((a, b) => b.total - a.total);

    const mergedDriverData = driverData.map((current) => {
      const previous = prevDriverData.find((p) => p.name === current.name);
      return {
        ...current,
        prevCompleted: previous?.completed || 0,
        prevFailed: previous?.failed || 0,
        prevReturned: previous?.returned || 0,
        prevTotal: previous?.total || 0
      };
    });

    // Hourly breakdown for "Today" view - uses actual_delivery_time
    let hourlyData = [];
    if (dateRange === 'today') {
      const hourMap = {};
      for (let h = 0; h < 24; h++) {
        const label = `${h.toString().padStart(2, '0')}:00`;
        hourMap[h] = { hour: label, completed: 0, failed: 0, returned: 0, total: 0 };
      }
      relevantDeliveries.forEach((d) => {
        if (!d.actual_delivery_time) return;
        const dt = new Date(d.actual_delivery_time);
        if (isNaN(dt.getTime())) return;
        const h = dt.getHours();
        hourMap[h].total++;
        const isReturned = getReturnCountFromPatientId(d, patients) > 0;
        if (isReturned) {
          hourMap[h].returned++;
        } else if (d.status === 'completed') {
          hourMap[h].completed++;
        }
        if (d.status === 'failed') hourMap[h].failed++;
      });
      // Only include hours that have activity OR trim leading/trailing zeros
      const allHours = Object.values(hourMap);
      const firstActive = allHours.findIndex(h => h.total > 0);
      const lastActive = allHours.map(h => h.total > 0).lastIndexOf(true);
      hourlyData = firstActive === -1
        ? allHours
        : allHours.slice(Math.max(0, firstActive - 1), lastActive + 2);
    }

    const result = {
      totalDeliveries,
      completedDeliveries,
      failedDeliveries,
      returnedDeliveries,
      completionRate,
      avgDistance,
      avgTimeBetweenStops,
      breakMinutesDeducted: Math.round(acc.breakMinutesDeducted || 0),
      totalDistance: totalDistance.toFixed(2),
      avgDeliveriesPerDay,
      onTimeRate,
      avgTimeAtStops,
      statusCounts,
      statusRows,
      pickupWaitMinutes,
      pickupWaitSamples,
      pickupWaitTotal: completedPickups.length,
      pickupWaitCoverage,
      reworkCount,
      reworkBase,
      reworkPer100,
      failedInScope,
      onDutyHours,
      onDutyFromRouteTimes,
      stopsPerOnDutyHour,
      dailyData: currentPeriodDailyData, // This will be the merged weekly data OR date-based current data
      prevDailyData: previousPeriodDailyData, // This will be empty for weekly, or date-based previous data for others
      driverData: mergedDriverData,
      hourlyData,
      // Previous period values for comparison
      prevTotalDeliveries,
      prevCompletedDeliveries,
      prevFailedDeliveries,
      prevReturnedDeliveries,
      prevCompletionRate,
      prevAvgDistance,
      prevAvgTimeBetweenStops,
      prevOnTimeRate,
      prevAvgTimeAtStops,
      prevAvgDeliveriesPerDay,
      prevTotalDistance: prevTotalDistance.toFixed(2)
    };

    console.log('✅ [DeliveryMetrics] Final metrics:', result);
    return result;
  }, [scopedDeliveries, patients, selectedDriver, selectedStore, storeFilteredPatientIds, dispatcherStoreIds, drivers, driverSelfScope, prevStartDate, prevEndDate, startDate, endDate, dateRange, selectedYear, activityRows]);

  // Determine if we should show comparison overlays
  const showComparison = ['week', 'lastWeek', 'month', 'lastMonth', 'q1', 'q2', 'q3', 'q4', 'year'].includes(dateRange);
  const isWeeklyRangeForChart = ['today', 'week', 'lastWeek'].includes(dateRange);


  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center" style={{ background: 'var(--bg-slate-50)' }}>
        <div className="text-center">
          <div className="animate-spin w-8 h-8 border-2 border-emerald-500 border-t-transparent rounded-full mx-auto mb-4"></div>
          <p className="text-label">Loading metrics...</p>
        </div>
      </div>);

  }

  return (
    <div className="h-full min-h-0 overflow-y-auto p-3 sm:p-6" style={{ background: 'var(--bg-slate-50)' }}>
      <div className="mx-auto max-w-7xl space-y-4 pb-6 sm:space-y-6">
        <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-3">
              <h1 className="text-2xl font-bold text-body sm:text-3xl">Route Metrics</h1>
              <SmartRefreshIndicator inline={true} />
            </div>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <p className="text-xs text-label sm:text-sm">
                {(() => {
                  const startYear = startDate.getFullYear();
                  const endYear = endDate.getFullYear();
                  const spansCrossYear = startYear !== endYear;
                  if (spansCrossYear) {
                    return `${format(startDate, 'MMM d, yyyy')} - ${format(endDate, 'MMM d, yyyy')}`;
                  }
                  return `${format(startDate, 'MMM d')} - ${format(endDate, 'MMM d')}, ${endYear}`;
                })()}
              </p>
              {isSyncing &&
                <span className="inline-flex items-center gap-1 text-[11px] text-soft sm:text-xs">
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
                  Updating
                </span>
              }
              {showComparison && prevStartDate && prevEndDate &&
                <span className="text-[11px] text-soft sm:text-xs">
                  (vs {format(prevStartDate, 'MMM d')} - {format(prevEndDate, 'MMM d')})
                </span>
              }
            </div>
          </div>

          {/* FILTER ROW (owner request Dec 4 2026): fixed w-24/w-40/w-48/w-48
              triggers plus a wide button wrapped into three ragged rows and pushed
              past the right edge on a phone, so the row uses two even columns.
              The refresh control is now the icon-only spinner that leads the row
              (owner rule Dec 17 2026), so the year picker follows it. */}
          <div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:flex-wrap sm:gap-3">
            {/* OWNER RULE (Dec 17 2026): "move the Refresh Data button and the
                syncing label to the left of the year filter and make it just a
                refresh spinner like the ones on the Payroll and Admin Metrics
                pages." Icon-only refresh sits first in the row, left of the year
                picker, keeps the small italic "Syncing…" balloon beside it, and
                stays disabled and solid green with a white spinner for the whole
                sync so a second tap cannot stack another pull. */}
            <div className="flex items-center gap-1.5 justify-self-start">
              {isSyncing &&
              <span
                className="text-[10px] italic whitespace-nowrap"
                style={{ color: 'var(--text-slate-400)' }}
                title="Fetching the latest deliveries from the server">
                Syncing…
              </span>
              }
              <Button
                aria-label="Refresh metrics"
                variant="outline"
                size="icon"
                onClick={() => loadData(null, { forceRefresh: true })}
                disabled={isSyncing || isLoading}
                title={isSyncing ? 'Syncing the latest deliveries' : 'Refresh metrics'}
                className={isSyncing
                  ? 'border-emerald-600 bg-emerald-600 text-white hover:bg-emerald-700 hover:text-white dark:bg-emerald-600 dark:text-white dark:border-emerald-500'
                  : ''}>
                <RefreshCw className={`w-4 h-4 ${isSyncing ? 'animate-spin' : ''}`} />
              </Button>
            </div>

            <Select value={selectedYear.toString()} onValueChange={(val) => setSelectedYear(parseInt(val))}>
              <SelectTrigger className="w-full sm:w-24">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {availableYears.map(year => (
                  <SelectItem key={year} value={year.toString()}>{year}</SelectItem>
                ))}
              </SelectContent>
            </Select>

            <CompanyFilterSelect currentUser={currentAppUser || currentUser} className="w-full sm:w-44" />

            <Select value={dateRange} onValueChange={setDateRange}>
              <SelectTrigger className="w-full sm:w-40">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="today">Today</SelectItem>
                <SelectItem value="week">This Week</SelectItem>
                <SelectItem value="lastWeek">Last Week</SelectItem>
                <SelectItem value="month">This Month</SelectItem>
                <SelectItem value="lastMonth">Last Month</SelectItem>
                <SelectItem value="q1">Q1</SelectItem>
                <SelectItem value="q2">Q2</SelectItem>
                <SelectItem value="q3">Q3</SelectItem>
                <SelectItem value="q4">Q4</SelectItem>
                <SelectItem value="year">Full Year</SelectItem>
              </SelectContent>
            </Select>

            {/* Store filter - for dispatchers scoped to assigned stores, for admins all stores */}
            {(() => {
              const isAdmin = currentUser?.role === 'admin' || currentAppUser?.app_roles?.includes('admin');
              const isDispatcher = (currentAppUser?.app_roles?.includes('dispatcher') || currentAppUser?.app_roles?.includes('store_owner')) && !isAdmin;
              // OWNER RULE (Dec 4 2026): a driver's page is locked to All Stores,
              // so the control is not shown to him at all. Admins and dispatchers
              // keep it.
              if (!isAdmin && !isDispatcher) return null;
              const dispatcherStoreIds = currentAppUser?.store_ids || [];
              // Scope first (a dispatcher only ever sees their own stores), then
              // narrow to the ones with data in this window.
              const scopedStores = isDispatcher
                ? stores.filter(s => dispatcherStoreIds.includes(s.id))
                : stores;
              const visibleStores = storesForFilter.filter(s => !isDispatcher || dispatcherStoreIds.includes(s.id));
              // The control itself is hidden on the scope, not on the data, so it
              // does not appear and disappear as the range changes.
              if (scopedStores.length <= 1 && !isAdmin) return null;
              return (
                <Select value={selectedStore} onValueChange={setSelectedStore}>
                  <SelectTrigger className="w-full sm:w-48">
                    <SelectValue placeholder="All Stores" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All Stores</SelectItem>
                    {visibleStores.map(store => (
                      <SelectItem key={store.id} value={store.id}>{store.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              );
            })()}

            {isDriverOnly ? (
              // OWNER RULE (Dec 4 2026): a driver's page is locked to his own name.
              // Rendered as a static, non-interactive field so it cannot be opened,
              // changed or pointed at another driver.
              <div
                className="flex h-9 w-full items-center gap-2 rounded-md border px-3 text-sm sm:w-48"
                style={{ borderColor: 'var(--border-slate-300)', background: 'var(--bg-white)', color: 'var(--text-slate-700)' }}
                aria-label="Driver filter locked to you"
                title="Locked to your own route">
                <User className="h-4 w-4 shrink-0" style={{ color: 'var(--text-slate-400)' }} />
                <span className="truncate">
                  {getDriverDisplayName(drivers[0] || currentAppUser || currentUser) || currentAppUser?.user_name || currentUser?.full_name || 'My Route'}
                </span>
              </div>
            ) : (
            <Select value={selectedDriver} onValueChange={setSelectedDriver}>
              <SelectTrigger className="w-full sm:w-48">
                <SelectValue placeholder="All Drivers" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Drivers ({driversForFilter.length})</SelectItem>
                {driversForFilter.map((driver) => {
                  const driverId = driver.id || driver.user_id;
                  const driverName = getDriverDisplayName(driver) || driver.full_name || driver.user_name || 'Unknown';
                  return (
                    <SelectItem key={driverId} value={driverId}>
                      {driverName}
                    </SelectItem>
                  );
                })}
              </SelectContent>
            </Select>
            )}


          </div>
        </div>

        {/* Key Metrics */}
        <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
          <MetricCard
            title="Total Deliveries"
            value={metrics.totalDeliveries}
            subtitle={`${metrics.avgDeliveriesPerDay} per day avg`}
            icon={Package}
            color="blue"
            previousValue={showComparison ? metrics.prevTotalDeliveries : null} />

          <MetricCard
            title="Completion Rate"
            value={`${metrics.completionRate}%`}
            subtitle={`${metrics.completedDeliveries} completed`}
            icon={CheckCircle}
            color="green"
            previousValue={showComparison ? `${metrics.prevCompletionRate}%` : null} />

          <MetricCard
            title="Avg Time Between Stops"
            value={`${metrics.avgTimeBetweenStops} min`}
            subtitle={
              metrics.breakMinutesDeducted > 0
                ? `${metrics.avgDistance} km · breaks deducted`
                : `${metrics.avgDistance} km per stop`
            }
            icon={Clock}
            color="purple"
            previousValue={showComparison ? `${metrics.prevAvgTimeBetweenStops}` : null} />

          <MetricCard
            title="Avg Time at Stops"
            value={`${metrics.avgTimeAtStops} min`}
            subtitle="Patient time, arrival to done"
            icon={Target}
            color="orange"
            previousValue={showComparison ? `${metrics.prevAvgTimeAtStops}` : null} />

        </div>

        {/* NEW DRIVER METRICS (owner-approved Dec 3 2026). Each one states what
            it is measured from, and pickup wait shows its coverage so a phone
            that sat idle is never read as a long wait. */}
        <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-3">
          <MetricCard
            title="Pickup Wait"
            value={metrics.pickupWaitSamples > 0 ? `${metrics.pickupWaitMinutes} min` : '—'}
            subtitle={
              metrics.pickupWaitSamples > 0
                ? `At the pharmacy · ${metrics.pickupWaitCoverage}% of ${metrics.pickupWaitTotal} pickups`
                : 'No completed pickups in range'
            }
            icon={Package}
            color="blue" />

          <MetricCard
            title="Stops / On-Duty Hour"
            value={metrics.stopsPerOnDutyHour === null ? '—' : metrics.stopsPerOnDutyHour.toFixed(1)}
            subtitle={
              metrics.stopsPerOnDutyHour === null
                ? 'No stops or on-duty time in range'
                : `${metrics.onDutyHours.toFixed(1)} on-duty hours${metrics.onDutyFromRouteTimes ? ' · route times' : ''}`
            }
            icon={Clock}
            color="purple" />

          <div className="col-span-2 min-w-0 lg:col-span-1">
            <MetricCard
              title="Rework Rate"
              value={`${metrics.reworkPer100.toFixed(1)} / 100`}
              subtitle={`${metrics.reworkCount} redeliveries of ${metrics.reworkBase} stops · ${metrics.failedInScope} failed`}
              icon={AlertCircle}
              color="orange" />
          </div>
        </div>

        {/* Charts */}
        <Tabs defaultValue="daily" className="space-y-4">
          {/* Three long tab labels overflowed a phone width; even thirds with
              smaller type keep them on one row. */}
          {/* OWNER RULE (Dec 4 2026): a driver has no By Driver graph — the only
              driver on his page is him, so the tab is not rendered and the strip
              collapses to the two tabs that mean something to him. */}
          <TabsList className={`grid w-full ${isDriverOnly ? 'grid-cols-2' : 'grid-cols-3'} sm:inline-flex sm:w-auto`} style={{ background: 'var(--bg-slate-100)' }}>
            <TabsTrigger value="daily" className="px-1 text-[11px] sm:px-3 sm:text-sm">Daily Trends</TabsTrigger>
            {!isDriverOnly && (
              <TabsTrigger value="drivers" className="px-1 text-[11px] sm:px-3 sm:text-sm">By Driver</TabsTrigger>
            )}
            <TabsTrigger value="status" className="px-1 text-[11px] sm:px-3 sm:text-sm">Status Breakdown</TabsTrigger>
          </TabsList>

          <TabsContent value="daily" className="space-y-4">
            {dateRange === 'today' && (
              <Card className="bg-surface border-surface">
                <CardHeader>
                  <CardTitle className="text-sm leading-snug text-body sm:text-base">Deliveries by Hour of Day</CardTitle>
                </CardHeader>
                <CardContent>
                  <div className="h-[230px] w-full sm:h-[300px]">
                <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={metrics.hourlyData}>
                      <CartesianGrid strokeDasharray="3 3" />
                      <XAxis dataKey="hour" tick={{ fontSize: 10 }} interval="preserveStartEnd" minTickGap={12} />
                      <YAxis allowDecimals={false} tick={{ fontSize: 10 }} width={30} />
                      <Tooltip />
                      <Legend />
                      <Bar dataKey="completed" fill="#10b981" name="Completed" stackId="a" />
                      <Bar dataKey="returned" fill="#f59e0b" name="Returned" stackId="a" />
                      <Bar dataKey="failed" fill="#ef4444" name="Failed" stackId="a" />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
                </CardContent>
              </Card>
            )}
            {/* OWNER RULE (Dec 4 2026): the Daily Delivery Performance line is
                meaningless for Today — it is a single day, so the graph collapses
                to one point per series. Today keeps only Deliveries by Hour of
                Day. Every other range keeps the daily graph. */}
            {dateRange !== 'today' && (
              <Card className="bg-surface border-surface">
                <CardHeader>
                  <CardTitle className="text-sm leading-snug text-body sm:text-base">
                    {dateRange === 'year' ? 'Monthly Delivery Performance' : 'Daily Delivery Performance'}
                    {isWeeklyRangeForChart && showComparison ? " (Current vs. Previous Week)" : ""}
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <div className="h-[230px] w-full sm:h-[300px]">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={metrics.dailyData}>
                      <CartesianGrid strokeDasharray="3 3" />
                      <XAxis dataKey={isWeeklyRangeForChart ? "day" : "date"} tick={{ fontSize: 10 }} interval="preserveStartEnd" minTickGap={12} />
                      <YAxis tick={{ fontSize: 10 }} width={30} />
                      <Tooltip 
                        formatter={(value, name, props) => {
                          // Don't modify the displayed value, just show it as-is
                          return [value, name];
                        }}
                        labelFormatter={(label) => label}
                      />
                      <Legend 
                        content={({ payload }) => {
                          if (!payload) return null;
                          const currentItems = payload.filter(item => !item.dataKey.startsWith('prev'));
                          const prevItems = payload.filter(item => item.dataKey.startsWith('prev'));
                        
                          return (
                            <div className="flex flex-col sm:flex-row justify-center gap-2 sm:gap-6 mt-2 text-xs">
                              <div className="flex flex-col items-center gap-1">
                                <span className="font-semibold text-slate-600 dark:text-slate-400">Current:</span>
                                <div className="flex flex-wrap justify-center gap-x-3 gap-y-1">
                                  {currentItems.map((item, index) => (
                                    <span key={index} className="flex items-center gap-1">
                                      <span className="w-3 h-0.5 rounded" style={{ backgroundColor: item.color }}></span>
                                      <span className="text-label">{item.value}</span>
                                    </span>
                                  ))}
                                </div>
                              </div>
                              {prevItems.length > 0 && (
                                <div className="flex flex-col items-center gap-1">
                                  <span className="font-semibold text-slate-400 dark:text-slate-400">Previous:</span>
                                  <div className="flex flex-wrap justify-center gap-x-3 gap-y-1">
                                    {prevItems.map((item, index) => (
                                      <span key={index} className="flex items-center gap-1">
                                        <span className="w-3 h-0.5 rounded opacity-60" style={{ backgroundColor: item.color, backgroundImage: 'repeating-linear-gradient(90deg, transparent, transparent 2px, var(--bg-white) 2px, var(--bg-white) 4px)' }}></span>
                                        <span style={{ color: 'var(--text-slate-400)' }}>{item.value.replace('Prev ', '')}</span>
                                      </span>
                                    ))}
                                  </div>
                                </div>
                              )}
                            </div>
                          );
                        }}
                      />
                      <Line type="monotone" dataKey="completed" stroke="#10b981" name="Completed" strokeWidth={2} />
                      <Line type="monotone" dataKey="failed" stroke="#ef4444" name="Failed" strokeWidth={2} />
                      <Line type="monotone" dataKey="returned" stroke="#f59e0b" name="Returned" strokeWidth={2} />
                      <Line type="monotone" dataKey="total" stroke="#3b82f6" name="Total" strokeWidth={2} />
                      {showComparison && isWeeklyRangeForChart &&
                      <>
                          <Line type="monotone" dataKey="prevCompleted" stroke="#10b981" name="Prev Completed" strokeWidth={2} strokeDasharray="5 5" opacity={0.6} />
                          <Line type="monotone" dataKey="prevFailed" stroke="#ef4444" name="Prev Failed" strokeWidth={2} strokeDasharray="5 5" opacity={0.6} />
                          <Line type="monotone" dataKey="prevReturned" stroke="#f59e0b" name="Prev Returned" strokeWidth={2} strokeDasharray="5 5" opacity={0.6} />
                          <Line type="monotone" dataKey="prevTotal" stroke="#3b82f6" name="Prev Total" strokeWidth={2} strokeDasharray="5 5" opacity={0.6} />
                        </>
                      }
                    </LineChart>
                  </ResponsiveContainer>
                  </div>
                </CardContent>
              </Card>
            )}


            {/* Render separate chart for previous period if not a weekly range and comparison is enabled */}
            {showComparison && !isWeeklyRangeForChart && metrics.prevDailyData.length > 0 &&
            <Card className="bg-surface border-surface">
                <CardHeader>
                  <CardTitle className="text-sm leading-snug text-body sm:text-base">
                    Daily Delivery Performance - Previous Period
                    {prevStartDate && prevEndDate && (
                      <span className="text-sm font-normal ml-2 text-soft">
                        ({format(prevStartDate, 'MMM d, yyyy')} - {format(prevEndDate, 'MMM d, yyyy')})
                      </span>
                    )}
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <div className="h-[230px] w-full sm:h-[300px]">
                <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={metrics.prevDailyData}>
                      <CartesianGrid strokeDasharray="3 3" />
                      <XAxis dataKey="date" tick={{ fontSize: 10 }} interval="preserveStartEnd" minTickGap={12} />
                      <YAxis tick={{ fontSize: 10 }} width={30} />
                      <Tooltip />
                      <Legend />
                      <Line type="monotone" dataKey="completed" stroke="#10b981" name="Completed" strokeWidth={2} strokeDasharray="5 5" />
                      <Line type="monotone" dataKey="failed" stroke="#ef4444" name="Failed" strokeWidth={2} strokeDasharray="5 5" />
                      <Line type="monotone" dataKey="returned" stroke="#f59e0b" name="Returned" strokeWidth={2} strokeDasharray="5 5" />
                      <Line type="monotone" dataKey="total" stroke="#3b82f6" name="Total" strokeWidth={2} strokeDasharray="5 5" />
                    </LineChart>
                  </ResponsiveContainer>
                </div>
                </CardContent>
              </Card>
            }
          </TabsContent>

          {!isDriverOnly && (
          <TabsContent value="drivers" className="space-y-4">
            <Card className="bg-surface border-surface">
              <CardHeader>
                <CardTitle className="text-sm leading-snug text-body sm:text-base">Performance by Driver</CardTitle>
              </CardHeader>
              <CardContent>
                <div className="h-[230px] w-full sm:h-[300px]">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={metrics.driverData}>
                    <CartesianGrid strokeDasharray="3 3" />
                    <XAxis dataKey="name" tick={{ fontSize: 10 }} interval="preserveStartEnd" angle={-30} textAnchor="end" height={48} />
                    <YAxis tick={{ fontSize: 10 }} width={30} />
                    <Tooltip />
                    <Legend />
                    <Bar dataKey="completed" fill="#10b981" name="Completed" />
                    <Bar dataKey="failed" fill="#ef4444" name="Failed" />
                    <Bar dataKey="returned" fill="#f59e0b" name="Returned" />
                    {showComparison &&
                    <>
                        <Bar dataKey="prevCompleted" fill="#10b981" opacity={0.3} name="Prev Completed" />
                        <Bar dataKey="prevFailed" fill="#ef4444" opacity={0.3} name="Prev Failed" />
                        <Bar dataKey="prevReturned" fill="#f59e0b" opacity={0.3} name="Prev Returned" />
                      </>
                    }
                  </BarChart>
                </ResponsiveContainer>
                </div>
              </CardContent>
            </Card>
          </TabsContent>
          )}

          <TabsContent value="status" className="space-y-4">
            {/* STATUS BREAKDOWN (owner request Dec 3 2026): the pie said very
                little and its labels clipped on a phone. A single 100% stacked
                bar shows the mix at a glance, and the counted rows underneath
                carry the exact numbers and shares — which is what a dispatcher
                actually reads. Counts come from metrics.statusRows, where a
                returned stop is not double-counted as completed. */}
            <Card className="bg-surface border-surface">
              <CardHeader>
                <CardTitle className="text-sm leading-snug text-body sm:text-base">Delivery Status Distribution</CardTitle>
              </CardHeader>
              <CardContent>
                {(() => {
                  const isAdmin = currentUser?.role === 'admin' || currentAppUser?.app_roles?.includes('admin');
                  const isDispatcher = (currentAppUser?.app_roles?.includes('dispatcher') || currentAppUser?.app_roles?.includes('store_owner')) && !isAdmin;
                  const counts = metrics.statusRows || {};
                  const rows = [
                    { key: 'completed', name: 'Completed', value: counts.completed || 0, color: '#10b981' },
                    ...(isDispatcher ? [] : [
                      { key: 'inTransit', name: 'In Transit', value: counts.inTransit || 0, color: '#3b82f6' },
                      { key: 'pending', name: 'Pending', value: counts.pending || 0, color: '#8b5cf6' }
                    ]),
                    { key: 'failed', name: 'Failed', value: counts.failed || 0, color: '#ef4444' },
                    { key: 'returned', name: 'Returned', value: counts.returned || 0, color: '#f59e0b' }
                  ];
                  const total = rows.reduce((sum, row) => sum + row.value, 0);

                  if (total === 0) {
                    return <p className="py-6 text-center text-xs text-soft sm:text-sm">No deliveries in this period.</p>;
                  }

                  return (
                    <div className="space-y-4">
                      <div className="flex h-7 w-full overflow-hidden rounded-md" style={{ background: 'var(--bg-slate-100)' }}>
                        {rows.filter((row) => row.value > 0).map((row) => (
                          <div
                            key={row.key}
                            title={`${row.name}: ${row.value} (${((row.value / total) * 100).toFixed(1)}%)`}
                            className="h-full"
                            style={{ width: `${(row.value / total) * 100}%`, backgroundColor: row.color }} />
                        ))}
                      </div>

                      <div className="space-y-2">
                        {rows.map((row) => {
                          const share = total > 0 ? (row.value / total) * 100 : 0;
                          return (
                            <div key={row.key} className="flex items-center gap-2 text-xs sm:text-sm">
                              <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: row.color }} />
                              <span className="min-w-0 flex-1 truncate text-body-2">{row.name}</span>
                              <span className="shrink-0 font-semibold text-body">{row.value}</span>
                              <span className="w-11 shrink-0 text-right text-[11px] text-soft sm:text-xs">{share.toFixed(1)}%</span>
                            </div>
                          );
                        })}
                      </div>

                      <div className="flex items-center justify-between border-t pt-2 text-xs sm:text-sm" style={{ borderColor: 'var(--border-slate-300)' }}>
                        <span className="font-semibold text-body">Total</span>
                        <span className="font-bold text-body">{total}</span>
                      </div>
                    </div>
                  );
                })()}
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>

        {/* Additional Stats — MOBILE (owner request Dec 4 2026): three cards across
            a phone gave each ~105px, so titles, captions and the "Previous:" line
            each wrapped into extra rows. Two up, with the third spanning the full
            width, keeps every line intact. */}
        <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-3">
          <Card className="min-w-0 bg-surface border-surface">
            <CardHeader className="flex flex-row items-start justify-between gap-2 space-y-0 p-3 pb-1 sm:p-4 sm:pb-2">
              <CardTitle className="min-w-0 text-xs font-medium leading-snug text-body-2 sm:text-sm">Total Distance</CardTitle>
              <MapPin className="h-3.5 w-3.5 shrink-0 text-soft sm:h-4 sm:w-4" />
            </CardHeader>
            <CardContent className="min-w-0 p-3 pt-0 sm:p-4 sm:pt-0">
              <div className="truncate text-xl font-bold text-body sm:text-2xl">{metrics.totalDistance} km</div>
              <p className="mt-0.5 text-[11px] leading-snug text-soft sm:mt-1 sm:text-xs">Across all routes</p>
              {showComparison &&
              <p className="mt-0.5 truncate text-[11px] sm:mt-1 sm:text-xs" style={{ color: 'var(--text-slate-400)' }}>Previous: {metrics.prevTotalDistance} km</p>
              }
            </CardContent>
          </Card>

          <Card className="min-w-0 bg-surface border-surface">
            <CardHeader className="flex flex-row items-start justify-between gap-2 space-y-0 p-3 pb-1 sm:p-4 sm:pb-2">
              <CardTitle className="min-w-0 text-xs font-medium leading-snug text-body-2 sm:text-sm">Failed Returned</CardTitle>
              <XCircle className="h-3.5 w-3.5 shrink-0 text-red-500 sm:h-4 sm:w-4" />
            </CardHeader>
            <CardContent className="min-w-0 p-3 pt-0 sm:p-4 sm:pt-0">
              <div className="truncate text-xl font-bold text-body sm:text-2xl">{metrics.failedDeliveries}/{metrics.returnedDeliveries}</div>
              <p className="mt-0.5 text-[11px] leading-snug text-soft sm:mt-1 sm:text-xs">Total failed and returned</p>
              {showComparison &&
              <p className="mt-0.5 truncate text-[11px] sm:mt-1 sm:text-xs" style={{ color: 'var(--text-slate-400)' }}>Previous: {metrics.prevFailedDeliveries}/{metrics.prevReturnedDeliveries}</p>
              }
            </CardContent>
          </Card>

          <Card className="col-span-2 min-w-0 bg-surface border-surface lg:col-span-1">
            <CardHeader className="flex flex-row items-start justify-between gap-2 space-y-0 p-3 pb-1 sm:p-4 sm:pb-2">
              <CardTitle className="min-w-0 text-xs font-medium leading-snug text-body-2 sm:text-sm">Avg Distance</CardTitle>
              <Truck className="h-3.5 w-3.5 shrink-0 text-blue-500 sm:h-4 sm:w-4" />
            </CardHeader>
            <CardContent className="min-w-0 p-3 pt-0 sm:p-4 sm:pt-0">
              <div className="truncate text-xl font-bold text-body sm:text-2xl">{metrics.avgDistance} km</div>
              <p className="mt-0.5 text-[11px] leading-snug text-soft sm:mt-1 sm:text-xs">Between deliveries</p>
              {showComparison &&
              <p className="mt-0.5 truncate text-[11px] sm:mt-1 sm:text-xs" style={{ color: 'var(--text-slate-400)' }}>Previous: {metrics.prevAvgDistance} km</p>
              }
            </CardContent>
          </Card>
        </div>
      </div>
    </div>);

}
// OWNER REPORT (Dec 5 2026): "assess and fix the route metrics page it will not
// load." A render crash used to blank the whole page with no clue why, so the
// page is now wrapped: any crash prints its real message on screen with a reload
// button instead of an empty screen, and it is logged for the hourly digest.
class MetricsErrorBoundary extends React.Component {
  constructor(props) {super(props);this.state = { err: null };}
  static getDerivedStateFromError(err) {return { err };}
  componentDidCatch(err, info) {console.error('DeliveryMetrics crash:', err, info);}
  render() {
    if (this.state.err) {
      return (
        <div className="p-4 sm:p-6">
          <div className="rounded-xl border border-red-300 bg-red-50 p-4 text-sm text-red-800">
            <p className="font-semibold">Route Metrics could not load</p>
            <p className="mt-1 break-words">{String(this.state.err?.message || this.state.err)}</p>
            <button
              onClick={() => window.location.reload()}
              className="mt-3 rounded-lg border border-red-300 bg-white px-3 py-1.5 text-xs font-medium text-red-700">
              Reload the page
            </button>
          </div>
        </div>);
    }
    return this.props.children;
  }
}

export default function DeliveryMetrics(props) {
  return (
    <MetricsErrorBoundary>
      <DeliveryMetricsInner {...props} />
    </MetricsErrorBoundary>);
}