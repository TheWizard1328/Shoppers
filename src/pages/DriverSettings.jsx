import React, { useState, useMemo, useEffect } from 'react';
import { useDevice } from '@/components/utils/DeviceContext';
import { useCompanyStoreScope, filterRowsByCompany } from '@/components/utils/companyScope';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Truck, Search, Phone, MapPin, User, Circle, RefreshCw, Edit, Navigation, Building2, DollarSign, ChevronDown, ChevronRight } from 'lucide-react';
import { formatDistanceToNow } from 'date-fns';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useAppData } from '../components/utils/AppDataContext';
import { useUser } from '../components/utils/UserContext';
import { formatPhoneNumber } from '../components/utils/phoneFormatter';
import { getDriverDisplayName } from '../components/utils/driverUtils';
import { sortUsers } from '../components/utils/sorting';
import { base44 } from '@/api/base44Client';
import DriverEditForm from '../components/drivers/DriverEditForm';
import DriverDetailSheet from '../components/drivers/DriverDetailSheet';
import SmartRefreshIndicator from '../components/layout/SmartRefreshIndicator';
import { globalFilters } from '../components/utils/globalFilters';
import { getData } from '../components/utils/dataManager';
import { subscribeMutations } from '../components/utils/entityMutations';
import { calculateHaversineDistance } from '../components/utils/distanceCalculator';
import { isAppOwner } from '../components/utils/userRoles';
import { offlineDB } from '../components/utils/offlineDatabase';
import { getActiveDeductions, formatDeductionDateRange, getTodayDateStr } from '../components/utils/deductionHelpers';

