import React, { useState, useEffect, useMemo } from 'react';
import { base44 } from '@/api/base44Client';
import { getApiLogCallCount, getApiLogDisplayType, getApiLogProvider, sumApiLogCalls } from '@/components/utils/apiUsageLog';
import { sortStores, sortUsers } from '@/components/utils/sorting';
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Trash2, RefreshCw, MapPin, Navigation, Search, Info, AlertTriangle, TrendingUp, Clock, Filter, X, Home } from 'lucide-react';
import { format, isWithinInterval, startOfDay, endOfDay, subDays, subHours } from 'date-fns';

const getDateRangeSummaryLabel = (dateFilter) => {
  if (dateFilter === 'hourly') return 'Calls Last Hour';
  if (dateFilter === 'today') return 'Calls Today';
  if (dateFilter === 'yesterday') return 'Calls Yesterday';
  if (dateFilter === 'week') return 'Calls Last 7 Days';
  if (dateFilter === 'month30') return 'Calls Last 30 Days';
  if (dateFilter === 'month60') return 'Calls Last 60 Days';
  if (dateFilter === 'month90') return 'Calls Last 90 Days';
  if (dateFilter === 'custom') return 'Calls in Range';
  return 'Calls All Time';
};
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, BarChart, Bar, Legend } from 'recharts';

const apiTypeIcons = {
  'Google Directions': Navigation,
  'HERE Directions': Navigation,
  'Google Distance Matrix': MapPin,
  'HERE Distance Matrix': MapPin,
  'Google Places Autocomplete': Search,
  'Google Place Details': Info,
  'Google Geocoding': MapPin,
  'HERE Geocoding': MapPin,
  'HERE Map Tiles': MapPin,
  'HERE Route Optimization': Navigation,
  'HERE Routes': Navigation
};

const apiTypeColors = {
  'Google Directions': 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300',
  'HERE Directions': 'bg-indigo-100 text-indigo-800 dark:bg-indigo-900/40 dark:text-indigo-300',
  'Google Distance Matrix': 'bg-purple-100 text-purple-800 dark:bg-purple-900/40 dark:text-purple-300',
  'HERE Distance Matrix': 'bg-violet-100 text-violet-800 dark:bg-violet-900/40 dark:text-violet-300',
  'Google Places Autocomplete': 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300',
  'Google Place Details': 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/40 dark:text-yellow-300',
  'Google Geocoding': 'bg-orange-100 text-orange-800 dark:bg-orange-900/40 dark:text-orange-300',
  'HERE Geocoding': 'bg-cyan-100 text-cyan-800 dark:bg-cyan-900/40 dark:text-cyan-300',
  'HERE Map Tiles': 'bg-teal-100 text-teal-800 dark:bg-teal-900/40 dark:text-teal-300',
  'HERE Route Optimization': 'bg-fuchsia-100 text-fuchsia-800 dark:bg-fuchsia-900/40 dark:text-fuchsia-300',
  'HERE Routes': 'bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-300'
};

// The API Type dropdown is driven by this list plus anything else the logs
// actually carry, so a type can never be selectable-but-uncounted or counted-but-
// unselectable. HERE Route Optimization and HERE Routes were both in the data and
// missing from the old hardcoded menu (owner Dec 17 2026: every type should show
// its own total for the range).
const API_TYPE_OPTIONS = [
  'Google Directions',
  'HERE Directions',
  'Google Distance Matrix',
  'HERE Distance Matrix',
  'Google Places Autocomplete',
  'Google Place Details',
  'Google Geocoding',
  'HERE Geocoding',
  'HERE Map Tiles',
  'HERE Route Optimization',
  'HERE Routes'
];

const renderStopOrderValue = (log) => {
  const stopOrders = log?.metadata?.stop_orders;
  const stopType = String(log?.metadata?.stop_type || '').toLowerCase();
  const includesHome = stopType === 'home' || stopOrders === 'home' || (Array.isArray(stopOrders) && stopOrders.some((value) => String(value).toLowerCase() === 'home'));

  if (includesHome) {
    return <Home className="w-4 h-4 text-slate-600 dark:text-slate-400" />;
  }

  if (Array.isArray(stopOrders) && stopOrders.length > 0) {
    return stopOrders.join(', ');
  }

  if (typeof stopOrders === 'number' || typeof stopOrders === 'string') {
    return String(stopOrders);
  }

  return '—';
};

const renderUserName = (log) => {
  const rawUserName = String(log?.user_name || '').trim();
  if (/^Service\s*\(.+\)$/i.test(rawUserName)) {
    return 'Service';
  }
  return rawUserName || 'Unknown';
};

