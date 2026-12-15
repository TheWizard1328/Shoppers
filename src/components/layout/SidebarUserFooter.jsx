import { TEMP_MONITORING_DISABLED } from '@/components/utils/tempFeatureFlag';
import React, { useEffect, useState, useCallback, useRef } from 'react';
import { getAppSettingRows } from '@/components/utils/appSettingsCache';
import { Button } from '@/components/ui/button';
import { Phone, MessageCircle, QrCode, Thermometer, MapPin, ChevronDown, LogOut, CalendarDays } from 'lucide-react';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog';

// Consolidated into geoUtils — identical math, single source of truth.
import { haversineMeters } from '@/components/utils/geoUtils';

function getDriverDistToStore(driver, stores, dispatcherStoreIds) {
  const driverLat = driver.current_latitude ?? driver.home_latitude;
  const driverLng = driver.current_longitude ?? driver.home_longitude;
  if (!driverLat || !driverLng) return null;
  const originStores = dispatcherStoreIds?.length ?
  stores.filter((s) => dispatcherStoreIds.includes(s?.id) && s?.latitude && s?.longitude) :
  stores.filter((s) => s?.latitude && s?.longitude);
  if (!originStores.length) return null;
  let minDist = Infinity;
  originStores.forEach((s) => {
    const d = haversineMeters(s.latitude, s.longitude, driverLat, driverLng);
    if (d < minDist) minDist = d;
  });
  return minDist === Infinity ? null : minDist < 1000 ? `${Math.round(minDist)}m` : `${(minDist / 1000).toFixed(1)}km`;
}
import { formatRoles, isAppOwner } from '@/components/utils/userRoles';
import { getDriverDisplayName } from '@/components/utils/driverUtils';
import { formatPhoneNumber } from '@/components/utils/phoneFormatter';
import { globalFilters } from '@/components/utils/globalFilters';
import { User } from '@/api/entities';
import { canShowExportRoute, getUserAvatarGradient } from '@/components/layout/sidebarUserUtils';
import { base44 } from '@/api/base44Client';
import { useAuth } from '@/lib/AuthContext';
import { isCapacitorNativeApp } from '@/components/utils/locationProviders/capacitorRuntime';
import TestAsDispatcherDialog from '@/components/layout/TestAsDispatcherDialog';
import { getEnvironmentLabel } from '@/components/utils/envUtils';
import { loadStatHolidays, isStatHoliday, getStatHoliday } from '@/components/utils/statHolidayResolver';

// ── Fridge temp settings cache (loaded once from AppSettings) ─────────────
let _fridgeCfgCache = null;
async function loadFridgeCfg() {
  if (_fridgeCfgCache) return _fridgeCfgCache;
  try {
    const s = await getAppSettingRows('refresh_intervals');
    const ft = s?.[0]?.setting_value?.fridge_temp_settings;
    _fridgeCfgCache = {
      safe_min: typeof ft?.safe_min === 'number' ? ft.safe_min : 2,
      safe_max: typeof ft?.safe_max === 'number' ? ft.safe_max : 6,
      danger_buffer: typeof ft?.danger_buffer === 'number' ? ft.danger_buffer : 2
    };
  } catch (_) {
    _fridgeCfgCache = { safe_min: 2, safe_max: 6, danger_buffer: 2 };
  }
  return _fridgeCfgCache;
}

// ── Local timestamp helper ─────────────────────────────────────────────────
// All stored timestamps are local ISO strings (YYYY-MM-DDTHH:MM:SS, no Z).
// new Date('2026-06-11T08:30:00') is parsed as LOCAL time by JS — correct.
// We format with toLocaleTimeString to always display in the browser's local zone.
function fmtLocalTime(ts, opts = { hour: '2-digit', minute: '2-digit' }) {
  if (!ts) return null;
  try {
    // Ensure we never accidentally parse a UTC string as local by stripping Z if present
    const clean = String(ts).replace('Z', '').replace('+00:00', '');
    return new Date(clean).toLocaleTimeString([], opts);
  } catch (_) {return ts;}
}

