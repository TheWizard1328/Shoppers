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
import { markUpdateRequestedByUser } from '@/components/utils/updateNoticeStamp';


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

  // ── COMPANY FILTER (owner request Dec 15 2026) ──────────────────────────
  // "now inside the Sidebar & mobile header popup menu where the City filter is,
  // Above it I need a company filter just for the App Owner."
  //
  // App owner only. Every data loader in this app scopes by CITY, so the company
  // choice narrows the City filter to that company's own cities and moves the
  // city scope inside it — a company pick can never leave the app showing a city
  // from another company. A company owns stores (store.company_id, or the
  // company's own store_ids list) and the stores carry the city, so a company's
  // cities are derived from its stores.
  // OWNER SPEC (Dec 22 2026): "if the active user have multiple companies then we will
  // give that user access to the companies filter on the side bar with only All
  // Companies and their list of companies in it." The App Owner still sees every
  // company; a company-assigned user gets the pick only when they hold more than one,
  // and only their own companies are offered.
  const myCompanyIds = React.useMemo(() => {
    const ids = [];
    if (Array.isArray(currentUser?.company_ids)) ids.push(...currentUser.company_ids);
    if (currentUser?.company_id) ids.push(currentUser.company_id);
    return [...new Set(ids.filter(Boolean).map(String))];
  }, [currentUser]);
  const showCompanyFilter = !!isAppOwner || myCompanyIds.length > 1;
  const [companies, setCompanies] = useState([]);
  const [companyCityIds, setCompanyCityIds] = useState(null); // companyId → Set(cityId); null = still resolving
  useEffect(() => {
    if (!showCompanyFilter) {
      setCompanies([]);
      setCompanyCityIds(null);
      return () => {};
    }
    let cancelled = false;
    (async () => {
      try {
        let storeRows = [];
        try {
          const { offlineDB } = await import('@/components/utils/offlineDatabase');
          storeRows = await offlineDB.getAll(offlineDB.STORES.STORES);
        } catch (_) { /* fall through to the server */ }
        if (!Array.isArray(storeRows) || storeRows.length === 0) {
          storeRows = await base44.entities.Store.list().catch(() => []);
        }
        const rows = await base44.entities.Company.list('-created_date', 50).catch(() => []);
        if (cancelled) return;
        const active = (rows || []).filter((c) => c && c.name && c.status !== 'inactive');
        setCompanies(active);
        const map = {};
        active.forEach((company) => {
          map[company.id] = new Set((storeRows || [])
            .filter((store) => store && (
              String(store.company_id || '') === String(company.id) ||
              (Array.isArray(company.store_ids) && company.store_ids.includes(store.id))))
            .map((store) => store.city_id)
            .filter(Boolean));
        });
        setCompanyCityIds(map);
      } catch (_) { /* the filter simply stays hidden */ }
    })();
    return () => { cancelled = true; };
  }, [showCompanyFilter]);

  // Mirrored in local state so the control repaints the moment it changes (the
  // filter store itself is not reactive).
  const [selectedCompanyId, setSelectedCompanyId] = useState(
    () => (globalFilters.getSelectedCompanyId ? globalFilters.getSelectedCompanyId() : 'all')
  );
  useEffect(() => {
    const sync = () => setSelectedCompanyId(globalFilters.getSelectedCompanyId ? globalFilters.getSelectedCompanyId() : 'all');
    window.addEventListener('companyChanged', sync);
    // The store can also be updated by a boot restore or another tab; the label has
    // to follow it, never keep its own copy of the last pick.
    window.addEventListener('globalFiltersChanged', sync);
    return () => {
      window.removeEventListener('companyChanged', sync);
      window.removeEventListener('globalFiltersChanged', sync);
    };
  }, []);
  const companyOptions = [
    { value: 'all', label: 'All Companies' },
    ...[...companies]
      .filter((company) => isAppOwner || myCompanyIds.includes(String(company.id)))
      .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')))
      .map((company) => ({ value: company.id, label: company.name }))
  ];
  // null = no company picked (every city stays available) or the company map is
  // still resolving.
  const companyCityScope = selectedCompanyId !== 'all' && companyCityIds
    ? (companyCityIds[selectedCompanyId] || new Set())
    : null;

  const allCities = cities || [];
  const storeOwnerCities = isStoreOwnerViewer && storeOwnerCityIds
    ? allCities.filter((city) => storeOwnerCityIds.includes(city.id))
    : [];
  // COMPANY SCOPE: with a company picked, the City filter only offers that
  // company's cities.
  const cityOptions = (isStoreOwnerViewer ? storeOwnerCities : allCities)
    .filter((city) => !companyCityScope || companyCityScope.has(city.id));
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

  // Company pick: save it, then pull the city scope inside the company. The city
  // handler owns the reload path (it snapshots, syncs and refreshes), so a city
  // move goes through it rather than duplicating that dance here.
  const handleCompanyFilterChange = async (companyId) => {
    if (!companyId || companyId === selectedCompanyId) return;

    setSelectedCompanyId(companyId);
    try {
      const { invalidateCompanyStoreScope } = await import('@/components/utils/companyScope');
      invalidateCompanyStoreScope();
    } catch (_) { /* the scope resolver reloads on its own */ }

    globalFilters.updateFilters({
      selectedCompanyId: companyId,
      selectedStoreId: 'all',
      selectedDriverId: 'all'
    });

    window.dispatchEvent(new CustomEvent('companyChanged', { detail: { companyId } }));

    const cityIds = companyId !== 'all' && companyCityIds ? companyCityIds[companyId] : null;
    if (cityIds && cityIds.size > 0) {
      const currentCityId = globalFilters.getSelectedCityId();
      if (!cityIds.has(currentCityId)) {
        const nextCity = (cities || [])
          .filter((city) => cityIds.has(city.id))
          .sort((a, b) => (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity))[0];
        if (nextCity) {
          await handleCityFilterChange(nextCity.id);
          return;
        }
      }
    }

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

      {/* Company Filter — APP OWNER ONLY, directly above the City filter. Picking
          a company narrows the City filter to that company's cities and moves the
          city scope inside it (see handleCompanyFilterChange). */}
      {showCompanyFilter && companies.length > 0 && (
        <div className="px-2 py-2">
          <label
            className="font-medium mb-1.5 block text-body-2" style={{ fontSize: isMobileDeviceForUI ? '14px' : '13px' }}
          >
            Company Filter
          </label>
          {isMobileDeviceForUI ? (
            <MobileSelect
              value={selectedCompanyId}
              onValueChange={handleCompanyFilterChange}
              options={companyOptions}
            />
          ) : (
            <Select
              value={selectedCompanyId}
              onValueChange={handleCompanyFilterChange}
            >
              <SelectTrigger
                className="w-full min-h-11 text-body bg-surface" style={{ borderColor: 'var(--border-slate-300)', fontSize: isMobileDeviceForUI ? '16px' : '15px' }}
              >
                <SelectValue placeholder="Company" />
              </SelectTrigger>
              <SelectContent
                className="max-h-[300px] overflow-y-auto bg-surface" style={{ borderColor: '#ffffff', fontSize: isMobileDeviceForUI ? '16px' : '15px' }}
              >
                {companyOptions.map((option) => (
                  <SelectItem key={option.value} value={option.value} className="text-body">
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>
      )}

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
            // Owner rule (Dec 17 2026): a user-initiated update is confirmed by
            // the "Update installed" balloon after the restart, same as the arrow.
            markUpdateRequestedByUser();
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