export default function GoogleAPILogViewer() {
  const [logs, setLogs] = useState([]);
  const [isFixingNames, setIsFixingNames] = useState(false);
  const [users, setUsers] = useState([]);       // all AppUsers
  const [stores, setStores] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isClearing, setIsClearing] = useState(false);
  const [stats, setStats] = useState({
    total: 0,
    today: 0,
    byType: {}
  });

  // Filters
  const [dateFilter, setDateFilter] = useState('hourly');
  const [customDateStart, setCustomDateStart] = useState('');
  const [customDateEnd, setCustomDateEnd] = useState('');
  const [apiTypeFilter, setApiTypeFilter] = useState('all');
  const [userFilter, setUserFilter] = useState('');
  const [showFilters, setShowFilters] = useState(false);

  // Alerts
  const [alerts, setAlerts] = useState([]);
  const SPIKE_THRESHOLD = 50; // Alert if more than 50 calls in last 5 minutes
  const ERROR_RATE_THRESHOLD = 0.1; // Alert if error rate > 10%

  const loadLogs = async (silent = false) => {
    if (!silent) setIsLoading(true);
    try {
      // Fetch logs sorted by timestamp (newest first), limit to 1000 most recent
      const [allLogs, allUsers, allStores] = await Promise.all([
        base44.entities.GoogleAPILog.filter({}, '-timestamp', 1000),
        base44.entities.AppUser.list(),
        base44.entities.Store.list()
      ]);
      setLogs(allLogs);
      // Store ALL AppUsers (not just drivers) so we can use app_roles for classification
      setUsers(sortUsers(allUsers || []));
      setStores(sortStores(allStores || []));

      // Calculate stats
      const today = format(new Date(), 'yyyy-MM-dd');
      const todayLogs = allLogs.filter((log) => {
        const logDate = format(new Date(log.timestamp), 'yyyy-MM-dd');
        return logDate === today;
      });

      const byType = {};
      allLogs.forEach((log) => {
        const displayType = getApiLogDisplayType(log);
        byType[displayType] = (byType[displayType] || 0) + getApiLogCallCount(log);
      });

      setStats({
        total: sumApiLogCalls(allLogs),
        today: sumApiLogCalls(todayLogs),
        byType
      });

      // Check for alerts
      checkForAlerts(allLogs);
    } catch (error) {
      console.error('Failed to load Google API logs:', error);
    } finally {
      setIsLoading(false);
    }
  };

  // Check for unusual activity
  const checkForAlerts = (allLogs) => {
    const newAlerts = [];
    const now = new Date();
    const fiveMinutesAgo = new Date(now.getTime() - 5 * 60 * 1000);

    // Check for spike in last 5 minutes
    const recentLogs = allLogs.filter((log) => new Date(log.timestamp) >= fiveMinutesAgo);
    const recentCallCount = sumApiLogCalls(recentLogs);
    if (recentCallCount > SPIKE_THRESHOLD) {
      newAlerts.push({
        type: 'spike',
        message: `High API call volume: ${recentCallCount} calls in last 5 minutes`,
        severity: 'warning'
      });
    }

    // Check for errors (if metadata contains error info)
    const errorLogs = allLogs.filter((log) => log.metadata?.error);
    const totalCalls = sumApiLogCalls(allLogs);
    const errorCalls = sumApiLogCalls(errorLogs);
    if (totalCalls > 0 && errorCalls / totalCalls > ERROR_RATE_THRESHOLD) {
      newAlerts.push({
        type: 'error',
        message: `High error rate: ${Math.round(errorCalls / totalCalls * 100)}%`,
        severity: 'error'
      });
    }

    setAlerts(newAlerts);
  };

  // Date filter predicate — shared by filteredLogs and the user-filter-independent
  // dropdown log set below (so selecting a user doesn't shrink its own dropdown).
  const logPassesDateFilter = (log) => {
    const logDate = new Date(log.timestamp);

    if (dateFilter === 'hourly') {
      return logDate >= subHours(new Date(), 1);
    } else if (dateFilter === 'today') {
      return format(logDate, 'yyyy-MM-dd') === format(new Date(), 'yyyy-MM-dd');
    } else if (dateFilter === 'yesterday') {
      return format(logDate, 'yyyy-MM-dd') === format(subDays(new Date(), 1), 'yyyy-MM-dd');
    } else if (dateFilter === 'week') {
      return isWithinInterval(logDate, {
        start: startOfDay(subDays(new Date(), 7)),
        end: endOfDay(new Date())
      });
    } else if (dateFilter === 'month30') {
      return isWithinInterval(logDate, {
        start: startOfDay(subDays(new Date(), 30)),
        end: endOfDay(new Date())
      });
    } else if (dateFilter === 'month60') {
      return isWithinInterval(logDate, {
        start: startOfDay(subDays(new Date(), 60)),
        end: endOfDay(new Date())
      });
    } else if (dateFilter === 'month90') {
      return isWithinInterval(logDate, {
        start: startOfDay(subDays(new Date(), 90)),
        end: endOfDay(new Date())
      });
    } else if (dateFilter === 'custom' && customDateStart && customDateEnd) {
      return isWithinInterval(logDate, {
        start: startOfDay(new Date(customDateStart)),
        end: endOfDay(new Date(customDateEnd))
      });
    }
    return true;
  };

  // Logs filtered by date + API type ONLY (no user filter) — the source for the
  // User dropdown so all users with activity in the range stay selectable.
  const logsForUserDropdown = useMemo(() => {
    return logs.filter((log) => (
      logPassesDateFilter(log) &&
      (apiTypeFilter === 'all' || getApiLogDisplayType(log) === apiTypeFilter)
    ));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [logs, dateFilter, customDateStart, customDateEnd, apiTypeFilter]);

  // ── Dropdown totals (owner Dec 17 2026: "i need the API Type and User dropdowns
  // to show a total for each API type and each user for the Date Range
  // selection"). Counted on the DATE RANGE alone, never on the other dropdown, so
  // choosing a type cannot zero the user list and choosing a user cannot zero the
  // type list. A total is CALLS (metadata.call_count), the same measure the rest
  // of the page sums, so a HERE Map Tiles row carrying 40 tiles counts as 40.
  const logsForDropdownTotals = useMemo(() => {
    return logs.filter((log) => logPassesDateFilter(log));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [logs, dateFilter, customDateStart, customDateEnd]);

  const apiTypeTotals = useMemo(() => {
    const totals = new Map();
    logsForDropdownTotals.forEach((log) => {
      const type = getApiLogDisplayType(log);
      totals.set(type, (totals.get(type) || 0) + getApiLogCallCount(log));
    });
    return totals;
  }, [logsForDropdownTotals]);

  const userCallTotals = useMemo(() => {
    const totals = new Map();
    logsForDropdownTotals.forEach((log) => {
      if (!log.user_name) return;
      totals.set(log.user_name, (totals.get(log.user_name) || 0) + getApiLogCallCount(log));
    });
    return totals;
  }, [logsForDropdownTotals]);

  const dropdownGrandTotal = useMemo(
    () => sumApiLogCalls(logsForDropdownTotals),
    [logsForDropdownTotals]
  );

  const apiTypeOptions = useMemo(() => {
    const extras = Array.from(apiTypeTotals.keys())
      .filter((type) => !API_TYPE_OPTIONS.includes(type))
      .sort();
    return [...API_TYPE_OPTIONS, ...extras];
  }, [apiTypeTotals]);

  // Filter logs based on current filters
  const filteredLogs = useMemo(() => {
    return logs.filter((log) => {
      // Date filter
      const passesDateFilter = logPassesDateFilter(log);

      // API type filter
      const passesTypeFilter = apiTypeFilter === 'all' || getApiLogDisplayType(log) === apiTypeFilter;

      // User filter
      const passesUserFilter = !userFilter || log.user_name && log.user_name.toLowerCase().includes(userFilter.toLowerCase());

      return passesDateFilter && passesTypeFilter && passesUserFilter;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [logs, dateFilter, customDateStart, customDateEnd, apiTypeFilter, userFilter]);

  // Get unique users from filtered logs
  const uniqueUsers = useMemo(() => {
    const users = new Set();
    filteredLogs.forEach((log) => {
      if (log.user_name) users.add(log.user_name);
    });
    return Array.from(users).sort();
  }, [filteredLogs]);

  // "Google Directions (1,234)" — a zero still prints, so an unused integration is
  // visible in the range rather than silently missing from the list.
  const withCallTotal = (label, total) => `${label} (${Number(total || 0).toLocaleString()})`;

  // User colors for multi-line chart
  const userColors = [
  '#3b82f6', '#ef4444', '#10b981', '#f59e0b', '#8b5cf6',
  '#ec4899', '#14b8a6', '#f97316', '#6366f1', '#84cc16'];

  // Maps user_name -> AppUser record for role lookups
  const userNameToAppUser = useMemo(() => {
    const map = new Map();
    users.forEach(u => { if (u.user_name) map.set(u.user_name, u); });
    return map;
  }, [users]);

  // Shared sorter: log user names ordered by AppUser sort_order (via sortUsers),
  // with unmatched names (service accounts, etc.) appended alphabetically.
  const buildSortedUserNames = (logArray) => {
    const logUserNames = new Set(
      (logArray || []).map((log) => log.user_name).filter(Boolean)
    );
    const sortedAppUserNames = sortUsers(
      users.filter((user) => user.user_name && logUserNames.has(user.user_name))
    ).map((user) => user.user_name);
    const sortedSet = new Set(sortedAppUserNames);
    const rest = Array.from(logUserNames).filter(n => !sortedSet.has(n)).sort();
    return [...sortedAppUserNames, ...rest];
  };

  // Legend/chart order — derived from the FULLY-filtered logs (chart shows only these)
  const legendDriverNames = useMemo(() => buildSortedUserNames(filteredLogs), [filteredLogs, users]);

  // Dropdown order — derived from logs filtered by date + API type ONLY, so
  // selecting one user doesn't wipe the other users out of the User dropdown.
  const dropdownUserNames = useMemo(() => buildSortedUserNames(logsForUserDropdown), [logsForUserDropdown, users]);

  const storeLegendNames = useMemo(() => {
    const logStoreNames = new Set(
      filteredLogs
        .map((log) => log.metadata?.store_name)
        .filter(Boolean)
    );

    return sortStores(
      stores.filter((store) => logStoreNames.has(store.name))
    ).map((store) => store.name);
  }, [filteredLogs, stores]);

  const legendRows = useMemo(() => {
    const firstRow = [
      { key: 'calls', label: 'Total', color: '#1e293b', dashed: true },
      ...legendDriverNames.map((name, idx) => ({
        key: name,
        label: name,
        color: userColors[idx % userColors.length]
      }))
    ];

    const secondRow = storeLegendNames.map((name) => ({
      key: `store-${name}`,
      label: name,
      color: '#94a3b8'
    }));

    return [firstRow, secondRow];
  }, [legendDriverNames, storeLegendNames]);

  // Per-user API call totals within the current (filtered) date range
  const userCallCounts = useMemo(() => {
    const map = new Map();
    filteredLogs.forEach((log) => {
      if (!log.user_name) return;
      map.set(log.user_name, (map.get(log.user_name) || 0) + getApiLogCallCount(log));
    });
    return map;
  }, [filteredLogs]);

  // Per-store API call totals within the current (filtered) date range
  const storeCallCounts = useMemo(() => {
    const map = new Map();
    filteredLogs.forEach((log) => {
      const sn = log.metadata?.store_name;
      if (!sn) return;
      map.set(sn, (map.get(sn) || 0) + getApiLogCallCount(log));
    });
    return map;
  }, [filteredLogs]);

  // Store legend split into rows of at most 6 per row
  const storeLegendRows = useMemo(() => {
    const chunkSize = 6;
    const rows = [];
    for (let i = 0; i < storeLegendNames.length; i += chunkSize) {
      rows.push(storeLegendNames.slice(i, i + chunkSize));
    }
    return rows;
  }, [storeLegendNames]);

  // Per-API-category colors — used by the tooltip grid, the single-user
  // per-type chart lines, and the legend so all three always match.
  const CAT_COLORS = { here: '#4f46e5', gpd: '#0891b2', gpa: '#059669', tiles: '#94a3b8', other: '#f97316' };
  const CAT_SERIES = [
    { cat: 'here',  label: 'HERE' },
    { cat: 'gpd',   label: 'GPD' },
    { cat: 'gpa',   label: 'GPA' },
    { cat: 'tiles', label: 'Tiles' },
    { cat: 'other', label: 'Other' },
  ];

  // Classify a log into one of the 4 tracked categories.
  // 'here' = ALL non-tile HERE calls (Directions, Routes, Route Optimization,
  // Geocoding, ...) — matching on provider, not one literal display type, so
  // real-world api_type values like 'Routes (HERE)' actually count.
  const getLogCategory = (log) => {
    const t = getApiLogDisplayType(log);
    if (t.includes('Map Tiles')) return 'tiles';
    if (getApiLogProvider(log) === 'here') return 'here';
    if (t.includes('Place Details')) return 'gpd';
    if (t.includes('Places Autocomplete')) return 'gpa';
    // Every remaining log (Google Directions, Distance Matrix, Geocoding, ...)
    // falls into 'other' — NEVER null, so the 5 category totals always sum to
    // the grand Total shown at the top of the tooltip/chart/legend.
    return 'other';
  };

  // Helper: shorten service user names for display
  const shortUserName = (name) => {
    if (!name) return 'Unknown';
    if (/^Service\s*\(.+\)$/i.test(String(name).trim())) return 'Service';
    return name;
  };

  // Calculate chart data based on date filter and user filter
  const hourlyChartData = useMemo(() => {
    const isAllUsers = !userFilter;

    const addLogToEntry = (entry, log) => {
      const callCount = getApiLogCallCount(log);
      entry.calls += callCount;
      if (isAllUsers && log.user_name) {
        entry[log.user_name] = (entry[log.user_name] || 0) + callCount;
      }
      // Per-user category counts are recorded in BOTH modes — the multi-user
      // tooltip grid reads them, and the single-user chart draws one line
      // per API type from them.
      if (log.user_name) {
        const cat = getLogCategory(log);
        if (cat) entry[`${log.user_name}__${cat}`] = (entry[`${log.user_name}__${cat}`] || 0) + callCount;
      }
    };

    // Single-user mode: default the selected user's 4 category keys on every
    // bucket so the per-type lines are continuous (no gaps for quiet hours).
    const finalize = (entries) => {
      if (!userFilter) return entries;
      return (entries || []).map((e) => {
        const missing = CAT_SERIES.some(({ cat }) => e[`${userFilter}__${cat}`] === undefined);
        if (!missing) return e;
        const out = { ...e };
        CAT_SERIES.forEach(({ cat }) => {
          const k = `${userFilter}__${cat}`;
          if (out[k] === undefined) out[k] = 0;
        });
        return out;
      });
    };

    if (dateFilter === 'hourly') {
      const now = new Date();
      const hourlyMap = {};
      for (let i = 59; i >= 0; i--) {
        const minuteDate = new Date(now.getTime() - i * 60 * 1000);
        const minuteKey = format(minuteDate, 'MMM dd HH:mm');
        hourlyMap[minuteKey] = { hour: format(minuteDate, 'HH:mm'), calls: 0, sortOrder: 59 - i };
        if (isAllUsers) uniqueUsers.forEach((u) => { hourlyMap[minuteKey][u] = 0; });
      }
      filteredLogs.forEach((log) => {
        const minuteKey = format(new Date(log.timestamp), 'MMM dd HH:mm');
        if (hourlyMap[minuteKey]) addLogToEntry(hourlyMap[minuteKey], log);
      });
      return finalize(Object.values(hourlyMap).sort((a, b) => a.sortOrder - b.sortOrder));

    } else if (dateFilter === 'today') {
      const todayStr = format(new Date(), 'yyyy-MM-dd');
      const hourlyMap = {};
      for (let i = 0; i < 24; i++) {
        const hourKey = `${String(i).padStart(2, '0')}:00`;
        hourlyMap[hourKey] = { hour: hourKey, calls: 0, sortOrder: i };
        if (isAllUsers) uniqueUsers.forEach((u) => { hourlyMap[hourKey][u] = 0; });
      }
      filteredLogs.forEach((log) => {
        const logDate = new Date(log.timestamp);
        if (format(logDate, 'yyyy-MM-dd') !== todayStr) return;
        const hourKey = format(logDate, 'HH:00');
        if (hourlyMap[hourKey]) addLogToEntry(hourlyMap[hourKey], log);
      });
      return finalize(Object.values(hourlyMap).sort((a, b) => a.sortOrder - b.sortOrder));

    } else if (dateFilter === 'yesterday') {
      const targetDateStr = format(subDays(new Date(), 1), 'yyyy-MM-dd');
      const hourlyMap = {};
      for (let i = 0; i < 24; i++) {
        const hourKey = `${String(i).padStart(2, '0')}:00`;
        hourlyMap[hourKey] = { hour: hourKey, calls: 0 };
        if (isAllUsers) uniqueUsers.forEach((u) => { hourlyMap[hourKey][u] = 0; });
      }
      filteredLogs.forEach((log) => {
        if (format(new Date(log.timestamp), 'yyyy-MM-dd') !== targetDateStr) return;
        const logHour = format(new Date(log.timestamp), 'HH:00');
        if (hourlyMap[logHour]) addLogToEntry(hourlyMap[logHour], log);
      });
      return finalize(Object.values(hourlyMap));

    } else if (dateFilter === 'week' || dateFilter === 'month30' || dateFilter === 'month60' || dateFilter === 'month90') {
      const days = dateFilter === 'week' ? 7 : dateFilter === 'month30' ? 30 : dateFilter === 'month60' ? 60 : 90;
      const dailyMap = {};
      for (let d = days - 1; d >= 0; d--) {
        const day = subDays(new Date(), d);
        const key = format(day, 'yyyy-MM-dd');
        dailyMap[key] = { hour: format(day, 'MMM dd'), calls: 0, sortOrder: days - 1 - d };
        if (isAllUsers) uniqueUsers.forEach((u) => { dailyMap[key][u] = 0; });
      }
      filteredLogs.forEach((log) => {
        const logDate = new Date(log.timestamp);
        const key = format(logDate, 'yyyy-MM-dd');
        if (dailyMap[key]) addLogToEntry(dailyMap[key], log);
      });
      return finalize(Object.values(dailyMap).sort((a, b) => a.sortOrder - b.sortOrder));

    } else {
      const dailyMap = new Map();
      filteredLogs.forEach((log) => {
        const logDate = new Date(log.timestamp);
        const dayKey = format(logDate, 'MMM dd yyyy');
        if (!dailyMap.has(dayKey)) {
          dailyMap.set(dayKey, { hour: format(logDate, 'MMM dd'), calls: 0, sortDate: logDate });
          if (isAllUsers) uniqueUsers.forEach((u) => { dailyMap.get(dayKey)[u] = 0; });
        }
        addLogToEntry(dailyMap.get(dayKey), log);
      });
      return finalize(Array.from(dailyMap.values())
        .sort((a, b) => a.sortDate - b.sortDate)
        .map(({ sortDate, ...rest }) => rest));
    }
  }, [filteredLogs, dateFilter, userFilter, uniqueUsers]);

  // Calculate API type distribution for bar chart
  const apiTypeChartData = useMemo(() => {
    const typeMap = {};
    filteredLogs.forEach((log) => {
      const displayType = getApiLogDisplayType(log);
      typeMap[displayType] = (typeMap[displayType] || 0) + getApiLogCallCount(log);
    });
    return Object.entries(typeMap).map(([name, value]) => ({ name, value }));
  }, [filteredLogs]);

  const clearFilters = () => {
    setDateFilter('hourly');
    setCustomDateStart('');
    setCustomDateEnd('');
    setApiTypeFilter('all');
    setUserFilter('');
  };

  const isMultiDay = ['week', 'month30', 'month60', 'month90'].includes(dateFilter);
  const multiDayInterval = isMultiDay
    ? Math.max(0, Math.ceil((dateFilter === 'week' ? 7 : Number(dateFilter.replace('month', ''))) / 7) - 1)
    : 0;

  // X-axis tick spacing:
  //  - Last Hour: 60 per-minute buckets → show a label every 5 min (skip 4)
  //  - Today / Yesterday: 24 hourly buckets → show every other hour (skip 1)
  //  - Multi-day ranges: thinned by multiDayInterval
  //  - Otherwise: show all (0)
  const xAxisInterval = isMultiDay
    ? multiDayInterval
    : dateFilter === 'hourly'
      ? 4
      : dateFilter === 'today' || dateFilter === 'yesterday'
        ? 1
        : 0;

  useEffect(() => {
    loadLogs();

    // Auto-refresh every 10 seconds to show new API calls in real-time
    const interval = setInterval(() => loadLogs(true), 60000);
    return () => clearInterval(interval);
  }, []);

  // Re-resolves every log's identity fields from AppUser (user_id/user_name),
  // overwriting legacy auth Users.name values. Bounded to 2400 records per
  // invocation — loops until hasMore is false.
  const handleFixUserNames = async () => {
    setIsFixingNames(true);
    try {
      let hasMore = true;
      let guard = 0;
      let totalUpdated = 0;
      while (hasMore && guard < 50) {
        const response = await base44.functions.invoke('backfillGoogleApiLogUsername', { overwrite: true });
        hasMore = response?.has_more === true;
        totalUpdated += response?.updated || 0;
        guard += 1;
      }
      await loadLogs();
      console.log(`[GoogleAPILogViewer] Identity fix complete — ${totalUpdated} records normalized from AppUser`);
    } catch (e) {
      console.warn('[GoogleAPILogViewer] Identity fix failed:', e?.response?.data?.error || e?.message || e);
    } finally {
      setIsFixingNames(false);
    }
  };

  const handleClearLogs = async () => {
    if (!window.confirm('Are you sure you want to clear all maps API logs? This cannot be undone.')) {
      return;
    }

    setIsClearing(true);
    try {
      // Delete all logs one at a time with delays to avoid rate limits
      const allLogs = await base44.entities.GoogleAPILog.filter({});

      for (let i = 0; i < allLogs.length; i++) {
        await base44.entities.GoogleAPILog.delete(allLogs[i].id);
        // Wait 1 second between each delete to respect rate limits
        if (i < allLogs.length - 1) {
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      }

      // Reload logs
      await loadLogs();
      alert('All maps API logs have been cleared.');
    } catch (error) {
      console.error('Failed to clear logs:', error);
      alert('Failed to clear logs: ' + (error.message || 'Please try again.'));
    } finally {
      setIsClearing(false);
    }
  };

  return (
    <Card className="mb-6 h-[calc(100vh-12rem)] max-h-[calc(100vh-12rem)] flex flex-col overflow-hidden">
      <CardHeader className="px-6 py-3 flex flex-col space-y-1.5 shrink-0">
        <div className="flex items-center justify-between flex-wrap gap-4">
          <div>
            <CardTitle className="text-2xl font-bold text-slate-900 dark:text-slate-100">Maps API Usage Log</CardTitle>
            <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
              Real-time monitoring of Google and HERE API usage totals
            </p>
          </div>
          <div className="flex gap-2 flex-wrap items-end">
            <Button
              onClick={() => setShowFilters(!showFilters)}
              variant="outline"
              className="gap-2 md:hidden">
              
              <Filter className="w-4 h-4" />
              Filters
              {(dateFilter !== 'hourly' || apiTypeFilter !== 'all' || userFilter) &&
              <Badge className="ml-1 bg-blue-500 text-white">Active</Badge>
              }
            </Button>
            <div className="hidden md:flex items-end gap-2 flex-wrap">
              <div className="min-w-[170px]">
                <label className="text-xs font-medium text-slate-600 dark:text-slate-400 mb-1 block">Date Range</label>
                <Select value={dateFilter} onValueChange={setDateFilter}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="hourly">Last Hour</SelectItem>
                    <SelectItem value="today">Today</SelectItem>
                    <SelectItem value="yesterday">Yesterday</SelectItem>
                    <SelectItem value="week">Last 7 Days</SelectItem>
                    <SelectItem value="month30">Last 30 Days</SelectItem>
                    <SelectItem value="month60">Last 60 Days</SelectItem>
                    <SelectItem value="month90">Last 90 Days</SelectItem>
                    <SelectItem value="all">All Time</SelectItem>
                    <SelectItem value="custom">Custom Range</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="min-w-[180px]">
                <label className="text-xs font-medium text-slate-600 dark:text-slate-400 mb-1 block">API Type</label>
                <Select value={apiTypeFilter} onValueChange={setApiTypeFilter}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">{withCallTotal('All Types', dropdownGrandTotal)}</SelectItem>
                    {apiTypeOptions.map((type) => (
                      <SelectItem key={type} value={type}>{withCallTotal(type, apiTypeTotals.get(type))}</SelectItem>
                    ))}
                    </SelectContent>
                    </Select>
                    </div>
                    <div className="min-w-[180px]">
                    <label className="text-xs font-medium text-slate-600 dark:text-slate-400 mb-1 block">User</label>
                <Select value={userFilter || 'all'} onValueChange={(v) => setUserFilter(v === 'all' ? '' : v)}>
                  <SelectTrigger>
                    <SelectValue placeholder="All Users" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">{withCallTotal('All Users', dropdownGrandTotal)}</SelectItem>
                    {dropdownUserNames.map((user) =>
                    <SelectItem key={user} value={user}>{withCallTotal(user, userCallTotals.get(user))}</SelectItem>
                    )}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <Button
              onClick={() => loadLogs()}
              disabled={isLoading}
              variant="outline"
              className="gap-2">
              
              <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin' : ''}`} />
              Refresh
            </Button>
            <Button
              onClick={handleFixUserNames}
              disabled={isFixingNames}
              variant="outline"
              className="gap-2">
              <RefreshCw className={`w-4 h-4 ${isFixingNames ? 'animate-spin' : ''}`} />
              {isFixingNames ? 'Fixing…' : 'Fix User Names'}
            </Button>
            <Button
              onClick={handleClearLogs}
              disabled={isClearing || logs.length === 0}
              variant="destructive"
              className="gap-2">
              
              <Trash2 className="w-4 h-4" />
              Clear All
            </Button>
          </div>
        </div>
      </CardHeader>

      <CardContent className="flex flex-col flex-1 min-h-0 overflow-hidden">
        <div className="shrink-0 space-y-6">
          {/* Alerts Banner */}
        {alerts.length > 0 &&
          <div className="mb-6 space-y-2">
            {alerts.map((alert, idx) =>
            <div
              key={idx}
              className={`flex items-center gap-3 p-3 rounded-lg ${
              alert.severity === 'error' ? 'bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800' : 'bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800'}`
              }>
              
                <AlertTriangle className={`w-5 h-5 ${alert.severity === 'error' ? 'text-red-600 dark:text-red-400' : 'text-amber-600 dark:text-amber-400'}`} />
                <span className={`text-sm font-medium ${alert.severity === 'error' ? 'text-red-800 dark:text-red-300' : 'text-amber-800 dark:text-amber-300'}`}>
                  {alert.message}
                </span>
              </div>
            )}
          </div>
          }
        
        {/* Filters Panel */}
        {showFilters &&
          <div className="mb-6 p-4 bg-slate-50 dark:bg-slate-800 rounded-lg border">
            <div className="flex items-center justify-between mb-4">
              <h3 className="font-semibold text-slate-900 dark:text-slate-100">Filters</h3>
              <Button variant="ghost" size="sm" onClick={clearFilters} className="gap-1 text-slate-600 dark:text-slate-400">
                <X className="w-4 h-4" /> Clear All
              </Button>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
              <div>
                <label className="text-xs font-medium text-slate-600 dark:text-slate-400 mb-1 block">Date Range</label>
                <Select value={dateFilter} onValueChange={setDateFilter}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="hourly">Last Hour</SelectItem>
                    <SelectItem value="today">Today</SelectItem>
                    <SelectItem value="yesterday">Yesterday</SelectItem>
                    <SelectItem value="week">Last 7 Days</SelectItem>
                    <SelectItem value="month30">Last 30 Days</SelectItem>
                    <SelectItem value="month60">Last 60 Days</SelectItem>
                    <SelectItem value="month90">Last 90 Days</SelectItem>
                    <SelectItem value="all">All Time</SelectItem>
                    <SelectItem value="custom">Custom Range</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              
              {dateFilter === 'custom' &&
              <>
                  <div>
                    <label className="text-xs font-medium text-slate-600 dark:text-slate-400 mb-1 block">Start Date</label>
                    <Input
                    type="date"
                    value={customDateStart}
                    onChange={(e) => setCustomDateStart(e.target.value)} />
                  
                  </div>
                  <div>
                    <label className="text-xs font-medium text-slate-600 dark:text-slate-400 mb-1 block">End Date</label>
                    <Input
                    type="date"
                    value={customDateEnd}
                    onChange={(e) => setCustomDateEnd(e.target.value)} />
                  
                  </div>
                </>
              }
              
              <div>
                <label className="text-xs font-medium text-slate-600 dark:text-slate-400 mb-1 block">API Type</label>
                <Select value={apiTypeFilter} onValueChange={setApiTypeFilter}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">{withCallTotal('All Types', dropdownGrandTotal)}</SelectItem>
                    {apiTypeOptions.map((type) => (
                      <SelectItem key={type} value={type}>{withCallTotal(type, apiTypeTotals.get(type))}</SelectItem>
                    ))}
                    </SelectContent>
                    </Select>
                    </div>

                    <div>
                    <label className="text-xs font-medium text-slate-600 dark:text-slate-400 mb-1 block">User</label>
                <Select value={userFilter || 'all'} onValueChange={(v) => setUserFilter(v === 'all' ? '' : v)}>
                  <SelectTrigger>
                    <SelectValue placeholder="All Users" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">{withCallTotal('All Users', dropdownGrandTotal)}</SelectItem>
                    {dropdownUserNames.map((user) =>
                    <SelectItem key={user} value={user}>{withCallTotal(user, userCallTotals.get(user))}</SelectItem>
                    )}
                  </SelectContent>
                </Select>
              </div>
            </div>
          </div>
          }
        
        {/* Key Metrics */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-6">
          <div className="bg-slate-50 dark:bg-slate-800 rounded-lg p-4">
            <div className="flex items-center gap-2 text-sm text-slate-600 dark:text-slate-400 mb-1">
              <TrendingUp className="w-4 h-4" />
              Total Calls
            </div>
            <div className="text-2xl font-bold text-slate-900 dark:text-slate-100">{stats.total}</div>
          </div>
          <div className="bg-blue-50 dark:bg-blue-950/40 rounded-lg p-4">
            <div className="flex items-center gap-2 text-sm text-blue-600 dark:text-blue-300 mb-1">
              <Clock className="w-4 h-4" />
              {getDateRangeSummaryLabel(dateFilter)}
            </div>
            <div className="text-2xl font-bold text-blue-900 dark:text-blue-100">{sumApiLogCalls(filteredLogs)}</div>
          </div>
          <div className="bg-green-50 dark:bg-green-950/40 rounded-lg p-4">
            <div className="text-sm text-green-600 dark:text-green-300 mb-1">Filtered Calls</div>
            <div className="text-2xl font-bold text-green-900 dark:text-green-100">{sumApiLogCalls(filteredLogs)}</div>
          </div>
          <div className="bg-purple-50 dark:bg-purple-950/40 rounded-lg p-4">
            <div className="text-sm text-purple-600 dark:text-purple-300 mb-1">Unique Users</div>
            <div className="text-2xl font-bold text-purple-900 dark:text-purple-100">
              {new Set(filteredLogs.map(l => l.user_name).filter(Boolean)).size}
            </div>
          </div>
        </div>
        
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto space-y-4 pr-1">
          {/* Charts */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* Hourly Call Volume */}
          <div className="bg-white dark:bg-slate-900 border rounded-lg p-4">
            <h3 className="font-semibold text-slate-900 dark:text-slate-100 mb-4">
              {dateFilter === 'hourly' ? 'Last Hour Call Volume' :
                dateFilter === 'today' ? 'Today\'s Call Volume' :
                dateFilter === 'yesterday' ? 'Yesterday\'s Call Volume (00:00-23:59)' :
                dateFilter === 'week' ? 'Last 7 Days Call Volume' :
                dateFilter === 'month30' ? 'Last 30 Days Call Volume' :
                dateFilter === 'month60' ? 'Last 60 Days Call Volume' :
                dateFilter === 'month90' ? 'Last 90 Days Call Volume' :
                'Call Volume by Day'}
            </h3>
            <div className="relative">
            <ResponsiveContainer width="100%" height={180}>
              <LineChart data={hourlyChartData}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                <XAxis
                  dataKey="hour"
                  tick={{ fontSize: isMultiDay ? 9 : dateFilter === 'hourly' ? 10 : 11 }}
                  stroke="#64748b"
                  angle={isMultiDay ? -45 : dateFilter === 'hourly' ? -30 : 0}
                  textAnchor={isMultiDay || dateFilter === 'hourly' ? 'end' : 'middle'}
                  interval={xAxisInterval}
                  height={isMultiDay ? 60 : dateFilter === 'hourly' ? 45 : 30} />
                <YAxis tick={{ fontSize: 11 }} stroke="#64748b" />
                <Tooltip
                  wrapperStyle={{ zIndex: 9999, top: 190, left: '50%', transform: 'translateX(-50%)', width: 'max-content', position: 'absolute' }}
                  content={({ active, payload, label }) => {
                    if (!active || !payload || !payload.length) return null;
                    const dataPoint = payload[0]?.payload || {};
                    // Left = has 'driver' role (including admin+driver); Right = dispatchers/stores/service/unrecognized
                    const isDriver = (n) => {
                      const au = userNameToAppUser.get(n);
                      if (!au) return false;
                      return (au.app_roles || []).includes('driver');
                    };
                    const allUserNames = legendDriverNames.filter(n => dataPoint[n] !== undefined);
                    const leftNames = allUserNames.filter(n => isDriver(n));
                    const rightNames = allUserNames.filter(n => !isDriver(n));

                    const colW = 34;
                    // Columns are driven by CAT_SERIES (HERE/GPD/GPA/Tiles/Other) so a
                    // per-user row always sums to that user's Total — no category is
                    // silently dropped from the grid.
                    const gridStyle = { display: 'grid', gridTemplateColumns: `auto ${CAT_SERIES.map(() => `${colW}px`).join(' ')} ${colW}px`, gap: '3px 6px', alignItems: 'center' };
                    const hdrCell = (txt, color, k) => (
                      <span key={k} style={{ fontSize: 10, color: color || '#94a3b8', fontWeight: 700, textAlign: 'center', display: 'block' }}>{txt}</span>
                    );
                    const valCell = (val, color, k) => (
                      <span key={k} style={{ fontSize: 11, fontWeight: 600, color, textAlign: 'center', display: 'block' }}>{val}</span>
                    );
                    const renderBlock = (names) => (
                      <div style={gridStyle}>
                        {/* header */}
                        <span style={{ fontSize: 10, color: '#94a3b8', fontWeight: 700 }}>User</span>
                        {CAT_SERIES.map(({ cat, label }) => hdrCell(label, CAT_COLORS[cat], `h-${cat}`))}
                        {hdrCell('Total','#475569','h-total')}
                        {/* rows */}
                        {names.flatMap((name) => {
                          const color = userColors[legendDriverNames.indexOf(name) % userColors.length];
                          const total = dataPoint[name] || 0;
                          // Flat cells, no React.Fragment wrapper: the builder-bridge dev
                          // tooling injects `data-source-location` onto elements, and
                          // Fragment rejects any prop besides key/children (owner report
                          // Oct 25 20:40). Flat spans keep the CSS grid row intact.
                          return [
                            <span key={`${name}-user`} style={{ color, fontWeight: 500, fontSize: 11, whiteSpace: 'nowrap' }}>{shortUserName(name)}</span>,
                            ...CAT_SERIES.map(({ cat }) => valCell(dataPoint[`${name}__${cat}`] || 0, CAT_COLORS[cat], `${name}-${cat}`)),
                            <span key={`${name}-total`} style={{ fontSize: 11, fontWeight: 700, color: '#0f172a', textAlign: 'center', display: 'block' }}>{total}</span>
                          ];
                        })}
                      </div>
                    );

                    const grandTotal = dataPoint.calls || 0;
                    const hasUsers = leftNames.length > 0 || rightNames.length > 0;

                    // Single-user mode — per-API-type breakdown for this hovered
                    // point, colored to match the chart lines/legend. The
                    // multi-user grid above doesn't apply here since dataPoint[name]
                    // (the per-user total key) is only populated in "All Users" mode.
                    const catBreakdown = userFilter && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        {CAT_SERIES.map(({ cat, label }) => (
                          <div key={cat} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 20 }}>
                            <span style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, fontWeight: 600, color: CAT_COLORS[cat] }}>
                              <span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: '50%', background: CAT_COLORS[cat] }} />
                              {label}
                            </span>
                            <span style={{ fontSize: 11, fontWeight: 700, color: '#0f172a' }}>{dataPoint[`${userFilter}__${cat}`] || 0}</span>
                          </div>
                        ))}
                      </div>
                    );

                    return (
                      <div style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: '8px', padding: '8px 12px', zIndex: 9999, boxShadow: '0 4px 16px rgba(0,0,0,0.12)' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6, gap: 24 }}>
                          <span style={{ fontWeight: 700, fontSize: 12, color: '#0f172a' }}>{label}</span>
                          <span style={{ fontWeight: 600, fontSize: 12, color: '#0f172a' }}>Total: {grandTotal}</span>
                        </div>
                        {userFilter ? catBreakdown : hasUsers && (
                          <div style={{ display: 'flex', gap: 14 }}>
                            {leftNames.length > 0 && renderBlock(leftNames)}
                            {leftNames.length > 0 && rightNames.length > 0 && <div style={{ width: 1, background: '#e2e8f0', flexShrink: 0 }} />}
                            {rightNames.length > 0 && renderBlock(rightNames)}
                          </div>
                        )}
                      </div>
                    );
                  }}
                />
                {/* One line per user */}
                {uniqueUsers.length > 1 ? (
                  <>
                    <Line type="monotone" dataKey="calls" name="Total" stroke="#1e293b" strokeWidth={3} strokeDasharray="5 5" dot={false} />
                    {/* Iterate legendDriverNames (not uniqueUsers) — the legend below assigns
                        colors by THIS order (sort_order-based), while uniqueUsers is a plain
                        alphabetical sort of the same names. Using uniqueUsers here made line
                        colors drift out of sync with the legend whenever the two orderings
                        differed. */}
                    {legendDriverNames.slice(0, 10).map((user, idx) => (
                      <Line
                        key={user}
                        type="monotone"
                        dataKey={user}
                        name={user}
                        stroke={userColors[idx % userColors.length]}
                        strokeWidth={2}
                        dot={false} />
                    ))}
                  </>
                ) : userFilter ? (
                  <>
                    {/* Individual user selected — one line per API type,
                        colored to match the tooltip grid and legend. */}
                    <Line type="monotone" dataKey="calls" name="Total" stroke="#1e293b" strokeWidth={3} strokeDasharray="5 5" dot={false} />
                    {CAT_SERIES.map(({ cat, label }) => (
                      <Line
                        key={cat}
                        type="monotone"
                        dataKey={`${userFilter}__${cat}`}
                        name={label}
                        stroke={CAT_COLORS[cat]}
                        strokeWidth={2}
                        dot={false} />
                    ))}
                  </>
                ) : (
                  <Line type="monotone" dataKey="calls" stroke="#3b82f6" strokeWidth={2} dot={false} />
                )}
              </LineChart>
            </ResponsiveContainer>
            </div>{/* end relative wrapper */}

            {/* Legend — below the chart and X-axis */}
            {(legendDriverNames.length > 0 || storeLegendRows.length > 0) && (() => {
              const isDriver = (n) => {
                const au = userNameToAppUser.get(n);
                if (!au) return false;
                return (au.app_roles || []).includes('driver');
              };
              const row1 = legendDriverNames.filter(n => isDriver(n));
              const row2 = legendDriverNames.filter(n => !isDriver(n));
              const renderItem = (name) => {
                const idx = legendDriverNames.indexOf(name);
                const count = userCallCounts.get(name) || 0;
                return (
                  <div key={name} className="flex items-center gap-1.5 min-w-0">
                    <span className="block h-0.5 w-5 flex-shrink-0 rounded-full" style={{ background: userColors[idx % userColors.length] }} />
                    <span className="truncate">{shortUserName(name)} <span className="text-slate-400 dark:text-slate-500">({count})</span></span>
                  </div>
                );
              };
              // Single-user mode — legend mirrors the per-API-type chart lines
              const catCounts = { here: 0, gpd: 0, gpa: 0, tiles: 0, other: 0 };
              filteredLogs.forEach((log) => {
                const cat = getLogCategory(log);
                if (cat) catCounts[cat] += getApiLogCallCount(log);
              });
              const renderCatItem = ({ cat, label }) => (
                <div key={cat} className="flex items-center gap-1.5 min-w-0">
                  <span className="block h-0.5 w-5 flex-shrink-0 rounded-full" style={{ background: CAT_COLORS[cat] }} />
                  <span className="truncate">{label} <span className="text-slate-400 dark:text-slate-500">({catCounts[cat]})</span></span>
                </div>
              );
              const renderStoreItem = (name) => {
                const count = storeCallCounts.get(name) || 0;
                return (
                  <div key={`store-${name}`} className="flex items-center gap-1.5 min-w-0">
                    <span className="block h-0.5 w-5 flex-shrink-0 rounded-full bg-slate-400" />
                    <span className="truncate">{name} <span className="text-slate-400 dark:text-slate-500">({count})</span></span>
                  </div>
                );
              };
              return (
                <div className="mt-2 space-y-1 text-xs text-slate-600 dark:text-slate-400">
                  {userFilter ? (
                    <div className="flex flex-wrap gap-x-4 gap-y-1">{CAT_SERIES.map(renderCatItem)}</div>
                  ) : (
                    <>
                      {row1.length > 0 && <div className="flex flex-wrap gap-x-4 gap-y-1">{row1.map(renderItem)}</div>}
                      {row2.length > 0 && <div className="flex flex-wrap gap-x-4 gap-y-1">{row2.map(renderItem)}</div>}
                    </>
                  )}
                  {storeLegendRows.map((row, rIdx) => (
                    <div key={`store-row-${rIdx}`} className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-6 gap-x-4 gap-y-1">
                      {row.map(renderStoreItem)}
                    </div>
                  ))}
                </div>
              );
            })()}

          </div>
          
          {/* API Type Distribution */}
          <div className="bg-white dark:bg-slate-900 border rounded-lg p-4">
            <h3 className="font-semibold text-slate-900 dark:text-slate-100 mb-4">Calls by API Type</h3>
            <ResponsiveContainer width="100%" height={200}>
              <BarChart data={apiTypeChartData}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                <XAxis dataKey="name" tick={{ fontSize: 10 }} stroke="#64748b" angle={-20} textAnchor="end" height={60} />
                <YAxis tick={{ fontSize: 11 }} stroke="#64748b" />
                <Tooltip
                    contentStyle={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: '8px' }} />
                  
                <Bar dataKey="value" fill="#8b5cf6" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
        
        {/* API Type Breakdown */}
        <div className="flex flex-wrap gap-2 mb-6">
          {apiTypeChartData.map(({ name, value }) =>
            <Badge key={name} className={`${apiTypeColors[name] || 'bg-gray-100 dark:bg-slate-800 text-gray-800 dark:text-slate-200'} px-3 py-1`}>
              {name}: {value}
            </Badge>
            )}
        </div>

        {/* Logs Table */}
        {isLoading ?
          <div className="text-center py-8 text-slate-500 dark:text-slate-400">
            <RefreshCw className="w-6 h-6 animate-spin mx-auto mb-2" />
            Loading logs...
          </div> :
          filteredLogs.length === 0 ?
          <div className="text-center py-8 text-slate-500 dark:text-slate-400">
            {logs.length === 0 ? 'No API calls logged yet.' : 'No logs match the current filters.'}
          </div> :

          <div className="border rounded-lg overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead className="bg-slate-50 dark:bg-slate-800 sticky top-0">
                  <tr>
                    <th className="text-left p-3 text-sm font-semibold text-slate-700 dark:text-slate-300">Timestamp</th>
                    <th className="text-left p-3 text-sm font-semibold text-slate-700 dark:text-slate-300">API Type</th>
                    <th className="text-left p-3 text-sm font-semibold text-slate-700 dark:text-slate-300">Purpose</th>
                    <th className="text-left p-3 text-sm font-semibold text-slate-700 dark:text-slate-300">Function</th>
                    <th className="text-left p-3 text-sm font-semibold text-slate-700 dark:text-slate-300">User</th>
                    <th className="text-left p-3 text-sm font-semibold text-slate-700 dark:text-slate-300">Stop Order</th>
                    <th className="text-left p-3 text-sm font-semibold text-slate-700 dark:text-slate-300">Details</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredLogs.map((log, index) => {
                    const displayType = getApiLogDisplayType(log);
                    const provider = getApiLogProvider(log);
                    const Icon = apiTypeIcons[displayType] || MapPin;
                    return (
                      <tr key={log.id} className={index % 2 === 0 ? 'bg-white dark:bg-slate-900' : 'bg-slate-50 dark:bg-slate-800'}>
                        <td className="p-3 text-sm text-slate-700 dark:text-slate-300">
                          {format(new Date(log.timestamp), 'MMM dd, yyyy HH:mm:ss')}
                        </td>
                        <td className="p-3">
                          <Badge className={`${apiTypeColors[displayType] || 'bg-gray-100 dark:bg-slate-800 text-gray-800 dark:text-slate-200'} gap-1`}>
                            <Icon className="w-3 h-3" />
                            {displayType}
                          </Badge>
                        </td>
                        <td className="p-3 text-sm text-slate-700 dark:text-slate-300 max-w-xs truncate" title={log.purpose}>
                          {log.purpose}
                        </td>
                        <td className="p-3 text-xs text-slate-500 dark:text-slate-400 font-mono">
                          {log.function_name}
                        </td>
                        <td className="p-3 text-sm text-slate-700 dark:text-slate-300">
                          {renderUserName(log)}
                        </td>
                        <td className="p-3 text-sm text-slate-700 dark:text-slate-300">
                          <div className="flex items-center gap-2">
                            {renderStopOrderValue(log)}
                          </div>
                        </td>
                        <td className="p-3 text-xs text-slate-600 dark:text-slate-400">
                          <div>Provider: {provider === 'here' ? 'HERE' : 'Google'}</div>
                          <div>Calls: {getApiLogCallCount(log)}{typeof log.metadata?.stops_count === 'number' ? ` Stops: ${log.metadata.stops_count}` : ''}</div>
                        </td>
                      </tr>);

                  })}
                </tbody>
              </table>
            </div>
          </div>
          }

          {filteredLogs.length > 0 &&
          <div className="text-sm text-slate-500 dark:text-slate-400 text-center pb-1">
              Showing {filteredLogs.length} log entries totaling {sumApiLogCalls(filteredLogs)} API calls
            </div>
          }
        </div>
      </CardContent>
    </Card>);

}