// ── Dispatcher inline temp badge — LIVE / last reading ────────────────────
// Shows while fridge items are still in_transit.
// Polls RxTempLogs every 60s; instant update via fridgeTempRecorded event.
function DispatcherTempBadge({ driverId, selectedDateStr }) {
  const [reading, setReading] = useState(null);
  const pollRef = useRef(null);

  const load = useCallback(async () => {
    if (!driverId || !selectedDateStr) return;
    try {
      let latest = null;
      try {
        const { offlineDB } = await import('@/components/utils/offlineDatabase');
        const all = await offlineDB.getAll(offlineDB.STORES.RX_TEMP_LOGS);
        const log = (all || []).find((l) => l?.driver_id === driverId && l?.delivery_date === selectedDateStr);
        if (log) latest = log.latest_reading || null;
      } catch (_) {}
      if (!latest) {
        const logs = await base44.entities.RxTempLogs.filter({ driver_id: driverId, delivery_date: selectedDateStr });
        latest = logs?.[0]?.latest_reading || null;
      }
      setReading(latest);
    } catch (_) {}
  }, [driverId, selectedDateStr]);

  useEffect(() => {
    load();
    pollRef.current = setInterval(load, 60000);
    return () => clearInterval(pollRef.current);
  }, [load]);

  const [dispCfg, setDispCfg] = useState({ safe_min: 2, safe_max: 6, danger_buffer: 2 });

  useEffect(() => {loadFridgeCfg().then(setDispCfg).catch(() => {});}, []);

  useEffect(() => {
    const handler = (e) => {
      const { temperature, timestamp, driverId: eid } = e.detail || {};
      if (eid !== driverId) return;
      setReading({ temperature_celsius: temperature, timestamp });
    };
    window.addEventListener('fridgeTempRecorded', handler);
    return () => window.removeEventListener('fridgeTempRecorded', handler);
  }, [driverId]);

  if (!reading?.temperature_celsius) return null;

  const t = reading.temperature_celsius;
  const isOut = t < dispCfg.safe_min - dispCfg.danger_buffer || t > dispCfg.safe_max + dispCfg.danger_buffer;
  const ts = fmtLocalTime(reading.timestamp);

  return (
    <span
      title={ts ? `Last reading: ${ts}` : undefined}
      className={`flex items-center gap-0.5 text-[10px] font-bold px-1.5 py-0.5 rounded-full flex-shrink-0 cursor-default ${
      isOut ? 'bg-red-100 text-red-600' : 'bg-cyan-100 text-cyan-700'}`
      }>
      
      <Thermometer className="w-2.5 h-2.5" />
      {t}°C
    </span>);

}

// ── Dispatcher avg temp badge — COMPLETED route ────────────────────────────
// Shown once all fridge items for a driver+date are completed/failed.
// Window: pickup actual_delivery_time → last fridge delivery actual_delivery_time.
// Averages all temperature_readings within that window from RxTempLogs.
function DispatcherAvgTempBadge({ driverId, selectedDateStr, fridgeDeliveries, storeId }) {
  const [avgData, setAvgData] = useState(null); // { avg, count, windowStart, windowEnd, isOut }
  const loadedRef = useRef(false);

  useEffect(() => {
    if (loadedRef.current) return;
    (async () => {
      try {
        // Get the full RxTempLogs record for this driver+date
        let logRecord = null;
        try {
          const { offlineDB } = await import('@/components/utils/offlineDatabase');
          const all = await offlineDB.getAll(offlineDB.STORES.RX_TEMP_LOGS);
          logRecord = (all || []).find((l) => l?.driver_id === driverId && l?.delivery_date === selectedDateStr) || null;
        } catch (_) {}
        if (!logRecord) {
          const logs = await base44.entities.RxTempLogs.filter({ driver_id: driverId, delivery_date: selectedDateStr });
          logRecord = logs?.[0] || null;
        }
        if (!logRecord) return;

        const allReadings = Array.isArray(logRecord.temperature_readings) ? logRecord.temperature_readings : [];
        if (!allReadings.length) return;

        // Determine fridge window:
        // Window START = earliest actual_delivery_time among pickup records for this store
        //   (pickup = patient_id is empty/null AND is linked to store via store_id)
        // Window END   = latest actual_delivery_time among completed fridge deliveries
        //   (patient_id non-empty, fridge_item true, status completed/failed)
        const driverFridgeDeliveries = fridgeDeliveries.filter(
          (d) => d?.driver_id === driverId && d?.delivery_date === selectedDateStr && d?.store_id === storeId
        );

        // Pickups = no patient_id (or patient_id empty), fridge_item true
        const pickups = driverFridgeDeliveries.filter(
          (d) => !d?.patient_id && d?.actual_delivery_time
        );
        // Deliveries = have patient_id, fridge_item true, completed/failed
        const drops = driverFridgeDeliveries.filter(
          (d) => d?.patient_id && d?.fridge_item && ['completed', 'failed'].includes(d?.status) && d?.actual_delivery_time
        );

        if (!drops.length) return; // no completed drops yet

        // Parse timestamps (local ISO — no Z)
        const parseLocal = (ts) => ts ? new Date(String(ts).replace('Z', '').replace('+00:00', '')) : null;

        const pickupTimes = pickups.map((d) => parseLocal(d.actual_delivery_time)).filter(Boolean);
        const dropTimes = drops.map((d) => parseLocal(d.actual_delivery_time)).filter(Boolean);

        const windowStart = pickupTimes.length ? new Date(Math.min(...pickupTimes)) : new Date(Math.min(...dropTimes));
        const windowEnd = new Date(Math.max(...dropTimes));

        // Filter readings within window
        const inWindow = allReadings.filter((r) => {
          if (!r?.timestamp || r.temperature_celsius == null) return false;
          const t = parseLocal(r.timestamp);
          return t && t >= windowStart && t <= windowEnd;
        });

        if (!inWindow.length) {
          // Fallback: avg over all readings for the day
          const allTemps = allReadings.map((r) => r.temperature_celsius).filter((v) => v != null);
          if (!allTemps.length) return;
          const avg = +(allTemps.reduce((a, b) => a + b, 0) / allTemps.length).toFixed(1);
          const cfg1 = await loadFridgeCfg();
          setAvgData({ avg, count: allTemps.length, windowStart: null, windowEnd: null, isOut: avg < cfg1.safe_min || avg > cfg1.safe_max });
          return;
        }

        const temps = inWindow.map((r) => r.temperature_celsius);
        const avg = +(temps.reduce((a, b) => a + b, 0) / temps.length).toFixed(1);
        setAvgData({
          avg,
          count: temps.length,
          windowStart,
          windowEnd,
          isOut: avg < (await loadFridgeCfg()).safe_min || avg > (await loadFridgeCfg()).safe_max
        });
        loadedRef.current = true;
      } catch (_) {}
    })();
  }, [driverId, selectedDateStr, fridgeDeliveries, storeId]);

  if (!avgData) return null;

  const { avg, count, windowStart, windowEnd, isOut } = avgData;
  // windowStart/End are Date objects — use toLocaleTimeString directly (already local)
  const startStr = windowStart ? windowStart.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : null;
  const endStr = windowEnd ? windowEnd.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : null;
  const tooltip = [
  `Avg cooler temp over ${count} readings`,
  startStr && endStr ? `${startStr} → ${endStr}` : null].
  filter(Boolean).join('\n');

  return (
    <span
      title={tooltip}
      className={`flex items-center gap-0.5 text-[10px] font-bold px-1.5 py-0.5 rounded-full flex-shrink-0 cursor-default ${
      isOut ? 'bg-red-100 text-red-600' : 'bg-emerald-100 text-emerald-700'}`
      }>
      
      <Thermometer className="w-2.5 h-2.5" />
      ⌀{avg}°C
    </span>);

}

