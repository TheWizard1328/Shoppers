import React, { useEffect, useRef, useState } from 'react';
import { useDevice } from '@/components/utils/DeviceContext';
import { useAuth } from '@/lib/AuthContext';
import { isCapacitorNativeApp } from '@/components/utils/locationProviders/capacitorRuntime';
import { RefreshCw, FlaskConical, LogOut } from 'lucide-react';
import DemoModeDialog from '@/components/demo/DemoModeDialog';
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator
} from "@/components/ui/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { MobileSelect } from '@/components/ui/mobile-select';
import { getDemoSettings } from '@/components/utils/configCache';
import { userHasRole } from '@/components/utils/userRoles';

import { globalFilters } from '../utils/globalFilters';
import { clearUserCache, getEffectiveUser } from '../utils/auth';
import { clearSettingsCache, waitForPendingSettingWrites, flushPendingSettingSaves } from '../utils/userSettingsManager';
import { base44 } from '@/api/base44Client';
import { hardRefreshToNewBuild } from '@/components/utils/updateLoopGuard';


export default function SettingsMenu({
  currentUser,
  realUser,
  isAppOwner,
  adminImportEnabled,
  onAdminImportToggle,
  themePreference,
  onThemeChange,
  cities,
  onPatientImportClick,
  onDeliveryImportClick,
  isMobile,
  hasWebUpdate
}) {
  const { isMobile: isMobileDeviceForUI } = useDevice();
  const { logout: authLogout } = useAuth();
  
  const [showDemoModeDialog, setShowDemoModeDialog] = useState(false);
  const [isDemoActive, setIsDemoActive] = useState(false);
  const demoStateLoadedRef = useRef(false);
  const demoStateLoadingRef = useRef(false);

  // OWNER REQUEST (Dec 14 2026): "Store owners also need access in the drop-down
  // menu to the theme settings as well as the city filter if they have stores in
  // other cities." A store owner only ever works inside their own stores, so the
  // filter offers the cities those stores sit in, and it only appears when they
  // span more than one city (a single-city owner has nothing to filter).
  const isStoreOwnerViewer = userHasRole(currentUser, 'store_owner') && !userHasRole(currentUser, 'admin');
  const [storeOwnerCityIds, setStoreOwnerCityIds] = useState(null); // null = still resolving
  useEffect(() => {
    let cancelled = false;
    if (!isStoreOwnerViewer) {
      setStoreOwnerCityIds(null);
      return () => { cancelled = true; };
    }
    const ids = Array.isArray(currentUser?.store_ids) ? currentUser.store_ids.filter(Boolean) : [];
    if (ids.length === 0) {
      setStoreOwnerCityIds([]);
      return () => { cancelled = true; };
    }
    (async () => {
      try {
        const rows = await base44.entities.Store.list();
        const set = new Set();
        (rows || []).forEach((store) => {
          if (ids.includes(store.id) && store.city_id) set.add(store.city_id);
        });
        if (!cancelled) setStoreOwnerCityIds([...set]);
      } catch (_) {
        if (!cancelled) setStoreOwnerCityIds([]);
      }
    })();
    return () => { cancelled = true; };
  }, [isStoreOwnerViewer, currentUser?.id, Array.isArray(currentUser?.store_ids) ? currentUser.store_ids.join(',') : '']);

  const allCities = cities || [];
  const storeOwnerCities = isStoreOwnerViewer && storeOwnerCityIds
    ? allCities.filter((city) => storeOwnerCityIds.includes(city.id))
    : [];
  const cityOptions = isStoreOwnerViewer ? storeOwnerCities : allCities;
  // Admins keep the old rule (any city). Store owners only when their stores sit
  // in more than one city.
  const showCityFilter = isStoreOwnerViewer
    ? storeOwnerCities.length > 1
    : userHasRole(currentUser, 'admin') && allCities.length > 0;
  // A store owner must be able to go back to seeing all of their cities; the
  // admin list never had an All option, and that stays as it was.
  const citySelectOptions = isStoreOwnerViewer
    ? [{ value: 'all', label: 'All Cities' }, ...cityOptions.map((city) => ({ value: city.id, label: city.name }))]
    : cityOptions.map((city) => ({ value: city.id, label: city.name }));

  const handleCityFilterChange = async (cityId) => {
    if (!cityId || cityId === globalFilters.getSelectedCityId()) return;

    globalFilters.updateFilters({
      selectedCityId: cityId,
      selectedStoreId: 'all',
      selectedDriverId: 'all'
    });

    window.dispatchEvent(new CustomEvent('cityChanged', {
      detail: { cityId }
    }));

    clearUserCache();
    clearSettingsCache();

    const refreshedUser = await getEffectiveUser().catch(() => null);

    window.dispatchEvent(new CustomEvent('cityChangedDataReady', {
      detail: {
        cityId,
        refreshedUser
      }
    }));

    window.dispatchEvent(new CustomEvent('forceDataRefresh'));
  };

  useEffect(() => {
    if (!currentUser?.app_roles?.includes('admin')) return;

    const loadDemoState = async (force = false) => {
      if (demoStateLoadingRef.current) return;
      if (demoStateLoadedRef.current && !force) return;

      demoStateLoadingRef.current = true;
      try {
        const row = await getDemoSettings(currentUser.id);
        setIsDemoActive(row?.is_demo_mode_active === true);
        demoStateLoadedRef.current = true;
      } catch (error) {
        if (error?.message?.includes('Rate limit exceeded')) return;
      } finally {
        demoStateLoadingRef.current = false;
      }
    };

    loadDemoState();
    const handler = () => loadDemoState(true);
    window.addEventListener('demoModeChanged', handler);
    return () => window.removeEventListener('demoModeChanged', handler);
  }, [currentUser?.id, currentUser?.app_roles]);
  
  return (
    <>
      <DemoModeDialog open={showDemoModeDialog} onOpenChange={setShowDemoModeDialog} />
    <DropdownMenuContent 
      align="end" 
      /* OWNER REQUEST Nov 8 2026: the popup needs a visible edge. It had only an
         inline borderColor (white) and no border width, so it blended into the
         panel behind it. Now a real 1px border in both themes plus a stronger
         shadow so it reads as a separate surface. */
      /* The app's dark signal is html.dark-theme, which the dark: utility variant
         here does not match, so a dark:border never applied and the menu kept a
         near-black edge on a dark panel (owner report Nov 8 2026). The border now
         uses one theme-independent slate colour that reads on white AND on
         near-black, so no variable, variant or utility merge can make it vanish. */
      className="w-60 z-[99999] text-body bg-surface shadow-2xl"
      style={{
        fontSize: isMobileDeviceForUI ? '16px' : '15px',
        borderWidth: '1px',
        borderStyle: 'solid',
        borderColor: 'rgba(148, 163, 184, 0.9)', // slate-400, visible on both surfaces
        // Belt and braces: an outline plus an inset ring in the same slate, so the
        // edge is drawn even if something in the portal clips or repaints the
        // border box. Light mode is unchanged (the outline sits on the border).
        outline: '1px solid rgba(148, 163, 184, 0.95)',
        outlineOffset: '-1px',
        boxShadow: 'inset 0 0 0 1px rgba(148, 163, 184, 0.55), 0 12px 32px rgba(0, 0, 0, 0.35)',
      }}
    >
      {/* Settings header and Admin Import toggle - only for admins/app owners */}

      {/* Display Settings - Admin/Dispatcher/Driver */}
      {currentUser?.app_roles?.includes('admin') || currentUser?.app_roles?.includes('dispatcher') || currentUser?.app_roles?.includes('driver') || currentUser?.app_roles?.includes('store_owner') ? (
        <>
          <DropdownMenuLabel 
            className="px-2 font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400" 
            style={{ fontSize: isMobileDeviceForUI ? '13px' : '12px' }}
          >
            Display
          </DropdownMenuLabel>
          
          {/* Theme selector — ALL devices (Oct 2 2026): previously gated to
              mobile user agents only, which left DESKTOP PWA sessions with NO
              way to see or change their theme. A desktop whose device profile
              was stuck on 'dark' (global preference wiped by a stale
              cross-device write) rendered permanently dark with no selector to
              fix it, reading as "Auto mode is always doing Dark mode". */}
        <div className="px-2 py-2">
          <label 
            className="font-medium mb-1.5 block text-body-2" style={{ fontSize: isMobileDeviceForUI ? '15px' : '14px' }}
          >
            Theme
          </label>
          {isMobileDeviceForUI ? (
            <MobileSelect 
              value={themePreference} 
              onValueChange={onThemeChange}
              options={[
                { value: 'light', label: 'Light' },
                { value: 'dark', label: 'Dark' },
                { value: 'auto', label: 'Auto' }
              ]}
            />
          ) : (
            <Select value={themePreference} onValueChange={onThemeChange}>
              <SelectTrigger 
                className="w-full min-h-11 text-body bg-surface" style={{ borderColor: 'var(--border-slate-300)', fontSize: isMobileDeviceForUI ? '16px' : '15px' }}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent 
                className="bg-surface" style={{ borderColor: '#ffffff', fontSize: isMobileDeviceForUI ? '16px' : '15px' }}
              >
                <SelectItem value="light" className="text-body">Light</SelectItem>
                <SelectItem value="dark" className="text-body">Dark</SelectItem>
                <SelectItem value="auto" className="text-body">Auto</SelectItem>
              </SelectContent>
            </Select>
          )}
        </div>
        </>
      ) : null}

      {/* Import Buttons */}

      {/* City Filter - admins (any city) and store owners (their stores' cities,
          only when they span more than one city) */}
      {showCityFilter && (
        <div className="px-2 py-2">
          <label 
            className="font-medium mb-1.5 block text-body-2" style={{ fontSize: isMobileDeviceForUI ? '14px' : '13px' }}
          >
            City Filter
          </label>
          {isMobileDeviceForUI ? (
            <MobileSelect 
              value={globalFilters.getSelectedCityId()}
              onValueChange={handleCityFilterChange}
              options={citySelectOptions}
            />
          ) : (
            <Select
              value={globalFilters.getSelectedCityId()}
              onValueChange={handleCityFilterChange}
            >
              <SelectTrigger 
                className="w-full min-h-11 text-body bg-surface" style={{ borderColor: 'var(--border-slate-300)', fontSize: isMobileDeviceForUI ? '16px' : '15px' }}
              >
                <SelectValue placeholder="City" />
              </SelectTrigger>
              <SelectContent 
                className="max-h-[300px] overflow-y-auto bg-surface" style={{ borderColor: '#ffffff', fontSize: isMobileDeviceForUI ? '16px' : '15px' }}
              >
                {citySelectOptions.map((option) => (
                  <SelectItem key={option.value} value={option.value} className="text-body">
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>
      )}

      {currentUser?.app_roles?.includes('admin') && (
        <>
          <DropdownMenuSeparator style={{ background: 'var(--border-slate-200)' }} />
          <DropdownMenuItem
            onClick={() => setShowDemoModeDialog(true)}
            className="cursor-pointer"
            style={{ fontSize: isMobileDeviceForUI ? '16px' : '15px' }}
          >
            <FlaskConical className={`${isMobileDeviceForUI ? 'w-5 h-5' : 'w-4 h-4'} mr-2`} />
            {isDemoActive ? 'Exit Demo' : 'Demo Mode'}
          </DropdownMenuItem>
        </>
      )}

      {/* Force Full App Refresh — highlighted green (matching the web UpdateArrow badge,
          #10b981) whenever a new web build is available, since refreshing is exactly
          the action that picks it up. Falls back to the default blue when no update is pending. */}
      <DropdownMenuSeparator style={{ background: 'var(--border-slate-200)' }} />
      <DropdownMenuItem
        onClick={async () => {
          try {
            // FIX (Oct 2 2026): a reload fired right after changing the
            // dashboard date/driver used to race the in-flight settings
            // write (not awaited by its caller) — the reload could land
            // before the IDB write resolved, so the next boot read whatever
            // selected_date/selected_driver_id was last saved, sometimes
            // weeks old. Wait for any write already in flight, then flush
            // the debounced server write, before clearing cache and reloading.
            await waitForPendingSettingWrites();
            flushPendingSettingSaves();
            clearUserCache();
            clearSettingsCache();
            hardRefreshToNewBuild('manual_update');
          } catch (error) {
            // Silent fail
          }
        }}
        className={hasWebUpdate ? 'cursor-pointer' : 'cursor-pointer text-blue-600'}
        style={{
          fontSize: isMobileDeviceForUI ? '16px' : '15px',
          ...(hasWebUpdate ? { color: '#10b981' } : {})
        }}
      >
        <RefreshCw className={`${isMobileDeviceForUI ? 'w-5 h-5' : 'w-4 h-4'} mr-2`} />
        Force Full App Refresh
        {hasWebUpdate && (
          <span
            className="ml-auto text-[10px] font-semibold px-1.5 py-0.5 rounded-full"
            style={{ background: '#D1FAE5', color: '#10b981' }}
          >
            Update
          </span>
        )}
      </DropdownMenuItem>
      <DropdownMenuSeparator style={{ background: 'var(--border-slate-200)' }} />
      <DropdownMenuItem
        onClick={() => authLogout(true)}
        className="cursor-pointer text-red-600"
        style={{ fontSize: isMobileDeviceForUI ? '16px' : '15px' }}
      >
        <LogOut className={`${isMobileDeviceForUI ? 'w-5 h-5' : 'w-4 h-4'} mr-2`} />
        Log Out
      </DropdownMenuItem>
    </DropdownMenuContent>
    </>
  );
}