export default function DriverSettings() {
  const { users, appUsers, stores, cities = [], refreshData } = useAppData();
  const { currentUser } = useUser();
  const { isMobile } = useDevice();
  const [searchQuery, setSearchQuery] = useState('');
  // OWNER REQUEST (Dec 13 2026): a Company filter sits between the search box and the
  // city filter, and only the app owner may see or use company filters and selectors.
  const [companyFilter, setCompanyFilter] = useState('all');
  const [companies, setCompanies] = useState([]);
  const [freshAppUsers, setFreshAppUsers] = useState([]);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [editingDriver, setEditingDriver] = useState(null);
  const [selectedDriver, setSelectedDriver] = useState(null);
  const [userEmails, setUserEmails] = useState({});
  // ACTIVE / INACTIVE SPLIT (owner request Nov 5 2026): inactive driver accounts
  // live in their own collapsible section so retired drivers never push the
  // working grid down. Mirrors the Driver Overview split on the Deliveries page.
  const [showInactiveDrivers, setShowInactiveDrivers] = useState(true);
  let selectedCityId = globalFilters.getSelectedCityId();

  // Default to user's assigned city if not set
  useEffect(() => {
    if (currentUser && (!selectedCityId || selectedCityId === 'waiting-for-selection')) {
      const userCity = currentUser.city_id || Array.isArray(currentUser.city_ids) && currentUser.city_ids[0];
      if (userCity) {
        globalFilters.setSelectedCityId(userCity);
      }
    }
  }, [currentUser]);

  // Get fresh selected city after potential update
  selectedCityId = globalFilters.getSelectedCityId();

  const sortedCities = useMemo(() => {
    return [...cities].sort((a, b) => (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity));
  }, [cities]);

  // Companies for the filter and the per-driver company names. Offline copy first so
  // both still work on a weak connection, then the server list.
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const local = await offlineDB.getAll('companies').catch(() => []);
        const list = local && local.length ?
        local :
        await base44.entities.Company.list('-created_date', 50).catch(() => []);
        if (alive) setCompanies(Array.isArray(list) ? list.filter((c) => c && c.name) : []);
      } catch (_) {
        if (alive) setCompanies([]);
      }
    })();
    return () => {alive = false;};
  }, []);

  const activeCompanies = useMemo(
    () => (companies || []).filter((c) => c && c.name && c.status !== 'inactive'),
    [companies]
  );

  // Every company a driver belongs to: company_ids first, with company_id kept as the
  // primary one so a legacy single-company record still shows.
  const companyIdsForAppUser = (au) => {
    const ids = (Array.isArray(au?.company_ids) ? au.company_ids : []).
    filter(Boolean).
    map((id) => String(id));
    const primary = String(au?.company_id || '').trim();
    if (primary && !ids.includes(primary)) ids.push(primary);
    return ids;
  };
  const companyNamesForAppUser = (au) =>
  companyIdsForAppUser(au).
  map((id) => (companies || []).find((c) => String(c.id) === id)?.name).
  filter(Boolean);

  // Fetch fresh AppUser data AND all drivers on mount
  useEffect(() => {
    const fetchFreshData = async () => {
      try {
        console.log('🔄 [DriverSettings] Refreshing AppUser and Driver data...');
        const freshAppData = await getData('AppUser', '-updated_date', null, true); // Force refresh
        setFreshAppUsers(freshAppData || []);
        console.log(`✅ [DriverSettings] Loaded ${freshAppData?.length || 0} AppUsers`);

        // Also fetch User records (built-in auth users) to get emails for all drivers
        const userRecords = await base44.entities.User.list();
        const emailMap = {};
        (Array.isArray(userRecords) ? userRecords : []).forEach((u) => {
          if (u?.id && u?.email) emailMap[u.id] = u.email;
        });
        setUserEmails(emailMap);
      } catch (error) {
        console.warn('Failed to fetch fresh AppUser data:', error);
      }
    };

    // Fetch immediately on mount
    fetchFreshData();

    // Subscribe to AppUser mutations for real-time updates
    const unsubscribeMutations = subscribeMutations(async (mutation) => {
      if (mutation.entity === 'AppUser') {
        console.log('🔔 [DriverSettings] AppUser mutation received:', mutation.type, mutation.id);
        await fetchFreshData();
      }
    });

    // Subscribe to live location/heartbeat broadcasts from layout's smart refresh
    const handleDriverLocationsUpdated = (event) => {
      const updatedAppUsers = event?.detail?.appUsers;
      if (!Array.isArray(updatedAppUsers) || updatedAppUsers.length === 0) return;
      setFreshAppUsers((prev) => prev.map((u) => {
        const updated = updatedAppUsers.find((au) => au.id === u.id);
        return updated ? { ...u, ...updated } : u;
      }));
    };
    window.addEventListener('driverLocationsUpdated', handleDriverLocationsUpdated);

    // Only refresh on manual action or long intervals to avoid rate limits

    const interval = setInterval(fetchFreshData, 60000); // Refresh every 60 seconds max

    return () => {
      clearInterval(interval);
      unsubscribeMutations();
      window.removeEventListener('driverLocationsUpdated', handleDriverLocationsUpdated);
    };
  }, []); // Run once on mount

  // Merge fresh AppUser data with context appUsers
  const mergedAppUsers = useMemo(() => {
    if (freshAppUsers.length > 0) return freshAppUsers;
    return appUsers;
  }, [freshAppUsers, appUsers]);

  // Get all users with driver role - show ALL drivers regardless of status (deduplicated by ID)
  const { companyIds: activeCompanyIds } = useCompanyStoreScope();

  const drivers = useMemo(() => {
    const seen = new Set();
    // COMPANY SCOPE (owner directive Dec 15 2026): another company's drivers are
    // not this user's business.
    const scopedUsers = filterRowsByCompany(users, activeCompanyIds);
    const driverUsers = scopedUsers.filter((user) => {
      if (!user || !user.app_roles || !Array.isArray(user.app_roles)) return false;
      if (seen.has(user.id)) return false; // Skip duplicates
      seen.add(user.id);
      // Show ALL drivers regardless of duty status or location sharing
      return user.app_roles.includes('driver');
    });
    return sortUsers(driverUsers);
  }, [users, activeCompanyIds]);

  // Filter drivers based on search and city
  const filteredDrivers = useMemo(() => {
    let result = drivers;

    // Non-admins (drivers + dispatchers) only see active drivers
    const isDispatcher = (currentUser?.app_roles?.includes('dispatcher') || currentUser?.app_roles?.includes('store_owner')) && !currentUser?.app_roles?.includes('admin');
    if (!currentUser?.app_roles?.includes('admin') || isDispatcher) {
      result = result.filter((driver) => {
        const appUser = mergedAppUsers.find((au) => au?.user_id === driver.id);
        const status = appUser?.status ?? driver.status;
        return status === 'active';
      });
    }

    // Filter by city (admins see all)
    if (!currentUser?.app_roles?.includes('admin') && selectedCityId && selectedCityId !== 'waiting-for-selection') {
      result = result.filter((driver) => {
        const cityIds = Array.isArray(driver.city_ids) ? driver.city_ids : driver.city_id ? [driver.city_id] : [];
        return cityIds.includes(selectedCityId);
      });
    }

    // Filter by company (app owner only; the picker itself is owner-only too)
    if (isAppOwner(currentUser) && companyFilter !== 'all') {
      result = result.filter((driver) => {
        const appUser = mergedAppUsers.find((au) => au?.user_id === driver.id || au?.id === driver.id);
        return companyIdsForAppUser(appUser).includes(String(companyFilter));
      });
    }

    // Filter by search query
    if (!searchQuery.trim()) return result;
    const query = searchQuery.toLowerCase();
    return result.filter((driver) => {
      const name = getDriverDisplayName(driver)?.toLowerCase() || '';
      const phone = driver.phone?.toLowerCase() || '';
      const email = driver.email?.toLowerCase() || '';
      return name.includes(query) || phone.includes(query) || email.includes(query);
    });
  }, [drivers, searchQuery, selectedCityId, companyFilter, mergedAppUsers, companies, currentUser]);

  // Get store name helper
  const getStoreName = (storeId) => {
    const store = stores.find((s) => s?.id === storeId);
    return store?.name || 'Unassigned';
  };

  // Get driver status color
  const getStatusColor = (status) => {
    switch (status) {
      case 'active':return 'bg-emerald-500';
      case 'inactive':return 'bg-slate-400';
      default:return 'bg-slate-400';
    }
  };

  // Get driver duty status info - use fresh AppUser data for accurate status
  const getDriverDutyStatus = (driver) => {
    // CRITICAL: Use mergedAppUsers (fresh data) for accurate driver_status
    const appUser = mergedAppUsers.find((au) => au?.user_id === driver.id);
    const driverStatus = appUser?.driver_status ?? driver.driver_status ?? 'off_duty';

    switch (driverStatus) {
      case 'on_duty':return { label: 'On Duty', color: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300' };
      case 'on_break':return { label: 'On Break', color: 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300' };
      // Online shares the on-duty green so BLUE means on break only (owner decision Dec 12 2026).
      case 'online':return { label: 'Online', color: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300' };
      default:return { label: 'Off Duty', color: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300' };
    }
  };

  // Calculate crow-flies distance from the dispatcher's store(s) to each driver.
  // On duty → use driver's current GPS location (green badge). Off duty → use home location (red badge).
  const dispatcherStoreIds = currentUser?.store_ids || [];
  const dispatcherStores = stores.filter((s) => dispatcherStoreIds.includes(s?.id) && s?.latitude && s?.longitude);

  const getDriverDistanceToStore = (driver, latestAppUser, isOnDuty) => {
    let driverLat, driverLng;
    if (isOnDuty) {
      driverLat = latestAppUser?.current_latitude ?? driver.current_latitude;
      driverLng = latestAppUser?.current_longitude ?? driver.current_longitude;
    } else {
      driverLat = latestAppUser?.home_latitude ?? driver.home_latitude;
      driverLng = latestAppUser?.home_longitude ?? driver.home_longitude;
    }
    if (!driverLat || !driverLng) return null;

    // Use dispatcher's assigned stores as origin; fall back to all stores for admins
    const originStores = dispatcherStores.length > 0 ? dispatcherStores : stores.filter((s) => s?.latitude && s?.longitude);
    if (!originStores.length) return null;

    let minDist = Infinity;
    originStores.forEach((store) => {
      const dist = calculateHaversineDistance(store.latitude, store.longitude, driverLat, driverLng);
      if (dist < minDist) minDist = dist;
    });

    if (minDist === Infinity) return null;
    return minDist < 1000 ?
    `${Math.round(minDist)}m` :
    `${(minDist / 1000).toFixed(1)}km`;
  };

  const handleSaveDriver = async (userId, updates) => {
    try {
      // Find the AppUser record by user_id (not the User's id)
      const appUser = mergedAppUsers.find((au) => au?.user_id === userId);
      if (!appUser) {
        throw new Error('AppUser record not found for this driver');
      }

      // Update using the AppUser's actual ID
      const savedRecord = await base44.entities.AppUser.update(appUser.id, updates);
      const mergedRecord = { ...appUser, ...updates, ...(savedRecord || {}), id: appUser.id };

      // CRITICAL: Update local state immediately (optimistic merge) — avoids full refresh
      // which would wipe pay data from all driver cards in memory.
      setFreshAppUsers((prev) =>
      prev.map((u) => u?.id === appUser.id ? mergedRecord : u)
      );

      // Notify Layout to merge this single AppUser update without a full reload
      window.dispatchEvent(new CustomEvent('driverLocationsUpdated', {
        detail: { appUsers: [mergedRecord], mergeMode: 'merge' }
      }));

      setEditingDriver(null);
    } catch (error) {
      throw error;
    }
  };

  return (
    <div className="p-6 max-w-auto mx-auto h-full overflow-y-auto">
      <div className="mb-6">
        <h1 className="text-2xl font-bold flex items-center gap-3 text-body">
          <Truck className="w-7 h-7 text-emerald-600" />
          Driver Settings
          <SmartRefreshIndicator inline={true} />
        </h1>
        <p className="mt-1 text-label">Manage drivers and configure driver app settings</p>
      </div>

      {/* Search and City Selector */}
      <div className="mb-4 flex flex-wrap gap-2 items-center">
        <div className="relative flex-1 min-w-[180px]">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 dark:text-slate-400" />
          <Input
            placeholder="Search drivers by name, phone, or email..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="pl-10" />
        </div>
        {isAppOwner(currentUser) && activeCompanies.length > 1 &&
        <Select value={companyFilter} onValueChange={setCompanyFilter}>
            <SelectTrigger className="w-[160px] h-10 text-body bg-surface" style={{ borderColor: 'var(--border-slate-300)' }}>
              {/* OWNER RULE (Dec 19 2026): no building icon in a company filter. */}
              <div className="flex items-center gap-2 min-w-0">
                <SelectValue placeholder="All Companies" />
              </div>
            </SelectTrigger>
            <SelectContent className="bg-surface border-surface">
              <SelectItem value="all" className="text-body">All Companies</SelectItem>
              {activeCompanies.map((c) =>
            <SelectItem key={c.id} value={String(c.id)} className="text-body">{c.name}</SelectItem>
            )}
            </SelectContent>
          </Select>
        }
        {sortedCities.length > 0 && currentUser?.app_roles?.includes('admin') &&
        <Select
          value={selectedCityId}
          onValueChange={(cityId) => globalFilters.setSelectedCityId(cityId)}>
          
            <SelectTrigger className="w-[150px] h-10 text-body bg-surface" style={{ borderColor: 'var(--border-slate-300)' }}>
              <div className="flex items-center gap-2">
                <Building2 className="w-4 h-4" />
                <SelectValue placeholder="City" />
              </div>
            </SelectTrigger>
            <SelectContent className="bg-surface border-surface">
              {sortedCities.map((city) =>
            <SelectItem key={city.id} value={city.id} className="text-body">
                  {city.name}
                </SelectItem>
            )}
            </SelectContent>
          </Select>
        }
      </div>

      {/* Driver Count */}
      <div className="mb-4 text-sm text-label">
        {filteredDrivers.length} driver{filteredDrivers.length !== 1 ? 's' : ''} found
      </div>

      {/* Drivers List */}
      {(() => {
        const isAdmin = currentUser?.app_roles?.includes('admin');
        const _inactiveDriver = (drv) => {
          const au = mergedAppUsers.find((x) => x?.user_id === drv?.id || x?.id === drv?.id);
          const status = String(au?.status ?? drv?.status ?? '').toLowerCase();
          const flag = [au?.is_active, drv?.is_active].find((v) => v !== undefined && v !== null);
          return status === 'inactive' || flag === false;
        };
        const activeDrivers = filteredDrivers.filter((d) => !_inactiveDriver(d));
        const inactiveDrivers = filteredDrivers.filter((d) => _inactiveDriver(d));
        const renderDriverCard = (driver) => {
              const latestAppUser = mergedAppUsers.find((au) => au?.user_id === driver.id);
              // Company names shown under the status badges (owner request Dec 13 2026).
              const driverCompanyNames = companyNamesForAppUser(latestAppUser);
              const dutyStatus = getDriverDutyStatus(driver);
              // Store owner purple matches the header/sidebar avatar (owner request Dec 14 2026).
              const avatarColor = driver.app_roles?.includes('admin') ?
              'bg-gradient-to-br from-blue-500 to-blue-600' :
              driver.app_roles?.includes('dispatcher') ?
              'bg-gradient-to-br from-red-500 to-red-600' :
              driver.app_roles?.includes('store_owner') ?
              'bg-gradient-to-br from-purple-500 to-purple-600' :
              'bg-gradient-to-br from-emerald-500 to-emerald-600';

              const gpsLabel = (() => {
                if (!latestAppUser?.location_updated_at || dutyStatus.label === 'Off Duty') return null;
                const diffMins = Math.floor((Date.now() - new Date(latestAppUser.location_updated_at).getTime()) / 60000);
                const isRecent = diffMins < 5;
                const label = diffMins < 1 ? '<1m' : diffMins > 60 ? `>${Math.floor(diffMins / 60)}h` : `${diffMins}m`;
                return { label, isRecent };
              })();

              const isOnDuty = dutyStatus.label === 'On Duty' || dutyStatus.label === 'On Break' || dutyStatus.label === 'Online';
              const distToStore = getDriverDistanceToStore(driver, latestAppUser, isOnDuty);
              const distBadgeClass = isOnDuty ?
              'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300' :
              'bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300';

              if (!isAdmin) {
                // Compact card: 3-column grid layout
                return (
                  <Card
                    key={driver.id}
                    onClick={() => setSelectedDriver(driver)}
                    className="rounded-xl border shadow hover:shadow-md transition-shadow cursor-pointer active:opacity-70 bg-surface border-surface">
                    
                    <CardContent className="p-3">
                      {/* 3-column grid: Avatar | Name+Phone | Badges */}
                      <div className="grid grid-cols-[auto_1fr_auto] gap-x-3 gap-y-0.5 items-start">
                        {/* Col 1: Avatar — spans 2 rows */}
                        <div className={`w-10 h-10 rounded-full flex items-center justify-center flex-shrink-0 row-span-2 self-center ${avatarColor}`}>
                          <span className="text-white font-bold text-sm">
                            {(getDriverDisplayName(driver) || 'D')?.charAt(0).toUpperCase()}
                          </span>
                        </div>

                        {/* Col 2 Row 1: Name */}
                        <p className="font-semibold text-sm truncate leading-tight pt-0.5 text-body">
                          {getDriverDisplayName(driver)}
                        </p>

                        {/* Col 3 Row 1: Duty status badge — fixed width */}
                        <div className="flex justify-center w-20">
                          <Badge className={`text-xs py-0 h-5 w-full justify-center ${dutyStatus.color}`}>{dutyStatus.label}</Badge>
                        </div>

                        {/* Col 2 Row 2: Phone (non-tappable) */}
                        <div className="flex items-center gap-1 text-xs text-soft">
                          {driver.phone ?
                          <>
                              <Phone className="w-3 h-3 flex-shrink-0" />
                              <span>{formatPhoneNumber(driver.phone)}</span>
                            </> :

                          <span className="opacity-0 select-none">—</span>
                          }
                        </div>

                        {/* Col 3 Row 2: GPS + Distance badges — fixed width matching row 1 */}
                        <div className="flex items-center justify-center gap-1 w-20">
                          




                          
                          {distToStore &&
                          <Badge className={`text-xs py-0 h-5 gap-0.5 flex-1 justify-center ${distBadgeClass}`}>
                              <MapPin className="w-2.5 h-2.5" />
                              {distToStore}
                            </Badge>
                          }
                        </div>

                        {/* Row 3: company names under the status badges. Document
                            requests moved to the Documents page, so this row is free. */}
                        <div className="col-span-3 h-6 flex items-center gap-1 overflow-hidden">
                          {driverCompanyNames.length > 0 &&
                          <>
                              <Building2 className="w-3 h-3 flex-shrink-0 text-soft" />
                              <span className="text-[10px] text-soft truncate">
                                {driverCompanyNames.join(' · ')}
                              </span>
                            </>
                          }
                        </div>
                      </div>
                    </CardContent>
                  </Card>);

              }

              // Full card for admins
              return (
                <Card key={driver.id} className="rounded-xl border bg-card text-card-foreground shadow hover:shadow-md transition-shadow min-h-[210px] h-full w-full bg-surface border-surface">
                  <CardContent className="h-full px-2 py-2">
                    <div className="flex items-start h-full gap-2">
                      {/* Avatar */}
                      <div className={`w-12 h-12 rounded-full flex items-center justify-center flex-shrink-0 ${avatarColor}`}>
                        <span className="text-white font-bold text-lg">
                          {(getDriverDisplayName(driver) || 'D')?.charAt(0).toUpperCase()}
                        </span>
                      </div>

                      {/* Driver Info */}
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2 flex-wrap min-w-0">
                            <h3 className="font-semibold truncate text-body">
                              {getDriverDisplayName(driver)}
                            </h3>
                          </div>
                        </div>
                        {/* Status badges row — OWNER REQUEST (Dec 13 2026): the distance badge
                            and the Edit button now sit on this same row, with the button the
                            same height as the distance badge. */}
                        <div className="flex items-center gap-1.5 mt-1 flex-wrap">
                          {/* OWNER REQUEST (Dec 13 2026): every badge on this row is pinned to
                              the same h-5 box. The pencil-only Edit button lives in the right
                              hand column, directly under the sort order badge. */}
                          <Badge className={`text-xs h-5 px-2 py-0 inline-flex items-center ${(latestAppUser?.status ?? driver.status) === 'active' ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300' : 'bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300'}`}>
                            {(latestAppUser?.status ?? driver.status) === 'active' ? 'Active' : 'Inactive'}
                          </Badge>
                          <Badge className={`text-xs h-5 px-2 py-0 inline-flex items-center ${dutyStatus.color}`}>
                            {dutyStatus.label}
                          </Badge>
                          {gpsLabel &&
                          <Badge className={`text-xs gap-1 h-5 px-2 py-0 inline-flex items-center ${gpsLabel.isRecent ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300' : 'bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300'}`}>
                              <Navigation className="w-3 h-3" />
                              GPS: {gpsLabel.label}
                            </Badge>
                          }
                          {distToStore &&
                          <Badge className={`text-xs gap-1 flex-shrink-0 h-5 px-2 py-0 inline-flex items-center ${distBadgeClass}`}>
                              <MapPin className="w-3 h-3" />
                              {distToStore}
                            </Badge>
                          }
                        </div>

                        {driverCompanyNames.length > 0 &&
                        <div className="flex items-center gap-1 mt-1 flex-wrap">
                            <Building2 className="w-3 h-3 flex-shrink-0 text-soft" />
                            {driverCompanyNames.map((name) =>
                          <Badge
                            key={name}
                            variant="outline"
                            className="text-[10px] py-0 h-4 px-1.5 text-label"
                            style={{ borderColor: 'var(--border-slate-300)' }}>
                                {name}
                              </Badge>
                          )}
                          </div>
                        }

                        <div className="flex flex-col gap-1 mt-1 text-sm text-label">
                          {driver.phone &&
                          <div className="flex items-center gap-1">
                              <Phone className="w-3.5 h-3.5" />
                              <a href={`tel:${driver.phone}`} className="hover:opacity-80">
                                {formatPhoneNumber(driver.phone)}
                              </a>
                            </div>
                          }
                          {(driver.email || userEmails[driver.id]) &&
                          <div className="flex items-center gap-1 truncate">
                              <User className="w-3.5 h-3.5 flex-shrink-0" />
                              <span className="truncate text-xs">{driver.email || userEmails[driver.id]}</span>
                            </div>
                          }
                        </div>

                        {/* Pay rates display - admins only */}
                        {(latestAppUser?.pay_cycle_type || latestAppUser?.pay_rate_per_delivery > 0) &&
                        <div className="flex items-center gap-1.5 mt-1.5 text-xs flex-wrap text-soft">
                            {/* Pay cycle as a badge (owner request Dec 13 2026) */}
                            {latestAppUser?.pay_cycle_type &&
                          <Badge
                            variant="outline"
                            className="text-[10px] py-0 h-5 px-1.5 capitalize text-label"
                            style={{ borderColor: 'var(--border-slate-300)' }}>
                                {latestAppUser.pay_cycle_type === 'biweekly' ? 'Bi-Weekly' : latestAppUser.pay_cycle_type === 'semimonthly' ? 'Semi-Monthly' : latestAppUser.pay_cycle_type}
                              </Badge>
                          }
                            {latestAppUser?.pay_rate_per_delivery > 0 &&
                          <span>${Number(latestAppUser.pay_rate_per_delivery).toFixed(2)}/delivery</span>
                          }
                          </div>
                        }
                        {/* Extra km rate, km limit and oversized rate share ONE row (owner
                            request Dec 13 2026): a fixed three column grid, so a long value
                            can never push the row onto a second line. */}
                        {(latestAppUser?.extra_km_rate > 0 || latestAppUser?.extra_km_limit > 0 || latestAppUser?.oversized_item_rate > 0) &&
                        <div className="grid grid-cols-3 gap-1 mt-0.5 text-[11px] text-soft">
                            <span className="truncate">
                              {latestAppUser?.extra_km_rate > 0 ? `$${Number(latestAppUser.extra_km_rate).toFixed(2)}/km` : '—'}
                            </span>
                            <span className="truncate">
                              {latestAppUser?.extra_km_limit > 0 ? `${Number(latestAppUser.extra_km_limit).toFixed(0)}km limit` : '—'}
                            </span>
                            <span className="truncate">
                              {latestAppUser?.oversized_item_rate > 0 ? `$${Number(latestAppUser.oversized_item_rate).toFixed(2)}/oversized` : '—'}
                            </span>
                          </div>
                        }

                        {/* Deductions display - admins only */}
                        {(() => {
                          const deductions = Array.isArray(latestAppUser?.deductions) ? latestAppUser.deductions : [];
                          if (deductions.length === 0) return null;
                          const today = getTodayDateStr();
                          const active = getActiveDeductions(deductions, today);
                          const totalActive = active.reduce((s, d) => s + (Number(d.amount) || 0), 0);
                          return (
                            <div className="mt-1.5 pt-1.5 border-t border-slate-100 dark:border-slate-700/50 space-y-0.5">
                              <div className="flex items-center gap-1.5 text-xs">
                                <DollarSign className="w-3 h-3 text-slate-400 dark:text-slate-500" />
                                <span className="font-medium text-label">
                                  Deductions ({active.length}/{deductions.length})
                                </span>
                                <span className="text-slate-500 dark:text-slate-400">•</span>
                                <span className="text-red-600 dark:text-red-400 font-medium">-${totalActive.toFixed(2)}</span>
                              </div>
                              <div className="flex flex-col gap-0.5 pl-4">
                                {deductions.map((d, i) => {
                                  const isActive = active.includes(d);
                                  return (
                                    <div key={i} className={`flex items-center gap-1.5 text-[11px] ${isActive ? '' : 'opacity-50 line-through'} text-soft`}>
                                      <span className={`inline-block w-1.5 h-1.5 rounded-full flex-shrink-0 ${isActive ? 'bg-emerald-500' : 'bg-slate-300 dark:bg-slate-600'}`} />
                                      <span className="truncate">{d.name}: ${Number(d.amount || 0).toFixed(2)}</span>
                                      {(() => {
                                        const range = formatDeductionDateRange(d);
                                        if (!range) return null;
                                        return <span className="text-slate-400 dark:text-slate-500 truncate">({range})</span>;
                                      })()}
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          );
                        })()}
                      </div>

                      {/* Actions */}
                      {/* OWNER REQUEST (Dec 13 2026): the pencil-only Edit button is fully
                          right justified directly under the sort order badge, at the same
                          20px height as the status badges. */}
                      <div className="flex flex-col gap-2 items-end self-start">
                        <Badge variant="outline" className="text-xs h-5 px-2 py-0 inline-flex items-center text-label" style={{ borderColor: 'var(--border-slate-300)' }}>
                          #{driver.sort_order || '—'}
                        </Badge>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => setEditingDriver(driver)}
                          aria-label="Edit driver"
                          title="Edit driver"
                          className="h-5 w-5 p-0 flex-shrink-0 inline-flex items-center justify-center"
                          style={{ borderColor: 'var(--border-slate-300)' }}>
                          <Edit className="w-3 h-3" />
                        </Button>
                      </div>
                    </div>
                  </CardContent>
                </Card>
        );
        };
        return (
          <div className={`grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(275px,1fr))] ${isAdmin ? '[grid-template-columns:repeat(auto-fit,minmax(360px,1fr))]' : ""}`}>
            {filteredDrivers.length === 0 ?
            <Card className="col-span-full bg-surface border-surface">
                <CardContent className="py-8 text-center text-soft">
                  {searchQuery ? 'No drivers match your search' : 'No drivers found'}
                </CardContent>
              </Card> :

            <>
            {activeDrivers.map((driver) => renderDriverCard(driver))}
            {inactiveDrivers.length > 0 && (
              <div className="col-span-full mt-2 mb-1">
                <button type="button" onClick={() => setShowInactiveDrivers((v) => !v)}
                  className="flex items-center gap-2 w-full text-left px-1 py-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                  aria-expanded={showInactiveDrivers}>
                  {showInactiveDrivers ? <ChevronDown className="w-4 h-4 flex-shrink-0 text-label" /> : <ChevronRight className="w-4 h-4 flex-shrink-0 text-label" />}
                  <span className="text-sm font-semibold uppercase tracking-wide text-label">Inactive drivers</span>
                  <span className="px-2 py-0.5 text-[11px] font-semibold rounded-full bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-200">{inactiveDrivers.length}</span>
                </button>
              </div>
            )}
            {showInactiveDrivers && inactiveDrivers.map((driver) => renderDriverCard(driver))}
            </>
            }
          </div>);

      })()}
      
      {/* Edit Driver Form - admins only */}
       {currentUser?.app_roles?.includes('admin') && editingDriver && (() => {
        const latestAppUser = mergedAppUsers.find((au) => au?.user_id === editingDriver.id);
        const sourceDriver = latestAppUser || editingDriver;
        const mergedDriver = {
          ...editingDriver,
          ...latestAppUser,
          ...sourceDriver,
          id: editingDriver.id,
          user_id: editingDriver.id
        };
        return (
          <DriverEditForm
            driver={mergedDriver}
            onSave={async (updates) => {
              await handleSaveDriver(editingDriver.id, updates);
            }}
            onCancel={() => setEditingDriver(null)} />);

      })()
      }
      {selectedDriver &&
      <DriverDetailSheet
        driver={selectedDriver}
        currentUser={currentUser}
        onClose={() => setSelectedDriver(null)} />

      }
    </div>);

}