function getSlotKeysForDate(dateStr) {
  const d = dateStr ? new Date(dateStr + 'T00:00:00') : new Date();
  const dow = d.getDay();
  if (dow === 0) return ['sunday_am', 'sunday_pm'];
  if (dow === 6) return ['saturday_am', 'saturday_pm'];
  return ['weekday_am', 'weekday_pm'];
}

function getDefaultDriverIdForSlot(store, slotKey) {
  const map = {
    weekday_am: store.weekday_am_driver_id,
    weekday_pm: store.weekday_pm_driver_id,
    saturday_am: store.saturday_am_driver_id,
    saturday_pm: store.saturday_pm_driver_id,
    sunday_am: store.sunday_am_driver_id,
    sunday_pm: store.sunday_pm_driver_id
  };
  return map[slotKey] || null;
}

// Returns the scheduled driver id for a store on the selected date, honoring
// stat holidays: on a stat holiday a store uses stat_holiday_driver_id only
// when stat_holiday_enabled is set — otherwise no default driver is scheduled
// (mirrors resolvePatientDriverAssignment in deliveryPatientSelectionHelpers).
function getScheduledDriverIdForStore(store, slotKeys, todayOverrides, todayStr, storeId, isStatHolidayDate) {
  if (isStatHolidayDate) {
    return (store.stat_holiday_enabled && store.stat_holiday_driver_id) ? store.stat_holiday_driver_id : null;
  }
  let scheduledId = null;
  slotKeys.forEach((slotKey) => {
    if (!store[`${slotKey}_enabled`]) return;
    const override = todayOverrides?.find(
      (o) => o.date === todayStr && o.slot_key === slotKey && o.store_id === storeId
    );
    const driverId = override ? override.driver_id : getDefaultDriverIdForSlot(store, slotKey);
    if (driverId) scheduledId = driverId;
  });
  return scheduledId;
}

function buildScheduledDrivers(currentUser, stores, appUsers, todayOverrides, deliveries, selectedDateStr, statHolidays) {
  if (!currentUser?.app_roles?.includes('dispatcher')) return [];
  const dispatcherStoreIds = currentUser.store_ids || [];
  if (!dispatcherStoreIds.length) return [];

  const todayStr = selectedDateStr || (() => {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  })();
  const slotKeys = getSlotKeysForDate(todayStr);
  const isStatHolidayDate = isStatHoliday(todayStr, statHolidays);
  const driverMap = new Map();

  const assignedDriverIds = new Set(
    (deliveries || []).
    filter((d) => d?.delivery_date === todayStr && dispatcherStoreIds.includes(d?.store_id) && d?.driver_id).
    map((d) => d.driver_id)
  );

  const scheduledDriverIds = new Set();
  dispatcherStoreIds.forEach((storeId) => {
    const store = stores?.find((s) => s.id === storeId);
    if (!store) return;
    const driverId = getScheduledDriverIdForStore(store, slotKeys, todayOverrides, todayStr, storeId, isStatHolidayDate);
    if (driverId) scheduledDriverIds.add(driverId);
  });

  const allRelevantDriverIds = new Set([...assignedDriverIds, ...scheduledDriverIds]);

  allRelevantDriverIds.forEach((driverId) => {
    const driver = appUsers?.find((u) => u.user_id === driverId || u.id === driverId);
    if (!driver) return;
    if (driver.status !== 'active') return;

    const key = driver.user_id || driver.id;
    if (driverMap.has(key)) return;

    const slots = [];
    dispatcherStoreIds.forEach((storeId) => {
      const store = stores?.find((s) => s.id === storeId);
      if (!store) return;
      if (isStatHolidayDate) {
        if (store.stat_holiday_enabled && store.stat_holiday_driver_id === driverId) {
          slots.push({ storeName: store.name, slotKey: 'stat_holiday' });
        }
      } else {
        slotKeys.forEach((slotKey) => {
          if (!store[`${slotKey}_enabled`]) return;
          const override = todayOverrides?.find(
            (o) => o.date === todayStr && o.slot_key === slotKey && o.store_id === storeId
          );
          const sid = override ? override.driver_id : getDefaultDriverIdForSlot(store, slotKey);
          if (sid === driverId) slots.push({ storeName: store.name, slotKey });
        });
      }
    });

    const driverDeliveries = (deliveries || []).filter(
      (d) => d?.delivery_date === todayStr && d?.driver_id === driverId && dispatcherStoreIds.includes(d?.store_id)
    );
    const deliveryCount = driverDeliveries.filter((d) => d?.delivery_id && !d.delivery_id.startsWith('BIK') && d?.patient_id).length;
    const routeStarted = driverDeliveries.some((d) => ['completed', 'failed', 'cancelled'].includes(d?.status));

    driverMap.set(key, { driver, slots, deliveryCount, isAssigned: assignedDriverIds.has(driverId), routeStarted });
  });

  const slotOrder = (slots) => {
    const first = slots?.[0]?.slotKey || '';
    if (first === 'stat_holiday') return 2;
    return first.endsWith('_am') ? 0 : first.endsWith('_pm') ? 1 : 2;
  };
  return Array.from(driverMap.values()).sort((a, b) => {
    const amPmDiff = slotOrder(a.slots) - slotOrder(b.slots);
    if (amPmDiff !== 0) return amPmDiff;
    return (a.driver.user_name || '').localeCompare(b.driver.user_name || '');
  });
}

export default function SidebarUserFooter({
  currentUser,
  users,
  appUsers,
  unreadMessageCount = 0,
  onOpenMessaging,
  onOpenInviteQR,
  onOpenDriverChat,
  stores,
  filteredDeliveries,
  onCloseSidebar
}) {
  const [selectedDriverId, setSelectedDriverId] = useState(() => globalFilters.getSelectedDriverId() || 'all');
  const [selectedDateStr, setSelectedDateStr] = useState(() => globalFilters.getSelectedDate());

  // Local today string (YYYY-MM-DD) — used to decide live vs avg badge
  const localTodayStr = (() => {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  })();
  const isSelectedDateToday = !selectedDateStr || selectedDateStr === localTodayStr;
  const [todayOverrides, setTodayOverrides] = useState([]);
  const [statHolidays, setStatHolidays] = useState([]);
  const [driversExpanded, setDriversExpanded] = useState(false);
  const selectedDateHoliday = getStatHoliday(selectedDateStr, statHolidays);
  const isSelectedDateStatHoliday = !!selectedDateHoliday;
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);
  const [testAsOpen, setTestAsOpen] = useState(false);
  // App Owner "Test as Dispatcher" entry — avatar tap (also re-opens while active)
  const canOpenTestDialog = isAppOwner(currentUser) || !!currentUser?.__testModeActive;
  const { logout: authLogout } = useAuth();
  const driversExpandedAtRef = useRef(null);

  // Auto-collapse the drivers list after 2 minutes of being expanded (same as stop cards)
  useEffect(() => {
    if (!driversExpanded) {driversExpandedAtRef.current = null;return;}
    driversExpandedAtRef.current = Date.now();
    const timer = setTimeout(() => setDriversExpanded(false), 120000);
    return () => clearTimeout(timer);
  }, [driversExpanded]);

  useEffect(() => {
    const unsubscribe = globalFilters.subscribe(() => {
      setSelectedDriverId(globalFilters.getSelectedDriverId() || 'all');
      setSelectedDateStr(globalFilters.getSelectedDate());
    });
    return unsubscribe;
  }, []);

  // Overrides + stat holidays for the SCHEDULED-DRIVER section (owner report
  // Oct 23 2026: sidebar could show a stale/incorrect scheduled driver):
  //  - fetch for the SELECTED date (was: fetched once per mount for the real
  //    calendar day, so browsing another date showed no overrides at all);
  //  - refetch when the selected date changes (globalFilters subscription
  //    above keeps selectedDateStr current);
  //  - subscribe to DriverScheduleOverride WS events so live schedule edits
  //    from the DriverScheduleCalendar reflect in the sidebar immediately.
  useEffect(() => {
    if (!currentUser?.app_roles?.includes('dispatcher')) return;
    const dateStr = selectedDateStr || (() => {
      const d = new Date();
      const _p = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${_p(d.getMonth() + 1)}-${_p(d.getDate())}`;
    })();
    let alive = true;
    base44.entities.DriverScheduleOverride.filter({ date: dateStr }).
    then((rows) => { if (alive) setTodayOverrides(rows || []); }).
    catch(() => {});
    const unsub = base44.entities.DriverScheduleOverride.subscribe(() => {
      base44.entities.DriverScheduleOverride.filter({ date: dateStr }).
      then((rows) => { if (alive) setTodayOverrides(rows || []); }).
      catch(() => {});
    });
    // Stat holidays are cached module-side; load once so the scheduled-driver
    // list can suppress normal slot drivers on holidays (stat_holiday_driver_id).
    loadStatHolidays().then(setStatHolidays).catch(() => {});
    return () => { alive = false; try { unsub && unsub(); } catch {} };
  }, [currentUser, selectedDateStr]);

  if (!currentUser) {
    return (
      <div className="border-t px-3 py-2 flex-shrink-0 bg-surface border-surface">
        <div className="space-y-2">
          <div className="text-sm text-slate-500 dark:text-slate-400 mb-2">Not logged in</div>
          <Button
            onClick={async () => {
              try {
                sessionStorage.clear();
                const currentUrl = window.location.origin + window.location.pathname;
                await User.loginWithRedirect(currentUrl);
              } catch (error) {
                console.error('Login failed:', error);
                window.location.href = '/';
              }
            }}
            className="w-full gap-2 bg-emerald-500 hover:bg-emerald-600">
            Log In
          </Button>
        </div>
      </div>);
  }

  const selectedDate = selectedDateStr ? new Date(selectedDateStr + 'T00:00:00') : new Date();

  const scheduledDrivers = buildScheduledDrivers(currentUser, stores, appUsers, todayOverrides, filteredDeliveries, selectedDateStr, statHolidays);

  // All other drivers in the city not already shown in scheduledDrivers
  // Only show drivers assigned to the same city_ids as the dispatcher's stores
  const dispatcherCityIds = new Set(
    (stores || []).filter((s) => (currentUser.store_ids || []).includes(s.id)).map((s) => s.city_id).filter(Boolean)
  );
  const scheduledDriverIdSet = new Set(scheduledDrivers.map(({ driver }) => driver.user_id || driver.id));
  const otherCityDrivers = (appUsers || []).filter((u) => {
    if (u?.status !== 'active') return false;
    if (!Array.isArray(u.app_roles) || !u.app_roles.includes('driver')) return false;
    if (!u.user_name) return false;
    if (scheduledDriverIdSet.has(u.user_id) || scheduledDriverIdSet.has(u.id)) return false;
    // Must share at least one city with the dispatcher's stores
    const driverCities = Array.isArray(u.city_ids) ? u.city_ids : u.city_id ? [u.city_id] : [];
    return driverCities.some((cid) => dispatcherCityIds.has(cid));
  });

  return (
    <div className="px-2 flex-shrink-0 border-t py-2 bg-surface border-surface">
      <div>

        {currentUser?.app_roles?.includes('dispatcher') && (scheduledDrivers.length > 0 || otherCityDrivers.length > 0) &&
        <div className="pr-2 pl-2">
            <button
            className="flex items-center justify-between w-full group"
            onClick={() => setDriversExpanded((v) => !v)}>
            
              <div className="flex items-center gap-1.5 min-w-0">
                <p className="text-[10px] font-semibold uppercase tracking-wide" style={{ color: 'var(--text-slate-400)' }}>
                  Drivers: {scheduledDrivers.length} / {scheduledDrivers.length + otherCityDrivers.length}
                </p>
                {isSelectedDateStatHoliday &&
                  <span className="text-[9px] font-semibold px-1.5 py-0 rounded-full bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300 flex-shrink-0 truncate" title={selectedDateHoliday.holiday_name}>
                    🎓 {selectedDateHoliday.holiday_name}
                  </span>
                }
              </div>
              <span className="flex items-center gap-0 text-[10px] text-slate-400 dark:text-slate-400 font-medium">
                {driversExpanded ? 'Less' : 'More'}<ChevronDown className={`w-3.5 h-3.5 transition-transform ${driversExpanded ? '' : '-rotate-90'}`} />
              </span>
            </button>
            {/* Render a single scheduled driver card — used for both always-visible and collapsed sections */}
            {(() => {
            const renderDriverCard = ({ driver, deliveryCount, isAssigned, routeStarted }) => {
              const driverId = driver.user_id || driver.id;
              const dispatcherStoreIds = new Set(currentUser.store_ids || []);
              const driverFridgeDeliveries = (filteredDeliveries || []).filter(
                (d) => d?.driver_id === driverId && d?.delivery_date === selectedDateStr && d?.fridge_item === true && dispatcherStoreIds.has(d?.store_id)
              );
              const hasFridgeInTransit = driverFridgeDeliveries.some((d) => d?.status === 'in_transit');
              const activeStatuses = new Set(['pending', 'in_transit']);
              const allFridgeDone = driverFridgeDeliveries.length > 0 && !driverFridgeDeliveries.some((d) => activeStatuses.has(d?.status));
              const fridgeStoreIds = [...new Set(driverFridgeDeliveries.map((d) => d.store_id).filter(Boolean))];
              const driverName = driver.user_name || 'Driver';
              const initial = driverName.charAt(0).toUpperCase();
              const phone = driver.phone;
              const distToStore = routeStarted ? null : getDriverDistToStore(driver, stores, currentUser.store_ids);
              const isOnDuty = driver.driver_status === 'on_duty' || driver.driver_status === 'online';
              const bgGradient = isAssigned ? 'linear-gradient(135deg, #6366f1, #8b5cf6)' : 'linear-gradient(135deg, #94a3b8, #cbd5e1)';
              return (
                <div key={driver.user_id || driver.id} className="flex flex-col px-2 py-1.5 rounded-xl border cursor-pointer transition-all hover:shadow-sm active:scale-95" style={{ background: isAssigned ? 'linear-gradient(135deg, #eef2ff, #f5f3ff)' : 'var(--bg-slate-50)', borderColor: isAssigned ? '#c7d2fe' : 'var(--border-slate-200)' }} onClick={() => onOpenDriverChat?.(driver)} title={`Message ${driverName}`}>
                    <div className="flex items-center gap-1.5">
                      <div className="w-6 h-6 rounded-full flex items-center justify-center flex-shrink-0 text-white text-[10px] font-bold" style={{ background: bgGradient }}>{initial}</div>
                      <span className="text-xs font-semibold truncate flex-1" style={{ color: 'var(--text-slate-800)' }}>{driverName}</span>
                      {/* TEMP MONITORING KILL SWITCH (Oct 19 2026): sidebar temp badges hidden while disabled. */}
                      {!TEMP_MONITORING_DISABLED && hasFridgeInTransit && <DispatcherTempBadge driverId={driverId} selectedDateStr={selectedDateStr} />}
                      {!TEMP_MONITORING_DISABLED && allFridgeDone && fridgeStoreIds.map((storeId) => <DispatcherAvgTempBadge key={storeId} driverId={driverId} selectedDateStr={selectedDateStr} fridgeDeliveries={driverFridgeDeliveries} storeId={storeId} />)}
                      {isAssigned && deliveryCount > 0 && <span className="font-semibold px-1.5 py-0.5 rounded-full bg-indigo-100 text-indigo-600 flex-shrink-0 text-[12px]">Stops: {deliveryCount}</span>}
                      {!isAssigned && <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-400 dark:text-slate-400 flex-shrink-0">Scheduled</span>}
                    </div>
                    <div className="flex items-center justify-between mt-0.5">
                      {phone && <a href={`tel:${phone}`} onClick={(e) => e.stopPropagation()} className="flex items-center gap-1 hover:text-slate-700 dark:text-slate-300 dark:hover:text-slate-300 transition-colors" style={{ color: 'var(--text-slate-500)' }}><Phone className="w-2.5 h-2.5" /><span className="text-[12px]">{formatPhoneNumber(phone)}</span></a>}
                      {distToStore && <span className={`flex items-center gap-0.5 text-[10px] font-semibold px-1.5 py-0.5 rounded-full flex-shrink-0 ${isOnDuty ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400'}`}><MapPin className="w-2.5 h-2.5" />{distToStore}</span>}
                    </div>
                  </div>);

            };

            const assignedDrivers = scheduledDrivers.filter(({ isAssigned }) => isAssigned);
            const unassignedDrivers = scheduledDrivers.filter(({ isAssigned }) => !isAssigned);

            return (
              <div className="flex flex-col gap-1.5">
                  {/* Assigned drivers always visible */}
                  {assignedDrivers.map(renderDriverCard)}
                  {/* Scheduled (unassigned) drivers always visible */}
                  {unassignedDrivers.map(renderDriverCard)}
                  {/* Other city drivers only when expanded */}
                  {driversExpanded &&
                <>
                      {null /* unassignedDrivers already rendered above */}
                      {/* Other city drivers shown inline when expanded */}
                      {otherCityDrivers.map((driver) => {
                    const driverName = driver.user_name || 'Driver';
                    const initial = driverName.charAt(0).toUpperCase();
                    const phone = driver.phone;
                    const isOnDuty = driver.driver_status === 'on_duty' || driver.driver_status === 'online';
                    const distToStore = getDriverDistToStore(driver, stores, currentUser.store_ids);
                    const statusColor = isOnDuty ?
                    'linear-gradient(135deg, #10b981, #059669)' :
                    'linear-gradient(135deg, #94a3b8, #cbd5e1)';
                    return (
                      <div
                        key={driver.user_id || driver.id}
                        className="flex flex-col px-2 py-1.5 rounded-xl border cursor-pointer transition-all hover:shadow-sm active:scale-95 border-surface" style={{ background: 'var(--bg-slate-50)' }}
                        onClick={() => onOpenDriverChat?.(driver)}
                        title={`Message ${driverName}`}>
                        
                      <div className="flex items-center gap-1.5">
                        <div className="w-6 h-6 rounded-full flex items-center justify-center flex-shrink-0 text-white text-[10px] font-bold" style={{ background: statusColor }}>
                          {initial}
                        </div>
                        <span className="text-xs font-semibold truncate flex-1" style={{ color: 'var(--text-slate-800)' }}>{driverName}</span>
                        <span className={`text-[10px] px-1.5 py-0.5 rounded-full flex-shrink-0 ${isOnDuty ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 dark:bg-slate-800 text-slate-400 dark:text-slate-400'}`}>
                          {isOnDuty ? 'On Duty' : 'Off Duty'}
                        </span>
                      </div>
                      <div className="flex items-center justify-between mt-0.5">
                        {phone &&
                          <a href={`tel:${phone}`} onClick={(e) => e.stopPropagation()} className="flex items-center gap-1 hover:text-slate-700 dark:text-slate-300 dark:hover:text-slate-300 transition-colors" style={{ color: 'var(--text-slate-500)' }}>
                            <Phone className="w-2.5 h-2.5" />
                            <span className="text-[12px]">{formatPhoneNumber(phone)}</span>
                          </a>
                          }
                        {distToStore &&
                          <span className={`flex items-center gap-0.5 text-[10px] font-semibold px-1.5 py-0.5 rounded-full flex-shrink-0 ${isOnDuty ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400'}`}>
                            <MapPin className="w-2.5 h-2.5" />
                            {distToStore}
                          </span>
                          }
                      </div>
                    </div>);

                  })}
                    </>
                }
                </div>);

          })()}
            <div className="mt-2 mb-1 border-t" style={{ borderColor: 'var(--border-slate-100)' }} />
          </div>
        }

        <div className="rounded-lg flex items-center gap-3 px-2">

          {/* Clickable area: avatar + name/role/phone — shows logout for dispatchers */}
          <div
            className={`flex items-center gap-3 flex-1 min-w-0 rounded-lg py-1 -mx-1 px-1 transition-colors ${canOpenTestDialog || (currentUser?.app_roles?.includes('dispatcher') && !currentUser?.app_roles?.includes('admin')) ? 'cursor-pointer hover:bg-slate-100 dark:bg-transparent dark:hover:bg-slate-800 active:bg-slate-200' : ''}`}
            onClick={() => {
              if (canOpenTestDialog) {
                // Close the mobile sidebar the instant the user info is tapped
                // (owner spec Nov 24 2026), then open the dispatcher list.
                onCloseSidebar?.();
                setTestAsOpen(true);
              } else if (currentUser?.app_roles?.includes('dispatcher') && !currentUser?.app_roles?.includes('admin')) {
                onCloseSidebar?.();
                setShowLogoutConfirm(true);
              }
            }}
            title={canOpenTestDialog ? 'Test as Dispatcher or App Owner' : (currentUser?.app_roles?.includes('dispatcher') && !currentUser?.app_roles?.includes('admin') ? 'Tap to log out' : undefined)}>
            
            <div className="w-9 h-9 rounded-full flex items-center justify-center relative flex-shrink-0" style={{ background: getUserAvatarGradient(currentUser) }}>
              <span className="text-white font-bold text-sm">{(getDriverDisplayName(currentUser) || 'U')?.charAt(0)}</span>
            </div>
            <div className="flex-1 min-w-0">
              <p className="font-semibold text-sm truncate flex items-center gap-1 text-body">
                {getDriverDisplayName(currentUser)}
                {isAppOwner(currentUser) && (() => {
                  // OWNER REQUEST (Nov 30 2026): tell the two paths apart at a
                  // glance — GREEN for the live path, BLUE for the preview path.
                  // Solid fills with white bold text so the label stays readable
                  // on both the light and dark panel.
                  const _lbl = getEnvironmentLabel();
                  const _live = _lbl === '(Live)';
                  const _prev = _lbl === '(Prev)';
                  return (
                    <span
                      className={`text-[10px] font-bold px-1.5 py-0 rounded-full flex-shrink-0 text-white ${_live ? 'bg-emerald-600' : _prev ? 'bg-blue-600' : 'bg-slate-600'}`}
                      title={_live ? 'Live path — published production build' : _prev ? 'Preview path — test build, not published' : 'Editor build'}>
                      {_live ? 'live' : _prev ? 'prev' : 'prod'}
                    </span>
                  );
                })()}
                {currentUser?.__testModeActive && (
                  <span className="text-[10px] font-bold px-1.5 py-0 rounded-full bg-red-600 text-white flex-shrink-0" title={currentUser?.__testModeMode === 'app_owner' ? 'Acting as App Owner (owner-test account) — tap avatar to exit' : 'Acting as dispatcher — tap avatar to exit'}>
                    TEST
                  </span>
                )}
              </p>
              <p className="text-xs truncate capitalize text-soft">
                {formatRoles(currentUser)}
              </p>
              {currentUser.phone &&
              <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                  <Phone className="w-3 h-3" />
                  <span className="text-xs">{formatPhoneNumber(currentUser.phone)}</span>
                </div>
              }
            </div>
            {currentUser?.app_roles?.includes('dispatcher') && !currentUser?.app_roles?.includes('admin') &&
            <LogOut className="w-4 h-4 text-slate-400 dark:text-slate-400 flex-shrink-0 hidden" />
            }
          </div>

          <div className="flex flex-col items-center">
            <button
              onClick={onOpenMessaging} className="h-11 px-2 flex items-center justify-center rounded-lg hover:bg-slate-100 dark:bg-transparent dark:hover:bg-slate-800 transition-colors relative"
              title="Messages">
              <MessageCircle className="w-5 h-5 text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-300" fill={unreadMessageCount > 0 ? '#10b981' : 'none'} />
              {unreadMessageCount > 0 &&
              <span className="absolute -top-1 -right-1 min-w-[18px] h-[18px] bg-blue-500 text-xs font-bold rounded-full flex items-center justify-center px-1 border-2 border-white" style={{ color: '#ffffff' }}>
                  {unreadMessageCount > 9 ? '9+' : unreadMessageCount}
                </span>
              }
            </button>
            <button
              onClick={onOpenInviteQR} className="h-11 px-2 flex items-center justify-center rounded-lg hover:bg-slate-100 dark:bg-transparent dark:hover:bg-slate-800 transition-colors"
              title="Generate Invite QR Code" aria-label="Generate invite QR code">
              <QrCode className="w-5 h-5 text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-300" />
            </button>
          </div>
        </div>

        {canShowExportRoute &&
        <div className="mt-3">
            {/* OWNER REQUEST (Dec 7 2026): this opens the dashboard's Route Dates
                drawer. OWNER REQUEST (Dec 7 2026, follow-up): "make sure that button
                is back to the color it was before" - the emerald Export Route
                button that used to sit here was replaced by a neutral bordered one,
                so this carries the original bg-emerald-600 / hover:bg-emerald-700
                white-on-green look for every role, including drivers. When the dashboard is mounted its listener calls
                preventDefault, so dispatchEvent returns false and we stay put;
                from any other page nothing handles it and we navigate there. */}
            <button
            type="button"
            onClick={() => {
              // OWNER REPORT (Dec 7 2026): on a phone the drawer opened with the
              // left menu still sitting over it. Dismiss the mobile menu first,
              // guarded to small screens so a desktop click never collapses it.
              try {
                if (window.matchMedia('(max-width: 1023px)').matches) onCloseSidebar?.();
              } catch { /* ignore */ }
              const handled = !window.dispatchEvent(new CustomEvent('rx:open-route-dates', { cancelable: true }));
              if (!handled) window.location.assign('/?routeDates=1');
            }}
            className="w-full h-10 px-3 flex items-center justify-center gap-2 rounded-md text-sm font-medium text-white transition-colors bg-emerald-600 hover:bg-emerald-700"
            title="Open route dates">
            <CalendarDays className="w-4 h-4" />
            Route Dates
            </button>
          </div>
        }
      </div>

      {/* Logout confirmation for dispatchers */}
      <AlertDialog open={showLogoutConfirm} onOpenChange={setShowLogoutConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Log out?</AlertDialogTitle>
            <AlertDialogDescription>
              You'll be signed out of your account.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-red-600 hover:bg-red-700 text-white"
              onClick={() => authLogout(true)}>
              Log Out
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* App Owner — Test as Dispatcher */}
      <TestAsDispatcherDialog
        open={testAsOpen}
        onOpenChange={setTestAsOpen}
        appUsers={appUsers}
        stores={stores}
        onSelect={() => onCloseSidebar?.()} />
    </div>);

}